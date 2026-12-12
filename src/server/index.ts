import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { depsFor, describeLine, describeLog, describeRun, listRunnable, openProject, runSetup, type Project } from '../app.js';
import { runSummary } from '../app.js';
import { fetchTicket, slackApi, ticketRequest, verifyGithub, verifySlack } from '../connect.js';
import { advance, cancel, completeHostStation, currentStation, decide, retry, startRun, type EngineDeps } from '../engine.js';
import { invokeHarness, isAllowed, type Invoker } from '../harness.js';
import { collectLessons, describeLessons } from '../lessons.js';
import { resolveLine } from '../line.js';
import { handleMcp, type McpContext, type McpRequest } from '../mcp.js';
import { collectStats, describeStats } from '../stats.js';
import { artifactsDir, listRunIds, loadRun, logEvent, packetPath, readEvents, saveRun } from '../store.js';
import type { Priority, ResolvedLine, RunState, Ticket } from '../types.js';
import { UserError, exists, globMatch } from '../util.js';
import { type Action, type Identity, type ServerConfig, denied, deniedDecision, identify, known } from './auth.js';
import { alsoRequested } from '../app.js';
import { ATTENTION_DEFAULTS, type Held, Scanner, buildControl } from './control.js';

// One small HTTP server: a web page for people, a JSON API for the remote command
// line, the same tools over MCP for chat apps, and an endpoint for chat buttons.
// Runs stay what they always were, files in each project's .assembly-line/runs/.

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface ServerOptions {
  /** Replaces the real agent launcher. Used by tests. */
  invoke?: Invoker;
  /** The name given to the single user when sign-in is off. */
  localUser?: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  webDir?: string;
}

export interface App {
  handle: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
  /** Resolves once no run is being worked on. */
  idle: () => Promise<void>;
}

interface Job {
  done: Promise<void>;
  abort: AbortController;
  started: boolean;
  /** The run as the engine holds it while this job is queued or being worked on. */
  run: RunState;
}

/** How a run uses the project: its own checkout, the shared project folder, or no files at all. */
type Footing = 'own' | 'shared' | 'light';

interface Waiting {
  key: string;
  run: RunState;
  footing: Footing;
  seq: number;
  limits: { own: number; perLine?: Record<string, number>; perPerson?: number };
  go: () => void;
}

interface Queue {
  waiting: Waiting[];
  working: Map<string, { footing: Footing; line: string; ref: string; person: string }>;
}

const RANKS: Record<Priority, number> = { high: 0, normal: 1, low: 2 };
const isPriority = (v: unknown): v is Priority => v === 'high' || v === 'normal' || v === 'low';
/** Runs that change no files (sorting a request) are quick; this many go at once whatever else is busy. */
const LIGHT_AT_ONCE = 4;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const MAX_BODY = 2 * 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

function webDirDefault(): string {
  let dir = import.meta.dirname;
  for (let i = 0; i < 5; i++) {
    if (fs.existsSync(path.join(dir, 'web', 'index.html'))) return path.join(dir, 'web');
    dir = path.dirname(dir);
  }
  throw new Error('the web page files were not found next to the package');
}

/** Files under a run's artifacts folder, as names relative to it. Hidden working folders are left out. */
function listArtifacts(run: RunState): { name: string; bytes: number; modified: string }[] {
  const root = artifactsDir(run);
  const out: { name: string; bytes: number; modified: string }[] = [];
  const walk = (dir: string, prefix: string, depth: number) => {
    if (!exists(dir) || depth > 3) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, `${prefix}${e.name}/`, depth + 1);
      else if (e.isFile() && out.length < 300) {
        const s = fs.statSync(full);
        out.push({ name: prefix + e.name, bytes: s.size, modified: s.mtime.toISOString() });
      }
    }
  };
  walk(root, '', 0);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function readArtifact(run: RunState, name: string): string {
  const root = artifactsDir(run);
  const file = path.resolve(root, name);
  if (!file.startsWith(root + path.sep) || name.split('/').some((part) => part.startsWith('.'))) throw new HttpError(400, `"${name}" is not an artifact of this run`);
  if (!exists(file) || !fs.statSync(file).isFile()) throw new HttpError(404, `"${name}" has not been produced yet`);
  if (fs.statSync(file).size > MAX_BODY) return fs.readFileSync(file, 'utf8').slice(0, MAX_BODY) + '\n\n[cut off: the file is larger than 2 MB]';
  return fs.readFileSync(file, 'utf8');
}

export function createApp(cfg: ServerConfig, opts: ServerOptions = {}): App {
  const env = opts.env ?? process.env;
  const log = opts.log ?? (() => undefined);
  const webDir = opts.webDir ?? webDirDefault();
  const active = new Map<string, Job>();
  const queues = new Map<string, Queue>();
  let arrivals = 0;
  // Each person as they last signed in, with the groups their sign-on gave them.
  const seen = new Map<string, Identity>();
  const problems = new Map<string, string>();
  const publicUrl = cfg.public_url?.replace(/\/$/, '');

  const projectOf = (name: string): Project => {
    const p = cfg.projects.find((x) => x.name === name);
    if (!p) throw new HttpError(404, `There is no project "${name}" on this server. Projects: ${cfg.projects.map((x) => x.name).join(', ')}`);
    return openProject(path.resolve(p.dir));
  };

  const depsOf = (name: string, project: Project, run: RunState | undefined, actor: string, signal?: AbortSignal): EngineDeps => ({
    ...depsFor(project, run, undefined, opts.invoke ?? invokeHarness, {
      actor,
      connect: { project: name, env, runUrl: publicUrl ? (r) => `${publicUrl}/#/${name}/runs/${r.id}` : undefined, mention },
      // A run started by a handoff station is worked on like any other the server was given.
      onSpawn: (child) => {
        launch(name, project, actor, child, (deps) => advance(child, deps)).catch((e: unknown) => problems.set(`${name}/${child.id}`, (e as Error).message));
      },
      // Whoever's action leads to the new run must be allowed to start it themselves.
      mayStart: (line, parent) => {
        // A request from the shared inbox goes where the inbox's own line may send it; an admin set that up.
        if (parent.origin === 'inbox') return undefined;
        const person = seen.get(actor);
        if (person) return denied(cfg, person, 'run', line);
        // A trigger was set up by an admin to start runs; its line's own settings say where they may go.
        if ((cfg.triggers ?? []).some((t) => `trigger:${t.name}` === actor)) return undefined;
        const who = known(cfg, actor, 'token');
        return who ? denied(cfg, who, 'run', line) : `${actor} is not known to this server`;
      },
    }),
    signal,
  });

  /** How to address someone in Slack so that they are notified, when their Slack account is known. */
  function mention(person: string): string | undefined {
    if (person.startsWith('slack:')) return `<@${person.slice(6)}>`;
    const id = Object.entries(cfg.slack?.users ?? {}).find(([, user]) => user === person)?.[0];
    return id ? `<@${id}>` : undefined;
  }

  const queueOf = (name: string): Queue => {
    let q = queues.get(name);
    if (!q) queues.set(name, (q = { waiting: [], working: new Map() }));
    return q;
  };

  const inOrder = (q: Queue): Waiting[] => [...q.waiting].sort((x, y) => RANKS[x.run.priority ?? 'normal'] - RANKS[y.run.priority ?? 'normal'] || x.seq - y.seq);

  /** What keeps this run waiting, given what is being worked on. Nothing, when there is room for it now. */
  function heldBy(q: Queue, w: Waiting): string | undefined {
    const working = [...q.working.values()];
    const same = working.filter((x) => x.footing === w.footing).length;
    if (w.footing === 'own' && same >= w.limits.own) return w.limits.own === 1 ? 'the one place for runs with their own checkout is taken' : `all ${w.limits.own} places for runs with their own checkout are taken`;
    if (w.footing === 'shared' && same >= 1) return 'another run is working in the project folder';
    if (w.footing === 'light' && same >= LIGHT_AT_ONCE) return `${LIGHT_AT_ONCE} runs of this kind are already going`;
    const line = w.run.line;
    for (const [pattern, max] of Object.entries(w.limits.perLine ?? {})) {
      if (!globMatch(pattern, line.name) && !globMatch(pattern, line.ref)) continue;
      if (working.filter((x) => globMatch(pattern, x.line) || globMatch(pattern, x.ref)).length >= max) return `the limit of ${max} at once for "${pattern}" lines is reached`;
      break;
    }
    if (w.limits.perPerson !== undefined && working.filter((x) => x.person === w.run.createdBy).length >= w.limits.perPerson) {
      return `${w.run.createdBy} already has ${w.limits.perPerson} going, the most one person may have at once`;
    }
    return undefined;
  }
  const fits = (q: Queue, w: Waiting): boolean => heldBy(q, w) === undefined;

  /** Start whatever now has room: highest priority first, then whoever has waited longest. */
  function pump(name: string): void {
    const q = queueOf(name);
    for (const w of inOrder(q)) {
      if (!fits(q, w)) continue;
      q.waiting.splice(q.waiting.indexOf(w), 1);
      q.working.set(w.key, { footing: w.footing, line: w.run.line.name, ref: w.run.line.ref, person: w.run.createdBy });
      w.go();
    }
  }

  /**
   * Do engine work in the background. Each project has one queue. Runs that share the
   * project's folder are worked on one at a time; runs with a checkout of their own
   * together, up to `limits.concurrent_runs`; `limits.per_line` and `limits.per_person`
   * cap how much of that one line or one person can take. Whoever waits is taken by
   * priority, then by arrival. The caller hears back quickly: a mistake in the request
   * surfaces at once, long work carries on after the reply.
   */
  async function launch(name: string, project: Project, actor: string, run: RunState, work: (deps: EngineDeps) => Promise<unknown>): Promise<void> {
    const key = `${name}/${run.id}`;
    if (active.has(key)) throw new HttpError(409, 'This run already has work queued or in progress. Try again once it settles.');
    const abort = new AbortController();
    const job: Job = { abort, started: false, done: Promise.resolve(), run };
    let failure: unknown;
    const q = queueOf(name);
    const limits = project.loaded.config.limits;
    let go!: () => void;
    const turn = new Promise<void>((resolve) => (go = resolve));
    q.waiting.push({
      key, run, go, seq: arrivals++,
      footing: run.checkout ? 'own' : run.line.checkout === 'none' ? 'light' : 'shared',
      limits: { own: Math.max(1, limits.concurrent_runs ?? 3), perLine: limits.per_line, perPerson: limits.per_person },
    });
    job.done = turn
      .then(() => {
        job.started = true;
        return work(depsOf(name, project, run, actor, abort.signal));
      })
      .then(
        () => void problems.delete(key),
        (e: unknown) => {
          failure = e;
          if (e instanceof UserError) problems.set(key, e.message);
          else {
            problems.set(key, `The server hit an unexpected error while working on this run: ${(e as Error).message}`);
            log(`run ${key}: ${(e as Error).stack ?? e}`);
          }
        },
      )
      .finally(() => {
        q.working.delete(key);
        active.delete(key);
        pump(name);
      });
    active.set(key, job);
    pump(name);
    await Promise.race([job.done, sleep(150)]);
    if (failure) {
      problems.delete(key);
      throw failure instanceof UserError || failure instanceof HttpError ? failure : new HttpError(500, 'The server hit an unexpected error. It has been logged.');
    }
  }

  /** Where a run that is waiting stands in its project's queue. */
  function placeInQueue(name: string, key: string): { position: number; waiting: number } | undefined {
    const order = inOrder(queueOf(name));
    const at = order.findIndex((w) => w.key === key);
    return at < 0 ? undefined : { position: at + 1, waiting: order.length };
  }

  const scanner = new Scanner();

  /** One picture of every project, for the control page: only what this person may see. */
  function control(who: Identity): Record<string, unknown> {
    const visible = (run: RunState) => run.createdBy === who.user || !denied(cfg, who, 'view', run.line);
    return buildControl({
      now: new Date(),
      user: who.user,
      attention: { ...ATTENTION_DEFAULTS, ...(cfg.attention ?? {}) },
      visible,
      mayPrioritise: (run) => !denied(cfg, who, 'approve', run.line),
      mayDecide: (run) => !deniedDecision(cfg, who, run),
      matches: (pattern, run) => globMatch(pattern, run.line.name) || globMatch(pattern, run.line.ref),
      projects: cfg.projects.map((p) => {
        const project = projectOf(p.name);
        const limits = project.loaded.config.limits;
        const q = queueOf(p.name);
        const order = inOrder(q);
        const held = new Map<string, Held>();
        for (const [key, w] of q.working) held.set(key.slice(p.name.length + 1), { footing: w.footing, started: true });
        order.forEach((w, i) => held.set(w.run.id, { footing: w.footing, started: false, position: i + 1, waiting: order.length, why: heldBy(q, w) }));
        const problemsHere = new Map<string, string>();
        for (const [key, text] of problems) if (key.startsWith(`${p.name}/`)) problemsHere.set(key.slice(p.name.length + 1), text);
        return {
          name: p.name,
          scanned: scanner.scan(project.dir),
          held,
          problems: problemsHere,
          limits: {
            own: Math.max(1, limits.concurrent_runs ?? 3), light: LIGHT_AT_ONCE, perLine: limits.per_line, perPerson: limits.per_person,
            runBudget: typeof limits.run_budget_usd === 'number' ? limits.run_budget_usd : undefined,
            dailyBudget: typeof limits.daily_budget_usd === 'number' ? limits.daily_budget_usd : undefined,
          },
        };
      }),
    });
  }

  /** The line requests go to when nobody picked one, and the project for senders who cannot say which. */
  function inboxOf(name?: string): { name: string; project: Project; line: ResolvedLine; params: Record<string, string> } {
    if (cfg.inbox?.off) throw new HttpError(404, 'The shared inbox is turned off on this server. Start a run on a line instead.');
    const pick = name ?? cfg.inbox?.project ?? (cfg.projects.length === 1 ? cfg.projects[0]!.name : undefined);
    if (!pick) throw new HttpError(400, `Say which project this is for: ${cfg.projects.map((p) => p.name).join(', ')}.`);
    const project = projectOf(pick);
    return { name: pick, project, line: resolveLine(cfg.inbox?.line ?? 'starter/intake', project.ctx), params: { ...(cfg.inbox?.params ?? {}) } };
  }

  /** Take a request nobody picked a line for: start the inbox line on it, in the sender's name. */
  async function takeRequest(who: Identity, text: string, into?: string, opts: { ticketRef?: string; ticket?: Ticket } = {}): Promise<{ name: string; run: RunState; url?: string }> {
    const no = denied(cfg, who, 'request');
    if (no) throw new HttpError(403, `Not allowed: ${no}.`);
    const box = inboxOf(into);
    let request = text.trim();
    let ticket = opts.ticket;
    if (opts.ticketRef) {
      const got = await fetchTicket(box.project.loaded.config, opts.ticketRef, { env });
      ticket = got.ticket;
      request = ticketRequest(got.ticket, got.body, request);
    }
    if (!request) throw new HttpError(400, 'Say what you need: the request is empty.');
    seen.set(who.user, who);
    const run = startRun({
      ...runSetup(box.project, box.line),
      request,
      params: box.params,
      auto: box.project.loaded.config.autonomy === 'auto',
      actor: who.user,
      ticket,
      origin: 'inbox',
    });
    await launch(box.name, box.project, who.user, run, (deps) => advance(run, deps));
    return { name: box.name, run, url: publicUrl ? `${publicUrl}/#/${box.name}/runs/${run.id}` : undefined };
  }

  function must(who: Identity, action: Action, line?: Pick<ResolvedLine, 'name' | 'ref' | 'lineage'>): void {
    const no = denied(cfg, who, action, line);
    if (no) throw new HttpError(403, `Not allowed: ${no}.`);
  }

  function runOf(project: Project, who: Identity, id: string | undefined): RunState {
    let run: RunState;
    try {
      run = loadRun(project.dir, id);
    } catch (e) {
      throw e instanceof UserError ? new HttpError(404, e.message) : e;
    }
    // People always see what became of their own request.
    if (run.createdBy !== who.user) must(who, 'view', run.line);
    return run;
  }

  function runView(name: string, who: Identity, run: RunState, full: boolean): Record<string, unknown> {
    const st = currentStation(run);
    const key = `${name}/${run.id}`;
    const job = active.get(key);
    const base = {
      ...runSummary(run),
      project: name,
      created_at: run.createdAt,
      updated_at: run.updatedAt,
      created_by: run.createdBy,
      ticket: run.ticket,
      busy: !!job,
      queued: !!job && !job.started,
      queue: job && !job.started ? placeInQueue(name, key) : undefined,
      priority: run.priority ?? 'normal',
      mine: run.createdBy === who.user,
      also_requested_by: full ? [...new Set(alsoRequested(run).map((a) => a.by))] : undefined,
      origin: run.origin,
      // The server stopped while this run was being worked on. Nothing is running it now.
      interrupted: run.status === 'running' && !job,
      problem: problems.get(key),
    };
    if (!full) return { ...base, stations: undefined, packet: undefined, review: undefined };
    const whyNot = run.status === 'awaiting-approval' ? deniedDecision(cfg, who, run) : undefined;
    const artifacts = listArtifacts(run);
    // What the person deciding should read: what the station made, and for a human station what it was given.
    const toReview = [...new Set([...(st?.outputs ?? []), ...(st?.kind === 'human' ? (st.inputs ?? []) : [])])].filter((n) => artifacts.some((a) => a.name === n));
    return {
      ...base,
      params: run.params,
      request: run.request,
      gate:
        run.status === 'awaiting-approval' && st
          ? {
              station: st.id,
              required: st.gate === 'required-approval',
              instructions: st.kind === 'human' ? st.instructions : undefined,
              review: toReview,
              may_decide: !whyNot,
              why_not: whyNot,
            }
          : undefined,
      may_run: !denied(cfg, who, 'run', run.line),
      may_prioritise: !denied(cfg, who, 'approve', run.line),
      artifacts,
      text: describeRun(run).replace(/"asm (approve|reject|retry|station)/g, '"asm remote $1'),
    };
  }

  // ------------------------------------------------------------ the JSON API

  async function api(who: Identity, method: string, parts: string[], query: URLSearchParams, body: Record<string, unknown>): Promise<unknown> {
    if (parts[0] === 'me' && method === 'GET') {
      return {
        user: who.user, role: who.role, groups: who.groups, via: who.via, projects: cfg.projects.map((p) => p.name), separate_approver: cfg.separate_approver,
        // Whether this person can drop a request in the shared inbox without picking a line.
        may_request: !cfg.inbox?.off && !denied(cfg, who, 'request'),
        // Whether their role lets them start a run on a line they pick (rules may still narrow which).
        may_start: !denied(cfg, who, 'run'),
      };
    }
    if (parts[0] === 'control' && parts.length === 1 && method === 'GET') {
      must(who, 'view');
      return control(who);
    }
    if (parts[0] !== 'projects' || !parts[1]) throw new HttpError(404, 'No such address.');
    const name = parts[1];
    const project = projectOf(name);
    const [kind, id, sub, ...rest] = parts.slice(2);
    must(who, 'view');

    if (kind === 'lines' && method === 'GET') {
      if (!id) {
        const lines = listRunnable(project).filter((l) => !denied(cfg, who, 'view', { name: l.name, ref: l.ref, lineage: l.extends ? [l.extends] : [] }));
        return {
          lines: lines.map((l) => ({ ...l, may_run: !denied(cfg, who, 'run', { name: l.name, ref: l.ref, lineage: l.extends ? [l.extends] : [] }) })),
          text: lines.map((l) => `${l.ref}${l.version ? ` v${l.version}` : ''} [${l.source}]\n  ${l.error ? `BROKEN: ${l.error}` : (l.description ?? '')}`).join('\n') || 'No lines found.',
        };
      }
      const line = resolveLine(decodeURIComponent([id, sub, ...rest].filter(Boolean).join('/')), project.ctx);
      must(who, 'view', line);
      return {
        name: line.name, ref: line.ref, version: line.version, description: line.description, audience: line.audience, lineage: line.lineage,
        params: Object.entries(line.params).map(([key, p]) => ({ name: key, ...p, default: p.default ?? line.values[key], preset: line.values[key] })),
        stations: line.stations.map((s) => ({ id: s.id, kind: s.kind, role: s.role, gate: s.gate ?? (s.kind === 'human' ? 'approval' : undefined), locked: s.locked, outputs: s.outputs, workspace: s.workspace })),
        may_run: !denied(cfg, who, 'run', line),
        text: describeLine(line),
      };
    }

    if (kind === 'stats' && method === 'GET') {
      const stats = collectStats(project, { line: query.get('line') ?? undefined, visible: (run) => !denied(cfg, who, 'view', run.line) });
      return { stats, text: describeStats(stats) };
    }

    if (kind === 'lessons' && method === 'GET') {
      const by = query.get('by');
      const lessons = collectLessons(project, {
        line: query.get('line') ?? undefined,
        by: by === 'person' || by === 'reviewer' || by === 'check' ? by : undefined,
        visible: (run) => !denied(cfg, who, 'view', run.line),
      });
      return { lessons, text: describeLessons(lessons) };
    }

    if (kind === 'requests' && method === 'POST' && !id) {
      const got = await takeRequest(who, typeof body.request === 'string' ? body.request : '', name, { ticketRef: typeof body.ticket === 'string' && body.ticket.trim() ? body.ticket.trim() : undefined });
      return runView(name, who, loadRun(project.dir, got.run.id), true);
    }

    if (kind !== 'runs') throw new HttpError(404, 'No such address.');

    if (!id && method === 'GET') {
      const mine = query.get('mine') === '1';
      const runs = listRunIds(project.dir)
        .map((rid) => loadRun(project.dir, rid))
        .filter((run) => (run.createdBy === who.user || !denied(cfg, who, 'view', run.line)) && (!mine || run.createdBy === who.user))
        .reverse()
        .slice(0, Number(query.get('limit')) || 200);
      return {
        runs: runs.map((r) => runView(name, who, r, false)),
        text: runs.map((r) => `${r.id.padEnd(48)} ${r.status.padEnd(18)} ${r.line.name}${currentStation(r) && r.status !== 'done' ? ` @ ${currentStation(r)!.id}` : ''}`).join('\n') || 'No runs yet.',
      };
    }

    if (!id && method === 'POST') {
      const line = resolveLine(String(body.line ?? ''), project.ctx);
      must(who, 'run', line);
      const by = body.stations_by ?? 'server';
      if (by !== 'server' && by !== 'me') throw new HttpError(400, 'stations_by must be "server" or "me"');
      let request = typeof body.request === 'string' ? body.request : '';
      let ticket;
      if (typeof body.ticket === 'string' && body.ticket.trim()) {
        const got = await fetchTicket(project.loaded.config, body.ticket.trim(), { env });
        ticket = got.ticket;
        request = ticketRequest(got.ticket, got.body, request);
      }
      if (body.priority !== undefined && !isPriority(body.priority)) throw new HttpError(400, 'priority must be "high", "normal" or "low"');
      // Anyone could call their own work urgent, so "high" is for people who may sign work off.
      if (body.priority === 'high') must(who, 'approve', line);
      const run = startRun({
        ...runSetup(project, line),
        request,
        priority: body.priority as Priority | undefined,
        params: (body.params as Record<string, string>) ?? {},
        host: by === 'me',
        hostHarness: by === 'me' ? 'remote' : undefined,
        auto: project.loaded.config.autonomy === 'auto',
        harness: typeof body.harness === 'string' && body.harness ? body.harness : undefined,
        actor: who.user,
        ticket,
      });
      await launch(name, project, who.user, run, (deps) => advance(run, deps));
      return runView(name, who, loadRun(project.dir, run.id), true);
    }

    const run = runOf(project, who, id === 'latest' ? undefined : decodeURIComponent(id ?? ''));
    const after = () => runView(name, who, loadRun(project.dir, run.id), true);

    if (method === 'GET') {
      if (!sub) return runView(name, who, run, true);
      if (sub === 'log') return { events: readEvents(project.dir, run.id), text: describeLog(project, run) };
      if (sub === 'artifacts') {
        const file = decodeURIComponent(rest.join('/'));
        return { name: file, content: readArtifact(run, file) };
      }
      if (sub === 'packet') {
        const st = currentStation(run);
        if (run.status !== 'awaiting-host' || !st) return { text: describeRun(run) };
        const lines = [
          fs.readFileSync(packetPath(run, st.id), 'utf8'),
          'The paths above are on the server. Read an input with "asm remote artifact <name>", write each output to a file here,',
          `and hand it in with "asm remote station done ${run.id} --output <name>=<file>".`,
        ];
        if (st.workspace === 'write') lines.push('This station changes project files, which cannot be done from another machine. Start the run with "--by server" instead.');
        return { text: lines.join('\n'), station: st.id, outputs: st.outputs ?? [], inputs: st.inputs ?? [] };
      }
      throw new HttpError(404, 'No such address.');
    }

    if (method !== 'POST') throw new HttpError(405, 'Use GET or POST.');
    switch (sub) {
      case 'decision': {
        const decision = body.decision;
        if (decision !== 'approve' && decision !== 'reject') throw new HttpError(400, 'decision must be "approve" or "reject"');
        const no = deniedDecision(cfg, who, run);
        if (no) throw new HttpError(403, `Not allowed: ${no}.`);
        const feedback = typeof body.feedback === 'string' && body.feedback.trim() ? body.feedback : undefined;
        await launch(name, project, who.user, run, (deps) => decide(run, deps, decision, feedback));
        return after();
      }
      case 'station': {
        must(who, 'run', run.line);
        const verdict = typeof body.verdict === 'string' ? body.verdict.toUpperCase() : undefined;
        if (verdict && verdict !== 'APPROVE' && verdict !== 'REVISE') throw new HttpError(400, 'verdict must be approve or revise');
        await launch(name, project, who.user, run, (deps) =>
          completeHostStation(run, deps, { outputs: (body.outputs as Record<string, string>) ?? {}, verdict: verdict as 'APPROVE' | 'REVISE' | undefined }),
        );
        return after();
      }
      case 'retry': {
        must(who, 'run', run.line);
        await launch(name, project, who.user, run, (deps) =>
          retry(run, deps, { from: typeof body.from === 'string' && body.from ? body.from : undefined, force: body.force === true }),
        );
        return after();
      }
      case 'priority': {
        must(who, 'approve', run.line);
        if (!isPriority(body.priority)) throw new HttpError(400, 'priority must be "high", "normal" or "low"');
        // A run that is queued or being worked on is held in memory by the engine; change that copy too.
        const held = active.get(`${name}/${run.id}`)?.run;
        for (const r of held ? [held] : [run]) {
          r.priority = body.priority === 'normal' ? undefined : body.priority;
          saveRun(r);
        }
        logEvent(run, { type: 'run.priority', actor: who.user, data: { priority: body.priority } });
        pump(name);
        return after();
      }
      case 'cancel': {
        // People may withdraw their own request.
        if (run.createdBy !== who.user) must(who, 'run', run.line);
        const job = active.get(`${name}/${run.id}`);
        if (job && !job.started) {
          // Still waiting for its turn: let it through so that it stops at once instead of when a place frees up.
          const q = queueOf(name);
          const w = q.waiting.find((x) => x.key === `${name}/${run.id}`);
          job.abort.abort();
          if (w) {
            q.waiting.splice(q.waiting.indexOf(w), 1);
            w.go();
          }
          await Promise.race([job.done, sleep(8000)]);
        } else if (job) {
          // Stop the agent or command in flight; the engine then records the run as cancelled.
          job.abort.abort();
          await Promise.race([job.done, sleep(8000)]);
        } else {
          await cancel(run, depsOf(name, project, run, who.user));
        }
        return after();
      }
      default:
        throw new HttpError(404, 'No such address.');
    }
  }

  // ------------------------------------------------------------ chat apps over MCP

  function mcpContext(name: string, who: Identity): McpContext {
    const guard = (action: 'view' | 'run', line: Pick<ResolvedLine, 'name' | 'ref' | 'lineage'>) => {
      const no = denied(cfg, who, action, line);
      if (no) throw new UserError(`Not allowed: ${no}.`);
    };
    return {
      actor: who.user,
      remote: true,
      guard,
      guardDecision: (run) => {
        const no = deniedDecision(cfg, who, run);
        if (no) throw new UserError(`Not allowed: ${no}.`);
      },
      launch: (run, work) => launch(name, openProject(run.projectDir), who.user, run, work),
      canWork: (deps) => Object.keys(deps.specs).some((id) => isAllowed(deps.cfg, id) && deps.installed(id)),
      deps: (project, run) => depsOf(name, project, run, who.user),
      request: async (text, ticket) => (await takeRequest(who, text, name, { ticketRef: ticket })).run,
    };
  }

  // ------------------------------------------------------------ approvals from Slack

  /** Who a Slack user is on this server. With `requests_from: anyone`, an unlisted member of the workspace is a requester. */
  function slackPerson(slackUser: string): Identity | undefined {
    const person = cfg.slack?.users?.[slackUser];
    if (person) return known(cfg, person, 'slack');
    if (slackUser && cfg.slack?.requests_from === 'anyone') return { user: `slack:${slackUser}`, role: 'requester', groups: [], via: 'slack' };
    return undefined;
  }

  function slackSecret(): string {
    const s = cfg.slack;
    const signingSecret = s?.signing_secret_env ? env[s.signing_secret_env] : undefined;
    if (!s || !signingSecret) throw new HttpError(404, 'Slack is not set up on this server.');
    return signingSecret;
  }

  /**
   * A slash command (for example `/asm the export gives an empty file`) puts a request in
   * the inbox in the sender's name. With several projects, `/asm shop: ...` says which.
   */
  async function slackCommand(raw: string, headers: http.IncomingHttpHeaders): Promise<unknown> {
    if (!verifySlack(slackSecret(), String(headers['x-slack-request-timestamp'] ?? ''), raw, String(headers['x-slack-signature'] ?? ''))) {
      throw new HttpError(401, 'This request is not signed by Slack.');
    }
    const form = new URLSearchParams(raw);
    const say = (text: string) => ({ response_type: 'ephemeral', text });
    const slackUser = form.get('user_id') ?? '';
    const who = slackPerson(slackUser);
    if (!who) return say(`Your Slack account (${slackUser}) is not linked to anyone on the assembly-line server. Ask an admin to add it under slack.users, or to set slack.requests_from to "anyone".`);
    let text = (form.get('text') ?? '').trim();
    const named = /^([a-z0-9][a-z0-9_-]*):\s+/.exec(text);
    const into = named && cfg.projects.some((p) => p.name === named[1]) ? named[1] : undefined;
    if (into) text = text.slice(named![0].length).trim();
    const command = form.get('command') || '/asm';
    if (!text || text === 'help') {
      return say(`Say what you need, for example: \`${command} the export button downloads an empty file\`. It is sorted to the right line, and you are told here when it needs you and when it is done.${cfg.projects.length > 1 ? ` Projects: ${cfg.projects.map((p) => p.name).join(', ')} (start with \`<project>:\` to pick one).` : ''}`);
    }
    try {
      const got = await takeRequest(who, text, into);
      return say(`Got it. It is being sorted now${got.url ? `: <${got.url}|${got.run.id}>` : ` as run ${got.run.id}`}. You will be told in the team's channel when it needs you and when it is done.`);
    } catch (e) {
      if (e instanceof HttpError || e instanceof UserError) return say(`That did not work: ${e.message}`);
      throw e;
    }
  }

  /**
   * GitHub tells this address about issues. A new issue (or one given the configured
   * label) becomes a request in the inbox, with the issue attached, so progress is
   * reported back on the issue.
   */
  async function githubWebhook(raw: string, headers: http.IncomingHttpHeaders): Promise<unknown> {
    const g = cfg.github;
    const hookSecret = g?.webhook_secret_env ? env[g.webhook_secret_env] : undefined;
    if (!g || !hookSecret) throw new HttpError(404, 'GitHub issues are not set up on this server.');
    if (!verifyGithub(hookSecret, raw, String(headers['x-hub-signature-256'] ?? ''))) throw new HttpError(401, "This delivery is not signed with the webhook's secret.");
    const event = String(headers['x-github-event'] ?? '');
    if (event === 'ping') return { ok: true };
    if (event !== 'issues') return { ignored: `"${event}" events are not used; send "issues" only` };
    const body = JSON.parse(raw) as {
      action?: string;
      label?: { name?: string };
      issue?: { number?: number; title?: string; body?: string | null; html_url?: string; user?: { login?: string }; labels?: { name?: string }[]; pull_request?: unknown };
      repository?: { full_name?: string };
    };
    const issue = body.issue;
    const repo = body.repository?.full_name;
    if (!issue?.number || !repo || issue.pull_request) return { ignored: 'not an issue' };
    const wanted = g.label
      ? (body.action === 'labeled' && body.label?.name === g.label) || (body.action === 'opened' && (issue.labels ?? []).some((l) => l.name === g.label))
      : body.action === 'opened';
    if (!wanted) return { ignored: g.label ? `only issues given the label "${g.label}" are taken` : 'only new issues are taken' };
    const into = g.repos?.[repo] ?? g.project;
    const box = inboxOf(into);
    const ref = `${repo}#${issue.number}`;
    // GitHub sends a delivery again when it gets no answer in time; one issue is one request.
    const before = listRunIds(box.project.dir).map((id) => loadRun(box.project.dir, id)).find((r) => r.origin === 'inbox' && r.ticket?.kind === 'github' && r.ticket.ref === ref);
    if (before) return { id: before.id, already: true };
    const ticket: Ticket = { kind: 'github', ref, title: issue.title ?? ref, url: issue.html_url };
    const who: Identity = { user: `github:${issue.user?.login ?? 'someone'}`, role: 'requester', groups: [], via: 'token' };
    const got = await takeRequest(who, ticketRequest(ticket, issue.body ?? '', ''), box.name, { ticket });
    return { id: got.run.id, url: got.url };
  }

  async function slackActions(raw: string, headers: http.IncomingHttpHeaders): Promise<unknown> {
    const signingSecret = slackSecret();
    if (!verifySlack(signingSecret, String(headers['x-slack-request-timestamp'] ?? ''), raw, String(headers['x-slack-signature'] ?? ''))) {
      throw new HttpError(401, 'This request is not signed by Slack.');
    }
    const payload = JSON.parse(new URLSearchParams(raw).get('payload') ?? '{}') as {
      type?: string;
      user?: { id?: string };
      trigger_id?: string;
      response_url?: string;
      actions?: { action_id?: string; value?: string }[];
      view?: { callback_id?: string; private_metadata?: string; state?: { values?: Record<string, Record<string, { value?: string }>> } };
    };
    const slackUser = payload.user?.id ?? '';
    const who = slackPerson(slackUser);
    const answer = async (text: string) => {
      if (!payload.response_url) return;
      await fetch(payload.response_url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ response_type: 'ephemeral', replace_original: false, text }), signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
    };
    const target = (value: string | undefined) => {
      const { p, r } = JSON.parse(value ?? '{}') as { p?: string; r?: string };
      const project = projectOf(String(p));
      return { name: String(p), project, run: loadRun(project.dir, String(r)) };
    };
    const refusal = (run: RunState): string | undefined => {
      if (!who) return `Your Slack account (${slackUser}) is not linked to anyone on the assembly-line server. Ask an admin to add it under slack.users.`;
      if (run.status !== 'awaiting-approval') return `This run is no longer waiting for a decision (it is ${run.status}).`;
      const no = (run.createdBy === who.user ? undefined : denied(cfg, who, 'view', run.line)) ?? deniedDecision(cfg, who, run);
      return no ? `Not allowed: ${no}.` : undefined;
    };

    if (payload.type === 'block_actions') {
      const action = payload.actions?.[0];
      const { name, project, run } = target(action?.value);
      const no = refusal(run);
      if (no) return void (await answer(no));
      if (action?.action_id === 'asm_approve') {
        await launch(name, project, who!.user, run, (deps) => decide(run, deps, 'approve'));
        await answer(`Approved by ${who!.user}. The run carries on.`);
      } else if (action?.action_id === 'asm_reject') {
        // The same button answers a question the run asked and sends work back; the wording follows.
        const asked = run.stations[currentStation(run)?.id ?? '']?.asked ?? [];
        const word = asked.length ? 'Answer' : 'Send back';
        await slackApi(project.loaded.config, 'views.open', {
          trigger_id: payload.trigger_id,
          view: {
            type: 'modal',
            callback_id: 'asm_reject',
            private_metadata: action.value,
            title: { type: 'plain_text', text: word },
            submit: { type: 'plain_text', text: word },
            blocks: [{ type: 'input', block_id: 'fb', label: { type: 'plain_text', text: (asked.length ? asked.join(' ') : 'What should change?').slice(0, 1990) }, element: { type: 'plain_text_input', action_id: 'text', multiline: true } }],
          },
        }, env);
      }
      return undefined;
    }
    if (payload.type === 'view_submission' && payload.view?.callback_id === 'asm_reject') {
      const { name, project, run } = target(payload.view.private_metadata);
      const feedback = payload.view.state?.values?.fb?.text?.value?.trim();
      const no = refusal(run) ?? (feedback ? undefined : 'Say what should change.');
      if (no) return { response_action: 'errors', errors: { fb: no } };
      await launch(name, project, who!.user, run, (deps) => decide(run, deps, 'reject', feedback));
      return undefined;
    }
    return undefined;
  }

  // ------------------------------------------------------------ triggers

  /**
   * Start a run because something else happened: an alert fired, a nightly job ran, a
   * form was submitted. Each trigger starts one fixed line, and is called with its own
   * secret, so whatever calls it can do that and nothing else.
   */
  async function trigger(name: string, raw: string, headers: http.IncomingHttpHeaders): Promise<unknown> {
    const t = (cfg.triggers ?? []).find((x) => x.name === name);
    const expected = t ? env[t.secret_env] : undefined;
    const given = /^Bearer\s+(.+)$/i.exec(String(headers.authorization ?? ''))?.[1]?.trim() ?? '';
    const a = crypto.createHash('sha256').update(given).digest();
    const b = crypto.createHash('sha256').update(expected ?? '').digest();
    // The same answer for a wrong name and a wrong secret, so names cannot be guessed.
    if (!t || !expected || !crypto.timingSafeEqual(a, b)) throw new HttpError(401, 'Unknown trigger, or wrong secret.');
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = raw.trim().startsWith('{') ? JSON.parse(raw) : undefined;
      if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
    } catch {
      // not JSON: the whole body is the request
    }
    const said = typeof body.request === 'string' ? body.request : typeof body.text === 'string' ? body.text : Object.keys(body).length ? JSON.stringify(body, null, 2) : raw.trim();
    const project = projectOf(t.project);
    const line = resolveLine(t.line, project.ctx);
    const actor = `trigger:${t.name}`;
    let request = [t.request?.trim(), said].filter(Boolean).join('\n\n');
    let ticket;
    // A ticket system's automation can name the ticket; progress is then reported on it.
    if (typeof body.ticket === 'string' && body.ticket.trim()) {
      const got = await fetchTicket(project.loaded.config, body.ticket.trim(), { env });
      ticket = got.ticket;
      request = ticketRequest(got.ticket, got.body, typeof body.request === 'string' ? [t.request?.trim(), body.request].filter(Boolean).join('\n\n') : (t.request?.trim() ?? ''));
    }
    if (body.priority !== undefined && !isPriority(body.priority)) throw new HttpError(400, 'priority must be "high", "normal" or "low"');
    const run = startRun({
      ...runSetup(project, line),
      request,
      ticket,
      priority: body.priority as Priority | undefined,
      params: { ...(t.params ?? {}) },
      auto: project.loaded.config.autonomy === 'auto',
      actor,
    });
    await launch(t.project, project, actor, run, (deps) => advance(run, deps));
    return { id: run.id, line: line.name, url: publicUrl ? `${publicUrl}/#/${t.project}/runs/${run.id}` : undefined };
  }

  // ------------------------------------------------------------ plumbing

  function readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(new HttpError(413, 'The request is larger than 2 MB.'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  function send(res: http.ServerResponse, status: number, body: unknown, type = 'application/json; charset=utf-8'): void {
    const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, {
      'content-type': type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    });
    res.end(data);
  }

  /** Who is asking, after the checks that keep other websites from acting as them. */
  function signIn(req: http.IncomingMessage, changing: boolean): Identity {
    const remote = req.socket.remoteAddress ?? '';
    const host = (req.headers.host ?? '').toLowerCase();
    const hostname = host.replace(/:\d+$/, '');
    const publicHost = publicUrl ? new URL(publicUrl).host.toLowerCase() : undefined;
    const who = identify(cfg, req.headers, remote, opts.localUser);
    if (!who) throw new HttpError(401, cfg.auth.mode === 'tokens' ? 'Sign in with an API token (Authorization: Bearer ...). An admin creates one with "asm server token <you>".' : 'You are not signed in, or your account is not allowed on this server.');
    seen.set(who.user, who);
    if (who.via === 'local') {
      // No sign-in at all: only this machine may connect, and only under this machine's own name.
      if (!LOOPBACK.has(remote)) throw new HttpError(403, 'Sign-in is off on this server, so it only answers on this machine.');
      if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname) && host !== publicHost) throw new HttpError(403, 'Unexpected Host header.');
    }
    if (who.via !== 'token' && changing) {
      // A browser sends the sign-on automatically, so make sure the page asking is ours.
      const origin = req.headers.origin;
      if (origin && new URL(origin).host.toLowerCase() !== host && new URL(origin).host.toLowerCase() !== publicHost) throw new HttpError(403, 'This request came from another website.');
      if (!req.headers['x-asm-client']) throw new HttpError(403, 'Missing the X-Asm-Client header.');
    }
    return who;
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);
    try {
      if (url.pathname === '/healthz') return send(res, 200, { ok: true });
      if (url.pathname === '/api/hello') return send(res, 200, { name: 'assembly-line', auth: cfg.auth.mode });

      if (url.pathname === '/connect/slack/actions' && method === 'POST') {
        const out = await slackActions(await readBody(req), req.headers);
        return out === undefined ? send(res, 200, '', 'text/plain') : send(res, 200, out);
      }

      if (url.pathname === '/connect/slack/command' && method === 'POST') {
        return send(res, 200, await slackCommand(await readBody(req), req.headers));
      }

      if (url.pathname === '/connect/github/webhook' && method === 'POST') {
        return send(res, 200, await githubWebhook(await readBody(req), req.headers));
      }

      if (parts[0] === 'trigger' && parts[1] && parts.length === 2) {
        if (method !== 'POST') return send(res, 405, { error: 'Triggers answer POST requests only.' });
        return send(res, 200, await trigger(decodeURIComponent(parts[1]), await readBody(req), req.headers));
      }

      if (url.pathname === '/mcp') {
        if (method !== 'POST') return send(res, 405, { error: 'This MCP endpoint answers POST requests only.' });
        const who = signIn(req, true);
        const name = url.searchParams.get('project') ?? (cfg.projects.length === 1 ? cfg.projects[0]!.name : '');
        const project = projectOf(name || 'missing: add ?project=<name> to the address');
        const msg = JSON.parse(await readBody(req)) as McpRequest | McpRequest[];
        if (Array.isArray(msg)) throw new HttpError(400, 'Send one message per request.');
        if (msg.method === 'tools/call') must(who, 'view');
        const out = await handleMcp(msg, project.dir, mcpContext(name, who));
        return out === undefined ? send(res, 202, '', 'text/plain') : send(res, 200, out);
      }

      if (parts[0] === 'api') {
        const changing = method !== 'GET';
        const who = signIn(req, changing);
        let body: Record<string, unknown> = {};
        if (changing) {
          const raw = await readBody(req);
          try {
            body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          } catch {
            throw new HttpError(400, 'The request body is not valid JSON.');
          }
        }
        return send(res, 200, await api(who, method, parts.slice(1), url.searchParams, body));
      }

      if (method !== 'GET') return send(res, 405, { error: 'Use GET.' });
      const file = parts.length === 0 ? 'index.html' : parts.join('/');
      const full = path.resolve(webDir, file);
      if (!full.startsWith(webDir + path.sep) || !exists(full) || !fs.statSync(full).isFile()) return send(res, 404, { error: 'No such page.' });
      return send(res, 200, fs.readFileSync(full), TYPES[path.extname(full)] ?? 'application/octet-stream');
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      if (e instanceof UserError) return send(res, 400, { error: e.message });
      if (e instanceof SyntaxError) return send(res, 400, { error: 'The request could not be read.' });
      log(`${method} ${url.pathname}: ${(e as Error).stack ?? e}`);
      return send(res, 500, { error: 'The server hit an unexpected error. It has been logged.' });
    }
  }

  return {
    handle,
    idle: async () => {
      while (active.size) await Promise.all([...active.values()].map((j) => j.done));
    },
  };
}

export interface Listening {
  server: http.Server;
  app: App;
  url: string;
}

/** Start listening. `port` 0 picks a free one. */
export async function listen(cfg: ServerConfig, at: { port: number; host: string }, opts: ServerOptions = {}): Promise<Listening> {
  if (cfg.auth.mode === 'none' && !['127.0.0.1', 'localhost', '::1'].includes(at.host)) {
    throw new UserError(`Sign-in is off (auth.mode: none), so the server may only listen on this machine, not on ${at.host}. Turn on tokens or single sign-on first.`);
  }
  const app = createApp(cfg, opts);
  const server = http.createServer((req, res) => void app.handle(req, res));
  return new Promise((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => reject(e.code === 'EADDRINUSE' ? new UserError(`Port ${at.port} is already in use. Pick another with --port.`) : e));
    server.listen(at.port, at.host, () => {
      const a = server.address();
      const port = typeof a === 'object' && a ? a.port : at.port;
      resolve({ server, app, url: `http://${at.host.includes(':') ? `[${at.host}]` : at.host}:${port}` });
    });
  });
}
