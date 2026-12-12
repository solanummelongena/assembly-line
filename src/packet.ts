import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type { Feedback, HandoffPlan, HandoffRoute, RunState, Station, Step, Target } from './types.js';
import { agentPath, artifactPath, artifactsDir, workDir } from './store.js';
import { exists, globMatch, interpolate } from './util.js';

/** True when the engine takes the harness's final message as the station's single output file. */
export function capturesReply(station: Station, target: Target): boolean {
  if (target.harness === 'host' || (station.outputs?.length ?? 0) !== 1) return false;
  // A cloud agent cannot write into this machine's run folder, so its reply is always the output.
  return target.cloud || (station.workspace ?? 'read') !== 'write';
}

/** A fence long enough to hold text that itself contains code fences. */
function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${text.trimEnd()}\n${fence}`;
}

/** Where a station's earlier outputs are kept when the station is run again. */
export function previousDir(run: RunState, stationId: string, attempt: number): string {
  return path.join(artifactsDir(run), '.previous', `${stationId}-${attempt}`);
}

/**
 * The station's instructions as worded for whoever is doing it. A variant keyed
 * `model:<glob>` beats one keyed by harness, which beats one keyed by model family.
 */
export function instructionsFor(station: Station, target: Target, hostHarness?: string): string {
  const base = station.instructions ?? '';
  const variants = station.variants ?? {};
  const harness = target.harness === 'host' ? hostHarness : target.harness;
  const key =
    Object.keys(variants).find((k) => k.startsWith('model:') && !!target.model && globMatch(k.slice(6), target.model)) ??
    Object.keys(variants).find((k) => !!harness && k === harness) ??
    Object.keys(variants).find((k) => !!target.family && k === target.family);
  if (!key) return base;
  const v = variants[key]!;
  return `${v.instructions ?? base}${v.append_instructions ? `\n\n${v.append_instructions}` : ''}`.trim();
}

/**
 * `after` as written in a plan: the numbers (counted from 1) of earlier steps this one
 * needs. Anything else, such as a step that is not earlier, leaves the step in sequence.
 */
function readAfter(raw: unknown, index: number): number[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const list = Array.isArray(raw) ? raw : [raw];
  const out: number[] = [];
  for (const x of list) {
    const n = typeof x === 'number' ? x : Number(String(x).replace(/^step\s*/i, ''));
    if (!Number.isInteger(n) || n < 1 || n > index) return undefined;
    if (!out.includes(n - 1)) out.push(n - 1);
  }
  return out;
}

/**
 * A step list that is not valid YAML, read line by line. Planners often write a detail
 * such as `detail: Add tests covering: a, b` without quotes, which YAML refuses; the
 * meaning is still plain, so the plan is not thrown away over it.
 */
function looseSteps(source: string): unknown[] | undefined {
  const items: Record<string, unknown>[] = [];
  let item: Record<string, unknown> | undefined;
  let key = '';
  const clean = (v: string) => v.trim().replace(/^[>|][+-]?\s*$/, '').replace(/^(["'])(.*)\1$/, '$2');
  for (const line of source.split('\n')) {
    const first = /^\s*-\s+(title|role|detail|after):\s*(.*)$/.exec(line);
    const more = /^\s+(title|role|detail|after):\s*(.*)$/.exec(line);
    if (first) {
      item = {};
      items.push(item);
    }
    const hit = first ?? (item ? more : null);
    if (hit && item) {
      key = hit[1]!;
      item[key] = clean(hit[2]!);
    } else if (item && key && line.trim()) {
      item[key] = `${String(item[key])} ${line.trim()}`.trim();
    }
  }
  for (const it of items) {
    if (typeof it.after !== 'string') continue;
    try {
      it.after = YAML.parse(it.after);
    } catch {
      delete it.after;
    }
  }
  return items.length && items.every((it) => typeof it.title === 'string' && it.title) ? items : undefined;
}

/** Read a step list: a whole YAML or JSON file, or a fenced `steps` block inside Markdown. */
export function parseSteps(name: string, text: string): Step[] | undefined {
  let source: string | undefined = text;
  if (!/\.(ya?ml|json)$/i.test(name)) source = /```steps[^\n]*\n([\s\S]*?)```/.exec(text)?.[1];
  if (!source) return undefined;
  let data: unknown;
  try {
    data = YAML.parse(source);
  } catch {
    data = looseSteps(source);
  }
  if (!Array.isArray(data) || data.length === 0) return undefined;
  const steps: Step[] = [];
  for (const item of data) {
    if (typeof item === 'string') steps.push({ title: item });
    else if (item && typeof item === 'object' && typeof (item as Step).title === 'string') {
      const it = item as Step;
      steps.push({
        title: it.title,
        detail: typeof it.detail === 'string' ? it.detail : undefined,
        role: typeof it.role === 'string' ? it.role : undefined,
      });
      const after = readAfter((item as { after?: unknown }).after, steps.length - 1);
      if (after) steps[steps.length - 1]!.after = after;
    } else return undefined;
  }
  return steps;
}

/** Read a route: a whole YAML or JSON file, or a fenced `route` block inside Markdown. Returns what is wrong as text. */
export function parseRoute(name: string, text: string): HandoffPlan | string {
  if (/\.(ya?ml|json)$/i.test(name)) return readRoute(name, text);
  // Every place a route block opens is tried, last first: a reply may quote the fence in its prose.
  const blocks: string[] = [];
  for (let at = text.indexOf('```route'); at >= 0; at = text.indexOf('```route', at + 1)) {
    const from = text.indexOf('\n', at);
    if (from < 0) break;
    const to = text.indexOf('```', from);
    blocks.push(text.slice(from + 1, to < 0 ? undefined : to));
  }
  if (!blocks.length) return `"${name}" has no route block. It needs a fenced block that starts with \`\`\`route and holds "line:", and optionally "request:" and "params:".`;
  let problem = '';
  for (const block of blocks.reverse()) {
    const route = readRoute(name, block);
    if (typeof route !== 'string') return route;
    problem ||= route;
  }
  return problem;
}

export const MAX_ROUTES = 6;

function readOne(name: string, data: unknown, nth?: number): HandoffRoute | string {
  const which = nth === undefined ? 'The route' : `Route ${nth}`;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return `${which} in "${name}" must hold "line:", and optionally "request:" and "params:".`;
  const d = data as Record<string, unknown>;
  if (typeof d.line !== 'string' || !d.line.trim()) return `${which} in "${name}" names no line, so the request was not sent anywhere.`;
  if (d.request !== undefined && d.request !== null && typeof d.request !== 'string') return `"request" in ${which.toLowerCase()} of "${name}" must be text.`;
  const params: Record<string, string> = {};
  if (d.params !== undefined && d.params !== null) {
    if (typeof d.params !== 'object' || Array.isArray(d.params)) return `"params" in ${which.toLowerCase()} of "${name}" must map parameter names to values.`;
    for (const [k, v] of Object.entries(d.params as Record<string, unknown>)) {
      if (v === null || v === undefined || v === '') continue;
      if (typeof v === 'object') return `Parameter "${k}" in ${which.toLowerCase()} of "${name}" must be a single value.`;
      params[k] = String(v);
    }
  }
  return { line: d.line.trim(), request: typeof d.request === 'string' ? d.request : undefined, params };
}

/**
 * A route block is one of: a single route (`line:` ...), several (`runs:` with a list of
 * routes, for a request that is really several pieces of work), or `same_as: <run id>`
 * for a request an open run already covers.
 */
function readRoute(name: string, source: string): HandoffPlan | string {
  let data: unknown;
  try {
    data = YAML.parse(source);
  } catch (e) {
    return `The route block in "${name}" is not valid YAML: ${(e as Error).message.split('\n')[0]}`;
  }
  if (Array.isArray(data)) data = { runs: data };
  if (!data || typeof data !== 'object') return `The route block in "${name}" must hold "line:", and optionally "request:" and "params:".`;
  const d = data as Record<string, unknown>;
  if (d.same_as !== undefined && d.same_as !== null) {
    if (typeof d.same_as !== 'string' || !d.same_as.trim()) return `"same_as" in the route block of "${name}" must be the id of the run that already covers this request.`;
    return { routes: [], duplicateOf: d.same_as.trim() };
  }
  if (d.runs !== undefined) {
    if (!Array.isArray(d.runs) || d.runs.length === 0) return `"runs" in the route block of "${name}" must be a list of routes, each with its own "line:" and "request:".`;
    if (d.runs.length > MAX_ROUTES) return `The route block in "${name}" starts ${d.runs.length} runs; at most ${MAX_ROUTES} can be started from one request. Group the work, or ask the person to send the pieces separately.`;
    const routes: HandoffRoute[] = [];
    for (let i = 0; i < d.runs.length; i++) {
      const one = readOne(name, d.runs[i], i + 1);
      if (typeof one === 'string') return one;
      if (d.runs.length > 1 && !one.request?.trim()) return `Route ${i + 1} in "${name}" has no "request:". When a request is split, each part needs its own.`;
      routes.push(one);
    }
    return { routes };
  }
  const one = readOne(name, d);
  return typeof one === 'string' ? one : { routes: [one] };
}

/** Questions a station put to a person: lines that start with `ASK:`. */
export function parseAsks(text: string): string[] {
  return [...text.matchAll(/^[\s>*_`-]*ASK[\s*_`]*:[\s*_`]*(.+?)[\s*_`]*$/gm)].map((m) => m[1]!.trim()).filter(Boolean);
}

/**
 * What the log of a shell station is: the command the line itself ran, and how it ended.
 * Without this a reviewer sees a bare output file and cannot tell that the check passed.
 */
function logNote(run: RunState, name: string): string {
  const st = run.line.stations.find((s) => s.kind === 'shell' && `${s.id}.log` === name);
  if (!st?.run) return '';
  const command = st.run.trim().split('\n')[0]!;
  const passed = run.stations[st.id]?.status === 'done';
  return ` (the output of \`${command.length > 120 ? `${command.slice(0, 120)}...` : command}\`, run by the line itself at station \`${st.id}\`; ${passed ? 'it exited with code 0, so it passed' : 'it has not passed'})`;
}

export interface PacketExtras {
  /** Set when this packet is for one step of an `each` station. */
  step?: { index: number; total: number; step: Step; note?: string };
  /** Set when the work is done in a working copy of the run's checkout: where to work, and the top of that copy. */
  place?: { cwd: string; root: string };
  /** Set when this reviewer is one of several judging the same work. */
  reviewer?: { index: number; total: number };
}

/**
 * The work packet: everything one station needs, as plain Markdown.
 * It is the same text whether a headless harness, the host session or a person reads it.
 */
export function buildPacket(run: RunState, station: Station, target: Target, attempt: number, feedback: Feedback[], extras: PacketExtras = {}): string {
  const workspace = station.workspace ?? 'read';
  const lines: string[] = [];
  lines.push(`# Work packet: ${station.name ?? station.id}`);
  lines.push('');
  lines.push(`Run \`${run.id}\`, line \`${run.line.name}\`, station \`${station.id}\`, role \`${station.role ?? 'implementer'}\`, attempt ${attempt}.`);
  lines.push('You are doing one station of a larger line. Do this station only; later stations handle the rest.');
  lines.push('');
  lines.push('## The request');
  lines.push('');
  lines.push(run.request.trim());
  lines.push('');
  lines.push('## Your task');
  lines.push('');
  lines.push(interpolate(instructionsFor(station, target, run.options.hostHarness), run.params, run.request).trim());
  lines.push('');
  if (extras.step) {
    const { index, total, step } = extras.step;
    lines.push(`### Your step: ${index} of ${total}`);
    lines.push('');
    lines.push(`**${step.title.trim()}**`);
    if (step.detail) lines.push('', step.detail.trim());
    if (extras.step.note) lines.push('', extras.step.note);
    lines.push('', extras.place ? 'The work is split into steps. Other steps are being done at the same time, in other copies of the project. Do this step only, and touch only the files it needs.' : 'The work is split into steps. Earlier steps are already done and later ones follow. Do this step only.');
    lines.push('');
  }

  if (station.skills?.length) {
    lines.push('## Skills to follow');
    lines.push('');
    lines.push('These are your team\'s shared instructions for this kind of work. Follow them while doing the task above. Where one disagrees with the task, the task wins.');
    for (const name of station.skills) {
      const skill = run.skills?.[name];
      lines.push('', `### ${name}${skill?.version ? ` (version ${skill.version})` : ''}`, '');
      if (!skill) {
        lines.push('(This skill was not loaded when the run started.)');
        continue;
      }
      lines.push(skill.text);
      if (skill.dir && !target.cloud && exists(skill.dir)) lines.push('', `Files this skill refers to are in ${skill.dir}`);
    }
    lines.push('');
  }

  const inputs = [...(station.inputs ?? [])];
  if (station.each && !inputs.includes(station.each)) inputs.push(station.each);
  if (inputs.length) {
    lines.push('## Inputs');
    lines.push('');
    if (target.cloud) {
      lines.push('These are the files earlier stations produced. They are not in the repository; they are given here in full.');
      for (const name of inputs) {
        const file = artifactPath(run, name);
        lines.push('', `### \`${name}\`${logNote(run, name)}`, '', exists(file) ? fenced(fs.readFileSync(file, 'utf8')) : '(not produced)');
      }
    } else {
      lines.push('Read these files before you start:');
      for (const name of inputs) lines.push(`- \`${name}\`: ${agentPath(run, artifactPath(run, name), extras.place?.root)}${logNote(run, name)}`);
    }
    lines.push('');
  }

  // What the line has established by itself, so that nobody has to take an agent's word for it
  // or run the command again: agents are often not allowed to run commands at all.
  const at = run.line.stations.findIndex((s) => s.id === station.id);
  const ran = run.line.stations.slice(0, Math.max(0, at)).filter((s) => s.kind === 'shell' && s.run && run.stations[s.id]?.status === 'done' && !(station.inputs ?? []).includes(`${s.id}.log`));
  if (ran.length) {
    lines.push('## Checks the line has run');
    lines.push('');
    lines.push('The line ran these commands itself, outside any agent, at the stations named and in this order. Each one exited with code 0. Treat that as established; you do not need to run them again, and it does not matter if you are not allowed to.');
    for (const s of ran.slice(-8)) {
      const command = s.run!.trim().split('\n');
      const shown = `${command[0]!.length > 140 ? `${command[0]!.slice(0, 140)}...` : command[0]}${command.length > 1 ? ' ...' : ''}`;
      lines.push(`- \`${s.id}\`${s.name ? ` (${s.name})` : ''}: \`${shown}\`. Its output: ${target.cloud ? `\`${s.id}.log\`` : agentPath(run, artifactPath(run, `${s.id}.log`), extras.place?.root)}`);
    }
    lines.push('');
  }

  const prev = previousDir(run, station.id, attempt - 1);
  if (feedback.length > 0 || exists(prev)) {
    lines.push('## Feedback to address');
    lines.push('');
    lines.push('An earlier attempt at this station was sent back. Fix what the feedback names; keep what was fine.');
    if (exists(prev) && !target.cloud) {
      for (const f of fs.readdirSync(prev)) lines.push(`- Your earlier \`${f}\`: ${agentPath(run, path.join(prev, f), extras.place?.root)}`);
    }
    for (const fb of feedback) {
      lines.push('');
      lines.push(`From \`${fb.from}\`:`);
      lines.push('');
      lines.push(fb.text.trim());
    }
    lines.push('');
  }

  lines.push('## Outputs');
  lines.push('');
  const outputs = station.outputs ?? [];
  if (extras.step) {
    lines.push('Finish with a short note of what you changed in this step. Do not write any report file; the notes from all steps are collected for you.');
  } else if (outputs.length === 0) {
    lines.push('This station produces no files. Finish with a short summary of what you did.');
  } else if (capturesReply(station, target)) {
    lines.push(`Reply with the complete content of \`${outputs[0]}\` as your final message, and nothing else. Do not write it to a file; it is saved for you.`);
  } else {
    lines.push('Write these files, creating folders as needed:');
    for (const name of outputs) lines.push(`- \`${name}\`: ${agentPath(run, artifactPath(run, name), extras.place?.root)}`);
  }
  lines.push('');

  lines.push('## Rules');
  lines.push('');
  if (target.cloud) {
    if (workspace === 'write') lines.push('- You are working in your own clone of the repository. Change files there and commit your work to your branch. Do not open a pull request.');
    else lines.push('- You may read the repository, but do not change or commit anything.');
  } else if (workspace === 'write') lines.push(`- You may change files in the project at ${extras.place?.cwd ?? workDir(run)}.${extras.place ? ' It is a copy made for this step alone, on its own branch: work only there, do not switch branches, and do not commit.' : run.checkout ? ' It is this run\'s own checkout, on its own branch: work only there, and do not switch branches. The line commits your work to that branch when you finish, so you need not commit.' : ''}`);
  else if (workspace === 'read') lines.push(`- You may read the project at ${extras.place?.cwd ?? workDir(run)}, but do not change its files.`);
  else lines.push('- Work only from the request and the inputs; do not read or change project files.');
  if (!target.cloud && run.checkout?.base && workspace !== 'none' && !extras.place) {
    lines.push(`- This run works on its own branch, which started from commit \`${run.checkout.base.slice(0, 10)}\`. The line commits each station's work to it. \`git diff ${run.checkout.base.slice(0, 10)}\` shows everything the run has changed so far, new files included. A plain \`git diff\` shows only what is not committed yet, which may be nothing.`);
  }
  if (station.verdict) {
    lines.push('- You are judging work, not doing it. Do not fix what you find; report it.');
    lines.push('- End your output with a line that is exactly `VERDICT: APPROVE` or `VERDICT: REVISE`.');
    lines.push('- Use REVISE only for problems that must be fixed, and list each one so it can be acted on.');
  }
  if (extras.reviewer) {
    lines.push(`- You are reviewer ${extras.reviewer.index} of ${extras.reviewer.total}. Judge on your own; you will not see the others' reviews.`);
  }
  if (station.independent && target.independence === 'same-session') {
    lines.push('- This judgement must be independent of the session that did the work. If you can start a sub-agent with a fresh context, have it do this station from this packet alone.');
  }
  if (target.harness === 'host') {
    lines.push(`- When the outputs are written, run \`asm station done ${run.id}\` to move the run on.`);
  }
  lines.push('');
  return lines.join('\n');
}

/** The last `VERDICT:` line in a text, if any. */
export function parseVerdict(text: string): 'APPROVE' | 'REVISE' | undefined {
  const matches = [...text.matchAll(/^[\s>*_`#-]*VERDICT[\s*_`]*:[\s*_`]*(APPROVE|REVISE)\b/gim)];
  const last = matches[matches.length - 1];
  return last ? (last[1]!.toUpperCase() as 'APPROVE' | 'REVISE') : undefined;
}
