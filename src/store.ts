import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { RunEvent, RunState } from './types.js';
import { UserError, exists, nowIso, slugify } from './util.js';

// A run lives entirely in files under the project, so any harness, a person,
// or a later session can pick it up:
//   .assembly-line/runs/<id>/run.json       state
//   .assembly-line/runs/<id>/events.jsonl   audit trail, one event per line
//   .assembly-line/runs/<id>/artifacts/     what stations produce
//   .assembly-line/runs/<id>/packets/       the exact instructions each station was given

export function runsDir(projectDir: string): string {
  return path.join(projectDir, '.assembly-line', 'runs');
}

export function runDir(projectDir: string, id: string): string {
  return path.join(runsDir(projectDir), id);
}

export function artifactsDir(run: RunState): string {
  return path.join(runDir(run.projectDir, run.id), 'artifacts');
}

export function artifactPath(run: RunState, name: string): string {
  return path.join(artifactsDir(run), name);
}

export function packetPath(run: RunState, stationId: string): string {
  return path.join(runDir(run.projectDir, run.id), 'packets', `${stationId}.md`);
}

export function newRunId(request: string): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${stamp}-${slugify(request, 24)}-${crypto.randomBytes(2).toString('hex')}`;
}

export function saveRun(run: RunState): void {
  run.updatedAt = nowIso();
  const dir = runDir(run.projectDir, run.id);
  fs.mkdirSync(path.join(dir, 'artifacts'), { recursive: true });
  const tmp = path.join(dir, 'run.json.tmp');
  fs.writeFileSync(tmp, JSON.stringify(run, null, 2));
  fs.renameSync(tmp, path.join(dir, 'run.json'));
}

export function logEvent(run: RunState, event: Omit<RunEvent, 'ts'>): void {
  const dir = runDir(run.projectDir, run.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ ts: nowIso(), ...event }) + '\n');
}

export function readEvents(projectDir: string, id: string): RunEvent[] {
  const file = path.join(runDir(projectDir, id), 'events.jsonl');
  if (!exists(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as RunEvent);
}

/** What harnesses reported spending in this project since a point in time, in US dollars. */
export function spentSince(projectDir: string, since: Date): number {
  let total = 0;
  for (const id of listRunIds(projectDir)) {
    const file = path.join(runDir(projectDir, id), 'events.jsonl');
    if (!exists(file) || fs.statSync(file).mtime < since) continue;
    for (const e of readEvents(projectDir, id)) {
      const cost = e.type === 'harness.finished' ? e.data?.costUsd : undefined;
      if (typeof cost === 'number' && new Date(e.ts) >= since) total += cost;
    }
  }
  return total;
}

export function listRunIds(projectDir: string): string[] {
  const dir = runsDir(projectDir);
  if (!exists(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && exists(path.join(dir, e.name, 'run.json')))
    .map((e) => e.name)
    .sort();
}

/** Load a run by full id, unique prefix, or (when `idOrPrefix` is empty) the most recent one. */
export function loadRun(projectDir: string, idOrPrefix?: string): RunState {
  const ids = listRunIds(projectDir);
  if (ids.length === 0) throw new UserError('There are no runs in this project yet. Start one with "asm run <line> <request>".');
  let id: string;
  if (!idOrPrefix || idOrPrefix === 'latest') {
    id = ids[ids.length - 1]!;
  } else {
    const hits = ids.filter((x) => x === idOrPrefix || x.startsWith(idOrPrefix) || x.includes(idOrPrefix));
    const exact = hits.find((x) => x === idOrPrefix);
    if (!exact && hits.length !== 1) {
      throw new UserError(hits.length === 0 ? `No run matches "${idOrPrefix}"` : `"${idOrPrefix}" matches several runs:\n  ${hits.join('\n  ')}`);
    }
    id = exact ?? hits[0]!;
  }
  const run = JSON.parse(fs.readFileSync(path.join(runDir(projectDir, id), 'run.json'), 'utf8')) as RunState;
  // The project may have been moved or cloned elsewhere since the run started.
  run.projectDir = projectDir;
  return run;
}
