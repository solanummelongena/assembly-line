import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DEFAULT_CONFIG } from '../src/config.js';
import type { EngineDeps } from '../src/engine.js';
import { harnessSpecs, type InvokeRequest, type InvokeResult } from '../src/harness.js';
import type { Config } from '../src/types.js';
import { openProject, type Project } from '../src/app.js';

export interface Sandbox {
  root: string;
  project: string;
  home: string;
}

/** A throwaway project and user home, so tests never touch the real ones. */
export function sandbox(): Sandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asm-test-'));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(project, '.assembly-line', 'lines'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  process.env.ASM_HOME = home;
  return { root, project, home };
}

export function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

export function localLine(sb: Sandbox, name: string, yaml: string): void {
  write(path.join(sb.project, '.assembly-line', 'lines', `${name}.yaml`), yaml);
}

export function open(sb: Sandbox): Project {
  return openProject(sb.project);
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString();
}

export interface Call {
  station: string;
  harness: string;
  model?: string;
  workspace: string;
  prompt: string;
}

type Script = Record<string, string | string[] | ((call: Call, n: number) => string | Error)>;

/**
 * A fake harness. `script` maps a station id to what the harness "says": one reply,
 * a list of replies by attempt, or a function. Stations that write files get every
 * file the packet asks for, filled with the reply.
 */
export function fakeDeps(opts: { cfg?: Partial<Config>; installed?: string[]; script?: Script } = {}): EngineDeps & { calls: Call[] } {
  const cfg: Config = { ...structuredClone(DEFAULT_CONFIG), ...(opts.cfg ?? {}) } as Config;
  const specs = harnessSpecs(cfg);
  const installed = new Set(opts.installed ?? ['claude-code']);
  const calls: Call[] = [];
  const counts: Record<string, number> = {};
  const invoke = async (req: InvokeRequest): Promise<InvokeResult> => {
    const station = /station `([^`]+)`/.exec(req.prompt)?.[1] ?? '?';
    const n = (counts[station] = (counts[station] ?? 0) + 1);
    const call: Call = { station, harness: req.harness, model: req.model, workspace: req.workspace, prompt: req.prompt };
    calls.push(call);
    const entry = opts.script?.[station];
    let reply: string | Error =
      typeof entry === 'function' ? entry(call, n) : Array.isArray(entry) ? (entry[n - 1] ?? entry[entry.length - 1]!) : (entry ?? `output of ${station}`);
    const base = { stderr: '', durationMs: 1, argv: [] as string[] };
    if (reply instanceof Error) return { ...base, ok: false, stdout: '', exitCode: 1, error: reply.message };
    if (req.prompt.includes('Write these files')) {
      const section = req.prompt.split('## Outputs')[1]!.split('## Rules')[0]!;
      for (const m of section.matchAll(/^- `[^`]+`: (.+)$/gm)) write(m[1]!.trim(), reply);
    }
    return { ...base, ok: true, stdout: reply, exitCode: 0 };
  };
  return { cfg, specs, invoke, installed: (id) => installed.has(id), actor: 'tester', calls };
}
