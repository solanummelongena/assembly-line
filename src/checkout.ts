import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { CheckoutSettings, RunCheckout, RunState } from './types.js';
import { UserError, exists, homeDir, slugify } from './util.js';

// A run can work in its own checkout: a git worktree on a branch of its own, made from the
// project's repository when the run starts. Runs then never touch each other's files or
// yours, so several can be worked on at once. The run's state (artifacts, packets, log)
// stays in the project's own `.assembly-line/runs`, where every run is listed.

const POINTER = '.asm-project';
// Same name as STAGE in store.ts, which imports this file.
const STAGE = '.asm-run';

function git(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  } catch (e) {
    const err = e as Error & { stderr?: Buffer };
    throw new UserError(`git ${args[0]} failed in ${cwd}: ${(err.stderr?.toString().trim() || err.message).split('\n').pop()}`);
  }
}

function tryGit(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return undefined;
  }
}

/** Git needs a name for the commits it makes; a machine without one configured still gets them made. */
function ident(dir: string): string[] {
  return tryGit(dir, ['config', 'user.email']) ? [] : ['-c', 'user.name=assembly-line', '-c', 'user.email=assembly-line@localhost'];
}

/** Commit everything changed in a folder. False when there was nothing to commit. */
export function commitAll(dir: string, message: string): boolean {
  if (!git(dir, ['status', '--porcelain'])) return false;
  git(dir, ['add', '-A']);
  git(dir, [...ident(dir), 'commit', '--quiet', '-m', message]);
  return true;
}

/** Where a project's run checkouts are kept: outside the project, so its own tools never see them. */
export function checkoutRoot(projectDir: string, settings: CheckoutSettings = {}): string {
  if (settings.root) return path.resolve(projectDir, settings.root);
  const key = `${slugify(path.basename(projectDir), 24) || 'project'}-${crypto.createHash('sha256').update(path.resolve(projectDir)).digest('hex').slice(0, 8)}`;
  return path.join(homeDir(), 'checkouts', key);
}

const mainCache = new Map<string, string>();

/**
 * The project a folder belongs to. For a folder inside a run's checkout that is the
 * project the checkout was made from, so `asm` commands a station runs there still see
 * every run. For any other folder it is the folder itself.
 */
export function mainProjectOf(dir: string): string {
  const start = path.resolve(dir);
  const cached = mainCache.get(start);
  if (cached) return cached;
  let found = start;
  for (let top = start; ; top = path.dirname(top)) {
    const pointer = path.join(path.dirname(top), POINTER);
    if (fs.existsSync(path.join(top, '.git')) && fs.existsSync(pointer)) {
      const main = fs.readFileSync(pointer, 'utf8').trim();
      if (main) found = path.join(main, path.relative(top, start));
      break;
    }
    if (path.dirname(top) === top) break;
  }
  mainCache.set(start, found);
  return found;
}

/** The copy of a run's artifacts inside its checkout is never committed: excluded for this clone only, in no tracked file. */
function keepOutOfGit(repo: string): void {
  const common = tryGit(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common) return;
  const file = path.join(common, 'info', 'exclude');
  const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (have.split('\n').includes(`/${STAGE}/`)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${have}${have && !have.endsWith('\n') ? '\n' : ''}/${STAGE}/\n`);
}

/** Make a checkout for a run: a new branch `asm/<run>` in a new worktree, starting from `base`. */
export function createCheckout(from: string, runId: string, settings: CheckoutSettings = {}): RunCheckout {
  // A run started from inside another run's checkout still branches off the project itself.
  const projectDir = mainProjectOf(from);
  const top = tryGit(projectDir, ['rev-parse', '--show-toplevel']);
  if (!top) throw new UserError(`A run can only have its own checkout in a git repository, and ${projectDir} is not in one. Run "git init" and commit, or use the shared checkout.`);
  const baseRef = settings.base ?? 'HEAD';
  const base = tryGit(top, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]);
  if (!base) {
    throw new UserError(
      baseRef === 'HEAD'
        ? 'A run\'s own checkout starts from the last commit, and this repository has none yet. Commit first, or use the shared checkout.'
        : `A run's own checkout starts from "${baseRef}", which this repository does not have.`,
    );
  }
  // Updating and merging follow a branch. A run started from a tag or a commit has none.
  const baseBranch =
    baseRef === 'HEAD'
      ? tryGit(top, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
      : tryGit(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${baseRef}`]) || tryGit(top, ['rev-parse', '--verify', '--quiet', `refs/remotes/${baseRef}`])
        ? baseRef
        : undefined;
  const root = checkoutRoot(top, settings);
  const worktree = path.join(root, runId);
  const branch = `asm/${runId}`;
  fs.mkdirSync(root, { recursive: true });
  // The pointer holds the repository's top folder; mainProjectOf adds the path below it.
  fs.writeFileSync(path.join(root, POINTER), `${fs.realpathSync(top)}\n`);
  git(top, ['worktree', 'add', '--quiet', '-b', branch, worktree, base]);
  keepOutOfGit(top);
  const real = fs.realpathSync(worktree);
  const dirty = (tryGit(top, ['status', '--porcelain']) ?? '').split('\n').some((l) => l.trim() && !l.includes('.assembly-line/runs'));
  return {
    dir: path.join(real, path.relative(fs.realpathSync(top), fs.realpathSync(projectDir))),
    root: real,
    branch,
    base,
    baseRef,
    ...(baseBranch ? { baseBranch } : {}),
    ...(settings.update || settings.when_done === 'merge' ? { update: true } : {}),
    ...(settings.when_done === 'merge' ? { whenDone: 'merge' as const } : {}),
    ...(settings.setup ? { setup: settings.setup } : { ready: true }),
    ...(dirty ? { uncommitted: true } : {}),
  };
}

function repoOf(run: RunState): string | undefined {
  return tryGit(run.projectDir, ['rev-parse', '--show-toplevel']);
}

/** Commit whatever a run left uncommitted in its checkout, so removing the checkout loses nothing. */
function saveWork(run: RunState): boolean {
  const c = run.checkout!;
  // The copy of the run's artifacts is ignored (see keepOutOfGit), so it is neither listed nor added.
  const subject = `${run.line.name}: ${run.request.split('\n')[0]!.slice(0, 60)}`;
  return commitAll(c.root, `${subject}\n\nWork left uncommitted by assembly-line run ${run.id}.`);
}

function unmerged(dir: string): string[] {
  return (tryGit(dir, ['diff', '--name-only', '--diff-filter=U']) ?? '').split('\n').filter(Boolean);
}

function hasMarkers(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  return /^(<{7} |>{7} )/m.test(fs.readFileSync(file, 'utf8'));
}

export type SyncResult =
  /** The run's branch holds everything on the branch it started from. */
  | { state: 'current'; settled?: boolean }
  | { state: 'merged'; from: string; commits: number }
  /** The two changed the same places. With `leave`, the files hold both versions between conflict markers. */
  | { state: 'conflict'; from: string; files: string[]; left: boolean }
  | { state: 'none'; why: string };

/**
 * Merge what has landed on the branch a run started from into the run's own branch.
 * On a clash, `leave` keeps the half-done merge in the checkout for the builder to settle;
 * the next call finishes it once the conflict markers are gone.
 */
export function syncWithBase(run: RunState, opts: { leave?: boolean } = {}): SyncResult {
  const c = run.checkout!;
  const from = c.baseBranch;
  if (!from) return { state: 'none', why: `the run started from "${c.baseRef}", which is not a branch` };
  let settled = false;
  if (tryGit(c.root, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])) {
    const files = [...new Set([...(c.conflicts ?? []), ...unmerged(c.root)])].filter((f) => hasMarkers(path.join(c.root, f)));
    if (files.length) {
      if (opts.leave) return { state: 'conflict', from, files, left: true };
      git(c.root, ['merge', '--abort']);
      c.conflicts = undefined;
      return { state: 'conflict', from, files, left: false };
    }
    git(c.root, ['add', '-A']);
    git(c.root, [...ident(c.root), 'commit', '--quiet', '--no-edit']);
    c.conflicts = undefined;
    settled = true;
  }
  // A branch of a remote is fetched first, as far as the network allows.
  if (!tryGit(c.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${from}`]) && from.includes('/')) {
    const [remote, ...rest] = from.split('/');
    tryGit(c.root, ['fetch', '--quiet', remote!, rest.join('/')]);
  }
  const tip = tryGit(c.root, ['rev-parse', '--verify', '--quiet', `${from}^{commit}`]);
  if (!tip) return { state: 'none', why: `branch "${from}" no longer exists` };
  const behind = Number(git(c.root, ['rev-list', '--count', `HEAD..${tip}`]));
  if (behind === 0) return { state: 'current', ...(settled ? { settled } : {}) };
  commitAll(c.root, `${run.line.name}: work so far\n\nCommitted by assembly-line run ${run.id} before merging ${from}.`);
  try {
    execFileSync('git', [...ident(c.root), 'merge', '--no-ff', '--no-edit', '-m', `Merge ${from} into ${c.branch}`, tip], { cwd: c.root, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const files = unmerged(c.root);
    if (!files.length) {
      tryGit(c.root, ['merge', '--abort']);
      const err = e as Error & { stderr?: Buffer; stdout?: Buffer };
      throw new UserError(`git could not merge ${from} into ${c.branch}: ${(err.stderr?.toString().trim() || err.stdout?.toString().trim() || err.message).split('\n').pop()}`);
    }
    if (opts.leave) {
      c.conflicts = files;
      return { state: 'conflict', from, files, left: true };
    }
    git(c.root, ['merge', '--abort']);
    return { state: 'conflict', from, files, left: false };
  }
  return { state: 'merged', from, commits: behind };
}

/**
 * Move the branch a run started from up to the run's finished work. Only ever a
 * fast-forward: if that branch has moved since the run was last brought up to date,
 * nothing changes and the reason is returned.
 */
export function landOnBase(run: RunState, branch: string): { merged: string } | { notMerged: string } {
  const c = run.checkout!;
  const repo = repoOf(run);
  const base = c.baseBranch;
  if (!repo) return { notMerged: `${run.projectDir} is no longer a git repository` };
  if (!base) return { notMerged: `the run started from "${c.baseRef}", which is not a branch` };
  if (!tryGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${base}`])) return { notMerged: `"${base}" is a branch of a remote; push ${branch} and merge it there` };
  const tip = tryGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (!tip) return { notMerged: `branch ${branch} is gone` };
  const old = git(repo, ['rev-parse', `refs/heads/${base}`]);
  if (old === tip) return { merged: base };
  if (tryGit(repo, ['merge-base', '--is-ancestor', old, tip]) === undefined) return { notMerged: `${base} moved on while the run was finishing; "asm checkout update ${run.id}" brings the run up to date and tries again` };
  // Where the branch is checked out, its files must move with it.
  const trees = (tryGit(repo, ['worktree', 'list', '--porcelain']) ?? '').split('\n\n');
  const holder = trees.find((t) => t.split('\n').includes(`branch refs/heads/${base}`));
  const dir = holder?.split('\n').find((l) => l.startsWith('worktree '))?.slice('worktree '.length);
  try {
    if (dir) execFileSync('git', ['merge', '--ff-only', '--quiet', tip], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    else execFileSync('git', ['update-ref', `refs/heads/${base}`, tip, old], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const err = e as Error & { stderr?: Buffer };
    const why = (err.stderr?.toString().trim() || err.message).split('\n').filter((l) => !/^(Aborting|Updating)/.test(l.trim()))[0] ?? 'git refused';
    return { notMerged: `${base} could not be moved up to ${branch}: ${why.replace(/^error: /, '')}` };
  }
  return { merged: base };
}

export interface StepTree {
  root: string;
  dir: string;
  branch: string;
}

/** A copy of a run's checkout for one step, so several steps can change files at the same time. */
export function addStepTree(run: RunState, n: number): StepTree {
  const c = run.checkout!;
  const parent = path.join(path.dirname(c.root), `${run.id}.steps`);
  const root = path.join(parent, String(n));
  const branch = `asm/${run.id}-s${n}`;
  // Leftovers of an attempt that was interrupted.
  if (exists(root)) {
    tryGit(c.root, ['worktree', 'remove', '--force', root]);
    fs.rmSync(root, { recursive: true, force: true });
  }
  tryGit(c.root, ['worktree', 'prune']);
  tryGit(c.root, ['branch', '-D', branch]);
  fs.mkdirSync(parent, { recursive: true });
  fs.copyFileSync(path.join(path.dirname(c.root), POINTER), path.join(parent, POINTER));
  git(c.root, ['worktree', 'add', '--quiet', '-b', branch, root, 'HEAD']);
  const real = fs.realpathSync(root);
  return { root: real, dir: path.join(real, path.relative(c.root, c.dir)), branch };
}

/** Bring a step's work into the run's checkout. On a clash with another step nothing is brought in. */
export function landStep(run: RunState, tree: StepTree, message: string): { ok: true; changed: boolean } | { ok: false; files: string[] } {
  const c = run.checkout!;
  commitAll(tree.root, message);
  if (Number(git(c.root, ['rev-list', '--count', `HEAD..${tree.branch}`])) === 0) return { ok: true, changed: false };
  try {
    execFileSync('git', [...ident(c.root), 'merge', '--no-ff', '--no-edit', '-m', message, tree.branch], { cwd: c.root, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    const files = unmerged(c.root);
    tryGit(c.root, ['merge', '--abort']);
    return { ok: false, files };
  }
  return { ok: true, changed: true };
}

export function dropStepTree(run: RunState, tree: StepTree): void {
  const c = run.checkout!;
  tryGit(c.root, ['worktree', 'remove', '--force', tree.root]);
  fs.rmSync(tree.root, { recursive: true, force: true });
  tryGit(c.root, ['worktree', 'prune']);
  tryGit(c.root, ['branch', '-D', tree.branch]);
  // The folder that held the copies goes with the last of them.
  const parent = path.dirname(tree.root);
  try {
    if (fs.readdirSync(parent).every((name) => name === POINTER)) fs.rmSync(parent, { recursive: true, force: true });
  } catch {
    // Already gone.
  }
}

/**
 * Finish with a run's checkout. Uncommitted work is committed to the run's branch, the
 * worktree is removed unless `keep` is set, and a branch with nothing new on it is deleted.
 */
export function closeCheckout(run: RunState, opts: { keep?: boolean } = {}): NonNullable<RunCheckout['closed']> {
  const c = run.checkout!;
  const repo = repoOf(run);
  if (!repo || !exists(c.root)) return { commits: 0, removed: true };
  keepOutOfGit(repo);
  const saved = saveWork(run);
  const commits = Number(git(c.root, ['rev-list', '--count', `${c.base}..HEAD`]));
  const current = git(c.root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = current === 'HEAD' ? c.branch : current;
  if (opts.keep) return { branch: commits ? branch : undefined, commits, saved, removed: false };
  git(repo, ['worktree', 'remove', '--force', c.root]);
  if (commits === 0) tryGit(repo, ['branch', '-D', c.branch]);
  return { branch: commits ? branch : undefined, commits, saved, removed: true };
}

/**
 * Put back the checkout of a run that is being picked up again after its checkout was
 * removed: the same folder, on the branch that kept its work (or a fresh one from the base).
 */
export function reopenCheckout(run: RunState): boolean {
  const c = run.checkout!;
  if (exists(c.root)) return false;
  const repo = repoOf(run);
  if (!repo) throw new UserError(`Run ${run.id} had its own checkout, and ${run.projectDir} is no longer a git repository.`);
  tryGit(repo, ['worktree', 'prune']);
  fs.mkdirSync(path.dirname(c.root), { recursive: true });
  const branch = c.closed?.branch ?? c.branch;
  if (tryGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])) git(repo, ['worktree', 'add', '--quiet', c.root, branch]);
  else git(repo, ['worktree', 'add', '--quiet', '-b', c.branch, c.root, c.base]);
  keepOutOfGit(repo);
  c.closed = undefined;
  // What the setup command installed went with the old folder.
  if (c.setup) c.ready = false;
  return true;
}

export interface CheckoutInfo {
  run: string;
  line: string;
  status: string;
  dir: string;
  branch: string;
}

/** Checkouts that still exist on disk, given every run of a project. */
export function openCheckouts(runs: RunState[]): CheckoutInfo[] {
  return runs
    .filter((r) => r.checkout && !r.checkout.closed?.removed && exists(r.checkout.root))
    .map((r) => ({ run: r.id, line: r.line.name, status: r.status, dir: r.checkout!.dir, branch: r.checkout!.branch }));
}
