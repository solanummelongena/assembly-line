import fs from 'node:fs';
import path from 'node:path';
import type { Feedback, RunState, Station, Target } from './types.js';
import { artifactPath, artifactsDir } from './store.js';
import { exists, interpolate } from './util.js';

/** True when the engine takes the harness's final message as the station's single output file. */
export function capturesReply(station: Station, target: Target): boolean {
  return target.harness !== 'host' && (station.workspace ?? 'read') !== 'write' && (station.outputs?.length ?? 0) === 1;
}

/** Where a station's earlier outputs are kept when the station is run again. */
export function previousDir(run: RunState, stationId: string, attempt: number): string {
  return path.join(artifactsDir(run), '.previous', `${stationId}-${attempt}`);
}

/**
 * The work packet: everything one station needs, as plain Markdown.
 * It is the same text whether a headless harness, the host session or a person reads it.
 */
export function buildPacket(run: RunState, station: Station, target: Target, attempt: number, feedback: Feedback[]): string {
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
  lines.push(interpolate(station.instructions ?? '', run.params, run.request).trim());
  lines.push('');

  if (station.inputs?.length) {
    lines.push('## Inputs');
    lines.push('');
    lines.push('Read these files before you start:');
    for (const name of station.inputs) lines.push(`- \`${name}\`: ${artifactPath(run, name)}`);
    lines.push('');
  }

  const prev = previousDir(run, station.id, attempt - 1);
  if (feedback.length > 0 || exists(prev)) {
    lines.push('## Feedback to address');
    lines.push('');
    lines.push('An earlier attempt at this station was sent back. Fix what the feedback names; keep what was fine.');
    if (exists(prev)) {
      for (const f of fs.readdirSync(prev)) lines.push(`- Your earlier \`${f}\`: ${path.join(prev, f)}`);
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
  if (outputs.length === 0) {
    lines.push('This station produces no files. Finish with a short summary of what you did.');
  } else if (capturesReply(station, target)) {
    lines.push(`Reply with the complete content of \`${outputs[0]}\` as your final message, and nothing else. Do not write it to a file; it is saved for you.`);
  } else {
    lines.push('Write these files, creating folders as needed:');
    for (const name of outputs) lines.push(`- \`${name}\`: ${artifactPath(run, name)}`);
  }
  lines.push('');

  lines.push('## Rules');
  lines.push('');
  if (workspace === 'write') lines.push(`- You may change files in the project at ${run.projectDir}.`);
  else if (workspace === 'read') lines.push(`- You may read the project at ${run.projectDir}, but do not change its files.`);
  else lines.push('- Work only from the request and the inputs; do not read or change project files.');
  if (station.verdict) {
    lines.push('- You are judging work, not doing it. Do not fix what you find; report it.');
    lines.push('- End your output with a line that is exactly `VERDICT: APPROVE` or `VERDICT: REVISE`.');
    lines.push('- Use REVISE only for problems that must be fixed, and list each one so it can be acted on.');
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
