import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Config, HarnessSpec, ResolvedLine, RunState, Station, StationState, Target } from './types.js';
import { type Invoker } from './harness.js';
import { instantiate, shellLogName } from './line.js';
import { buildPacket, capturesReply, parseVerdict, previousDir } from './packet.js';
import { resolveTarget } from './routing.js';
import { artifactPath, artifactsDir, logEvent, newRunId, packetPath, saveRun } from './store.js';
import { UserError, exists, nowIso, writeFile } from './util.js';

export interface EngineDeps {
  cfg: Config;
  specs: Record<string, HarnessSpec>;
  invoke: Invoker;
  installed: (harness: string) => boolean;
  /** Who is acting, for the audit trail. */
  actor: string;
  /** Progress lines for a person watching. */
  say?: (msg: string) => void;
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
}

/** Create a run. The line is copied into it, so later template changes do not affect it. */
export function startRun(opts: StartOptions): RunState {
  if (!opts.request.trim()) throw new UserError('A run needs a request: say what you want done.');
  const instance = instantiate(opts.line, opts.params ?? {});
  const now = nowIso();
  const stations: Record<string, StationState> = {};
  for (const st of instance.stations) stations[st.id] = { status: 'pending', attempts: 0, failures: 0 };
  const run: RunState = {
    id: newRunId(opts.request),
    line: { ...opts.line, stations: instance.stations },
    request: opts.request,
    params: instance.params,
    projectDir: opts.projectDir,
    status: 'running',
    cursor: 0,
    phase: 'work',
    stations,
    feedback: {},
    options: { host: !!opts.host, hostHarness: opts.hostHarness, auto: !!opts.auto, harness: opts.harness },
    createdAt: now,
    updatedAt: now,
    createdBy: opts.actor,
  };
  saveRun(run);
  logEvent(run, { type: 'run.started', actor: opts.actor, data: { line: run.line.ref, lineage: run.line.lineage, request: run.request, params: run.params } });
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

/** The station's own job is done; move to its gate, or on to the next station. */
function finishWork(run: RunState, st: Station, deps: EngineDeps): void {
  const ss = stateOf(run, st);
  ss.status = 'done';
  ss.endedAt = nowIso();
  delete run.feedback[st.id];
  logEvent(run, { type: 'station.done', station: st.id });
  deps.say?.(`  done: ${st.id}`);
  if (st.gate) run.phase = 'gate';
  else next(run);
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
  logEvent(run, { type: 'station.rejected', station: st.id, actor: from, data: { failures: ss.failures, goto: gotoId } });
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

function runShell(command: string, run: RunState, timeoutMs: number): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      shell: true,
      cwd: run.projectDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ASM_RUN_ID: run.id, ASM_ARTIFACTS: artifactsDir(run) },
    });
    let output = '';
    const timer = setTimeout(() => {
      output += `\n[stopped after ${Math.round(timeoutMs / 60000)} minutes]\n`;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => (output += d.toString()));
    child.stderr.on('data', (d: Buffer) => (output += d.toString()));
    child.on('error', (e) => (output += `\n[could not start: ${e.message}]\n`));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

/** A stand-in harness for demos and tests. `ASM_MOCK_VERDICTS="review=REVISE,APPROVE"` scripts its verdicts. */
function mockReply(st: Station, attempt: number): string {
  let verdict = 'APPROVE';
  for (const part of (process.env.ASM_MOCK_VERDICTS ?? '').split(';')) {
    const [id, seq] = part.split('=');
    if (id === st.id && seq) verdict = seq.split(',')[attempt - 1] ?? 'APPROVE';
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
function settle(run: RunState, st: Station, deps: EngineDeps, verdict: 'APPROVE' | 'REVISE' | undefined, text: string): void {
  if (!st.verdict || verdict === 'APPROVE') {
    finishWork(run, st, deps);
    return;
  }
  sendBack(run, st, deps, text.trim() || 'The reviewer asked for changes but gave no details.', st.on_fail?.goto, st.id);
}

async function doAgentStation(run: RunState, st: Station, deps: EngineDeps): Promise<'continue' | 'blocked'> {
  const ss = stateOf(run, st);
  let target: Target;
  try {
    target = resolveTarget(st, {
      cfg: deps.cfg,
      specs: deps.specs,
      installed: deps.installed,
      host: run.options.host,
      hostHarness: run.options.hostHarness,
      priorAttempts: ss.attempts,
      builder: st.independent ? builderOf(run) : undefined,
    });
  } catch (e) {
    if (!(e instanceof UserError)) throw e;
    failRun(run, deps, e.message, st);
    return 'continue';
  }
  if (ss.attempts > 0) archiveOutputs(run, st, ss.attempts);
  ss.attempts += 1;
  ss.status = 'running';
  ss.target = target;
  ss.startedAt = nowIso();
  ss.endedAt = undefined;
  const packet = buildPacket(run, st, target, ss.attempts, run.feedback[st.id] ?? []);
  writeFile(packetPath(run, st.id), packet);
  logEvent(run, { type: 'station.started', station: st.id, data: { attempt: ss.attempts, ...target } });
  deps.say?.(`  ${st.id}: ${target.harness}${target.model ? ` (${target.model})` : ''}${target.independence ? `, ${target.independence}` : ''}`);
  for (const note of target.notes) deps.say?.(`    note: ${note}`);

  if (target.harness === 'host') {
    run.status = 'awaiting-host';
    return 'blocked';
  }

  saveRun(run);
  let reply: string;
  if (target.harness === 'mock') {
    reply = mockReply(st, ss.attempts);
    for (const name of st.outputs ?? []) writeFile(artifactPath(run, name), reply);
  } else {
    const spec = deps.specs[target.harness]!;
    const timeoutMs = (st.timeout_minutes ?? deps.cfg.limits.station_timeout_minutes) * 60000;
    const res = await deps.invoke({
      harness: target.harness, spec, prompt: packet, cwd: run.projectDir,
      workspace: st.workspace ?? 'read', model: target.model, timeoutMs,
    });
    logEvent(run, {
      type: 'harness.finished', station: st.id,
      data: { harness: target.harness, model: target.model, ok: res.ok, exitCode: res.exitCode, durationMs: res.durationMs, error: res.error },
    });
    if (!res.ok) {
      const detail = res.error ?? (res.stderr.trim().split('\n').slice(-3).join(' ') || `exit code ${res.exitCode}`);
      failRun(run, deps, `${spec.label ?? target.harness} could not finish station "${st.id}": ${detail}`, st);
      return 'continue';
    }
    reply = res.stdout;
    if (capturesReply(st, target) && reply.trim()) writeFile(artifactPath(run, st.outputs![0]!), reply.trim() + '\n');
  }

  const missing = missingOutputs(run, st);
  if (missing.length > 0) {
    failRun(run, deps, `station "${st.id}" finished without producing: ${missing.join(', ')}`, st);
    return 'continue';
  }
  const source = readVerdictSource(run, st, reply);
  const verdict = st.verdict ? parseVerdict(source) : undefined;
  if (st.verdict && !verdict) {
    failRun(run, deps, `station "${st.id}" gave no "VERDICT: APPROVE" or "VERDICT: REVISE" line`, st);
    return 'continue';
  }
  settle(run, st, deps, verdict, source);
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
  const { code, output } = await runShell(st.run!, run, timeoutMs);
  writeFile(artifactPath(run, shellLogName(st)), output);
  if (code === 0) {
    finishWork(run, st, deps);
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

/** Run stations until the run finishes, fails, or needs a person or the host session. */
export async function advance(run: RunState, deps: EngineDeps): Promise<RunState> {
  for (;;) {
    if (run.status === 'done' || run.status === 'failed' || run.status === 'cancelled') break;
    if (run.status === 'awaiting-host') break;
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
      if (run.status !== 'awaiting-approval') logEvent(run, { type: 'gate.waiting', station: st.id });
      run.status = 'awaiting-approval';
      break;
    }
    run.status = 'running';
    if (st.kind === 'human') {
      const ss = stateOf(run, st);
      ss.attempts += 1;
      ss.status = 'running';
      ss.startedAt = nowIso();
      run.phase = 'gate';
    } else if (st.kind === 'shell') {
      await doShellStation(run, st, deps);
    } else {
      if ((await doAgentStation(run, st, deps)) === 'blocked') break;
    }
    saveRun(run);
  }
  saveRun(run);
  return run;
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
  const missing = missingOutputs(run, st);
  if (missing.length > 0) {
    throw new UserError(
      `Station "${st.id}" is not finished. Still missing:\n${missing.map((m) => `  ${m}: ${artifactPath(run, m)}`).join('\n')}`,
    );
  }
  const source = readVerdictSource(run, st, '');
  const verdict = st.verdict ? (result.verdict ?? parseVerdict(source)) : undefined;
  if (st.verdict && !verdict) {
    throw new UserError(`Station "${st.id}" needs a verdict: end its output with "VERDICT: APPROVE" or "VERDICT: REVISE".`);
  }
  logEvent(run, { type: 'host.completed', station: st.id, actor: deps.actor, data: { verdict } });
  run.status = 'running';
  settle(run, st, deps, verdict, source);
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
    if (st.kind === 'human') {
      const out = st.outputs?.[0];
      if (out) writeFile(artifactPath(run, out), `Approved by ${deps.actor} on ${nowIso()}.\n${feedback ? `\n${feedback}\n` : ''}`);
      const ss = stateOf(run, st);
      ss.status = 'done';
      ss.endedAt = nowIso();
    }
    next(run);
  } else {
    logEvent(run, { type: 'gate.rejected', station: st.id, actor: deps.actor, data: { feedback } });
    const gotoId = st.on_fail?.goto ?? (st.kind === 'human' ? undefined : st.id);
    sendBack(run, st, deps, feedback!, gotoId, deps.actor);
  }
  return advance(run, deps);
}

/** Pick a failed or cancelled run back up, from the station it stopped at or an earlier one. */
export async function retry(run: RunState, deps: EngineDeps, fromStation?: string): Promise<RunState> {
  if (run.status !== 'failed' && run.status !== 'cancelled') {
    throw new UserError(`Only a failed or cancelled run can be retried (status: ${run.status}).`);
  }
  let idx = Math.min(run.cursor, run.line.stations.length - 1);
  if (fromStation) {
    idx = run.line.stations.findIndex((s) => s.id === fromStation);
    if (idx < 0) throw new UserError(`Line "${run.line.name}" has no station "${fromStation}"`);
  }
  for (let i = idx; i < run.line.stations.length; i++) {
    const ss = stateOf(run, run.line.stations[i]!);
    ss.status = 'pending';
    ss.failures = 0;
    ss.note = undefined;
  }
  run.cursor = idx;
  run.phase = 'work';
  run.status = 'running';
  run.failure = undefined;
  logEvent(run, { type: 'run.retried', actor: deps.actor, data: { from: run.line.stations[idx]!.id } });
  return advance(run, deps);
}

export function cancel(run: RunState, deps: EngineDeps): RunState {
  if (run.status === 'done') throw new UserError('This run has already finished.');
  run.status = 'cancelled';
  logEvent(run, { type: 'run.cancelled', actor: deps.actor });
  saveRun(run);
  return run;
}

/** One sentence on what the run needs next, for people and for agents. */
export function nextStep(run: RunState): string {
  const st = currentStation(run);
  switch (run.status) {
    case 'done':
      return `Finished. Artifacts are in ${artifactsDir(run)}`;
    case 'failed':
      return `Failed: ${run.failure}. Fix the cause, then run "asm retry ${run.id}".`;
    case 'cancelled':
      return `Cancelled. "asm retry ${run.id}" picks it back up.`;
    case 'awaiting-approval': {
      const what = st?.kind === 'human' ? `a decision at "${st.id}"` : `sign-off on "${st?.id}"`;
      const see = (st?.outputs ?? []).map((o) => artifactPath(run, o)).join(', ');
      return `Waiting for ${what}.${see ? ` Review: ${see}.` : ''} Then "asm approve ${run.id}" or "asm reject ${run.id} --feedback ...".`;
    }
    case 'awaiting-host':
      return `Waiting for station "${st?.id}" to be done by the session driving the run. Read ${st ? packetPath(run, st.id) : ''}, do it, then "asm station done ${run.id}".`;
    default:
      return 'Running.';
  }
}
