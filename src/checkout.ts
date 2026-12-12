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
  if (!git(c.root, ['status', '--porcelain'])) return false;
  git(c.root, ['add', '-A']);
  const subject = `${run.line.name}: ${run.request.split('\n')[0]!.slice(0, 60)}`;
  const identity = tryGit(c.root, ['config', 'user.email']) ? [] : ['-c', 'user.name=assembly-line', '-c', 'user.email=assembly-line@localhost'];
  git(c.root, [...identity, 'commit', '--quiet', '-m', `${subject}\n\nWork left uncommitted by assembly-line run ${run.id}.`]);
  return true;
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
