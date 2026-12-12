import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { depsFor, describeLine, describeLog, describeRun, listRunnable, openProject, runSetup, type Project } from '../app.js';
import { runSummary } from '../app.js';
import { fetchTicket, slackApi, ticketRequest, verifySlack } from '../connect.js';
import { advance, cancel, completeHostStation, currentStation, decide, retry, startRun, type EngineDeps } from '../engine.js';
import { invokeHarness, isAllowed, type Invoker } from '../harness.js';
import { collectLessons, describeLessons } from '../lessons.js';
import { resolveLine } from '../line.js';
import { handleMcp, type McpContext, type McpRequest } from '../mcp.js';
import { collectStats, describeStats } from '../stats.js';
import { artifactsDir, listRunIds, loadRun, packetPath, readEvents } from '../store.js';
import type { ResolvedLine, RunState } from '../types.js';
import { UserError, exists } from '../util.js';
import { type Action, type Identity, type ServerConfig, denied, deniedDecision, identify, known } from './auth.js';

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
}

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
  const tails = new Map<string, Promise<void>>();
  const slots = new Map<string, { busy: number; waiting: (() => void)[] }>();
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
      connect: { project: name, env, runUrl: publicUrl ? (r) => `${publicUrl}/#/${name}/runs/${r.id}` : undefined },
      // A run started by a handoff station is worked on like any other the server was given.
      onSpawn: (child) => {
        launch(name, project, actor, child, (deps) => advance(child, deps)).catch((e: unknown) => problems.set(`${name}/${child.id}`, (e as Error).message));
      },
      // Whoever's action leads to the new run must be allowed to start it themselves.
      mayStart: (line) => {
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

  /** Wait for one of a project's places for runs that have their own checkout. Resolves to a function that gives it back. */
  function takeSlot(name: string, limit: number): Promise<() => void> {
    const s = slots.get(name) ?? { busy: 0, waiting: [] };
    slots.set(name, s);
    const release = () => {
      const next = s.waiting.shift();
      if (next) next();
      else s.busy -= 1;
    };
    if (s.busy < limit) {
      s.busy += 1;
      return Promise.resolve(release);
    }
    return new Promise((resolve) => s.waiting.push(() => resolve(release)));
  }

  /**
   * Do engine work in the background. Runs that share the project's checkout are worked on
   * one at a time; runs with a checkout of their own are worked on together, up to
   * `limits.concurrent_runs`. The caller hears back quickly: a mistake in the request
   * surfaces at once, long work carries on after the reply.
   */
  async function launch(name: string, project: Project, actor: string, run: RunState, work: (deps: EngineDeps) => Promise<unknown>): Promise<void> {
    const key = `${name}/${run.id}`;
    if (active.has(key)) throw new HttpError(409, 'This run already has work queued or in progress. Try again once it settles.');
    const abort = new AbortController();
    const job: Job = { abort, started: false, done: Promise.resolve() };
    let failure: unknown;
    const own = !!run.checkout;
    const limit = Math.max(1, project.loaded.config.limits.concurrent_runs ?? 3);
    let release: (() => void) | undefined;
    const before: Promise<unknown> = own ? takeSlot(name, limit).then((r) => void (release = r)) : (tails.get(name) ?? Promise.resolve());
    job.done = before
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
        release?.();
        active.delete(key);
      });
    active.set(key, job);
    if (!own) tails.set(name, job.done);
    await Promise.race([job.done, sleep(150)]);
    if (failure) {
      problems.delete(key);
      throw failure instanceof UserError || failure instanceof HttpError ? failure : new HttpError(500, 'The server hit an unexpected error. It has been logged.');
    }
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
    must(who, 'view', run.line);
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
      artifacts,
      text: describeRun(run).replace(/"asm (approve|reject|retry|station)/g, '"asm remote $1'),
    };
  }

  // ------------------------------------------------------------ the JSON API

  async function api(who: Identity, method: string, parts: string[], query: URLSearchParams, body: Record<string, unknown>): Promise<unknown> {
    if (parts[0] === 'me' && method === 'GET') {
      return { user: who.user, role: who.role, groups: who.groups, via: who.via, projects: cfg.projects.map((p) => p.name), separate_approver: cfg.separate_approver };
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

    if (kind !== 'runs') throw new HttpError(404, 'No such address.');

    if (!id && method === 'GET') {
      const runs = listRunIds(project.dir)
        .map((rid) => loadRun(project.dir, rid))
        .filter((run) => !denied(cfg, who, 'view', run.line))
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
      const run = startRun({
        ...runSetup(project, line),
        request,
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
      case 'cancel': {
        must(who, 'run', run.line);
        const job = active.get(`${name}/${run.id}`);
        if (job) {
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
    };
  }

  // ------------------------------------------------------------ approvals from Slack

  async function slackActions(raw: string, headers: http.IncomingHttpHeaders): Promise<unknown> {
    const s = cfg.slack;
    const signingSecret = s?.signing_secret_env ? env[s.signing_secret_env] : undefined;
    if (!s || !signingSecret) throw new HttpError(404, 'Slack approvals are not set up on this server.');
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
    const person = s.users?.[slackUser];
    const who = person ? known(cfg, person, 'slack') : undefined;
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
      const no = denied(cfg, who, 'view', run.line) ?? deniedDecision(cfg, who, run);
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
        await slackApi(project.loaded.config, 'views.open', {
          trigger_id: payload.trigger_id,
          view: {
            type: 'modal',
            callback_id: 'asm_reject',
            private_metadata: action.value,
            title: { type: 'plain_text', text: 'Send back' },
            submit: { type: 'plain_text', text: 'Send back' },
            blocks: [{ type: 'input', block_id: 'fb', label: { type: 'plain_text', text: 'What should change?' }, element: { type: 'plain_text_input', action_id: 'text', multiline: true } }],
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
    const run = startRun({
      ...runSetup(project, line),
      request: [t.request?.trim(), said].filter(Boolean).join('\n\n'),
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
