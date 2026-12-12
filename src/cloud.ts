import { execFileSync } from 'node:child_process';
import type { CloudSpec } from './types.js';
import type { InvokeRequest, InvokeResult } from './harness.js';
import { collect } from './util.js';

// A hosted coding agent as a worker. It cannot see this machine: it clones the
// repository from its remote, works on its own branch and pushes it. So a station that
// changes files needs the work so far to be pushed, and afterwards this checkout is moved
// onto the branch the agent pushed, so later stations (and later agents) see its work.

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}

/** `git@github.com:acme/app.git` and friends as `https://github.com/acme/app`. */
export function repoUrl(remote: string): { url: string; slug: string } {
  let r = remote.trim();
  const ssh = /^(?:ssh:\/\/)?git@([^:/]+)[:/](.+)$/.exec(r);
  if (ssh) r = `https://${ssh[1]}/${ssh[2]}`;
  // Anything else (a path on disk, another protocol) is passed on as it is.
  if (!/^https?:\/\//.test(r)) return { url: r, slug: r };
  r = r.replace(/\.git$/, '').replace(/^(https?:\/\/)[^@/]+@/, '$1');
  return { url: r, slug: /^https?:\/\/[^/]+\/(.+)$/.exec(r)?.[1] ?? r };
}

/** Fill {placeholders}. A value that is only a placeholder with nothing to put in it is dropped. */
export function fill(value: unknown, vars: Record<string, string | undefined>): unknown {
  if (typeof value === 'string') {
    const only = /^\{([a-z_]+)\}$/.exec(value);
    if (only && only[1]! in vars) return vars[only[1]!];
    return value.replace(/\{([a-z_]+)\}/g, (whole, k: string) => (k in vars ? (vars[k] ?? '') : whole));
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, vars)).filter((v) => v !== undefined);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const filled = fill(v, vars);
      if (filled !== undefined) out[k] = filled;
    }
    return out;
  }
  return value;
}

function first(obj: unknown, path: string | undefined): string | undefined {
  if (!path) return undefined;
  const v = collect(obj, path)[0];
  return v === undefined || v === null ? undefined : String(v);
}

export function cloudKey(spec: CloudSpec): string | undefined {
  return process.env[spec.key_env] || undefined;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function invokeCloud(req: InvokeRequest): Promise<InvokeResult> {
  const spec = req.spec.cloud!;
  const name = req.spec.label ?? req.harness;
  const started = Date.now();
  const done = (over: Partial<InvokeResult>): InvokeResult => ({
    ok: false, stdout: '', stderr: '', exitCode: null, durationMs: Date.now() - started, argv: [], ...over,
  });
  const key = cloudKey(spec);
  if (!key) return done({ error: `${name} needs an API key in the environment variable ${spec.key_env}` });

  let repo: { url: string; slug: string };
  let ref: string;
  try {
    repo = repoUrl(git(req.cwd, ['remote', 'get-url', 'origin']));
    ref = git(req.cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (ref === 'HEAD') return done({ error: `${name} needs the project to be on a branch, not a detached commit` });
    const remoteHead = git(req.cwd, ['ls-remote', 'origin', `refs/heads/${ref}`]).split(/\s+/)[0] ?? '';
    if (!remoteHead) return done({ error: `${name} works from the git remote, and branch "${ref}" has not been pushed to origin` });
    if (req.workspace === 'write') {
      if (git(req.cwd, ['status', '--porcelain'])) {
        return done({ error: `${name} works from the git remote, so it would not see the uncommitted changes in this project. Commit and push them first` });
      }
      if (remoteHead !== git(req.cwd, ['rev-parse', 'HEAD'])) {
        return done({ error: `${name} works from the git remote, and branch "${ref}" has commits that are not pushed. Push them first` });
      }
    }
  } catch (e) {
    return done({ error: `${name} needs a git repository with an "origin" remote: ${(e as Error).message.split('\n')[0]}` });
  }

  const vars: Record<string, string | undefined> = {
    prompt: req.prompt, repo: repo.url, repo_slug: repo.slug, ref, branch: req.branch ?? `asm/${Date.now()}`, model: req.model,
  };
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
  if (spec.auth_header) headers[spec.auth_header] = key;
  else headers.authorization = spec.auth === 'basic' ? `Basic ${Buffer.from(`${key}:`).toString('base64')}` : `Bearer ${key}`;
  const call = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const res = await fetch(spec.base_url.replace(/\/$/, '') + String(fill(path, vars)), {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  };

  try {
    const job = await call('POST', spec.start.path, fill(spec.start.body, vars));
    vars.id = first(job, spec.id);
    if (!vars.id) return done({ error: `${name} did not return a job id (looked for "${spec.id}")` });
    const interval = Math.max(0.01, spec.poll.interval_seconds ?? 20) * 1000;
    let state: unknown = job;
    for (;;) {
      const status = first(state, spec.status) ?? '';
      if (spec.done.includes(status)) break;
      if ((spec.failed ?? []).includes(status)) {
        return done({ exitCode: 1, error: `${name} job ${vars.id} ended as ${status}${first(state, spec.summary) ? `: ${first(state, spec.summary)}` : ''}` });
      }
      if (req.signal?.aborted) {
        return done({ error: `stopped waiting because the run was cancelled (${name} job ${vars.id} may still be running there)` });
      }
      if (Date.now() - started > req.timeoutMs) {
        return done({ timedOut: true, error: `stopped after ${Math.round(req.timeoutMs / 60000)} minutes without finishing (${name} job ${vars.id})` });
      }
      await sleep(interval);
      state = await call('GET', spec.poll.path);
    }

    let reply = first(state, spec.summary) ?? '';
    if (spec.reply) {
      const data = await call('GET', spec.reply.path);
      const at = spec.reply.text.lastIndexOf('.');
      const items = at > 0 ? collect(data, spec.reply.text.slice(0, at)) : [data];
      const field = at > 0 ? spec.reply.text.slice(at + 1) : spec.reply.text;
      const texts = items
        .filter((m) => Object.entries(spec.reply!.where ?? {}).every(([k, v]) => (m as Record<string, unknown>)?.[k] === v))
        .map((m) => (m as Record<string, unknown>)?.[field])
        .filter((t): t is string => typeof t === 'string' && t.trim().length > 0);
      if (texts.length) reply = texts[texts.length - 1]!;
    }

    const notes: string[] = [];
    const link = first(state, spec.link);
    if (link) notes.push(`job: ${link}`);
    if (req.workspace === 'write') {
      const branch = first(state, spec.branch) ?? vars.branch!;
      try {
        git(req.cwd, ['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
        git(req.cwd, ['checkout', '--quiet', '-B', branch, '--track', `origin/${branch}`]);
        notes.push(`this checkout is now on the agent's branch "${branch}"`);
      } catch (e) {
        return done({ exitCode: 1, stdout: reply, error: `${name} finished, but its branch "${branch}" could not be fetched: ${(e as Error).message.split('\n')[0]}` });
      }
    }
    return done({ ok: true, exitCode: 0, stdout: reply, stderr: notes.join('\n') });
  } catch (e) {
    return done({ exitCode: 1, error: `${name}: ${(e as Error).message}` });
  }
}
