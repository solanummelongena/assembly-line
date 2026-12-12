import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';

/** An error whose message is meant for the user, without a stack trace. */
export class UserError extends Error {}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Objects merge key by key; arrays and scalars from `over` replace those in `base`. */
export function deepMerge<T>(base: T, over: unknown): T {
  if (!isObject(base) || !isObject(over)) return (over === undefined ? base : over) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue;
    out[k] = k in out ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

/** Leaf paths of an object, e.g. { a: { b: 1 } } -> { 'a.b': 1 }. Arrays count as leaves. */
export function leafPaths(obj: unknown, prefix = ''): Record<string, unknown> {
  if (!isObject(obj)) return prefix ? { [prefix]: obj } : {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    Object.assign(out, leafPaths(v, prefix ? `${prefix}.${k}` : k));
  }
  return out;
}

export function getPath(obj: unknown, dotted: string): unknown {
  let cur: unknown = obj;
  for (const part of dotted.split('.')) {
    if (!isObject(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

/** Every value at a dotted path, where `*` stands for any key or list item. */
export function collect(obj: unknown, dotted: string): unknown[] {
  let cur: unknown[] = [obj];
  for (const part of dotted.split('.')) {
    const next: unknown[] = [];
    for (const item of cur) {
      if (Array.isArray(item)) {
        if (part === '*') next.push(...item);
        else if (/^\d+$/.test(part) && item[Number(part)] !== undefined) next.push(item[Number(part)]);
      } else if (isObject(item)) {
        if (part === '*') next.push(...Object.values(item));
        else if (item[part] !== undefined) next.push(item[part]);
      }
    }
    cur = next;
  }
  return cur;
}

/** Match a name against a pattern where `*` stands for any run of characters. Case is ignored. */
export function globMatch(pattern: string, value: string): boolean {
  const escaped = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${escaped}$`, 'i').test(value);
}

/** A dollar amount, with more digits for small sums. */
export function money(n: number): string {
  if (n >= 1 || n === 0) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(4).replace(/0{1,2}$/, '')}`;
}

export function readYaml<T = unknown>(file: string): T {
  try {
    return YAML.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch (e) {
    throw new UserError(`Cannot read ${file}: ${(e as Error).message}`);
  }
}

export function writeYaml(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, YAML.stringify(data, { lineWidth: 0 }));
}

export function writeFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

export function exists(p: string): boolean {
  return fs.existsSync(p);
}

export function slugify(s: string, max = 32): string {
  const slug = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
  return slug || 'run';
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Replace `{{params.x}}` and `{{request}}`. Unknown placeholders are left as written. */
export function interpolate(text: string, params: Record<string, string>, request?: string): string {
  return text.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (whole, key: string) => {
    if (key === 'request') return request ?? whole;
    if (key.startsWith('params.')) {
      const v = params[key.slice('params.'.length)];
      return v === undefined ? whole : v;
    }
    return whole;
  });
}

export function placeholders(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\{\{\s*params\.([a-zA-Z0-9_-]+)\s*\}\}/g)) out.push(m[1]!);
  return out;
}

/** Per-user state: config and cloned catalogs. `ASM_HOME` overrides it (used by tests). */
export function homeDir(): string {
  return process.env.ASM_HOME ?? path.join(os.homedir(), '.assembly-line');
}

/** The built-in catalog that ships with the package. */
export function builtinCatalogDir(): string {
  let dir = import.meta.dirname;
  for (let i = 0; i < 4; i++) {
    const candidate = path.join(dir, 'catalog', 'catalog.yaml');
    if (fs.existsSync(candidate)) return path.dirname(candidate);
    dir = path.dirname(dir);
  }
  throw new Error('built-in catalog not found next to the package');
}

/** The project root: the nearest ancestor with `.assembly-line/`, else the git root, else cwd. */
export function findProjectDir(start = process.cwd()): string {
  let dir = path.resolve(start);
  let gitRoot: string | undefined;
  for (;;) {
    if (fs.existsSync(path.join(dir, '.assembly-line'))) return dir;
    if (!gitRoot && fs.existsSync(path.join(dir, '.git'))) gitRoot = dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return gitRoot ?? path.resolve(start);
}

export function whoami(cwd: string): string {
  try {
    const email = execFileSync('git', ['config', 'user.email'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
    if (email) return email;
  } catch {
    // not a git repo, or git missing
  }
  return process.env.USER ?? process.env.USERNAME ?? 'unknown';
}

/** Find an executable on PATH without running it. */
export function which(bin: string): string | undefined {
  const exts = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, bin + ext);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        if (fs.statSync(full).isFile()) return full;
      } catch {
        // keep looking
      }
    }
  }
  return undefined;
}

/**
 * A folder holding an `asm` command that runs this copy of the program, so a line's shell
 * stations can call `asm` even when it was started as `node .../cli.js` and is not on PATH.
 */
export function asmBinDir(): string | undefined {
  if (process.platform === 'win32') return undefined;
  const cli = path.join(import.meta.dirname, 'cli.js');
  if (!fs.existsSync(cli)) return undefined;
  const dir = path.join(homeDir(), 'bin');
  const file = path.join(dir, 'asm');
  const text = `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} "$@"\n`;
  try {
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, text, { mode: 0o755 });
    }
    return dir;
  } catch {
    return undefined;
  }
}

export function copyDir(from: string, to: string): void {
  fs.cpSync(from, to, { recursive: true });
}
