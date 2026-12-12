import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { CatalogEntry, LineDoc } from './types.js';
import { UserError, builtinCatalogDir, exists, homeDir, readYaml } from './util.js';

export type Scope = 'builtin' | 'user' | 'repo';

export interface Catalog {
  name: string;
  dir: string;
  source: string;
  ref?: string;
  scope: Scope;
  git: boolean;
  /** False when the folder is missing or a clone failed; `problem` says why. */
  available: boolean;
  problem?: string;
  description?: string;
  owner?: string;
}

export interface TemplateInfo {
  catalog: string;
  name: string;
  ref: string;
  dir: string;
  file: string;
  version?: string;
  description?: string;
  audience?: string[];
  owner?: string;
  extends?: string;
}

const NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;

export function checkName(kind: string, name: string): void {
  if (!NAME_RE.test(name)) {
    throw new UserError(`${kind} name "${name}" must be lowercase letters, digits, dots, dashes or underscores`);
  }
}

export function isGitSource(source: string): boolean {
  return /^(https?:\/\/|git@|ssh:\/\/|git:\/\/|file:\/\/)/.test(source) || source.endsWith('.git');
}

function git(args: string[], cwd?: string): string {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}

function cloneDir(name: string): string {
  return path.join(homeDir(), 'catalogs', name);
}

/** Clone a git catalog if it has not been fetched yet. */
function ensureCloned(entry: CatalogEntry): string {
  const dir = cloneDir(entry.name);
  if (exists(path.join(dir, '.git'))) return dir;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  process.stderr.write(`Fetching catalog "${entry.name}" from ${entry.source}\n`);
  const args = ['clone', '--quiet', '--depth', '1'];
  if (entry.ref) args.push('--branch', entry.ref);
  args.push(entry.source, dir);
  git(args);
  return dir;
}

export function openCatalog(entry: CatalogEntry, scope: Scope, projectDir: string): Catalog {
  checkName('Catalog', entry.name);
  const isGit = isGitSource(entry.source);
  const base: Catalog = {
    name: entry.name,
    dir: '',
    source: entry.source,
    ref: entry.ref,
    scope,
    git: isGit,
    available: false,
  };
  try {
    if (isGit) {
      base.dir = ensureCloned(entry);
    } else {
      const root = scope === 'repo' ? projectDir : homeDir();
      base.dir = path.resolve(root, entry.source);
    }
    if (!exists(base.dir)) {
      base.problem = `folder not found: ${base.dir}`;
      return base;
    }
    const metaFile = path.join(base.dir, 'catalog.yaml');
    if (exists(metaFile)) {
      const meta = readYaml<{ description?: string; owner?: string }>(metaFile) ?? {};
      base.description = meta.description;
      base.owner = meta.owner;
    }
    base.available = true;
  } catch (e) {
    const err = e as Error & { stderr?: Buffer };
    base.problem = (err.stderr?.toString().trim() || err.message).split('\n').pop();
  }
  return base;
}

/** Catalogs that ship with the package: the starter templates, then skills from other projects under third_party/. */
export function builtinCatalogs(): Catalog[] {
  const out = [builtinCatalog()];
  const root = path.join(path.dirname(builtinCatalogDir()), 'third_party');
  if (!exists(root)) return out;
  for (const e of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const dir = path.join(root, e.name);
    const metaFile = path.join(dir, 'catalog.yaml');
    if (!e.isDirectory() || !exists(metaFile)) continue;
    const meta = readYaml<{ name?: string; description?: string; owner?: string }>(metaFile) ?? {};
    out.push({ name: meta.name ?? e.name, dir, source: 'built in', scope: 'builtin', git: false, available: true, description: meta.description, owner: meta.owner });
  }
  return out;
}

export function builtinCatalog(): Catalog {
  const dir = builtinCatalogDir();
  const meta = readYaml<{ name?: string; description?: string; owner?: string }>(path.join(dir, 'catalog.yaml')) ?? {};
  return {
    name: meta.name ?? 'starter',
    dir,
    source: 'built in',
    scope: 'builtin',
    git: false,
    available: true,
    description: meta.description,
    owner: meta.owner,
  };
}

/** Pull the latest version of a git catalog. Returns the commit it now points at. */
export function updateCatalog(cat: Catalog): string {
  if (!cat.git) throw new UserError(`Catalog "${cat.name}" is a local folder; there is nothing to fetch`);
  if (!exists(path.join(cat.dir, '.git'))) {
    ensureCloned({ name: cat.name, source: cat.source, ref: cat.ref });
  } else if (cat.ref) {
    git(['fetch', '--quiet', '--depth', '1', 'origin', cat.ref], cat.dir);
    git(['checkout', '--quiet', 'FETCH_HEAD'], cat.dir);
  } else {
    git(['pull', '--quiet', '--ff-only'], cat.dir);
  }
  return git(['rev-parse', '--short', 'HEAD'], cat.dir);
}

export function removeClone(name: string): void {
  const dir = cloneDir(name);
  if (exists(dir)) fs.rmSync(dir, { recursive: true, force: true });
}

export function templatesDir(cat: Catalog): string {
  return path.join(cat.dir, 'templates');
}

export function listTemplates(cat: Catalog): TemplateInfo[] {
  if (!cat.available) return [];
  const root = templatesDir(cat);
  if (!exists(root)) return [];
  const out: TemplateInfo[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(root, entry.name, 'line.yaml');
    if (!exists(file)) continue;
    let doc: LineDoc = {};
    try {
      doc = readYaml<LineDoc>(file) ?? {};
    } catch {
      // listed anyway; loading it will report the error
    }
    out.push({
      catalog: cat.name,
      name: entry.name,
      ref: `${cat.name}/${entry.name}`,
      dir: path.join(root, entry.name),
      file,
      version: doc.version,
      description: doc.description,
      audience: doc.audience,
      owner: doc.owner ?? cat.owner,
      extends: doc.extends,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Create the skeleton of a new catalog that a team can put in a git repo and share. */
export function initCatalog(dir: string, name: string, owner?: string): void {
  checkName('Catalog', name);
  if (exists(path.join(dir, 'catalog.yaml'))) throw new UserError(`${dir} already holds a catalog`);
  fs.mkdirSync(path.join(dir, 'templates'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'catalog.yaml'),
    `name: ${name}\n${owner ? `owner: ${owner}\n` : ''}description: Line templates shared by ${owner ?? name}\n`,
  );
  fs.writeFileSync(
    path.join(dir, 'policy.yaml'),
    [
      '# Settings for everyone who adds this catalog.',
      '#   defaults: starting values that a repo or a person may override.',
      '#   enforce:  values that override everything else.',
      '# Example:',
      '# defaults:',
      '#   routing:',
      '#     roles:',
      '#       reviewer: { tier: strong }',
      '# enforce:',
      '#   harnesses:',
      '#     allow: [claude-code, codex]',
      'defaults: {}',
      'enforce: {}',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(dir, 'templates', '.gitkeep'), '');
}
