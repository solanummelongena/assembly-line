import fs from 'node:fs';
import path from 'node:path';
import type { LineDoc, ParamDecl, PatchOp, ResolvedLine, Station, Variant } from './types.js';
import { type Catalog, listTemplates } from './catalog.js';
import { UserError, exists, interpolate, isObject, placeholders, readYaml } from './util.js';

export interface LineContext {
  projectDir: string;
  catalogs: Catalog[];
}

interface Location {
  /** Canonical reference: `local:<name>` or `<catalog>/<template>`. */
  ref: string;
  file: string;
  /** Folder that prompt files are resolved against. */
  dir: string;
  catalog?: Catalog;
  name: string;
}

// Dots appear in the ids of stations that came from a sub-line: `review.check`.
const ID_RE = /^[a-z0-9][a-z0-9_.-]*$/;
const KINDS = new Set(['agent', 'shell', 'human', 'line', 'handoff']);
const WORKSPACES = new Set(['none', 'read', 'write']);
const GATES = new Set(['approval', 'required-approval', 'when-asked']);
const STATION_KEYS = new Set([
  'id', 'name', 'kind', 'role', 'instructions', 'prompt', 'inputs', 'outputs', 'workspace', 'run', 'line', 'with',
  'gate', 'verdict', 'independent', 'on_fail', 'timeout_minutes', 'locked', 'variants', 'reviewers', 'pass', 'each', 'skills', 'route', 'allow',
  'at_once', 'parallel', 'recheck',
]);
const PASS_RULES = new Set(['all', 'majority', 'any']);

export function localLinesDir(projectDir: string): string {
  return path.join(projectDir, '.assembly-line', 'lines');
}

export function listLocalLines(projectDir: string): { name: string; file: string }[] {
  const dir = localLinesDir(projectDir);
  if (!exists(dir)) return [];
  const out: { name: string; file: string }[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && /\.ya?ml$/.test(entry.name)) {
      out.push({ name: entry.name.replace(/\.ya?ml$/, ''), file: path.join(dir, entry.name) });
    } else if (entry.isDirectory() && exists(path.join(dir, entry.name, 'line.yaml'))) {
      out.push({ name: entry.name, file: path.join(dir, entry.name, 'line.yaml') });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function splitVersion(ref: string): { bare: string; version?: string } {
  const at = ref.lastIndexOf('@');
  return at > 0 ? { bare: ref.slice(0, at), version: ref.slice(at + 1) } : { bare: ref };
}

/**
 * Find a line by reference.
 *   local:<name>          a line in this project's .assembly-line/lines
 *   <catalog>/<template>  a template in a catalog
 *   <name>                a local line, else a template of that name (in `near` first)
 */
function locate(ref: string, ctx: LineContext, near?: Catalog): Location {
  const { bare } = splitVersion(ref);
  const local = (name: string): Location | undefined => {
    const found = listLocalLines(ctx.projectDir).find((l) => l.name === name);
    return found && { ref: `local:${name}`, file: found.file, dir: path.dirname(found.file), name };
  };
  const inCatalog = (cat: Catalog, name: string): Location | undefined => {
    const t = listTemplates(cat).find((x) => x.name === name);
    return t && { ref: t.ref, file: t.file, dir: t.dir, catalog: cat, name };
  };

  if (bare.startsWith('local:')) {
    if (near) {
      throw new UserError(`A template in catalog "${near.name}" refers to "${bare}", a line that exists only in one project. Templates may only build on other templates.`);
    }
    const hit = local(bare.slice('local:'.length));
    if (!hit) throw new UserError(`No line named "${bare.slice(6)}" in ${localLinesDir(ctx.projectDir)}`);
    return hit;
  }
  if (bare.includes('/')) {
    const [catName, name] = bare.split('/', 2) as [string, string];
    const cat = ctx.catalogs.find((c) => c.name === catName);
    if (!cat) throw new UserError(`Unknown catalog "${catName}" in "${ref}". Known: ${ctx.catalogs.map((c) => c.name).join(', ')}`);
    if (!cat.available) throw new UserError(`Catalog "${catName}" is not available: ${cat.problem}`);
    const hit = inCatalog(cat, name);
    if (!hit) throw new UserError(`Catalog "${catName}" has no template "${name}"`);
    return hit;
  }
  if (near) {
    const hit = inCatalog(near, bare);
    if (hit) return hit;
  } else {
    const hit = local(bare);
    if (hit) return hit;
  }
  const hits = ctx.catalogs.map((c) => inCatalog(c, bare)).filter((x): x is Location => !!x);
  if (hits.length === 1) return hits[0]!;
  if (hits.length > 1) {
    throw new UserError(`"${bare}" exists in several catalogs; use one of: ${hits.map((h) => h.ref).join(', ')}`);
  }
  throw new UserError(`No line or template named "${bare}". Run "asm template list" to see what is available.`);
}

function fail(where: string, msg: string): never {
  throw new UserError(`${where}: ${msg}`);
}

/** Check one station as written in a file, fill defaults and load its prompt file. */
function normalizeStation(raw: unknown, loc: Location): Station {
  const where = loc.ref;
  if (!isObject(raw)) fail(where, 'each station must be a mapping');
  const id = raw.id;
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    fail(where, `station id ${JSON.stringify(id)} must be lowercase letters, digits, dashes, dots or underscores`);
  }
  for (const key of Object.keys(raw)) {
    if (!STATION_KEYS.has(key)) fail(where, `station "${id}" has an unknown field "${key}"`);
  }
  const st = { ...raw } as unknown as Station;
  st.kind = st.kind ?? (st.run !== undefined ? 'shell' : st.line !== undefined ? 'line' : st.route !== undefined ? 'handoff' : 'agent');
  if (!KINDS.has(st.kind)) fail(where, `station "${id}" has unknown kind "${st.kind}"`);
  if (st.skills !== undefined) {
    if (!Array.isArray(st.skills) || st.skills.some((s) => typeof s !== 'string' || !s.trim())) fail(where, `station "${id}": "skills" must be a list of skill names`);
    if (st.kind !== 'agent') fail(where, `station "${id}": only agent stations can use skills`);
  }
  loadPrompt(st, loc);
  loadVariants(st, loc);
  st.origin = loc.ref;
  return st;
}

/** Read the prompt files of a station's per-model variants. */
function loadVariants(st: Partial<Station>, loc: Location): void {
  if (st.variants === undefined) return;
  if (!isObject(st.variants)) fail(loc.ref, `station "${st.id}": "variants" must map a model, harness or family to its wording`);
  const out: Record<string, Variant> = {};
  for (const [key, raw] of Object.entries(st.variants)) {
    if (!isObject(raw)) fail(loc.ref, `station "${st.id}": variant "${key}" must be a mapping`);
    for (const k of Object.keys(raw)) {
      if (!['instructions', 'prompt', 'append_instructions'].includes(k)) fail(loc.ref, `station "${st.id}": variant "${key}" has an unknown field "${k}"`);
    }
    const v: Partial<Station> = { id: `${st.id} (variant ${key})`, instructions: raw.instructions as string | undefined, prompt: raw.prompt as string | undefined };
    loadPrompt(v, loc);
    out[key] = { instructions: v.instructions, append_instructions: raw.append_instructions as string | undefined };
  }
  st.variants = out;
}

/** Apply `fn` to every piece of a station's text that may hold `{{params.x}}`. */
function mapText(st: Station, fn: (text: string) => string): void {
  if (st.instructions) st.instructions = fn(st.instructions);
  if (st.run) st.run = fn(st.run);
  if (st.each) st.each = fn(st.each);
  if (st.route) st.route = fn(st.route);
  if (typeof st.allow === 'string') st.allow = fn(st.allow);
  else if (Array.isArray(st.allow)) st.allow = st.allow.map(fn);
  if (st.inputs) st.inputs = st.inputs.map(fn);
  if (st.outputs) st.outputs = st.outputs.map(fn);
  for (const v of Object.values(st.variants ?? {})) {
    if (v.instructions) v.instructions = fn(v.instructions);
    if (v.append_instructions) v.append_instructions = fn(v.append_instructions);
  }
}

function textsOf(st: Station): string[] {
  const out: string[] = [];
  mapText(structuredClone(st), (t) => (out.push(t), t));
  return out;
}

function loadPrompt(st: Partial<Station>, loc: Location): void {
  if (st.prompt === undefined) return;
  if (st.instructions !== undefined) fail(loc.ref, `station "${st.id}" sets both "prompt" and "instructions"`);
  const file = path.resolve(loc.dir, st.prompt);
  if (!file.startsWith(path.resolve(loc.dir) + path.sep)) {
    fail(loc.ref, `station "${st.id}": prompt file must be inside ${loc.dir}`);
  }
  if (!exists(file)) fail(loc.ref, `station "${st.id}": prompt file not found: ${st.prompt}`);
  st.instructions = fs.readFileSync(file, 'utf8').trim();
  delete st.prompt;
}

/** Indexes of the station `id`, or of every station of the sub-line `id` (ids `id.*`). */
function indexesOf(stations: Station[], id: string): number[] {
  const out: number[] = [];
  stations.forEach((s, i) => {
    if (s.id === id || s.id.startsWith(id + '.')) out.push(i);
  });
  return out;
}

function assertUnlocked(stations: Station[], idxs: number[], action: string): void {
  for (const i of idxs) {
    const s = stations[i]!;
    if (s.locked) throw new UserError(`Station "${s.id}" is locked by ${s.origin} and cannot be ${action}`);
  }
}

function applyPatch(stations: Station[], ops: PatchOp[], loc: Location): Station[] {
  const out = stations.slice();
  const find = (id: string, action: string): number[] => {
    const idxs = indexesOf(out, id);
    if (idxs.length === 0) fail(loc.ref, `patch refers to station "${id}", which the base line does not have`);
    if (action) assertUnlocked(out, idxs, action);
    return idxs;
  };
  for (const op of ops) {
    if (!isObject(op) || Object.keys(op).length !== 1) fail(loc.ref, 'each patch entry must have exactly one of: insert, remove, update, replace');
    if ('insert' in op) {
      const { after, before, station } = op.insert ?? ({} as never);
      if ((after === undefined) === (before === undefined)) fail(loc.ref, 'insert needs exactly one of "after" or "before"');
      const idxs = find((after ?? before)!, '');
      const at = after !== undefined ? idxs[idxs.length - 1]! + 1 : idxs[0]!;
      out.splice(at, 0, normalizeStation(station, loc));
    } else if ('remove' in op) {
      const idxs = find(op.remove, 'removed');
      out.splice(idxs[0]!, idxs.length);
    } else if ('update' in op) {
      const { id, set, append_instructions } = op.update ?? ({} as never);
      const idxs = find(id, 'changed');
      if (idxs.length > 1) fail(loc.ref, `"${id}" is a sub-line; update its stations one by one (for example "${out[idxs[0]!]!.id}")`);
      const patch: Partial<Station> = { ...(set ?? {}) };
      for (const key of Object.keys(patch)) {
        if (key === 'id' || !STATION_KEYS.has(key)) fail(loc.ref, `update of "${id}" cannot set "${key}"`);
      }
      const cur = { ...out[idxs[0]!]! };
      if (patch.prompt !== undefined || patch.instructions !== undefined) delete cur.instructions;
      loadPrompt(Object.assign(patch, { id }), loc);
      loadVariants(patch, loc);
      delete (patch as { id?: string }).id;
      Object.assign(cur, patch);
      if (append_instructions) cur.instructions = `${cur.instructions ?? ''}\n\n${append_instructions}`.trim();
      out[idxs[0]!] = cur;
    } else if ('replace' in op) {
      const { id, station } = op.replace ?? ({} as never);
      const idxs = find(id, 'replaced');
      out.splice(idxs[0]!, idxs.length, normalizeStation(station, loc));
    } else {
      fail(loc.ref, `unknown patch operation "${Object.keys(op)[0]}"`);
    }
  }
  return out;
}

/** Expand `kind: line` stations into the stations of the line they point to. */
function flatten(stations: Station[], ctx: LineContext, loc: Location, stack: string[]): Station[] {
  const out: Station[] = [];
  for (const st of stations) {
    if (st.kind !== 'line') {
      out.push(st);
      continue;
    }
    if (!st.line) fail(loc.ref, `station "${st.id}" is a sub-line but names no line`);
    const sub = resolve(st.line, ctx, loc.catalog, stack);
    const values = { ...defaultsOf(sub.params), ...sub.values, ...(st.with ?? {}) };
    const ids = new Set(sub.stations.map((s) => s.id));
    if (st.parallel !== undefined && sub.stations.length !== 1) fail(loc.ref, `station "${st.id}" is in the parallel group "${st.parallel}", so the line it uses must have exactly one station (${st.line} has ${sub.stations.length})`);
    sub.stations.forEach((child, i) => {
      const c: Station = structuredClone(child);
      c.id = `${st.id}.${child.id}`;
      mapText(c, (x) => interpolate(x, values));
      if (c.on_fail && ids.has(c.on_fail.goto)) c.on_fail = { ...c.on_fail, goto: `${st.id}.${c.on_fail.goto}` };
      else if (!c.on_fail && st.on_fail) c.on_fail = st.on_fail;
      if (st.locked) {
        c.locked = true;
        c.origin = st.origin;
      }
      if (i === sub.stations.length - 1 && st.gate && !c.gate) c.gate = st.gate;
      if (st.parallel !== undefined) c.parallel = st.parallel;
      out.push(c);
    });
  }
  return out;
}

function defaultsOf(params: Record<string, ParamDecl>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, p] of Object.entries(params)) if (p?.default !== undefined) out[k] = String(p.default);
  return out;
}

function resolve(ref: string, ctx: LineContext, near: Catalog | undefined, stack: string[]): ResolvedLine {
  const loc = locate(ref, ctx, near);
  if (stack.includes(loc.ref)) throw new UserError(`Lines refer to each other in a circle: ${[...stack, loc.ref].join(' -> ')}`);
  const raw = readYaml<unknown>(loc.file);
  if (!isObject(raw)) fail(loc.ref, 'the file must hold a mapping');
  const doc = raw as LineDoc;
  const next = [...stack, loc.ref];

  let stations: Station[];
  let params: Record<string, ParamDecl> = {};
  let values: Record<string, string> = {};
  let lineage: string[] = [];
  let base: ResolvedLine | undefined;

  if (doc.extends) {
    if (doc.stations) fail(loc.ref, 'a line that extends another changes it with "patch", not "stations"');
    base = resolve(doc.extends, ctx, loc.catalog, next);
    stations = structuredClone(base.stations);
    if (doc.patch !== undefined && !Array.isArray(doc.patch)) fail(loc.ref, '"patch" must be a list');
    stations = applyPatch(stations, doc.patch ?? [], loc);
    params = { ...base.params };
    values = { ...base.values };
    lineage = [base.ref, ...base.lineage];
  } else {
    if (!Array.isArray(doc.stations) || doc.stations.length === 0) fail(loc.ref, 'a line needs a list of stations (or "extends")');
    if (doc.patch) fail(loc.ref, '"patch" only applies to a line that extends another');
    stations = doc.stations.map((s) => normalizeStation(s, loc));
  }
  stations = flatten(stations, ctx, loc, next);

  for (const [k, p] of Object.entries(doc.params ?? {})) params[k] = isObject(p) ? (p as ParamDecl) : { default: String(p) };
  for (const [k, v] of Object.entries(doc.with ?? {})) values[k] = String(v);

  const line: ResolvedLine = {
    name: doc.name ?? loc.name,
    version: doc.version ?? base?.version,
    description: doc.description ?? base?.description,
    audience: doc.audience ?? base?.audience,
    owner: doc.owner ?? loc.catalog?.owner ?? base?.owner,
    tags: doc.tags ?? base?.tags,
    checkout: doc.checkout ?? base?.checkout,
    priority: doc.priority ?? base?.priority,
    ref: loc.ref,
    lineage,
    params,
    values,
    stations,
  };
  if (line.checkout !== undefined && !['shared', 'per-run', 'none'].includes(line.checkout)) fail(loc.ref, `"checkout" is "shared", "per-run" or "none", not "${String(line.checkout)}"`);
  if (line.checkout === 'none' && line.stations.some((s) => s.kind === 'agent' && s.workspace === 'write')) fail(loc.ref, '"checkout: none" is for a line that changes no project files, and this one has a station with "workspace: write"');
  if (line.priority !== undefined && !['high', 'normal', 'low'].includes(line.priority)) fail(loc.ref, `"priority" is high, normal or low, not "${String(line.priority)}"`);
  const wanted = splitVersion(ref).version;
  if (wanted && wanted !== line.version) {
    throw new UserError(`"${ref}" asks for version ${wanted}, but ${loc.ref} is at version ${line.version ?? '(none)'}`);
  }
  return line;
}

/** Load a line and resolve everything it extends and includes. */
export function resolveLine(ref: string, ctx: LineContext): ResolvedLine {
  const line = resolve(ref, ctx, undefined, []);
  for (const key of Object.keys(line.values)) {
    if (!(key in line.params)) throw new UserError(`${line.ref}: "with" sets "${key}", which is not a parameter of this line`);
  }
  return line;
}

export interface Instance {
  stations: Station[];
  params: Record<string, string>;
}

/**
 * Fill in parameter values and check the result is runnable.
 * With `lenient`, missing parameters are shown as `<name>` instead of being an error.
 */
export function instantiate(line: ResolvedLine, given: Record<string, string> = {}, lenient = false): Instance {
  for (const key of Object.keys(given)) {
    if (!(key in line.params)) {
      const known = Object.keys(line.params).join(', ') || '(none)';
      throw new UserError(`Line "${line.name}" has no parameter "${key}". Its parameters: ${known}`);
    }
  }
  const params = { ...defaultsOf(line.params), ...line.values, ...given };
  const used = new Set<string>();
  for (const st of line.stations) {
    for (const text of textsOf(st)) placeholders(text).forEach((p) => used.add(p));
  }
  const missing = [...new Set([...used, ...Object.keys(line.params).filter((k) => line.params[k]?.required)])].filter(
    (k) => params[k] === undefined,
  );
  if (missing.length > 0) {
    if (!lenient) {
      throw new UserError(`Line "${line.name}" needs a value for: ${missing.join(', ')}. Pass --param name=value.`);
    }
    for (const k of missing) params[k] = `<${k}>`;
  }
  const stations = line.stations.map((st) => {
    const c: Station = structuredClone(st);
    mapText(c, (x) => interpolate(x, params));
    return c;
  });
  const errors = validateStations(stations);
  if (errors.length > 0) {
    throw new UserError(`Line "${line.name}" (${line.ref}) has problems:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  }
  return { stations, params };
}

/** What a shell station leaves behind for later stations to read. */
export function shellLogName(st: Station): string {
  return `${st.id}.log`;
}

export function validateStations(stations: Station[]): string[] {
  const errors: string[] = [];
  const seen = new Map<string, number>();
  const produced = new Set<string>();
  stations.forEach((st, i) => {
    const at = `station "${st.id}"`;
    if (seen.has(st.id)) errors.push(`${at} appears twice`);
    if (st.kind === 'shell') {
      if (!st.run || !st.run.trim()) errors.push(`${at} is a shell station without a "run" command`);
    } else if (st.kind === 'agent') {
      if (!st.instructions || !st.instructions.trim()) errors.push(`${at} has no instructions (set "instructions" or "prompt")`);
      if (st.role !== undefined && typeof st.role !== 'string') errors.push(`${at}: "role" must be text`);
    } else if (st.kind === 'handoff') {
      if (typeof st.route !== 'string' || !st.route.trim()) errors.push(`${at} is a handoff station without a "route" (the file that says which line to start)`);
      else if (!produced.has(st.route)) errors.push(`${at} takes its route from "${st.route}", but no earlier station produces it`);
      if (st.allow !== undefined && typeof st.allow !== 'string' && (!Array.isArray(st.allow) || st.allow.some((x) => typeof x !== 'string'))) errors.push(`${at}: "allow" must be a list of line names or patterns`);
    } else if (st.kind !== 'human') {
      errors.push(`${at} has kind "${st.kind}", which cannot run`);
    }
    if (st.verdict && st.kind !== 'agent') errors.push(`${at}: only agent stations give a verdict`);
    if (st.variants !== undefined && st.kind !== 'agent') errors.push(`${at}: only agent stations have variants`);
    if (st.reviewers !== undefined) {
      if (!Number.isInteger(st.reviewers) || st.reviewers < 1 || st.reviewers > 9) errors.push(`${at}: "reviewers" must be a whole number from 1 to 9`);
      else if (st.reviewers > 1) {
        if (!st.verdict) errors.push(`${at}: several reviewers only make sense on a station that gives a verdict`);
        if ((st.outputs?.length ?? 0) !== 1 || st.workspace === 'write') errors.push(`${at}: a station with several reviewers needs exactly one output and must not write to the project`);
      }
    }
    if (st.pass !== undefined && !PASS_RULES.has(st.pass)) errors.push(`${at}: "pass" must be all, majority or any`);
    if (st.each !== undefined) {
      if (st.kind !== 'agent' || st.verdict) errors.push(`${at}: "each" belongs on an agent station that does work, not one that judges`);
      if ((st.outputs?.length ?? 0) > 1) errors.push(`${at}: a station with "each" can have at most one output`);
      if (typeof st.each !== 'string' || !produced.has(st.each)) errors.push(`${at} takes its steps from "${st.each}", but no earlier station produces it`);
    }
    if (st.at_once !== undefined) {
      if (!Number.isInteger(st.at_once) || st.at_once < 1 || st.at_once > 8) errors.push(`${at}: "at_once" must be a whole number from 1 to 8`);
      if (st.each === undefined) errors.push(`${at}: "at_once" belongs on a station that takes its steps from a plan ("each")`);
    }
    if (st.recheck !== undefined && (typeof st.recheck !== 'boolean' || st.kind !== 'shell')) errors.push(`${at}: "recheck" is true or false, on a shell station`);
    if (st.parallel !== undefined) {
      const group = st.parallel;
      if (typeof group !== 'string' || !group.trim()) errors.push(`${at}: "parallel" names the group of stations done at the same time`);
      else {
        const mates = stations.filter((s) => s.parallel === group);
        const first = stations.indexOf(mates[0]!);
        if (stations.slice(first, first + mates.length).some((s) => s.parallel !== group)) {
          if (mates[0] === st) errors.push(`the stations of parallel group "${group}" must be next to each other`);
        } else {
          if (st.kind !== 'agent' && st.kind !== 'shell') errors.push(`${at}: only agent and shell stations can be in a parallel group`);
          if (st.gate !== undefined) errors.push(`${at}: a station in a parallel group cannot have a gate; put the gate on a station after the group`);
          if (st.each !== undefined) errors.push(`${at}: a station in a parallel group cannot split into steps ("each")`);
          if (isObject(st.on_fail) && mates.some((s) => s.id === st.on_fail!.goto)) errors.push(`${at}: on_fail must point to a station before parallel group "${group}", not inside it`);
          const made = new Set(mates.filter((s) => s !== st).flatMap((s) => [...(s.outputs ?? []), ...(s.kind === 'shell' ? [shellLogName(s)] : [])]));
          for (const name of st.inputs ?? []) if (made.has(name)) errors.push(`${at} reads "${name}", which a station of the same parallel group produces at the same time`);
          if (mates[0] === st && mates.filter((s) => s.kind === 'agent' && s.workspace === 'write').length > 1) errors.push(`parallel group "${group}" has more than one agent that changes project files; they would overwrite each other`);
        }
      }
    }
    if (st.workspace !== undefined && !WORKSPACES.has(st.workspace)) errors.push(`${at}: workspace must be none, read or write`);
    if (st.gate !== undefined && !GATES.has(st.gate)) errors.push(`${at}: gate must be approval, required-approval or when-asked`);
    if (st.gate === 'when-asked' && st.kind !== 'agent') errors.push(`${at}: only an agent station can ask for a person (gate: when-asked)`);
    if ((st.route !== undefined || st.allow !== undefined) && st.kind !== 'handoff') errors.push(`${at}: "route" and "allow" belong on a handoff station`);
    for (const list of [st.inputs, st.outputs]) {
      if (list !== undefined && (!Array.isArray(list) || list.some((x) => typeof x !== 'string'))) {
        errors.push(`${at}: inputs and outputs must be lists of file names`);
      }
    }
    for (const name of st.outputs ?? []) {
      if (typeof name !== 'string') continue;
      if (path.isAbsolute(name) || name.split(/[\\/]/).includes('..') || name.trim() === '') {
        errors.push(`${at}: output "${name}" must be a plain file name inside the run's artifacts`);
      }
    }
    for (const name of st.inputs ?? []) {
      if (typeof name === 'string' && !produced.has(name)) {
        errors.push(`${at} reads "${name}", but no earlier station produces it`);
      }
    }
    if (st.on_fail !== undefined) {
      const target = isObject(st.on_fail) ? st.on_fail.goto : undefined;
      const idx = typeof target === 'string' ? seen.get(target) : undefined;
      if (typeof target !== 'string') errors.push(`${at}: on_fail needs a "goto" station`);
      else if (idx === undefined) errors.push(`${at}: on_fail goes to "${target}", which is not an earlier station`);
    }
    seen.set(st.id, i);
    for (const name of st.outputs ?? []) if (typeof name === 'string') produced.add(name);
    if (st.kind === 'shell') produced.add(shellLogName(st));
  });
  return errors;
}
