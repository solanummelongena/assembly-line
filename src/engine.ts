import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Config, HarnessSpec, HookEvent, HandoffRoute, ResolvedLine, RunCheckout, RunSkill, RunState, Station, StationState, Step, Target, Ticket, Usage } from './types.js';
import { closeCheckout, reopenCheckout, mainProjectOf } from './checkout.js';
import { type Invoker } from './harness.js';
import { instantiate, shellLogName } from './line.js';
import { OWN_GROUP, stop, track } from './proc.js';
import { type PacketExtras, buildPacket, capturesReply, parseAsks, parseRoute, parseSteps, parseVerdict, previousDir } from './packet.js';
import { type RouteContext, resolveTargets } from './routing.js';
import { artifactPath, artifactsDir, agentPath, collectArtifacts, logEvent, newRunId, packetPath, saveRun, spentSince, stageArtifacts, workDir } from './store.js';
import { UserError, asmBinDir, exists, globMatch, money, nowIso, writeFile } from './util.js';

export interface ShellOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
}
export type ShellRunner = (command: string, opts: ShellOptions) => Promise<{ code: number | null; output: string }>;

export interface EngineDeps {
  cfg: Config;
  specs: Record<string, HarnessSpec>;
  invoke: Invoker;
  installed: (harness: string) => boolean;
  /** Who is acting, for the audit trail. */
  actor: string;
  /** Progress lines for a person watching. */
  say?: (msg: string) => void;
  /** Runs shell stations and hooks. Replaced in fixture tests. */
  shell?: ShellRunner;
  /** Waits between rate-limit retries. Replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Fires when someone cancels the run while it is being worked on. In-flight agents and commands are stopped. */
  signal?: AbortSignal;
  /** Tells chat and ticket systems that a run waits at a gate or has ended. The engine itself never uses the network. */
  notify?: (event: 'gate' | 'finish', run: RunState, st?: Station) => Promise<void>;
  /**
   * Starts a new run on another line for a handoff station, and sees that it gets worked
   * on. Throws a UserError when the route cannot be followed (unknown line, missing parameter).
   */
  handoff?: (parent: RunState, st: Station, route: HandoffRoute) => RunState | Promise<RunState>;
}

export interface StartOptions {
  line: ResolvedLine;
  request: string;
  params?: Record<string, string>;
  projectDir: string;
  host?: boolean;
  hostHarness?: string;
  auto?: boolean;
  harness?: string;
  actor: string;
  ticket?: Ticket;
  /** The skills the line's stations name, already read (see runSkills). */
  skills?: Record<string, RunSkill>;
  /** Makes the run's own checkout once its id is known. Leave out to work in the project folder. */
  checkout?: (runId: string) => RunCheckout | undefined;
  /** The run whose handoff station is starting this one. */
  parent?: { run: string; station: string };
}

/** Create a run. The line is copied into it, so later template changes do not affect it. */
export function startRun(opts: StartOptions): RunState {
  if (!opts.request.trim()) throw new UserError('A run needs a request: say what you want done.');
  const instance = instantiate(opts.line, opts.params ?? {});
  const now = nowIso();
  const stations: Record<string, StationState> = {};
  for (const st of instance.stations) stations[st.id] = { status: 'pending', attempts: 0, failures: 0 };
  const id = newRunId(opts.request);
  const checkout = opts.checkout?.(id);
  const run: RunState = {
    id,
    line: { ...opts.line, stations: instance.stations },
    request: opts.request,
    params: instance.params,
    projectDir: mainProjectOf(opts.projectDir),
    status: 'running',
    cursor: 0,
    phase: 'work',
    stations,
    feedback: {},
    options: { host: !!opts.host, hostHarness: opts.hostHarness, auto: !!opts.auto, harness: opts.harness },
    createdAt: now,
    updatedAt: now,
    createdBy: opts.actor,
    ...(opts.ticket ? { ticket: opts.ticket } : {}),
    ...(opts.skills ? { skills: opts.skills } : {}),
    ...(checkout ? { checkout } : {}),
    ...(opts.parent ? { parent: opts.parent } : {}),
  };
  saveRun(run);
  logEvent(run, {
    type: 'run.started',
    actor: opts.actor,
    data: { line: run.line.ref, lineage: run.line.lineage, request: run.request, params: run.params, ...(opts.ticket ? { ticket: `${opts.ticket.kind}:${opts.ticket.ref}` } : {}),
      ...(checkout ? { checkout: { branch: checkout.branch, base: checkout.base, dir: checkout.dir } } : {}),
      ...(opts.parent ? { parent: opts.parent } : {}),
      ...(opts.skills ? { skills: Object.fromEntries(Object.entries(opts.skills).map(([k, s]) => [k, `${s.ref}${s.version ? `@${s.version}` : ''} (${s.hash})`])) } : {}),
    },
  });
  return run;
}

export function currentStation(run: RunState): Station | undefined {
  return run.line.stations[run.cursor];
}

function stateOf(run: RunState, st: Station): StationState {
  return (run.stations[st.id] ??= { status: 'pending', attempts: 0, failures: 0 });
}

function failRun(run: RunState, deps: EngineDeps, reason: string, st?: Station): void {
  run.status = 'failed';
  run.failure = reason;
  if (st) {
    const ss = stateOf(run, st);
    ss.status = 'failed';
    ss.endedAt = nowIso();
    ss.note = reason;
  }
  logEvent(run, { type: 'run.failed', station: st?.id, data: { reason } });
  deps.say?.(`Run failed: ${reason}`);
}

function next(run: RunState): void {
  run.cursor += 1;
  run.phase = 'work';
}

const HOOK_TIMEOUT_MS = 60000;

/** Thrown from deep inside a station when the run is cancelled mid-flight; `advance` turns it into a cancelled run. */
class Cancelled extends Error {}

function stopIfCancelled(deps: EngineDeps): void {
  if (deps.signal?.aborted) throw new Cancelled();
}

const defaultShell: ShellRunner = (command, opts) =>
  new Promise((resolve) => {
    const child = spawn(command, {
      shell: true,
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...opts.env },
      ...OWN_GROUP,
    });
    track(child);
    let output = '';
    const timer = setTimeout(() => {
      const secs = Math.round(opts.timeoutMs / 1000);
      output += `\n[stopped after ${secs >= 120 ? `${Math.round(secs / 60)} minutes` : `${secs} seconds`}]\n`;
      stop(child);
    }, opts.timeoutMs);
    const onAbort = () => {
      output += '\n[stopped because the run was cancelled]\n';
      stop(child);
    };
    if (opts.signal?.aborted) onAbort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d: Buffer) => (output += d.toString()));
    child.stderr.on('data', (d: Buffer) => (output += d.toString()));
    child.on('error', (e) => (output += `\n[could not start: ${e.message}]\n`));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });

/** Where commands for a run are started: its own checkout while that exists, else the project folder. */
function cwdOf(run: RunState): string {
  const dir = workDir(run);
  return exists(dir) ? dir : run.projectDir;
}

function shellEnv(run: RunState, st?: Station): Record<string, string> {
  const bin = asmBinDir();
  return {
    ...(bin ? { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` } : {}),
    ASM_RUN_ID: run.id,
    ASM_ARTIFACTS: artifactsDir(run),
    ASM_LINE: run.line.name,
    ASM_PROJECT: run.projectDir,
    ASM_WORKDIR: cwdOf(run),
    ASM_STATUS: run.status,
    ...(st ? { ASM_STATION: st.id } : {}),
  };
}

/**
 * Run the configured shell commands for an event. Returns the first failure, if any.
 * Only a failing `before_station` hook stops a run; the caller decides.
 */
async function runHooks(run: RunState, deps: EngineDeps, event: HookEvent, st?: Station): Promise<string | undefined> {
  const commands = deps.cfg.hooks?.[event] ?? [];
  let failure: string | undefined;
  for (const command of commands) {
    const { code, output } = await (deps.shell ?? defaultShell)(command, {
      cwd: cwdOf(run),
      env: { ...shellEnv(run, st), ASM_EVENT: event },
      timeoutMs: HOOK_TIMEOUT_MS,
    });
    logEvent(run, { type: 'hook.ran', station: st?.id, data: { event, command, code } });
    if (code !== 0) {
      const tail = output.trim().split('\n').slice(-3).join(' ');
      const msg = `${event} hook \`${command}\` failed with exit code ${code}${tail ? `: ${tail}` : ''}`;
      deps.say?.(`    hook: ${msg}`);
      failure ??= msg;
      if (event === 'before_station') break;
    }
  }
  return failure;
}

/** Tell the outside world. A chat or ticket system being down must never stop a run. */
async function tell(run: RunState, deps: EngineDeps, event: 'gate' | 'finish', st?: Station): Promise<void> {
  if (!deps.notify) return;
  try {
    await deps.notify(event, run, st);
  } catch (e) {
    logEvent(run, { type: 'notify.failed', station: st?.id, data: { event, error: (e as Error).message } });
    deps.say?.(`    could not send the ${event} notification: ${(e as Error).message}`);
  }
}

/** The station's own job is done; move to its gate, or on to the next station. */
async function finishWork(run: RunState, st: Station, deps: EngineDeps): Promise<void> {
  const ss = stateOf(run, st);
  ss.status = 'done';
  ss.endedAt = nowIso();
  ss.stepsDone = undefined;
  delete run.feedback[st.id];
  logEvent(run, { type: 'station.done', station: st.id });
  deps.say?.(`  done: ${st.id}`);
  ss.asked = undefined;
  if (st.gate === 'when-asked') {
    const asked = (st.outputs ?? []).flatMap((name) => (exists(artifactPath(run, name)) ? parseAsks(fs.readFileSync(artifactPath(run, name), 'utf8')) : []));
    if (asked.length) {
      ss.asked = asked;
      logEvent(run, { type: 'station.asked', station: st.id, data: { questions: asked } });
    }
  }
  if (st.gate && (st.gate !== 'when-asked' || ss.asked)) run.phase = 'gate';
  else next(run);
  await runHooks(run, deps, 'after_station', st);
}

/**
 * The station judged the work not good enough (a failed check, a REVISE verdict, or a
 * person's rejection). Send it back to `gotoId` with the reason, unless it has been
 * sent back too many times already.
 */
function sendBack(run: RunState, st: Station, deps: EngineDeps, text: string, gotoId: string | undefined, from: string): void {
  const ss = stateOf(run, st);
  ss.failures += 1;
  const max = st.on_fail?.max_attempts ?? deps.cfg.limits.max_attempts;
  const blamed = gotoId ? run.stations[gotoId]?.target : undefined;
  logEvent(run, {
    type: 'station.rejected', station: st.id, actor: from,
    data: { failures: ss.failures, goto: gotoId, builder: blamed ? { harness: blamed.harness, model: blamed.model } : undefined, text: text.length > 4000 ? `${text.slice(0, 4000)}...` : text },
  });
  if (!gotoId) {
    failRun(run, deps, `"${st.id}" did not pass and the line names no station to send the work back to`, st);
    return;
  }
  if (ss.failures >= max) {
    failRun(run, deps, `"${st.id}" did not pass after ${ss.failures} attempt(s)`, st);
    return;
  }
  const idx = run.line.stations.findIndex((s) => s.id === gotoId);
  if (idx < 0 || idx > run.cursor) {
    failRun(run, deps, `"${st.id}" points back to "${gotoId}", which is not an earlier station`, st);
    return;
  }
  for (let i = idx; i <= run.cursor; i++) {
    const s = stateOf(run, run.line.stations[i]!);
    s.status = 'pending';
    s.endedAt = undefined;
    s.stepsDone = undefined;
  }
  (run.feedback[gotoId] ??= []).push({ from, text });
  run.cursor = idx;
  run.phase = 'work';
  deps.say?.(`  sent back: ${st.id} -> ${gotoId} (${ss.failures}/${max})`);
}

/** Whoever last changed the project, or failing that the last agent to work: the one a reviewer must be independent of. */
function builderOf(run: RunState): Target | undefined {
  let lastAgent: Target | undefined;
  for (let i = run.cursor - 1; i >= 0; i--) {
    const st = run.line.stations[i]!;
    const target = run.stations[st.id]?.target;
    if (st.kind !== 'agent' || !target) continue;
    if (st.workspace === 'write') return target;
    lastAgent ??= target;
  }
  return lastAgent;
}

/**
 * A stand-in harness for demos and tests. `ASM_MOCK_VERDICTS="review=REVISE,APPROVE"`
 * scripts a station's verdicts by attempt; `review#2=REVISE` scripts one reviewer of several.
 */
function mockReply(st: Station, attempt: number, extras: PacketExtras): string {
  if (extras.step) return `Mock work on step ${extras.step.index} of ${extras.step.total}: ${extras.step.step.title}\n`;
  let verdict = 'APPROVE';
  const mine = extras.reviewer ? `${st.id}#${extras.reviewer.index}` : undefined;
  let exact = false;
  for (const part of (process.env.ASM_MOCK_VERDICTS ?? '').split(';')) {
    const [id, seq] = part.split('=');
    if (!seq || exact) continue;
    if (id === st.id || id === mine) verdict = seq.split(',')[attempt - 1] ?? 'APPROVE';
    if (id === mine) exact = true;
  }
  const body = `Mock output from station "${st.id}" (attempt ${attempt}).`;
  return st.verdict ? `${body}\n\nVERDICT: ${verdict}\n` : `${body}\n`;
}

/** Move a station's earlier outputs aside so a rerun starts clean but can still read them. */
function archiveOutputs(run: RunState, st: Station, attempt: number): void {
  for (const name of st.outputs ?? []) {
    const file = artifactPath(run, name);
    if (!exists(file)) continue;
    const dest = path.join(previousDir(run, st.id, attempt), name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(file, dest);
  }
}

function missingOutputs(run: RunState, st: Station): string[] {
  return (st.outputs ?? []).filter((name) => !exists(artifactPath(run, name)));
}

function readVerdictSource(run: RunState, st: Station, reply: string): string {
  const first = st.outputs?.[0];
  const fromFile = first && exists(artifactPath(run, first)) ? fs.readFileSync(artifactPath(run, first), 'utf8') : '';
  return `${fromFile}\n${reply}`;
}

/** Apply a verdict station's result: approve moves on, revise sends the work back. */
async function settle(run: RunState, st: Station, deps: EngineDeps, verdict: 'APPROVE' | 'REVISE' | undefined, text: string): Promise<void> {
  if (!st.verdict || verdict === 'APPROVE') {
    await finishWork(run, st, deps);
    return;
  }
  sendBack(run, st, deps, text.trim() || 'The reviewer asked for changes but gave no details.', st.on_fail?.goto, st.id);
}

const RATE_LIMIT_RE = /rate.?limit|usage limit|limit reached|quota|too many requests|\b429\b|overloaded|out of credits|insufficient credit/i;

function label(t: Target): string {
  return `${t.harness}${t.model ? ` (${t.model})` : ''}`;
}

interface Dispatch {
  /** Suffix for the packet file, e.g. `step-2`; empty for the station's main packet. */
  tag?: string;
  /** Role used for routing, recorded for the stats report. */
  role: string;
  extras?: PacketExtras;
  feedback?: RunState['feedback'][string];
}

type DispatchResult = { ok: true; target: Target; reply: string; durationMs: number } | { ok: false; detail: string; stop?: boolean };

/** Fill in a cost from token counts and the pricing table when the harness reported tokens only. */
function priced(cfg: Config, model: string | undefined, usage: Usage | undefined): Usage | undefined {
  if (!usage || usage.costUsd !== undefined || !model) return usage;
  if (usage.inputTokens === undefined && usage.outputTokens === undefined) return usage;
  for (const [pattern, price] of Object.entries(cfg.pricing ?? {})) {
    if (!globMatch(pattern, model)) continue;
    const costUsd = ((usage.inputTokens ?? 0) * price.input + (usage.outputTokens ?? 0) * price.output) / 1e6;
    return { ...usage, costUsd, estimated: true };
  }
  return usage;
}

function addUsage(into: Usage | undefined, u: Usage): Usage {
  const plus = (a: number | undefined, b: number | undefined) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
  return {
    costUsd: plus(into?.costUsd, u.costUsd),
    inputTokens: plus(into?.inputTokens, u.inputTokens),
    outputTokens: plus(into?.outputTokens, u.outputTokens),
    estimated: into?.estimated || u.estimated || undefined,
  };
}

/** Why no more agent work may start, if a budget has been reached. */
function budgetProblem(run: RunState, deps: EngineDeps): string | undefined {
  const { run_budget_usd: perRun, daily_budget_usd: perDay } = deps.cfg.limits;
  const spent = run.cost?.costUsd ?? 0;
  if (typeof perRun === 'number' && spent >= perRun) {
    return `this run has cost ${money(spent)}, which reaches its budget of ${money(perRun)} (limits.run_budget_usd)`;
  }
  if (typeof perDay === 'number') {
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const today = spentSince(run.projectDir, midnight);
    if (today >= perDay) return `runs in this project have cost ${money(today)} today, which reaches the daily budget of ${money(perDay)} (limits.daily_budget_usd)`;
  }
  return undefined;
}

/**
 * Hand one piece of work to the first candidate that can finish it. A harness that
 * errors or is rate limited is skipped for the next one; if every candidate was rate
 * limited, wait and go round again as often as limits.rate_limit_retries allows.
 * A harness that ran out of time is not failed over: the next one would likely do the same.
 */
async function dispatch(run: RunState, st: Station, deps: EngineDeps, candidates: Target[], d: Dispatch): Promise<DispatchResult> {
  const ss = stateOf(run, st);
  const workers = candidates.filter((t) => t.harness !== 'host');
  const timeoutMs = (st.timeout_minutes ?? deps.cfg.limits.station_timeout_minutes) * 60000;
  const rounds = 1 + Math.max(0, deps.cfg.limits.rate_limit_retries ?? 0);
  let detail = 'no harness is available';
  if (workers.some((t) => t.harness !== 'mock')) {
    const over = budgetProblem(run, deps);
    if (over) {
      logEvent(run, { type: 'budget.reached', station: st.id, data: { reason: over } });
      return { ok: false, stop: true, detail: `${over}. Raise the budget, then "asm retry"` };
    }
  }
  for (let round = 0; round < rounds; round++) {
    let allLimited = workers.length > 0;
    for (let i = 0; i < workers.length; i++) {
      const target = workers[i]!;
      stageArtifacts(run, st.outputs);
      const packet = buildPacket(run, st, target, ss.attempts, d.feedback ?? [], d.extras);
      writeFile(packetPath(run, d.tag ? `${st.id}.${d.tag}` : st.id), packet);
      const meta = {
        harness: target.harness, model: target.model, family: target.family, role: d.role,
        step: d.extras?.step?.index, reviewer: d.extras?.reviewer?.index, judging: st.verdict ? true : undefined,
      };
      if (target.harness === 'mock') {
        logEvent(run, { type: 'harness.finished', station: st.id, data: { ...meta, ok: true, exitCode: 0, durationMs: 0 } });
        return { ok: true, target, reply: mockReply(st, ss.attempts, d.extras ?? {}), durationMs: 0 };
      }
      const spec = deps.specs[target.harness]!;
      if (target.cloud && (st.outputs?.length ?? 0) > 1) {
        detail = `${spec.label ?? target.harness} can hand back one output, and station "${st.id}" has ${st.outputs!.length}`;
        allLimited = false;
        continue;
      }
      stopIfCancelled(deps);
      const res = await deps.invoke({
        harness: target.harness, spec, prompt: packet, cwd: cwdOf(run),
        workspace: st.workspace ?? 'read', model: target.model, timeoutMs,
        branch: `asm/${run.id}-${st.id.replace(/[^a-z0-9-]/gi, '-')}-${ss.attempts}${d.extras?.step ? `-${d.extras.step.index}` : ''}`,
        signal: deps.signal,
      });
      collectArtifacts(run);
      const usage = priced(deps.cfg, target.model, res.usage);
      const spend = usage
        ? { costUsd: usage.costUsd, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costEstimated: usage.estimated }
        : {};
      if (usage) {
        ss.cost = addUsage(ss.cost, usage);
        run.cost = addUsage(run.cost, usage);
      }
      if (res.ok) {
        logEvent(run, { type: 'harness.finished', station: st.id, data: { ...meta, ...spend, ok: true, exitCode: res.exitCode, durationMs: res.durationMs } });
        if (target.cloud) for (const note of res.stderr.split('\n').filter(Boolean)) deps.say?.(`    ${note}`);
        return { ok: true, target, reply: res.stdout, durationMs: res.durationMs };
      }
      const timedOut = res.timedOut ?? /without finishing/.test(res.error ?? '');
      const limited = !timedOut && RATE_LIMIT_RE.test(`${res.error ?? ''}\n${res.stderr}\n${res.stdout.slice(-2000)}`);
      const reason = timedOut ? 'timeout' : limited ? 'rate-limit' : 'error';
      logEvent(run, {
        type: 'harness.finished', station: st.id,
        data: { ...meta, ...spend, ok: false, exitCode: res.exitCode, durationMs: res.durationMs, error: res.error, reason },
      });
      stopIfCancelled(deps);
      const why = res.error ?? (res.stderr.trim().split('\n').slice(-3).join(' ') || `exit code ${res.exitCode}`);
      detail = `${spec.label ?? target.harness} could not finish station "${st.id}": ${why}`;
      if (timedOut) return { ok: false, detail };
      if (!limited) allLimited = false;
      const nextUp = workers[i + 1];
      if (nextUp) {
        logEvent(run, { type: 'harness.failover', station: st.id, data: { from: label(target), to: label(nextUp), reason } });
        deps.say?.(`    ${label(target)} ${limited ? 'is rate limited' : 'failed'}; trying ${label(nextUp)}`);
      }
    }
    if (!allLimited || round === rounds - 1) break;
    const minutes = deps.cfg.limits.rate_limit_wait_minutes ?? 5;
    logEvent(run, { type: 'harness.waiting', station: st.id, data: { minutes, round: round + 1 } });
    deps.say?.(`    every harness is rate limited; waiting ${minutes} minute(s) before trying again (${round + 1}/${rounds - 1})`);
    await Promise.race([
      (deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref())))(minutes * 60000),
      new Promise<void>((r) => deps.signal?.addEventListener('abort', () => r(), { once: true })),
    ]);
    stopIfCancelled(deps);
  }
  return { ok: false, detail };
}

function stepsDir(run: RunState, st: Station): string {
  return path.join(artifactsDir(run), '.steps', st.id);
}

function reviewsDir(run: RunState, st: Station): string {
  return path.join(artifactsDir(run), '.reviews', st.id);
}

/** Do an `each` station one step at a time, sending each step to the model its role calls for. */
async function doSteps(run: RunState, st: Station, deps: EngineDeps, ctx: RouteContext, fallback: Target[], steps: Step[]): Promise<void> {
  const ss = stateOf(run, st);
  const dir = stepsDir(run, st);
  let done = Math.min(ss.stepsDone ?? 0, steps.length);
  if (done === 0) fs.rmSync(dir, { recursive: true, force: true });
  else deps.say?.(`    picking up at step ${done + 1} of ${steps.length}`);
  const used: Target[] = [];
  for (let i = done; i < steps.length; i++) {
    const step = steps[i]!;
    const role = step.role ?? st.role ?? 'implementer';
    let candidates: Target[];
    try {
      candidates = resolveTargets({ ...st, role }, ctx).filter((t) => t.harness !== 'host');
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      candidates = [];
    }
    if (candidates.length === 0) candidates = fallback;
    deps.say?.(`    step ${i + 1}/${steps.length} [${role}] ${step.title} -> ${label(candidates[0]!)}`);
    const res = await dispatch(run, st, deps, candidates, {
      tag: `step-${i + 1}`, role, extras: { step: { index: i + 1, total: steps.length, step } },
    });
    if (!res.ok) {
      failRun(run, deps, `${res.detail} (step ${i + 1} of ${steps.length}: ${step.title})`, st);
      return;
    }
    writeFile(path.join(dir, `${String(i + 1).padStart(2, '0')}.md`), res.reply.trim() + '\n');
    if (!used.some((t) => t.harness === res.target.harness && t.model === res.target.model)) used.push(res.target);
    ss.stepsDone = done = i + 1;
    ss.target = res.target;
    logEvent(run, {
      type: 'step.done', station: st.id,
      data: { step: i + 1, of: steps.length, title: step.title, role, harness: res.target.harness, model: res.target.model },
    });
    saveRun(run);
  }
  ss.targets = used;
  const out = st.outputs?.[0];
  if (out) {
    const parts = [`# ${st.name ?? st.id}: ${steps.length} step(s)`, ''];
    steps.forEach((step, i) => {
      const file = path.join(dir, `${String(i + 1).padStart(2, '0')}.md`);
      parts.push(`## Step ${i + 1}: ${step.title}`, '', exists(file) ? fs.readFileSync(file, 'utf8').trim() : '(no note)', '');
    });
    writeFile(artifactPath(run, out), parts.join('\n'));
  }
  await finishWork(run, st, deps);
}

/** Have several reviewers judge the same work at once, then apply the station's pass rule. */
async function doQuorum(run: RunState, st: Station, deps: EngineDeps, workers: Target[]): Promise<void> {
  const ss = stateOf(run, st);
  const n = st.reviewers!;
  const rule = st.pass ?? 'all';
  const dir = reviewsDir(run, st);
  fs.rmSync(dir, { recursive: true, force: true });
  const feedback = run.feedback[st.id] ?? [];
  const results = await Promise.all(
    Array.from({ length: n }, (_, k) => {
      // Rotate the candidates so that, where several harnesses are usable, reviewers differ.
      const order = [...workers.slice(k % workers.length), ...workers.slice(0, k % workers.length)];
      return dispatch(run, st, deps, order, {
        tag: `reviewer-${k + 1}`, role: st.role ?? 'reviewer', feedback, extras: { reviewer: { index: k + 1, total: n } },
      });
    }),
  );
  const verdicts: Array<'APPROVE' | 'REVISE'> = [];
  const targets: Target[] = [];
  for (let k = 0; k < n; k++) {
    const res = results[k]!;
    if (!res.ok) {
      failRun(run, deps, `${res.detail} (reviewer ${k + 1} of ${n})`, st);
      return;
    }
    const verdict = parseVerdict(res.reply);
    if (!verdict) {
      failRun(run, deps, `reviewer ${k + 1} of ${n} at station "${st.id}" gave no "VERDICT: APPROVE" or "VERDICT: REVISE" line`, st);
      return;
    }
    writeFile(path.join(dir, `reviewer-${k + 1}.md`), res.reply.trim() + '\n');
    verdicts.push(verdict);
    targets.push(res.target);
    logEvent(run, { type: 'review.verdict', station: st.id, data: { reviewer: k + 1, verdict, harness: res.target.harness, model: res.target.model } });
  }
  ss.targets = targets;
  ss.target = targets[0];
  const approvals = verdicts.filter((v) => v === 'APPROVE').length;
  const passed = rule === 'all' ? approvals === n : rule === 'majority' ? approvals > n / 2 : approvals >= 1;
  const overall = passed ? 'APPROVE' : 'REVISE';
  const parts = [
    `# ${st.name ?? st.id}`,
    '',
    `${n} reviewers judged this separately. ${approvals} of ${n} approved; the rule is "${rule}", so the result is ${overall}.`,
    '',
  ];
  for (let k = 0; k < n; k++) {
    parts.push(`## Reviewer ${k + 1}: ${label(targets[k]!)}, ${verdicts[k]}`, '', results[k]!.ok ? (results[k] as { reply: string }).reply.trim() : '', '');
  }
  parts.push('## Result', '', `VERDICT: ${overall}`, '');
  const text = parts.join('\n');
  writeFile(artifactPath(run, st.outputs![0]!), text);
  deps.say?.(`    ${approvals} of ${n} reviewers approved (rule: ${rule})`);
  logEvent(run, { type: 'station.verdict', station: st.id, data: { verdict: overall, approvals, reviewers: n, rule } });
  await settle(run, st, deps, overall, text);
}

async function doAgentStation(run: RunState, st: Station, deps: EngineDeps): Promise<'continue' | 'blocked'> {
  const ss = stateOf(run, st);
  const ctx: RouteContext = {
    cfg: deps.cfg,
    specs: deps.specs,
    installed: deps.installed,
    host: run.options.host,
    hostHarness: run.options.hostHarness,
    priorAttempts: ss.attempts,
    builder: st.independent ? builderOf(run) : undefined,
  };
  let candidates: Target[];
  try {
    candidates = resolveTargets(st, ctx);
  } catch (e) {
    if (!(e instanceof UserError)) throw e;
    failRun(run, deps, e.message, st);
    return 'continue';
  }
  const resuming = (ss.stepsDone ?? 0) > 0;
  if (ss.attempts > 0 && !resuming) archiveOutputs(run, st, ss.attempts);
  ss.attempts += 1;
  ss.status = 'running';
  ss.startedAt = nowIso();
  ss.endedAt = undefined;
  ss.targets = undefined;
  const first = candidates[0]!;
  ss.target = first;
  const feedback = run.feedback[st.id] ?? [];
  const reviewers = st.reviewers ?? 1;
  logEvent(run, { type: 'station.started', station: st.id, data: { attempt: ss.attempts, role: st.role ?? 'implementer', ...first } });
  deps.say?.(`  ${st.id}: ${label(first)}${first.independence ? `, ${first.independence}` : ''}${reviewers > 1 && first.harness !== 'host' ? `, ${reviewers} reviewers` : ''}`);
  for (const note of first.notes) deps.say?.(`    note: ${note}`);

  const waitForHost = (target: Target): 'blocked' => {
    ss.target = target;
    stageArtifacts(run, st.outputs);
    writeFile(packetPath(run, st.id), buildPacket(run, st, target, ss.attempts, feedback));
    run.status = 'awaiting-host';
    return 'blocked';
  };
  if (first.harness === 'host') {
    if (reviewers > 1) deps.say?.(`    note: the line asks for ${reviewers} reviewers; the session driving the run does one review`);
    return waitForHost(first);
  }
  saveRun(run);
  const workers = candidates.filter((t) => t.harness !== 'host');

  if (reviewers > 1) {
    await doQuorum(run, st, deps, workers);
    return 'continue';
  }

  if (st.each && feedback.length === 0) {
    const file = artifactPath(run, st.each);
    const steps = exists(file) ? parseSteps(st.each, fs.readFileSync(file, 'utf8')) : undefined;
    if (steps) {
      await doSteps(run, st, deps, ctx, workers, steps);
      return 'continue';
    }
    logEvent(run, { type: 'steps.missing', station: st.id, data: { artifact: st.each } });
    deps.say?.(`    note: no step list found in ${st.each}; doing the station in one go`);
  }
  ss.stepsDone = undefined;

  const res = await dispatch(run, st, deps, candidates, { role: st.role ?? 'implementer', feedback });
  if (!res.ok) {
    const host = res.stop ? undefined : candidates.find((t) => t.harness === 'host');
    if (host) {
      deps.say?.(`    ${res.detail}; handing the station to the session driving the run`);
      logEvent(run, { type: 'harness.failover', station: st.id, data: { to: 'host', reason: 'error' } });
      return waitForHost(host);
    }
    failRun(run, deps, res.detail, st);
    return 'continue';
  }
  const target = res.target;
  ss.target = target;
  if (target.harness === 'mock') {
    for (const name of st.outputs ?? []) writeFile(artifactPath(run, name), res.reply);
  } else if (capturesReply(st, target) && res.reply.trim()) {
    writeFile(artifactPath(run, st.outputs![0]!), res.reply.trim() + '\n');
  }

  const missing = missingOutputs(run, st);
  if (missing.length > 0) {
    failRun(run, deps, `station "${st.id}" finished without producing: ${missing.join(', ')}`, st);
    return 'continue';
  }
  const source = readVerdictSource(run, st, res.reply);
  const verdict = st.verdict ? parseVerdict(source) : undefined;
  if (st.verdict && !verdict) {
    failRun(run, deps, `station "${st.id}" gave no "VERDICT: APPROVE" or "VERDICT: REVISE" line`, st);
    return 'continue';
  }
  if (st.verdict) logEvent(run, { type: 'station.verdict', station: st.id, data: { verdict, harness: target.harness, model: target.model } });
  await settle(run, st, deps, verdict, source);
  return 'continue';
}

async function doShellStation(run: RunState, st: Station, deps: EngineDeps): Promise<void> {
  const ss = stateOf(run, st);
  ss.attempts += 1;
  ss.status = 'running';
  ss.startedAt = nowIso();
  ss.target = undefined;
  logEvent(run, { type: 'station.started', station: st.id, data: { attempt: ss.attempts, command: st.run } });
  deps.say?.(`  ${st.id}: $ ${st.run}`);
  saveRun(run);
  const timeoutMs = (st.timeout_minutes ?? deps.cfg.limits.station_timeout_minutes) * 60000;
  const { code, output } = await (deps.shell ?? defaultShell)(st.run!, { cwd: cwdOf(run), env: shellEnv(run, st), timeoutMs, signal: deps.signal });
  writeFile(artifactPath(run, shellLogName(st)), output);
  stopIfCancelled(deps);
  if (code === 0) {
    await finishWork(run, st, deps);
    return;
  }
  if (!st.on_fail) {
    const last = output.trim().split('\n').filter(Boolean).slice(-2).join(' / ');
    failRun(run, deps, `the command at "${st.id}" exited with code ${code}${last ? `: ${last}` : ''} (full output: ${artifactPath(run, shellLogName(st))})`, st);
    return;
  }
  const tail = output.length > 6000 ? `...\n${output.slice(-6000)}` : output;
  const text = `The command \`${st.run}\` failed with exit code ${code}. Its output:\n\n\`\`\`\n${tail.trim()}\n\`\`\``;
  sendBack(run, st, deps, text, st.on_fail?.goto, st.id);
}

function gateIsAutomatic(run: RunState, st: Station): boolean {
  const gate = st.gate ?? (st.kind === 'human' ? 'approval' : undefined);
  return run.options.auto && gate === 'approval';
}

/** Run the project's setup command in a run's new checkout, before its first station. */
async function setUpCheckout(run: RunState, deps: EngineDeps): Promise<void> {
  const c = run.checkout!;
  deps.say?.(`  preparing the run's checkout: $ ${c.setup}`);
  const timeoutMs = deps.cfg.limits.station_timeout_minutes * 60000;
  const { code, output } = await (deps.shell ?? defaultShell)(c.setup!, { cwd: c.dir, env: shellEnv(run), timeoutMs, signal: deps.signal });
  stopIfCancelled(deps);
  writeFile(artifactPath(run, 'checkout.log'), output);
  logEvent(run, { type: 'checkout.setup', data: { command: c.setup, code } });
  if (code === 0) c.ready = true;
  else failRun(run, deps, `the setup command for the run's checkout exited with code ${code}; see checkout.log`);
}

function allowList(allow: Station['allow']): string[] {
  const list = typeof allow === 'string' ? allow.split(',') : (allow ?? []);
  return list.map((s) => s.trim()).filter(Boolean);
}

/** Start a new run on the line a route names, and leave it to be worked on. */
async function doHandoffStation(run: RunState, st: Station, deps: EngineDeps): Promise<void> {
  const ss = stateOf(run, st);
  ss.attempts += 1;
  ss.status = 'running';
  ss.startedAt = nowIso();
  logEvent(run, { type: 'station.started', station: st.id, data: { attempt: ss.attempts, route: st.route } });
  const back = (text: string) => sendBack(run, st, deps, text, st.on_fail?.goto, st.id);
  const file = artifactPath(run, st.route!);
  if (!exists(file)) return back(`"${st.route}" was not produced, so there is no route to follow.`);
  const route = parseRoute(st.route!, fs.readFileSync(file, 'utf8'));
  if (typeof route === 'string') return back(route);
  if (route.line === run.line.name || route.line === run.line.ref) {
    return back(`The route sends the request to "${route.line}", the line it is already on. Choose the line that will do the work.`);
  }
  const allowed = allowList(st.allow);
  // An allowed name matches with or without its catalog: `bug-fix` allows `starter/bug-fix`.
  const bare = route.line.replace(/^.*[/:]/, '');
  if (allowed.length && !allowed.some((g) => globMatch(g, route.line) || globMatch(g, bare))) {
    return back(`"${route.line}" is not one of the lines this request may be sent to (${allowed.join(', ')}).`);
  }
  if (!deps.handoff) return failRun(run, deps, `"${st.id}" starts a run on another line, which is not possible from here`, st);
  let child: RunState;
  try {
    child = await deps.handoff(run, st, route);
  } catch (e) {
    if (!(e instanceof UserError)) throw e;
    return back(`A run could not be started on "${route.line}": ${e.message}`);
  }
  (run.children ??= []).push({ run: child.id, line: child.line.name, station: st.id });
  ss.note = `started run ${child.id} on ${child.line.name}`;
  logEvent(run, { type: 'run.handoff', station: st.id, data: { to: child.id, line: child.line.ref } });
  deps.say?.(`  ${st.id}: started run ${child.id} on ${child.line.name}`);
  await finishWork(run, st, deps);
}

/** Run stations until the run finishes, fails, or needs a person or the host session. */
export async function advance(run: RunState, deps: EngineDeps): Promise<RunState> {
  try {
    await work(run, deps);
  } catch (e) {
    if (!(e instanceof Cancelled)) throw e;
    run.status = 'cancelled';
    logEvent(run, { type: 'run.cancelled', actor: deps.actor, data: { station: currentStation(run)?.id, midFlight: true } });
    deps.say?.('Run cancelled.');
    saveRun(run);
    await runHooks(run, deps, 'on_finish');
    await tell(run, deps, 'finish');
    return run;
  }
  if (run.status === 'done' && run.checkout && !run.checkout.closed) {
    try {
      run.checkout.closed = closeCheckout(run, { keep: deps.cfg.checkout?.keep });
    } catch (e) {
      // Never lose a finished run over its checkout: leave it on disk and say why.
      run.checkout.closed = { commits: 0, removed: false, problem: (e as Error).message };
    }
    const c = run.checkout.closed;
    logEvent(run, { type: 'checkout.closed', data: { ...c } });
    if (c.problem) deps.say?.(`The run's checkout was left at ${run.checkout.root}: ${c.problem}`);
    else if (c.branch) deps.say?.(`The run's changes are on branch ${c.branch} (${c.commits} commit(s)).`);
  }
  saveRun(run);
  if ((run.status === 'done' || run.status === 'failed') && !run.finishNotified) {
    run.finishNotified = true;
    saveRun(run);
    await runHooks(run, deps, 'on_finish');
    await tell(run, deps, 'finish');
  }
  return run;
}

async function work(run: RunState, deps: EngineDeps): Promise<void> {
  for (;;) {
    stopIfCancelled(deps);
    if (run.status === 'done' || run.status === 'failed' || run.status === 'cancelled') break;
    if (run.status === 'awaiting-host') break;
    if (run.checkout && !run.checkout.ready) {
      await setUpCheckout(run, deps);
      saveRun(run);
      continue;
    }
    const st = currentStation(run);
    if (!st) {
      run.status = 'done';
      logEvent(run, { type: 'run.done' });
      deps.say?.('Run complete.');
      break;
    }
    if (run.phase === 'gate') {
      if (gateIsAutomatic(run, st)) {
        logEvent(run, { type: 'gate.approved', station: st.id, actor: 'auto' });
        if (st.kind === 'human') stateOf(run, st).status = 'done';
        next(run);
        run.status = 'running';
        continue;
      }
      const fresh = run.status !== 'awaiting-approval';
      run.status = 'awaiting-approval';
      if (fresh) {
        logEvent(run, { type: 'gate.waiting', station: st.id });
        saveRun(run);
        await runHooks(run, deps, 'on_gate', st);
        await tell(run, deps, 'gate', st);
      }
      break;
    }
    run.status = 'running';
    const blocked = await runHooks(run, deps, 'before_station', st);
    if (blocked) {
      failRun(run, deps, blocked, st);
      continue;
    }
    if (st.kind === 'human') {
      const ss = stateOf(run, st);
      ss.attempts += 1;
      ss.status = 'running';
      ss.startedAt = nowIso();
      run.phase = 'gate';
    } else if (st.kind === 'shell') {
      await doShellStation(run, st, deps);
    } else if (st.kind === 'handoff') {
      await doHandoffStation(run, st, deps);
    } else {
      if ((await doAgentStation(run, st, deps)) === 'blocked') break;
    }
    saveRun(run);
  }
}

export interface HostResult {
  /** Output file name -> content, for hosts that cannot write files themselves. */
  outputs?: Record<string, string>;
  verdict?: 'APPROVE' | 'REVISE';
}

/** The host session reports that it has done the station the run was waiting on. */
export async function completeHostStation(run: RunState, deps: EngineDeps, result: HostResult = {}): Promise<RunState> {
  const st = currentStation(run);
  if (run.status !== 'awaiting-host' || !st) {
    throw new UserError(`Run ${run.id} is not waiting on the host session (status: ${run.status}).`);
  }
  for (const [name, content] of Object.entries(result.outputs ?? {})) {
    if (!(st.outputs ?? []).includes(name)) {
      throw new UserError(`Station "${st.id}" does not produce "${name}". It produces: ${(st.outputs ?? []).join(', ') || '(nothing)'}`);
    }
    writeFile(artifactPath(run, name), content);
  }
  collectArtifacts(run);
  const missing = missingOutputs(run, st);
  if (missing.length > 0) {
    throw new UserError(
      `Station "${st.id}" is not finished. Still missing:\n${missing.map((m) => `  ${m}: ${agentPath(run, artifactPath(run, m))}`).join('\n')}`,
    );
  }
  const source = readVerdictSource(run, st, '');
  const verdict = st.verdict ? (result.verdict ?? parseVerdict(source)) : undefined;
  if (st.verdict && !verdict) {
    throw new UserError(`Station "${st.id}" needs a verdict: end its output with "VERDICT: APPROVE" or "VERDICT: REVISE".`);
  }
  logEvent(run, { type: 'host.completed', station: st.id, actor: deps.actor, data: { verdict } });
  if (st.verdict) logEvent(run, { type: 'station.verdict', station: st.id, data: { verdict, harness: 'host' } });
  run.status = 'running';
  await settle(run, st, deps, verdict, source);
  return advance(run, deps);
}

/** A person approves or rejects the gate the run is waiting at. */
export async function decide(run: RunState, deps: EngineDeps, decision: 'approve' | 'reject', feedback?: string): Promise<RunState> {
  const st = currentStation(run);
  if (run.status !== 'awaiting-approval' || !st) {
    throw new UserError(`Run ${run.id} is not waiting for approval (status: ${run.status}).`);
  }
  if (decision === 'reject' && !feedback?.trim()) throw new UserError('Say what should change: reject needs --feedback "..."');
  run.status = 'running';
  if (decision === 'approve') {
    logEvent(run, { type: 'gate.approved', station: st.id, actor: deps.actor, data: feedback ? { note: feedback } : undefined });
    const human = st.kind === 'human';
    if (human) {
      const out = st.outputs?.[0];
      if (out) writeFile(artifactPath(run, out), `Approved by ${deps.actor} on ${nowIso()}.\n${feedback ? `\n${feedback}\n` : ''}`);
      const ss = stateOf(run, st);
      ss.status = 'done';
      ss.endedAt = nowIso();
    }
    next(run);
    if (human) await runHooks(run, deps, 'after_station', st);
  } else {
    logEvent(run, { type: 'gate.rejected', station: st.id, actor: deps.actor, data: { feedback } });
    const gotoId = st.on_fail?.goto ?? (st.kind === 'human' ? undefined : st.id);
    sendBack(run, st, deps, feedback!, gotoId, deps.actor);
  }
  return advance(run, deps);
}

export interface RetryOptions {
  from?: string;
  /** Also pick up a run that still says "running" because the process doing it was stopped. */
  force?: boolean;
}

/** Pick a failed or cancelled run back up, from the station it stopped at or an earlier one. */
export async function retry(run: RunState, deps: EngineDeps, opts: RetryOptions | string = {}): Promise<RunState> {
  const { from, force } = typeof opts === 'string' ? { from: opts, force: false } : opts;
  if (run.status === 'running' && !force) {
    throw new UserError(
      `Run ${run.id} says it is still running. If the process doing it was stopped, pick it up with "asm retry ${run.id} --force".`,
    );
  }
  if (run.status !== 'failed' && run.status !== 'cancelled' && run.status !== 'running') {
    throw new UserError(`Only a failed or cancelled run can be retried (status: ${run.status}).`);
  }
  let idx = Math.min(run.cursor, run.line.stations.length - 1);
  if (from) {
    idx = run.line.stations.findIndex((s) => s.id === from);
    if (idx < 0) throw new UserError(`Line "${run.line.name}" has no station "${from}"`);
  }
  for (let i = idx; i < run.line.stations.length; i++) {
    const ss = stateOf(run, run.line.stations[i]!);
    ss.status = 'pending';
    ss.failures = 0;
    ss.note = undefined;
    // Steps already finished are kept only when carrying on at the station that stopped.
    if (from || i !== idx) ss.stepsDone = undefined;
  }
  run.cursor = idx;
  run.phase = 'work';
  run.status = 'running';
  run.failure = undefined;
  run.finishNotified = false;
  logEvent(run, { type: 'run.retried', actor: deps.actor, data: { from: run.line.stations[idx]!.id, forced: !!force } });
  if (run.checkout && reopenCheckout(run)) logEvent(run, { type: 'checkout.reopened', data: { dir: run.checkout.dir } });
  return advance(run, deps);
}

export async function cancel(run: RunState, deps: EngineDeps): Promise<RunState> {
  if (run.status === 'done') throw new UserError('This run has already finished.');
  run.status = 'cancelled';
  logEvent(run, { type: 'run.cancelled', actor: deps.actor });
  saveRun(run);
  await runHooks(run, deps, 'on_finish');
  await tell(run, deps, 'finish');
  return run;
}

/** One sentence on what the run needs next, for people and for agents. */
export function nextStep(run: RunState): string {
  const st = currentStation(run);
  switch (run.status) {
    case 'done':
      return [
        `Finished. Artifacts are in ${artifactsDir(run)}`,
        run.children?.length ? ` The work carries on in run ${run.children.map((c) => `${c.run} (${c.line})`).join(', ')}.` : '',
        run.checkout?.closed?.branch ? ` Its changes are on branch ${run.checkout.closed.branch}: review them with "git diff ${run.checkout.base.slice(0, 12)}...${run.checkout.closed.branch}", take them with "git merge ${run.checkout.closed.branch}".` : '',
        run.checkout?.closed?.problem ? ` Its checkout was left at ${run.checkout.root}: ${run.checkout.closed.problem}. "asm checkout clean ${run.id}" tries again.` : '',
      ].join('');
    case 'failed':
      return `Failed: ${run.failure}. Fix the cause, then run "asm retry ${run.id}".${run.checkout ? ` Its checkout is kept at ${run.checkout.dir}.` : ''}`;
    case 'cancelled':
      return `Cancelled. "asm retry ${run.id}" picks it back up.${run.checkout ? ` Its checkout is kept at ${run.checkout.dir}; "asm checkout clean" removes it and keeps its work on a branch.` : ''}`;
    case 'awaiting-approval': {
      const what = st?.kind === 'human' ? `a decision at "${st.id}"` : `sign-off on "${st?.id}"`;
      const see = (st?.outputs ?? []).map((o) => artifactPath(run, o)).join(', ');
      const asked = st ? run.stations[st.id]?.asked : undefined;
      if (asked?.length) {
        return `"${st!.id}" needs an answer before it goes on: ${asked.join(' ')}${see ? ` See: ${see}.` : ''} Answer with "asm reject ${run.id} --feedback \"<your answer>\"", or accept it as it is with "asm approve ${run.id}".`;
      }
      return `Waiting for ${what}.${see ? ` Review: ${see}.` : ''} Then "asm approve ${run.id}" or "asm reject ${run.id} --feedback ...".`;
    }
    case 'awaiting-host':
      return `Waiting for station "${st?.id}" to be done by the session driving the run. Read ${st ? packetPath(run, st.id) : ''}, do it, then "asm station done ${run.id}".`;
    default:
      return 'Running.';
  }
}
