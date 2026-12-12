import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { RunEvent, RunState } from './types.js';
import { mainProjectOf } from './checkout.js';
import { UserError, exists, nowIso, slugify } from './util.js';

// A run lives entirely in files under the project, so any harness, a person,
// or a later session can pick it up:
//   .assembly-line/runs/<id>/run.json       state
//   .assembly-line/runs/<id>/events.jsonl   audit trail, one event per line
//   .assembly-line/runs/<id>/artifacts/     what stations produce
//   .assembly-line/runs/<id>/packets/       the exact instructions each station was given

/** Where a run's stations work: its own checkout if it has one, else the project folder. */
export function workDir(run: RunState): string {
  return run.checkout?.dir ?? run.projectDir;
}

export function runsDir(projectDir: string): string {
  // A command run inside a run's own checkout still reads and writes the project's runs.
  return path.join(mainProjectOf(projectDir), '.assembly-line', 'runs');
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

/**
 * Harnesses only let an agent write inside its working folder. A run that works in its own
 * checkout therefore gets a copy of its artifacts inside that checkout: agents read and
 * write the copy, and what they wrote is copied back when they finish. The project's
 * `.assembly-line/runs/<id>/artifacts` stays the place everything else reads.
 */
export function stagedArtifactsDir(run: RunState, root?: string): string | undefined {
  // `root`: a working copy of the run's checkout that one step is done in.
  if (root) return path.join(root, STAGE, 'artifacts');
  const c = run.checkout;
  return c && !c.closed?.removed && fs.existsSync(c.root) ? path.join(c.root, STAGE, 'artifacts') : undefined;
}

/** Folder inside a run's checkout that holds the copy. Kept out of git by the checkout. */
export const STAGE = '.asm-run';

/** The path an agent station is given for an artifact. */
export function agentPath(run: RunState, file: string, root?: string): string {
  const staged = stagedArtifactsDir(run, root);
  const home = artifactsDir(run);
  return staged && (file === home || file.startsWith(home + path.sep)) ? path.join(staged, path.relative(home, file)) : file;
}

/** Copy every file that is missing or older at the destination, keeping its timestamp. */
function copyNewer(from: string, to: string): void {
  if (!fs.existsSync(from)) return;
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, entry.name);
    const b = path.join(to, entry.name);
    if (entry.isDirectory()) copyNewer(a, b);
    else if (entry.isFile()) {
      const sa = fs.statSync(a);
      const sb = fs.existsSync(b) ? fs.statSync(b) : undefined;
      // Whole milliseconds: that is what a copied timestamp keeps.
      if (sb && Math.floor(sb.mtimeMs) >= Math.floor(sa.mtimeMs)) continue;
      fs.mkdirSync(to, { recursive: true });
      fs.copyFileSync(a, b);
      fs.utimesSync(b, sa.atime, sa.mtime);
    }
  }
}

/** Before an agent works: bring the checkout's copy up to date. `fresh` names outputs that must not linger from an earlier attempt. */
export function stageArtifacts(run: RunState, fresh: string[] = [], root?: string): void {
  const staged = stagedArtifactsDir(run, root);
  if (!staged) return;
  for (const name of fresh) if (!fs.existsSync(artifactPath(run, name))) fs.rmSync(path.join(staged, name), { force: true });
  fs.mkdirSync(staged, { recursive: true });
  copyNewer(artifactsDir(run), staged);
}

/** After an agent worked: take what it wrote in the checkout's copy. */
export function collectArtifacts(run: RunState, root?: string): void {
  const staged = stagedArtifactsDir(run, root);
  if (staged) copyNewer(staged, artifactsDir(run));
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
  run.projectDir = mainProjectOf(projectDir);
  return run;
}
