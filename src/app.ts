import fs from 'node:fs';
import path from 'node:path';
import type { LineDoc, ParamDecl, ResolvedLine, RunState, Station } from './types.js';
import { createCheckout } from './checkout.js';
import { type Catalog, listTemplates } from './catalog.js';
import { type LoadedConfig, loadConfig } from './config.js';
import { type ConnectOptions, makeNotifier } from './connect.js';
import { type EngineDeps, type StartOptions, currentStation, nextStep, startRun } from './engine.js';
import { harnessSpecs, invokeHarness, isReady, type Invoker } from './harness.js';
import { type LineContext, instantiate, listLocalLines, localLinesDir, resolveLine } from './line.js';
import { runSkills } from './skills.js';
import { artifactPath, loadRun, packetPath, readEvents } from './store.js';
import { UserError, exists, money, whoami, writeFile, writeYaml } from './util.js';

// Helpers shared by the command line and the MCP server.

export interface Project {
  dir: string;
  loaded: LoadedConfig;
  ctx: LineContext;
}

export function openProject(dir: string): Project {
  const loaded = loadConfig(dir);
  return { dir, loaded, ctx: { projectDir: dir, catalogs: loaded.catalogs } };
}

export interface DepsExtra {
  /** Who is acting, when it is not the person at this machine (a shared server passes the signed-in user). */
  actor?: string;
  connect?: ConnectOptions;
  /** Called with each run a handoff station starts. Whoever built the deps must see that it gets worked on. */
  onSpawn?: (child: RunState) => void;
  /** Why the person who started `parent` may not start a run on `line`, if they may not. */
  mayStart?: (line: ResolvedLine, parent: RunState) => string | undefined;
}

const MAX_HANDOFFS = 5;

/**
 * What every new run in a project needs besides the request: the skills its stations
 * name, and its own checkout when the project (or `mode`) asks for one.
 */
export function runSetup(project: Project, line: ResolvedLine, mode?: string): Pick<StartOptions, 'line' | 'projectDir' | 'skills' | 'checkout'> {
  const want = mode ?? line.checkout ?? project.loaded.config.checkout?.mode ?? 'shared';
  if (want !== 'shared' && want !== 'per-run' && want !== 'none') throw new UserError(`The checkout mode is "shared" or "per-run", not "${want}"`);
  return {
    line,
    projectDir: project.dir,
    skills: runSkills(project, line),
    checkout: want === 'per-run' ? (id) => createCheckout(project.dir, id, project.loaded.config.checkout) : undefined,
  };
}

export function depsFor(project: Project, run: RunState | undefined, say?: (m: string) => void, invoke: Invoker = invokeHarness, extra: DepsExtra = {}): EngineDeps {
  const cfg = structuredClone(project.loaded.config);
  if (run?.options.harness) cfg.routing.default = { ...cfg.routing.default, harness: run.options.harness };
  const specs = harnessSpecs(cfg);
  const cache = new Map<string, boolean>();
  return {
    cfg,
    specs,
    invoke,
    installed: (id) => {
      if (!cache.has(id)) cache.set(id, isReady(specs[id]));
      return cache.get(id)!;
    },
    actor: extra.actor ?? whoami(project.dir),
    say,
    notify: makeNotifier(cfg, extra.connect),
    handoff: (parent, st, routes) => {
      // Lines that hand on to each other must not go round for ever.
      let hops = 1;
      for (let up = parent.parent; up && hops <= MAX_HANDOFFS; hops++) up = loadRun(project.dir, up.run).parent;
      if (hops > MAX_HANDOFFS) throw new UserError(`this request has already been handed from line to line ${MAX_HANDOFFS} times`);
      // Every route is checked before any run starts, so a request is never half handed on.
      const lines = routes.map((route) => {
        const line = resolveLine(route.line, project.ctx);
        const no = extra.mayStart?.(line, parent);
        if (no) throw new UserError(`Not allowed: ${no}`);
        instantiate(line, route.params ?? {});
        return line;
      });
      return routes.map((route, i) => {
        const child = startRun({
          ...runSetup(project, lines[i]!),
          request: route.request?.trim() || parent.request,
          params: route.params ?? {},
          host: parent.options.host,
          hostHarness: parent.options.hostHarness,
          auto: parent.options.auto,
          harness: parent.options.harness,
          actor: parent.createdBy,
          ticket: parent.ticket,
          parent: { run: parent.id, station: st.id },
          priority: parent.priority,
        });
        extra.onSpawn?.(child);
        return child;
      });
    },
  };
}

export interface RunnableLine {
  ref: string;
  name: string;
  source: 'local' | string;
  description?: string;
  audience?: string[];
  version?: string;
  extends?: string;
  /** What the line can be given when it is started. */
  params?: Record<string, ParamDecl>;
  error?: string;
}

/** Every line that can be run from this project: its own lines, then catalog templates. */
export function listRunnable(project: Project): RunnableLine[] {
  const out: RunnableLine[] = [];
  for (const l of listLocalLines(project.dir)) {
    try {
      const line = resolveLine(`local:${l.name}`, project.ctx);
      out.push({ ref: l.name, name: l.name, source: 'local', description: line.description, audience: line.audience, version: line.version, extends: line.lineage[0], params: line.params });
    } catch (e) {
      out.push({ ref: l.name, name: l.name, source: 'local', error: (e as Error).message });
    }
  }
  for (const cat of project.loaded.catalogs) {
    for (const t of listTemplates(cat)) {
      let params: Record<string, ParamDecl> | undefined;
      try {
        params = resolveLine(t.ref, project.ctx).params;
      } catch {
        // listed anyway; running it will report the error
      }
      out.push({ ref: t.ref, name: t.name, source: cat.name, description: t.description, audience: t.audience, version: t.version, extends: t.extends, params });
    }
  }
  return out;
}

export function parseParams(pairs: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs ?? []) {
    const eq = pair.indexOf('=');
    if (eq <= 0) throw new UserError(`--param expects name=value, got "${pair}"`);
    out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

function stationLine(st: Station): string {
  const kind = st.kind === 'agent' ? `agent/${st.role ?? 'implementer'}` : st.kind;
  const flags = [
    st.workspace === 'write' ? 'writes project' : '',
    st.verdict ? 'verdict' : '',
    (st.reviewers ?? 1) > 1 ? `${st.reviewers} reviewers (${st.pass ?? 'all'} must approve)` : '',
    st.each ? `one dispatch per step in ${st.each}${(st.at_once ?? 1) > 1 ? `, up to ${st.at_once} at once` : ''}` : '',
    st.parallel ? `at the same time as the rest of "${st.parallel}"` : '',
    st.variants ? `variants: ${Object.keys(st.variants).join(', ')}` : '',
    st.independent ? 'independent' : '',
    st.gate ? `gate:${st.gate}` : '',
    st.on_fail ? `on fail -> ${st.on_fail.goto}` : '',
    st.locked ? 'locked' : '',
  ].filter(Boolean);
  const io = [st.inputs?.length ? `in: ${st.inputs.join(', ')}` : '', st.outputs?.length ? `out: ${st.outputs.join(', ')}` : ''].filter(Boolean);
  return `${st.id.padEnd(22)} ${kind.padEnd(18)} ${[...flags, ...io].join('; ')}`.trimEnd();
}

export function describeLine(line: ResolvedLine): string {
  const out: string[] = [];
  out.push(`${line.name}${line.version ? ` v${line.version}` : ''}  (${line.ref})`);
  if (line.description) out.push(line.description);
  if (line.audience?.length) out.push(`For: ${line.audience.join(', ')}`);
  if (line.owner) out.push(`Owner: ${line.owner}`);
  if (line.lineage.length) out.push(`Extends: ${line.lineage.join(' <- ')}`);
  const names = Object.keys(line.params);
  if (names.length) {
    out.push('', 'Parameters:');
    const preview = instantiate(line, {}, true).params;
    for (const n of names) {
      const p = line.params[n]!;
      const value = line.values[n] ?? p.default;
      out.push(`  ${n.padEnd(18)} ${value !== undefined ? `= ${JSON.stringify(preview[n])}` : '(required)'}${p.description ? `  ${p.description}` : ''}`);
    }
  }
  out.push('', 'Stations:');
  for (const st of instantiate(line, {}, true).stations) {
    out.push(`  ${stationLine(st)}`);
    if (st.kind === 'shell') {
      const cmd = (st.run ?? '').trim().split('\n');
      out.push(`  ${' '.repeat(22)} $ ${cmd[0]}${cmd.length > 1 ? `  (+${cmd.length - 1} more lines)` : ''}`);
    }
  }
  return out.join('\n');
}

export function runSummary(run: RunState): Record<string, unknown> {
  const st = currentStation(run);
  return {
    id: run.id,
    line: run.line.name,
    line_ref: run.line.ref,
    request: run.request,
    status: run.status,
    station: st?.id,
    next: nextStep(run),
    packet: run.status === 'awaiting-host' && st ? packetPath(run, st.id) : undefined,
    review: run.status === 'awaiting-approval' && st ? (st.outputs ?? []).map((o) => artifactPath(run, o)) : undefined,
    failure: run.failure,
    asked: run.status === 'awaiting-approval' && st ? run.stations[st.id]?.asked : undefined,
    checkout: run.checkout ? { dir: run.checkout.dir, branch: run.checkout.closed ? run.checkout.closed.branch : run.checkout.branch, open: !run.checkout.closed?.removed, commits: run.checkout.closed?.commits } : undefined,
    parent: run.parent,
    children: run.children,
    same_as: run.duplicateOf,
    priority: run.priority,
    created_by: run.createdBy,
    merged_into: run.checkout?.closed?.merged,
    not_merged: run.checkout?.closed?.notMerged,
    cost_usd: run.cost?.costUsd,
    tokens: run.cost ? { input: run.cost.inputTokens, output: run.cost.outputTokens } : undefined,
    stations: run.line.stations.map((s) => ({
      id: s.id,
      kind: s.kind,
      role: s.role,
      status: run.stations[s.id]?.status ?? 'pending',
      attempts: run.stations[s.id]?.attempts ?? 0,
      harness: run.stations[s.id]?.target?.harness,
      model: run.stations[s.id]?.target?.model,
      independence: run.stations[s.id]?.target?.independence,
    })),
  };
}

export interface AlsoRequested {
  by: string;
  request: string;
  /** The run that carried the repeated request. */
  from: string;
  ticket?: string;
}

/** People whose later request turned out to be covered by this run. They hear how it ends. */
export function alsoRequested(run: RunState): AlsoRequested[] {
  return readEvents(run.projectDir, run.id)
    .filter((e) => e.type === 'run.also-requested')
    .map((e) => e.data as unknown as AlsoRequested);
}

export function describeRun(run: RunState): string {
  const out: string[] = [];
  out.push(`Run ${run.id}`);
  out.push(`Line: ${run.line.name} (${run.line.ref})   Status: ${run.status}`);
  out.push(`Request: ${run.request.split('\n')[0]}`);
  if (run.parent) out.push(`Started by: run ${run.parent.run} (station ${run.parent.station})`);
  if (run.priority) out.push(`Priority: ${run.priority}`);
  const also = alsoRequested(run);
  if (also.length) out.push(`Also asked for by: ${[...new Set(also.map((a) => a.by))].join(', ')}`);
  if (run.checkout && !run.checkout.closed?.removed) out.push(`Checkout: ${run.checkout.dir}   Branch: ${run.checkout.branch}`);
  out.push('');
  run.line.stations.forEach((st, i) => {
    const ss = run.stations[st.id];
    const current = i === run.cursor && run.status !== 'done';
    const mark = ss?.status === 'done' ? '[x]' : ss?.status === 'failed' ? '[!]' : current ? '[>]' : '[ ]';
    const name = (t: { harness: string; model?: string }) => `${t.harness}${t.model ? ` (${t.model})` : ''}`;
    const all = ss?.targets?.length ? ss.targets : ss?.target ? [ss.target] : [];
    const who = all.length ? [...new Set(all.map(name))].join(' + ') : st.kind === 'agent' ? '' : st.kind;
    const extra = [
      (st.reviewers ?? 1) > 1 && ss?.targets ? `${ss.targets.length} reviewers` : '',
      ss?.stepsDone ? `${ss.stepsDone} step(s) done` : '',
      ss && ss.attempts > 1 ? `${ss.attempts} attempts` : '',
      ss?.target?.independence ?? '',
      st.kind === 'handoff' && ss?.status === 'done' ? (ss.note ?? '') : '',
    ].filter(Boolean).join(', ');
    out.push(`  ${mark} ${st.id.padEnd(22)} ${who}${extra ? `  ${extra}` : ''}`.trimEnd());
  });
  out.push('');
  if (run.cost?.costUsd !== undefined) {
    out.push(`Cost so far: ${money(run.cost.costUsd)}${run.cost.estimated ? ' (partly estimated from token counts)' : ''}, as reported by the harnesses`, '');
  }
  const st = currentStation(run);
  if (run.status === 'awaiting-approval' && st?.kind === 'human' && st.instructions) {
    out.push(st.instructions.trim(), '');
  }
  const asked = run.status === 'awaiting-approval' && st ? run.stations[st.id]?.asked : undefined;
  if (asked?.length) out.push('Questions for you:', ...asked.map((q) => `  - ${q}`), '');
  out.push(`Next: ${nextStep(run)}`);
  return out.join('\n');
}

export function describeLog(project: Project, run: RunState): string {
  return readEvents(project.dir, run.id)
    .map((e) => {
      const data = e.data ? ' ' + JSON.stringify(e.data) : '';
      return `${e.ts}  ${e.type.padEnd(18)} ${(e.station ?? '').padEnd(20)} ${e.actor ?? ''}${data.length > 200 ? data.slice(0, 200) + '...' : data}`.trimEnd();
    })
    .join('\n');
}

/** A resolved line written out as one self-contained file: no extends, prompts inline. */
export function flattenDoc(line: ResolvedLine, extra: Partial<LineDoc> = {}): LineDoc {
  const params: LineDoc['params'] = {};
  for (const [k, p] of Object.entries(line.params)) {
    params[k] = { ...p, ...(line.values[k] !== undefined ? { default: line.values[k] } : {}) };
  }
  return {
    name: line.name,
    version: line.version,
    description: line.description,
    audience: line.audience,
    owner: line.owner,
    tags: line.tags,
    ...extra,
    params: Object.keys(params).length ? params : undefined,
    stations: line.stations.map((st) => {
      const { origin: _origin, ...rest } = st;
      return rest;
    }),
  };
}

/** Add a template to the project: linked (extends, receives updates) or forked (a full copy). */
export function useTemplate(project: Project, ref: string, opts: { as?: string; fork?: boolean; values?: Record<string, string> }): string {
  const line = resolveLine(ref, project.ctx);
  if (line.ref.startsWith('local:')) throw new UserError(`"${ref}" is already a line in this project`);
  instantiate(line, opts.values ?? {}, true);
  const name = opts.as ?? line.name;
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) throw new UserError(`Line name "${name}" must be lowercase letters, digits, dashes or underscores`);
  if (listLocalLines(project.dir).some((l) => l.name === name)) {
    throw new UserError(`This project already has a line named "${name}". Pick another with --as.`);
  }
  const file = path.join(localLinesDir(project.dir), `${name}.yaml`);
  const pinned = `${line.ref}${line.version ? `@${line.version}` : ''}`;
  if (opts.fork) {
    const doc = flattenDoc(line, { name, forked_from: pinned });
    for (const [k, v] of Object.entries(opts.values ?? {})) doc.params![k] = { ...doc.params![k], default: v };
    writeYaml(file, doc);
    return file;
  }
  const lines = [
    `# This line extends the shared template ${line.ref}.`,
    '# It stays linked: when the template is updated, this line picks up the changes.',
    `name: ${name}`,
    `extends: ${line.ref}`,
  ];
  const values = Object.entries(opts.values ?? {});
  if (values.length) {
    lines.push('with:');
    for (const [k, v] of values) lines.push(`  ${k}: ${JSON.stringify(v)}`);
  } else if (Object.keys(line.params).length) {
    lines.push('# Parameter values for this project:', '# with:');
    for (const [k, p] of Object.entries(line.params)) lines.push(`#   ${k}: ${JSON.stringify(line.values[k] ?? p.default ?? '')}`);
  }
  const ids = line.stations.map((s) => s.id);
  lines.push(
    '',
    `# Stations you can change: ${ids.join(', ')}`,
    '# patch:',
    `#   - update: { id: ${ids[0]}, append_instructions: "Extra guidance for our team." }`,
    `#   - insert:`,
    `#       after: ${ids[0]}`,
    '#       station: { id: my-check, run: "npm run lint" }',
    `#   - remove: ${ids[ids.length - 1]}`,
    '',
  );
  writeFile(file, lines.join('\n'));
  return file;
}

/** Copy one of this project's lines into a catalog so others can use it as a template. */
export function publishTemplate(
  project: Project,
  lineName: string,
  catalog: Catalog,
  opts: { as?: string; version?: string; flatten?: boolean },
): { dir: string; ref: string } {
  if (catalog.scope === 'builtin') throw new UserError('The built-in catalog is read-only. Publish to one of your own catalogs.');
  if (!catalog.available) throw new UserError(`Catalog "${catalog.name}" is not available: ${catalog.problem}`);
  const local = listLocalLines(project.dir).find((l) => l.name === lineName);
  if (!local) throw new UserError(`This project has no line named "${lineName}"`);
  const line = resolveLine(`local:${lineName}`, project.ctx);
  instantiate(line, {}, true);
  const name = opts.as ?? lineName;
  const dir = path.join(catalog.dir, 'templates', name);
  const ref = `${catalog.name}/${name}`;
  const had = exists(dir);
  const backup = had ? fs.mkdtempSync(path.join(catalog.dir, '.publish-')) : undefined;
  if (backup) fs.cpSync(dir, backup, { recursive: true });
  fs.rmSync(dir, { recursive: true, force: true });
  try {
    if (opts.flatten) {
      writeYaml(path.join(dir, 'line.yaml'), flattenDoc(line, { name, version: opts.version ?? line.version }));
    } else {
      if (path.basename(local.file) === 'line.yaml') fs.cpSync(path.dirname(local.file), dir, { recursive: true });
      else fs.mkdirSync(dir, { recursive: true });
      const raw = fs.readFileSync(local.file, 'utf8');
      const header = `name: ${name}\n${opts.version ? `version: ${JSON.stringify(opts.version)}\n` : ''}`;
      const body = raw.replace(/^name:.*\n/m, '').replace(opts.version ? /^version:.*\n/m : /$^/, '');
      writeFile(path.join(dir, 'line.yaml'), header + body);
    }
    const fixtures = path.join(project.dir, '.assembly-line', 'fixtures', lineName);
    if (exists(fixtures)) fs.cpSync(fixtures, path.join(dir, 'fixtures'), { recursive: true });
    // Others load it from the catalog, not from this project, so check it resolves from there.
    instantiate(resolveLine(ref, project.ctx), {}, true);
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    if (backup) fs.cpSync(backup, dir, { recursive: true });
    throw new UserError(`Not published: the template would not load from the catalog.\n${(e as Error).message}\nTry --flatten to publish a self-contained copy.`);
  } finally {
    if (backup) fs.rmSync(backup, { recursive: true, force: true });
  }
  return { dir, ref };
}
