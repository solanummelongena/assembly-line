import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config, ResolvedLine, RunState } from './types.js';
import type { Project } from './app.js';
import { listTemplates } from './catalog.js';
import { type EngineDeps, advance, completeHostStation, decide, startRun } from './engine.js';
import type { InvokeRequest, InvokeResult } from './harness.js';
import { instantiate, resolveLine } from './line.js';
import { artifactPath, readEvents } from './store.js';
import { UserError, exists, isObject, readYaml, writeFile } from './util.js';

// A fixture runs a line with scripted stations instead of real models, so a team can
// check a line's flow (gates, rework loops, step lists) before anyone relies on it.

type Seq<T> = T | T[];

export interface Fixture {
  name?: string;
  request?: string;
  params?: Record<string, string>;
  /** What each agent station replies, by visit. The last entry repeats. */
  replies?: Record<string, Seq<string>>;
  /** Exit code of each shell station, by visit. Default 0. */
  shell?: Record<string, Seq<number>>;
  /** Decision at each gate, by visit: `approve` (default) or `reject`. */
  gates?: Record<string, Seq<string>>;
  /** Skip ordinary approval gates, as `asm run --auto` does. */
  auto?: boolean;
  expect?: {
    status?: string;
    /** Text the failure reason must contain. */
    failure?: string;
    /** How many times each station was started. */
    visits?: Record<string, number>;
    /** The order stations were started in. */
    order?: string[];
    /** Artifacts that must exist at the end. */
    artifacts?: string[];
    /** How many steps an `each` station was split into. */
    steps?: Record<string, number>;
    /** The lines that handoff stations started runs on, in order. */
    started?: string[];
    /** The open run a handoff station found to cover the request already. */
    same_as?: string;
  };
  /** Runs that are open when the fixture starts, for a line that looks for duplicates: id -> line name. */
  open_runs?: Record<string, string>;
}

export interface FixtureResult {
  line: string;
  fixture: string;
  ok: boolean;
  problems: string[];
  status?: string;
}

const KEYS = new Set(['name', 'request', 'params', 'replies', 'shell', 'gates', 'auto', 'expect', 'open_runs']);
const EXPECT_KEYS = new Set(['status', 'failure', 'visits', 'order', 'artifacts', 'steps', 'started', 'same_as']);

function pick<T>(seq: Seq<T> | undefined, visit: number): T | undefined {
  if (seq === undefined) return undefined;
  if (!Array.isArray(seq)) return seq;
  return seq[Math.min(visit, seq.length) - 1];
}

/** Where a line's fixtures live: beside a template, or under .assembly-line/fixtures for a project's own line. */
export function fixtureDir(project: Project, line: ResolvedLine): string | undefined {
  if (line.ref.startsWith('local:')) return path.join(project.dir, '.assembly-line', 'fixtures', line.ref.slice(6));
  for (const cat of project.loaded.catalogs) {
    const t = listTemplates(cat).find((x) => x.ref === line.ref);
    if (t) return path.join(t.dir, 'fixtures');
  }
  return undefined;
}

export function listFixtures(project: Project, line: ResolvedLine): string[] {
  const dir = fixtureDir(project, line);
  if (!dir || !exists(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((f) => path.join(dir, f));
}

function loadFixture(file: string): Fixture {
  const doc = readYaml<unknown>(file);
  if (!isObject(doc)) throw new UserError(`${file}: a fixture is a YAML mapping`);
  for (const k of Object.keys(doc)) if (!KEYS.has(k)) throw new UserError(`${file}: unknown key "${k}" (known: ${[...KEYS].join(', ')})`);
  const fx = doc as Fixture;
  for (const k of Object.keys(fx.expect ?? {})) {
    if (!EXPECT_KEYS.has(k)) throw new UserError(`${file}: unknown key "expect.${k}" (known: ${[...EXPECT_KEYS].join(', ')})`);
  }
  return fx;
}

/** Run one fixture in a throwaway folder and compare what happened with what it expects. */
export async function runFixture(project: Project, line: ResolvedLine, file: string): Promise<FixtureResult> {
  const fx = loadFixture(file);
  const label = fx.name ?? path.basename(file).replace(/\.ya?ml$/, '');
  const ids = new Set<string>();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asm-fixture-'));
  const problems: string[] = [];
  try {
    const run = startRun({
      line, request: fx.request ?? 'Fixture request', params: fx.params ?? {}, projectDir: dir, auto: !!fx.auto, actor: 'fixture',
    });
    for (const st of run.line.stations) ids.add(st.id);
    for (const [section, table] of Object.entries({ replies: fx.replies, shell: fx.shell, gates: fx.gates, 'expect.visits': fx.expect?.visits, 'expect.steps': fx.expect?.steps })) {
      for (const id of Object.keys(table ?? {})) {
        if (!ids.has(id)) throw new UserError(`${file}: ${section} names "${id}", which is not a station of ${line.name} (stations: ${[...ids].join(', ')})`);
      }
    }
    const byId = new Map(run.line.stations.map((s) => [s.id, s]));
    const visits: Record<string, number> = {};
    const invoke = async (req: InvokeRequest): Promise<InvokeResult> => {
      const id = /station `([^`]+)`/.exec(req.prompt)?.[1] ?? '';
      const n = (visits[`agent:${id}`] = (visits[`agent:${id}`] ?? 0) + 1);
      const reply = pick(fx.replies?.[id], n) ?? `Fixture output for ${id}.${byId.get(id)?.verdict ? '\n\nVERDICT: APPROVE' : ''}`;
      if (req.prompt.includes('Write these files')) {
        const section = req.prompt.split('## Outputs')[1]!.split('## Rules')[0]!;
        for (const m of section.matchAll(/^- `[^`]+`: (.+)$/gm)) writeFile(m[1]!.trim(), reply);
      }
      return { ok: true, stdout: reply, stderr: '', exitCode: 0, durationMs: 0, argv: [] };
    };
    const cfg: Config = structuredClone(project.loaded.config);
    cfg.hooks = {};
    cfg.routing = { default: { harness: 'fixture' }, roles: {}, independence: 'fresh-context' };
    cfg.harnesses = { prefer: ['fixture'], definitions: {} };
    const deps: EngineDeps = {
      cfg,
      specs: { fixture: { label: 'fixture', bin: ['fixture'], args: {} } },
      invoke,
      installed: () => true,
      actor: 'fixture',
      shell: async (_command, opts) => {
        const id = opts.env.ASM_STATION ?? '';
        const n = (visits[`shell:${id}`] = (visits[`shell:${id}`] ?? 0) + 1);
        const code = pick(fx.shell?.[id], n) ?? 0;
        return { code, output: `[fixture] exit ${code}\n` };
      },
      sleep: async () => {},
      // A handoff starts nothing in a fixture; the line it names must exist, as it must for real.
      handoff: (_parent, _st, routes) =>
        routes.map((route, i) => {
          const to = resolveLine(route.line, project.ctx);
          instantiate(to, route.params ?? {});
          return { id: `fixture-${to.name}${routes.length > 1 ? `-${i + 1}` : ''}`, line: to } as RunState;
        }),
      findRun: (id) => {
        const name = fx.open_runs?.[id];
        // The stand-in lives in the fixture's own folder, so the note left on it goes there too.
        return name ? ({ id, projectDir: dir, status: 'running', line: { name, ref: name }, createdBy: 'someone' } as RunState) : undefined;
      },
    };

    await advance(run, deps);
    for (let guard = 0; guard < 500 && (run.status === 'awaiting-approval' || run.status === 'awaiting-host'); guard++) {
      if (run.status === 'awaiting-host') {
        await completeHostStation(run, deps);
        continue;
      }
      const id = run.line.stations[run.cursor]!.id;
      const n = (visits[`gate:${id}`] = (visits[`gate:${id}`] ?? 0) + 1);
      const decision = pick(fx.gates?.[id], n) ?? 'approve';
      if (decision !== 'approve' && decision !== 'reject') throw new UserError(`${file}: gates.${id} must be approve or reject, got "${decision}"`);
      await decide(run, deps, decision, decision === 'reject' ? 'Rejected by the fixture.' : undefined);
    }
    compare(run, fx, problems);
    return { line: line.ref, fixture: label, ok: problems.length === 0, problems, status: run.status };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function compare(run: RunState, fx: Fixture, problems: string[]): void {
  const expect = fx.expect ?? {};
  const wantStatus = expect.status ?? 'done';
  if (run.status !== wantStatus) {
    problems.push(`ended "${run.status}"${run.failure ? ` (${run.failure})` : ''}, expected "${wantStatus}"`);
  }
  if (expect.failure && !(run.failure ?? '').includes(expect.failure)) {
    problems.push(`failure was "${run.failure ?? '(none)'}", expected it to mention "${expect.failure}"`);
  }
  for (const [id, want] of Object.entries(expect.visits ?? {})) {
    const got = run.stations[id]?.attempts ?? 0;
    if (got !== want) problems.push(`station "${id}" was started ${got} time(s), expected ${want}`);
  }
  const events = readEvents(run.projectDir, run.id);
  if (expect.order) {
    const got = events.filter((e) => e.type === 'station.started').map((e) => e.station);
    if (got.join(' ') !== expect.order.join(' ')) problems.push(`stations ran in the order ${got.join(' > ')}, expected ${expect.order.join(' > ')}`);
  }
  for (const name of expect.artifacts ?? []) {
    if (!exists(artifactPath(run, name))) problems.push(`artifact "${name}" was not produced`);
  }
  if (expect.started) {
    const got = events.filter((e) => e.type === 'run.handoff').map((e) => String(e.data?.line));
    if (got.join(' ') !== expect.started.join(' ')) problems.push(`runs were started on ${got.join(', ') || '(nothing)'}, expected ${expect.started.join(', ') || '(nothing)'}`);
  }
  if (expect.same_as !== undefined && run.duplicateOf?.run !== expect.same_as) {
    problems.push(`the request was ${run.duplicateOf ? `attached to run ${run.duplicateOf.run}` : 'not attached to an open run'}, expected ${expect.same_as}`);
  }
  for (const [id, want] of Object.entries(expect.steps ?? {})) {
    const got = events.filter((e) => e.type === 'step.done' && e.station === id).length;
    if (got !== want) problems.push(`station "${id}" ran ${got} step(s), expected ${want}`);
  }
}

/** Run every fixture of the named lines; with none named, of every line that has fixtures. */
export async function testLines(project: Project, refs: string[], opts: { catalog?: string } = {}): Promise<FixtureResult[]> {
  let targets = refs;
  if (targets.length === 0) {
    targets = [];
    if (opts.catalog) {
      const cat = project.loaded.catalogs.find((c) => c.name === opts.catalog);
      if (!cat) throw new UserError(`Unknown catalog "${opts.catalog}". See "asm catalog list".`);
      targets.push(...listTemplates(cat).map((t) => t.ref));
    } else {
      const dir = path.join(project.dir, '.assembly-line', 'fixtures');
      if (exists(dir)) targets.push(...fs.readdirSync(dir).map((n) => `local:${n}`));
    }
  }
  const results: FixtureResult[] = [];
  for (const ref of targets) {
    let line: ResolvedLine;
    try {
      line = resolveLine(ref, project.ctx);
    } catch (e) {
      results.push({ line: ref, fixture: '(load)', ok: false, problems: [(e as Error).message] });
      continue;
    }
    const files = listFixtures(project, line);
    if (files.length === 0 && refs.length > 0) {
      results.push({ line: line.ref, fixture: '(none)', ok: false, problems: [`no fixtures found in ${fixtureDir(project, line) ?? 'its catalog'}`] });
    }
    for (const file of files) {
      try {
        results.push(await runFixture(project, line, file));
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        results.push({ line: line.ref, fixture: path.basename(file), ok: false, problems: [e.message] });
      }
    }
  }
  return results;
}
