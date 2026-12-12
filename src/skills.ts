import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
import type { ResolvedLine, RunSkill } from './types.js';
import { type Catalog, checkName } from './catalog.js';
import type { LoadedConfig } from './config.js';
import { harnessSpecs } from './harness.js';
import { installTargets } from './install.js';
import { UserError, exists, nowIso, readYaml, whoami, writeFile, writeYaml } from './util.js';

// Skills are folders with a SKILL.md (the open Agent Skills format). A catalog shares
// them under `skills/<name>/`, next to its line templates. A project lists the ones it
// uses, with the version and content hash of each, in `.assembly-line/skills.yaml`, and
// keeps a copy in every harness's skills folder so the harness picks them up.

export interface SkillInfo {
  catalog: string;
  name: string;
  /** `<catalog>/<name>` */
  ref: string;
  dir: string;
  file: string;
  version?: string;
  description?: string;
  license?: string;
  /** Short hash of every file in the folder. Two copies with the same hash are identical. */
  hash: string;
}

export interface SkillPin {
  /** The catalog skill this copy came from, as `<catalog>/<name>`. */
  from: string;
  version?: string;
  hash: string;
  /** A git tag, branch or commit of the catalog, when the project stays on an older version. */
  at?: string;
}

export interface SkillsFile {
  /** Harnesses whose skills folder gets a copy. */
  install_to?: string[];
  skills?: Record<string, SkillPin>;
}

interface ProjectLike {
  dir: string;
  loaded: LoadedConfig;
}

const FRONT_DOOR = 'assembly-line';
const SEMVER = /^\d+\.\d+\.\d+$/;

// ------------------------------------------------------------ reading a skill

interface Parsed {
  meta: Record<string, unknown>;
  body: string;
  /** The frontmatter as written, so a version can be set without reformatting the rest. */
  doc?: YAML.Document;
}

export function parseSkill(text: string): Parsed {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const doc = YAML.parseDocument(m[1]!);
  const meta = doc.errors.length === 0 ? ((doc.toJS() as Record<string, unknown> | null) ?? {}) : {};
  return { meta, body: text.slice(m[0].length), doc: doc.errors.length === 0 ? doc : undefined };
}

function versionOf(meta: Record<string, unknown>): string | undefined {
  const inner = (meta.metadata as Record<string, unknown> | undefined)?.version;
  const v = meta.version ?? inner;
  return v == null ? undefined : String(v);
}

function filesOf(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (e.name === '.git') continue;
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...filesOf(dir, p));
    else if (e.isFile()) out.push(p);
  }
  return out.sort();
}

const LICENSE_FILE = /^(LICEN[SC]E|COPYING)(\.[a-z]+)?$/i;

/** A catalog's own license file. It travels with every skill copied out of the catalog. */
function catalogLicense(cat: Catalog): string | undefined {
  if (!cat.dir || !exists(cat.dir)) return undefined;
  const name = fs.readdirSync(cat.dir).find((f) => LICENSE_FILE.test(f));
  return name && path.join(cat.dir, name);
}

function hasOwnLicense(dir: string): boolean {
  return fs.readdirSync(dir).some((f) => LICENSE_FILE.test(f));
}

/**
 * A short hash of every file in a skill folder. `license` is a license file that will be
 * added to copies of the skill when it has none of its own, so it counts as part of it.
 */
export function hashDir(dir: string, license?: string): string {
  const h = crypto.createHash('sha256');
  const add = (name: string, file: string) => {
    h.update(name);
    h.update('\0');
    h.update(fs.readFileSync(file));
    h.update('\0');
  };
  const files = filesOf(dir).map((f) => [f, path.join(dir, f)] as [string, string]);
  if (license && !hasOwnLicense(dir)) files.push(['LICENSE', license]);
  for (const [name, file] of files.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) add(name, file);
  return h.digest('hex').slice(0, 12);
}

function catalogMeta(cat: Catalog): { version?: string; license?: string } {
  const file = path.join(cat.dir, 'catalog.yaml');
  if (!exists(file)) return {};
  const meta = readYaml<{ version?: unknown; license?: unknown }>(file) ?? {};
  return { version: meta.version == null ? undefined : String(meta.version), license: meta.license == null ? undefined : String(meta.license) };
}

function describe(dir: string, name: string, cat: Catalog, fallback = catalogMeta(cat)): SkillInfo {
  const file = path.join(dir, 'SKILL.md');
  const { meta } = parseSkill(fs.readFileSync(file, 'utf8'));
  return {
    catalog: cat.name,
    name,
    ref: `${cat.name}/${name}`,
    dir,
    file,
    version: versionOf(meta) ?? fallback.version,
    description: typeof meta.description === 'string' ? meta.description : undefined,
    license: typeof meta.license === 'string' ? meta.license : fallback.license,
    hash: hashDir(dir, catalogLicense(cat)),
  };
}

export function listSkills(cat: Catalog): SkillInfo[] {
  if (!cat.available) return [];
  const root = path.join(cat.dir, 'skills');
  if (!exists(root)) return [];
  const fallback = catalogMeta(cat);
  const out: SkillInfo[] = [];
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (e.isDirectory() && exists(path.join(root, e.name, 'SKILL.md'))) out.push(describe(path.join(root, e.name), e.name, cat, fallback));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** How many skills a catalog shares, without hashing them. */
export function countSkills(cat: Catalog): number {
  const root = path.join(cat.dir, 'skills');
  if (!cat.available || !exists(root)) return 0;
  return fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && exists(path.join(root, e.name, 'SKILL.md'))).length;
}

function splitRef(ref: string): { catalog: string; name: string; version?: string } {
  const at = ref.lastIndexOf('@');
  const bare = at > 0 ? ref.slice(0, at) : ref;
  const slash = bare.indexOf('/');
  if (slash <= 0 || slash === bare.length - 1) throw new UserError(`"${ref}" is not a skill reference. Write it as <catalog>/<skill>, like pstack/unslop.`);
  return { catalog: bare.slice(0, slash), name: bare.slice(slash + 1), version: at > 0 ? ref.slice(at + 1) : undefined };
}

function catalogNamed(catalogs: Catalog[], name: string): Catalog {
  const cat = catalogs.find((c) => c.name === name);
  if (!cat) throw new UserError(`Unknown catalog "${name}". Known: ${catalogs.map((c) => c.name).join(', ')}`);
  if (!cat.available) throw new UserError(`Catalog "${name}" is not available: ${cat.problem}`);
  return cat;
}

export function findSkill(catalogs: Catalog[], ref: string): SkillInfo {
  const { catalog, name } = splitRef(ref);
  const cat = catalogNamed(catalogs, catalog);
  const dir = path.join(cat.dir, 'skills', name);
  if (!exists(path.join(dir, 'SKILL.md'))) throw new UserError(`Catalog "${catalog}" has no skill named "${name}". See "asm skill list --catalog ${catalog}".`);
  return describe(dir, name, cat);
}

// ------------------------------------------------------------ the project's list

export function skillsFile(projectDir: string): string {
  return path.join(projectDir, '.assembly-line', 'skills.yaml');
}

export function readPins(projectDir: string): SkillsFile {
  const file = skillsFile(projectDir);
  if (!exists(file)) return {};
  return readYaml<SkillsFile>(file) ?? {};
}

function writePins(projectDir: string, pins: SkillsFile): void {
  const skills: Record<string, SkillPin> = {};
  for (const name of Object.keys(pins.skills ?? {}).sort()) skills[name] = pins.skills![name]!;
  writeYaml(skillsFile(projectDir), { install_to: pins.install_to ?? [], skills });
}

interface Target {
  harness: string;
  /** Folder that holds skills for the harness, relative to the project. */
  dir: string;
}

function allTargets(project: ProjectLike): Record<string, { label: string; skills_dir: string }> {
  return installTargets(harnessSpecs(project.loaded.config));
}

/** The harness folders a project keeps skill copies in, one entry per distinct folder. */
export function targetsOf(project: ProjectLike, harnesses?: string[]): Target[] {
  const known = allTargets(project);
  let ids = harnesses?.length ? harnesses : readPins(project.dir).install_to;
  if (!ids?.length) {
    // Nothing chosen yet: use the harness folders this project already has.
    ids = Object.entries(known).filter(([, t]) => exists(path.join(project.dir, path.dirname(t.skills_dir)))).map(([id]) => id);
    if (ids.length === 0) ids = ['agents'];
  }
  const out: Target[] = [];
  for (const id of ids) {
    const t = known[id];
    if (!t) throw new UserError(`Unknown harness "${id}". Choose from: ${Object.keys(known).join(', ')}`);
    if (!out.some((o) => o.dir === t.skills_dir)) out.push({ harness: id, dir: t.skills_dir });
  }
  return out;
}

function installedDir(project: ProjectLike, name: string, targets = targetsOf(project)): string | undefined {
  return targets.map((t) => path.join(project.dir, t.dir, name)).find((d) => exists(path.join(d, 'SKILL.md')));
}

// ------------------------------------------------------------ git

function git(args: string[], cwd: string, input?: Buffer): Buffer {
  try {
    return execFileSync('git', args, { cwd, input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 512 * 1024 * 1024 });
  } catch (e) {
    const err = e as Error & { stderr?: Buffer };
    throw new UserError(`git ${args[0]} failed in ${cwd}: ${(err.stderr?.toString().trim() || err.message).split('\n').pop()}`);
  }
}

function gitRoot(dir: string): string | undefined {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return undefined;
  }
}

function resolveCommit(root: string, ref: string): string {
  const verify = (r: string): string | undefined => {
    try {
      return execFileSync('git', ['rev-parse', '--verify', '--quiet', `${r}^{commit}`], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    } catch {
      return undefined;
    }
  };
  const local = verify(ref);
  if (local) return local;
  // A catalog fetched from a server is a shallow clone, so an older tag has to be fetched by name.
  for (const spec of [`refs/tags/${ref}:refs/tags/${ref}`, ref]) {
    try {
      execFileSync('git', ['fetch', '--quiet', '--depth', '1', 'origin', spec], { cwd: root, stdio: ['ignore', 'ignore', 'ignore'] });
      const got = verify(ref) ?? verify('FETCH_HEAD');
      if (got) return got;
    } catch {
      // try the next spelling
    }
  }
  throw new UserError(`The catalog in ${root} has no tag, branch or commit named "${ref}"`);
}

/** A temporary copy of a catalog skill as it was at a git tag, branch or commit. */
function exportAt(cat: Catalog, name: string, ref: string): { dir: string; cleanup: () => void } {
  const root = gitRoot(cat.dir);
  if (!root) throw new UserError(`Catalog "${cat.name}" is not a git repository, so it has no earlier versions to go back to`);
  const commit = resolveCommit(root, ref);
  const prefix = path.relative(root, path.join(cat.dir, 'skills', name)).split(path.sep).join('/');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asm-skill-'));
  const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
  try {
    const tar = git(['archive', '--format=tar', commit, '--', prefix], root);
    execFileSync('tar', ['-x', '-C', tmp], { input: tar, stdio: ['pipe', 'ignore', 'pipe'] });
  } catch (e) {
    cleanup();
    throw new UserError(`"${name}" does not exist in catalog "${cat.name}" at ${ref}. ${(e as Error).message}`);
  }
  const dir = path.join(tmp, prefix);
  if (!exists(path.join(dir, 'SKILL.md'))) {
    cleanup();
    throw new UserError(`"${name}" does not exist in catalog "${cat.name}" at ${ref}`);
  }
  return { dir, cleanup };
}

/** Commit what was just published and tag it, so a version can be fetched by name later. */
export function commitCatalog(cat: Catalog, relPaths: string[], message: string, tag: string): { commit: string; tag: string; root: string } {
  const root = gitRoot(cat.dir);
  if (!root) throw new UserError(`--commit needs catalog "${cat.name}" (${cat.dir}) to be a git repository. Run "git init" there first.`);
  git(['add', '--', ...relPaths], cat.dir);
  const staged = git(['diff', '--cached', '--name-only', '--', ...relPaths], cat.dir).toString().trim();
  if (!staged) throw new UserError('Nothing changed in the catalog, so there is nothing to commit');
  git(['commit', '--quiet', '-m', message, '--', ...relPaths], cat.dir);
  git(['tag', tag], cat.dir);
  return { commit: git(['rev-parse', '--short', 'HEAD'], cat.dir).toString().trim(), tag, root };
}

// ------------------------------------------------------------ versions

export function bumpVersion(current: string | undefined, kind: string): string {
  if (!['patch', 'minor', 'major'].includes(kind)) throw new UserError(`--bump takes patch, minor or major, not "${kind}"`);
  if (!current) return '1.0.0';
  if (!SEMVER.test(current)) throw new UserError(`Cannot bump version "${current}": it is not three numbers like 1.2.3. Give --release <version> instead.`);
  const [a, b, c] = current.split('.').map(Number) as [number, number, number];
  return kind === 'major' ? `${a + 1}.0.0` : kind === 'minor' ? `${a}.${b + 1}.0` : `${a}.${b}.${c + 1}`;
}

function newer(a: string, b: string): boolean {
  if (!SEMVER.test(a) || !SEMVER.test(b)) return a !== b;
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
}

/** The version to publish: the one given, or the current one bumped. */
export function nextVersion(current: string | undefined, opts: { version?: string; bump?: string }): string {
  if (opts.version && opts.bump) throw new UserError('Give --release or --bump, not both');
  const v = opts.version ?? bumpVersion(current, opts.bump ?? 'patch');
  if (!SEMVER.test(v)) throw new UserError(`Version "${v}" must be three numbers like 1.2.3`);
  if (current && !newer(v, current)) throw new UserError(`Version ${v} is not newer than the published ${current}`);
  return v;
}

// ------------------------------------------------------------ add, sync, update, remove

function copySkill(from: string, to: string, license?: string): void {
  fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true, filter: (src) => path.basename(src) !== '.git' });
  // The license says copies must carry it, so a skill never leaves its catalog without one.
  if (license && !hasOwnLicense(to)) fs.copyFileSync(license, path.join(to, 'LICENSE'));
}

export interface Added {
  name: string;
  from: string;
  version?: string;
  previous?: string;
  hash: string;
  changed: boolean;
  at?: string;
  dirs: string[];
}

/** Expand `<catalog>/*` and check every reference names a skill. */
function expand(catalogs: Catalog[], refs: string[]): { info: SkillInfo; at?: string }[] {
  const out: { info: SkillInfo; at?: string }[] = [];
  for (const ref of refs) {
    const { catalog, name, version } = splitRef(ref);
    const cat = catalogNamed(catalogs, catalog);
    if (name === '*') {
      const all = listSkills(cat);
      if (all.length === 0) throw new UserError(`Catalog "${catalog}" shares no skills`);
      out.push(...all.map((info) => ({ info })));
    } else {
      out.push({ info: findSkill(catalogs, `${catalog}/${name}`), at: version ? `skill/${name}@${version}` : undefined });
    }
  }
  return out;
}

/**
 * Copy skills from catalogs into this project's harness folders and record the version of each.
 * A copy someone edited here is not overwritten unless `force` is set.
 */
export function addSkills(project: ProjectLike, refs: string[], opts: { harnesses?: string[]; at?: string; force?: boolean } = {}): Added[] {
  const wanted = expand(project.loaded.catalogs, refs);
  if (opts.at && wanted.length !== 1) throw new UserError('--at goes with exactly one skill');
  const pins = readPins(project.dir);
  const targets = targetsOf(project, opts.harnesses);
  const results: Added[] = [];
  for (const w of wanted) {
    const { info } = w;
    const at = opts.at ?? w.at;
    if (info.name === FRONT_DOOR) throw new UserError(`"${FRONT_DOOR}" is the skill "asm install" writes; a shared skill cannot use that name`);
    const cat = catalogNamed(project.loaded.catalogs, info.catalog);
    const old = at ? exportAt(cat, info.name, at) : undefined;
    try {
      const source = old ? describe(old.dir, info.name, cat) : info;
      const pin = pins.skills?.[info.name];
      if (pin && pin.from !== info.ref && !opts.force) {
        throw new UserError(`This project already has a skill "${info.name}" from ${pin.from}. Remove it first, or pass --force to replace it with ${info.ref}.`);
      }
      const dirs: string[] = [];
      for (const t of targets) {
        const dest = path.join(project.dir, t.dir, info.name);
        if (exists(dest) && !opts.force) {
          const have = hashDir(dest);
          if (have !== source.hash && have !== pin?.hash) {
            throw new UserError(`${path.join(t.dir, info.name)} has changes that are not in any catalog. Share them with "asm skill publish ${info.name} --catalog <name>", or pass --force to discard them.`);
          }
        }
        copySkill(source.dir, dest, catalogLicense(cat));
        dirs.push(path.join(t.dir, info.name));
      }
      pins.skills = { ...(pins.skills ?? {}), [info.name]: { from: info.ref, ...(source.version ? { version: source.version } : {}), hash: source.hash, ...(at ? { at } : {}) } };
      results.push({ name: info.name, from: info.ref, version: source.version, previous: pin?.version, hash: source.hash, changed: pin?.hash !== source.hash, at, dirs });
    } finally {
      old?.cleanup();
    }
  }
  pins.install_to = targets.map((t) => t.harness);
  writePins(project.dir, pins);
  return results;
}

export interface SkillState {
  name: string;
  from: string;
  version?: string;
  at?: string;
  /** `ok`, or what is wrong with the copies in this project. */
  state: 'ok' | 'missing' | 'changed here';
  /** Folders whose copy is missing or differs from the recorded version. */
  where: string[];
  /** Set when the catalog now holds something different from what this project records. */
  latest?: { version?: string; hash: string };
  problem?: string;
}

export function skillStatus(project: ProjectLike): SkillState[] {
  const pins = readPins(project.dir);
  const targets = targetsOf(project);
  const out: SkillState[] = [];
  for (const [name, pin] of Object.entries(pins.skills ?? {})) {
    const s: SkillState = { name, from: pin.from, version: pin.version, at: pin.at, state: 'ok', where: [] };
    for (const t of targets) {
      const dir = path.join(project.dir, t.dir, name);
      if (!exists(path.join(dir, 'SKILL.md'))) {
        if (s.state === 'ok') s.state = 'missing';
        s.where.push(path.join(t.dir, name));
      } else if (hashDir(dir) !== pin.hash) {
        s.state = 'changed here';
        s.where.push(path.join(t.dir, name));
      }
    }
    try {
      const info = findSkill(project.loaded.catalogs, pin.from);
      if (info.hash !== pin.hash) s.latest = { version: info.version, hash: info.hash };
    } catch (e) {
      s.problem = (e as Error).message;
    }
    out.push(s);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Make the copies in this project match `skills.yaml`, as a teammate does after pulling. */
export function syncSkills(project: ProjectLike, opts: { force?: boolean } = {}): { installed: string[]; kept: string[]; problems: string[] } {
  const pins = readPins(project.dir);
  const targets = targetsOf(project);
  const installed: string[] = [];
  const kept: string[] = [];
  const problems: string[] = [];
  for (const [name, pin] of Object.entries(pins.skills ?? {})) {
    const dirs = targets.map((t) => ({ rel: path.join(t.dir, name), abs: path.join(project.dir, t.dir, name) }));
    const state = dirs.map((d) => (!exists(path.join(d.abs, 'SKILL.md')) ? 'missing' : hashDir(d.abs) === pin.hash ? 'ok' : 'changed'));
    if (state.every((s) => s === 'ok')) continue;
    let source: string | undefined = dirs.find((_, i) => state[i] === 'ok')?.abs;
    let cleanup: (() => void) | undefined;
    let license: string | undefined;
    try {
      if (!source) {
        const cat = catalogNamed(project.loaded.catalogs, splitRef(pin.from).catalog);
        license = catalogLicense(cat);
        if (pin.at) {
          const old = exportAt(cat, name, pin.at);
          source = old.dir;
          cleanup = old.cleanup;
        } else {
          source = findSkill(project.loaded.catalogs, pin.from).dir;
        }
        if (hashDir(source, license) !== pin.hash) {
          problems.push(`${name}: catalog ${cat.name} no longer holds the recorded version ${pin.version ?? pin.hash}. Run "asm skill update ${name}" to move to the catalog's version.`);
          continue;
        }
      }
      dirs.forEach((d, i) => {
        if (state[i] === 'missing' || (state[i] === 'changed' && opts.force)) {
          copySkill(source!, d.abs, license);
          installed.push(d.rel);
        } else if (state[i] === 'changed') {
          kept.push(d.rel);
        }
      });
    } catch (e) {
      problems.push(`${name}: ${(e as Error).message}`);
    } finally {
      cleanup?.();
    }
  }
  return { installed, kept, problems };
}

/** Move skills to what their catalogs hold now. */
export function updateSkills(project: ProjectLike, names: string[], opts: { force?: boolean } = {}): Added[] {
  const pins = readPins(project.dir).skills ?? {};
  const chosen = names.length ? names : Object.keys(pins);
  for (const n of chosen) if (!pins[n]) throw new UserError(`This project has no skill named "${n}". See "asm skill status".`);
  if (chosen.length === 0) return [];
  return addSkills(project, chosen.map((n) => pins[n]!.from), { force: opts.force });
}

export function removeSkill(project: ProjectLike, name: string): string[] {
  const pins = readPins(project.dir);
  if (!pins.skills?.[name]) throw new UserError(`This project has no skill named "${name}"`);
  const removed: string[] = [];
  for (const t of targetsOf(project)) {
    const dir = path.join(project.dir, t.dir, name);
    if (exists(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(path.join(t.dir, name));
    }
  }
  delete pins.skills[name];
  writePins(project.dir, pins);
  return removed;
}

// ------------------------------------------------------------ check and publish

/** Problems that would stop a harness from loading the skill, or a teammate from trusting it. */
export function checkSkill(dir: string): { problems: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  const file = path.join(dir, 'SKILL.md');
  if (!exists(file)) return { problems: [`${dir} has no SKILL.md`], warnings };
  const text = fs.readFileSync(file, 'utf8');
  const { meta, body, doc } = parseSkill(text);
  const folder = path.basename(dir);
  if (!text.startsWith('---')) problems.push('SKILL.md must start with a "---" block holding name and description');
  else if (!doc) problems.push('The "---" block at the top of SKILL.md is not valid YAML');
  if (typeof meta.name !== 'string' || !meta.name) problems.push('name is missing');
  else {
    if (meta.name !== folder) problems.push(`name is "${meta.name}" but the folder is "${folder}"; they must match`);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(meta.name) || meta.name.length > 64) problems.push('name must be lowercase letters, digits and single dashes, at most 64 characters');
  }
  if (typeof meta.description !== 'string' || !meta.description.trim()) problems.push('description is missing: it is how an agent decides when to use the skill');
  else if (meta.description.length > 1024) problems.push(`description is ${meta.description.length} characters; the limit is 1024`);
  const version = versionOf(meta);
  if (version && !SEMVER.test(version)) problems.push(`version "${version}" must be three numbers like 1.2.3`);
  if (!body.trim()) problems.push('SKILL.md has no instructions after the "---" block');
  const lines = body.split('\n').length;
  if (lines > 500) warnings.push(`SKILL.md is ${lines} lines; move detail into separate files the skill links to (aim for under 500)`);
  for (const m of body.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
    const link = m[1]!;
    if (/^[a-z][a-z0-9+.-]*:/i.test(link) || link.startsWith('/') || link.startsWith('..')) continue;
    if (!exists(path.join(dir, decodeURIComponent(link)))) problems.push(`SKILL.md links to "${link}", which is not in the folder`);
  }
  return { problems, warnings };
}

export interface Published {
  ref: string;
  dir: string;
  version: string;
  previous?: string;
  committed?: { commit: string; tag: string; root: string };
}

/**
 * Put this project's copy of a skill into a catalog as a new version, with a line in its
 * changelog. The project then records that version as the one it uses.
 */
export function publishSkill(
  project: ProjectLike,
  name: string,
  cat: Catalog,
  opts: { from?: string; version?: string; bump?: string; note?: string; commit?: boolean } = {},
): Published {
  if (cat.scope === 'builtin') throw new UserError(`The "${cat.name}" catalog ships with assembly-line and is read-only. Publish to one of your own catalogs.`);
  if (!cat.available) throw new UserError(`Catalog "${cat.name}" is not available: ${cat.problem}`);
  if (name === FRONT_DOOR) throw new UserError(`"${FRONT_DOOR}" is written by "asm install" and is not published`);
  checkName('Skill', name);
  const source = opts.from ? path.resolve(project.dir, opts.from) : installedDir(project, name);
  if (!source || !exists(path.join(source, 'SKILL.md'))) {
    throw new UserError(`No skill "${name}" found in this project's skill folders. Point at it with --from <folder>.`);
  }
  if (path.basename(source) !== name) throw new UserError(`The folder is "${path.basename(source)}" but the skill is "${name}"; they must match`);
  const { problems } = checkSkill(source);
  if (problems.length) throw new UserError(`Not published: "${name}" has problems.\n${problems.map((p) => `  - ${p}`).join('\n')}`);

  const dest = path.join(cat.dir, 'skills', name);
  const existing = exists(path.join(dest, 'SKILL.md')) ? describe(dest, name, cat, {}) : undefined;
  const version = nextVersion(existing?.version, { version: opts.version, bump: opts.bump });
  const log = path.join(dest, 'CHANGELOG.md');
  const history = exists(log) ? fs.readFileSync(log, 'utf8') : '';

  copySkill(source, dest);
  const file = path.join(dest, 'SKILL.md');
  const text = fs.readFileSync(file, 'utf8');
  const { doc, body } = parseSkill(text);
  doc!.setIn(['metadata', 'version'], version);
  if (doc!.has('version')) doc!.delete('version');
  writeFile(file, `---\n${doc!.toString().trimEnd()}\n---\n${body.startsWith('\n') ? '' : '\n'}${body}`);
  const entry = `## ${version} (${nowIso().slice(0, 10)})\n\n${(opts.note ?? 'No note given.').trim()}\n\nPublished by ${whoami(project.dir)}.\n`;
  const rest = history.replace(/^# Changelog\s*\n+/, '');
  writeFile(log, `# Changelog\n\n${entry}${rest ? `\n${rest}` : ''}`);

  // This project now uses the version it just published.
  const pins = readPins(project.dir);
  const targets = targetsOf(project);
  const hash = hashDir(dest, catalogLicense(cat));
  for (const t of targets) copySkill(dest, path.join(project.dir, t.dir, name), catalogLicense(cat));
  pins.skills = { ...(pins.skills ?? {}), [name]: { from: `${cat.name}/${name}`, version, hash } };
  pins.install_to = targets.map((t) => t.harness);
  writePins(project.dir, pins);

  const out: Published = { ref: `${cat.name}/${name}`, dir: dest, version, previous: existing?.version };
  if (opts.commit) {
    const summary = (opts.note ?? '').trim().split('\n')[0];
    out.committed = commitCatalog(cat, [path.join('skills', name)], `skill ${name} ${version}${summary ? `: ${summary}` : ''}`, `skill/${name}@${version}`);
  }
  return out;
}

// ------------------------------------------------------------ skills used by stations

/**
 * The skills a line's stations name, read once when a run starts so the run keeps the
 * exact text and version it was given. A bare name means this project's copy.
 */
export function runSkills(project: ProjectLike, line: ResolvedLine): Record<string, RunSkill> | undefined {
  const out: Record<string, RunSkill> = {};
  for (const st of line.stations) {
    for (const entry of st.skills ?? []) {
      if (out[entry]) continue;
      let dir: string | undefined;
      let ref = entry;
      let version: string | undefined;
      if (entry.includes('/')) {
        const info = findSkill(project.loaded.catalogs, entry);
        dir = info.dir;
        version = info.version;
      } else {
        const pin = readPins(project.dir).skills?.[entry];
        dir = installedDir(project, entry);
        if (pin) {
          ref = pin.from;
          version = pin.version;
          if (!dir) dir = findSkill(project.loaded.catalogs, pin.from).dir;
        }
        if (!dir) {
          const found = project.loaded.catalogs.flatMap((c) => listSkills(c)).filter((s) => s.name === entry);
          if (found.length !== 1) {
            throw new UserError(
              found.length === 0
                ? `Station "${st.id}" uses the skill "${entry}", which this project does not have. Add it with "asm skill add <catalog>/${entry}".`
                : `Station "${st.id}" uses the skill "${entry}", which is in several catalogs (${found.map((f) => f.ref).join(', ')}). Name the catalog.`,
            );
          }
          dir = found[0]!.dir;
          ref = found[0]!.ref;
          version = found[0]!.version;
        }
      }
      const { meta, body } = parseSkill(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'));
      out[entry] = { ref, version: version ?? versionOf(meta), hash: hashDir(dir), dir, text: body.trim() };
    }
  }
  return Object.keys(out).length ? out : undefined;
}
