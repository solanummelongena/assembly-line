import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type { Feedback, HandoffRoute, RunState, Station, Step, Target } from './types.js';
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

/** Read a step list: a whole YAML or JSON file, or a fenced `steps` block inside Markdown. */
export function parseSteps(name: string, text: string): Step[] | undefined {
  let source: string | undefined = text;
  if (!/\.(ya?ml|json)$/i.test(name)) source = /```steps[^\n]*\n([\s\S]*?)```/.exec(text)?.[1];
  if (!source) return undefined;
  let data: unknown;
  try {
    data = YAML.parse(source);
  } catch {
    return undefined;
  }
  if (!Array.isArray(data) || data.length === 0) return undefined;
  const steps: Step[] = [];
  for (const item of data) {
    if (typeof item === 'string') steps.push({ title: item });
    else if (item && typeof item === 'object' && typeof (item as Step).title === 'string') {
      const it = item as Step;
      steps.push({ title: it.title, detail: typeof it.detail === 'string' ? it.detail : undefined, role: typeof it.role === 'string' ? it.role : undefined });
    } else return undefined;
  }
  return steps;
}

/** Read a route: a whole YAML or JSON file, or a fenced `route` block inside Markdown. Returns what is wrong as text. */
export function parseRoute(name: string, text: string): HandoffRoute | string {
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

function readRoute(name: string, source: string): HandoffRoute | string {
  let data: unknown;
  try {
    data = YAML.parse(source);
  } catch (e) {
    return `The route block in "${name}" is not valid YAML: ${(e as Error).message.split('\n')[0]}`;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return `The route block in "${name}" must hold "line:", and optionally "request:" and "params:".`;
  const d = data as Record<string, unknown>;
  if (typeof d.line !== 'string' || !d.line.trim()) return `The route in "${name}" names no line, so the request was not sent anywhere.`;
  if (d.request !== undefined && d.request !== null && typeof d.request !== 'string') return `"request" in the route block of "${name}" must be text.`;
  const params: Record<string, string> = {};
  if (d.params !== undefined && d.params !== null) {
    if (typeof d.params !== 'object' || Array.isArray(d.params)) return `"params" in the route block of "${name}" must map parameter names to values.`;
    for (const [k, v] of Object.entries(d.params as Record<string, unknown>)) {
      if (v === null || v === undefined || v === '') continue;
      if (typeof v === 'object') return `Parameter "${k}" in the route block of "${name}" must be a single value.`;
      params[k] = String(v);
    }
  }
  return { line: d.line.trim(), request: typeof d.request === 'string' ? d.request : undefined, params };
}

/** Questions a station put to a person: lines that start with `ASK:`. */
export function parseAsks(text: string): string[] {
  return [...text.matchAll(/^[\s>*_`-]*ASK[\s*_`]*:[\s*_`]*(.+?)[\s*_`]*$/gm)].map((m) => m[1]!.trim()).filter(Boolean);
}

export interface PacketExtras {
  /** Set when this packet is for one step of an `each` station. */
  step?: { index: number; total: number; step: Step };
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
    lines.push('', 'The work is split into steps. Earlier steps are already done and later ones follow. Do this step only.');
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
        lines.push('', `### \`${name}\``, '', exists(file) ? fenced(fs.readFileSync(file, 'utf8')) : '(not produced)');
      }
    } else {
      lines.push('Read these files before you start:');
      for (const name of inputs) lines.push(`- \`${name}\`: ${agentPath(run, artifactPath(run, name))}`);
    }
    lines.push('');
  }

  const prev = previousDir(run, station.id, attempt - 1);
  if (feedback.length > 0 || exists(prev)) {
    lines.push('## Feedback to address');
    lines.push('');
    lines.push('An earlier attempt at this station was sent back. Fix what the feedback names; keep what was fine.');
    if (exists(prev) && !target.cloud) {
      for (const f of fs.readdirSync(prev)) lines.push(`- Your earlier \`${f}\`: ${agentPath(run, path.join(prev, f))}`);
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
    for (const name of outputs) lines.push(`- \`${name}\`: ${agentPath(run, artifactPath(run, name))}`);
  }
  lines.push('');

  lines.push('## Rules');
  lines.push('');
  if (target.cloud) {
    if (workspace === 'write') lines.push('- You are working in your own clone of the repository. Change files there and commit your work to your branch. Do not open a pull request.');
    else lines.push('- You may read the repository, but do not change or commit anything.');
  } else if (workspace === 'write') lines.push(`- You may change files in the project at ${workDir(run)}.${run.checkout ? ' It is this run\'s own checkout, on its own branch: work only there, and do not switch branches.' : ''}`);
  else if (workspace === 'read') lines.push(`- You may read the project at ${workDir(run)}, but do not change its files.`);
  else lines.push('- Work only from the request and the inputs; do not read or change project files.');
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
