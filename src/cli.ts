#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  depsFor, describeLine, describeLog, describeRun, listRunnable, openProject, parseParams,
  publishTemplate, runSetup, runSummary, useTemplate, type Project,
} from './app.js';
import { closeCheckout, openCheckouts } from './checkout.js';
import { checkName, initCatalog, isGitSource, listTemplates, removeClone, updateCatalog } from './catalog.js';
import { editCatalogEntries, repoConfigFile, userConfigFile } from './config.js';
import { fetchTicket, ticketRequest } from './connect.js';
import { type EngineDeps, advance, cancel, completeHostStation, currentStation, decide, retry, startRun, updateRun } from './engine.js';
import { testLines } from './fixture.js';
import { findBinary, harnessSpecs, isAllowed, isReady } from './harness.js';
import { installFrontDoor, installTargets } from './install.js';
import { collectLessons, describeLessons } from './lessons.js';
import { instantiate, listLocalLines, localLinesDir, resolveLine } from './line.js';
import { serveMcp } from './mcp.js';
import { login, remote } from './remote.js';
import { DEFAULT_SERVER_CONFIG, type Role, type ServerConfig, addToken, loadServerConfig, removeToken, saveServerConfig, serverConfigFile } from './server/auth.js';
import { listen } from './server/index.js';
import {
  addSkills, checkSkill, commitCatalog, countSkills, findSkill, listSkills, nextVersion, publishSkill, removeSkill,
  skillStatus, syncSkills, updateSkills, type Added,
} from './skills.js';
import { collectStats, describeStats } from './stats.js';
import { listRunIds, loadRun, logEvent, packetPath, saveRun } from './store.js';
import type { Priority, RunState } from './types.js';
import { UserError, exists, findProjectDir, globMatch, slugify, whoami, writeFile } from './util.js';

const HELP = `asm - run work end to end through gated, shareable lines

Getting started
  asm init [--harness <name>]         set up this project (and optionally a harness)
  asm doctor                          show harnesses, catalogs and settings in effect
  asm install <harness> [--mcp]       teach a harness to drive asm (writes an Agent Skill)

Lines and templates
  asm line list [--only <names>]      everything you can run here (names: comma-separated, * allowed)
  asm line show <line>                stations and parameters of a line
  asm line validate [<line>]          check one line, or all of this project's lines
  asm line test [<line>] [--catalog <name>]
                                      run a line's fixtures: scripted stations, no models
  asm template list [--audience <a>]  templates shared through catalogs
  asm template use <ref> [--as <name>] [--fork] [--param k=v]
                                      add a template to this project: linked by default
                                      (gets updates), or --fork for a full private copy
  asm template publish <line> --catalog <name> [--as <name>] [--release <version> | --bump patch|minor|major]
                                      [--note <what changed>] [--commit] [--flatten]
                                      share one of this project's lines as a template; --commit also
                                      commits and tags it in the catalog's git repo

Skills (shared instructions for agents, with versions)
  asm skill list [--catalog <name>]   skills shared through catalogs
  asm skill show <catalog>/<skill>    what a skill says, its version and its history
  asm skill add <catalog>/<skill>... [--harness <a,b>] [--at <tag>]
                                      copy skills into this project and record their versions
                                      (<catalog>/* adds all; <catalog>/<skill>@1.2.0 stays on a version)
  asm skill status                    this project's skills: version, local edits, newer versions
  asm skill sync [--force]            make this project's copies match skills.yaml (after a pull)
  asm skill update [<skill>...]       move to the version the catalog has now
  asm skill remove <skill>
  asm skill check <skill-or-folder>   check a skill is well formed
  asm skill publish <skill> --catalog <name> [--release <version> | --bump patch|minor|major]
                                      [--note <what changed>] [--from <folder>] [--commit]
                                      share this project's copy as a new version

Catalogs (where shared templates live)
  asm catalog list
  asm catalog add <name> <path-or-git-url> [--ref <branch-or-tag>] [--repo]
  asm catalog update [<name>]         fetch the latest from git catalogs
  asm catalog remove <name> [--repo]
  asm catalog init <dir> --name <name> [--owner <team>]

Runs
  asm run <line> "<request>" [--param k=v] [--auto] [--host <harness>] [--harness <name>]
          [--checkout per-run|shared]   per-run: work in a checkout and branch of the run's own
          [--priority high|normal|low]  where it stands in a shared server's queue
  asm run starter/intake "<request>"  let the intake line pick the line and start the run on it
  asm run <line> --ticket github:owner/repo#12 | jira:KEY-1 | linear:ENG-1
                                      take the request from a ticket, and report back on it
  asm status [<run>] [--all] [--open] where a run stands and what it needs next (--open: only unfinished runs)
  asm log [<run>]                     the run's audit trail
  asm approve [<run>] [--note "..."]  sign off at a gate
  asm reject [<run>] --feedback "..." send the work back with what should change
  asm station show [<run>]            the work packet for the waiting station
  asm station done [<run>] [--output name=file] [--verdict approve|revise]
  asm retry [<run>] [--from <station>] [--force]
                                      pick up a failed or cancelled run (--force: one stuck as running)
  asm cancel [<run>]
  asm checkout list                   runs that have a checkout of their own on disk
  asm checkout clean [<run>...] [--failed]
                                      remove checkouts of runs that are over; their work stays on a branch
  asm checkout update <run> [--merge] bring a finished run's branch up to date with the branch it started
                                      from and run its checks again; --merge then moves that branch up to it
  asm stats [--line <name>]           how runs ended, and time and pass rate per model
  asm lessons [--line <name>] [--by person|reviewer|check]
                                      every reason work was sent back, to turn repeats into checks

Shared server (web page, permissions, chat apps on the web)
  asm server init [<name>=<dir> ...] [--auth tokens|header|none] [--url <public address>]
  asm server add <name> <dir>         serve another project
  asm server token <user> [--role viewer|requester|runner|approver|admin] [--name <label>] [--revoke]
  asm server show                     the settings in effect, without secrets
  asm serve [--port 4680] [--host 127.0.0.1] [--config <file>]
  asm login <address> --token <token> [--project <name>]
  asm remote <command>                the run commands above, against the server ("asm remote help")

Other
  asm mcp [--project <dir>]           serve these commands to chat apps over MCP
  Add --json to list, show, status and run commands for machine-readable output.
  <run> may be a full id, a unique part of one, or omitted for the most recent run.
`;

const OPTIONS = {
  json: { type: 'boolean' },
  all: { type: 'boolean' },
  auto: { type: 'boolean' },
  fork: { type: 'boolean' },
  force: { type: 'boolean' },
  flatten: { type: 'boolean' },
  mcp: { type: 'boolean' },
  revoke: { type: 'boolean' },
  port: { type: 'string' },
  config: { type: 'string' },
  role: { type: 'string' },
  token: { type: 'string' },
  auth: { type: 'string' },
  url: { type: 'string' },
  by: { type: 'string' },
  ticket: { type: 'string' },
  repo: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  host: { type: 'string' },
  harness: { type: 'string' },
  param: { type: 'string', multiple: true },
  output: { type: 'string', multiple: true },
  verdict: { type: 'string' },
  feedback: { type: 'string' },
  note: { type: 'string' },
  from: { type: 'string' },
  as: { type: 'string' },
  catalog: { type: 'string' },
  line: { type: 'string' },
  release: { type: 'string' },
  bump: { type: 'string' },
  at: { type: 'string' },
  commit: { type: 'boolean' },
  checkout: { type: 'string' },
  only: { type: 'string' },
  failed: { type: 'boolean' },
  open: { type: 'boolean' },
  mine: { type: 'boolean' },
  merge: { type: 'boolean' },
  priority: { type: 'string' },
  ref: { type: 'string' },
  name: { type: 'string' },
  owner: { type: 'string' },
  audience: { type: 'string' },
  project: { type: 'string' },
} as const;

type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>['values'];

function print(text: string): void {
  process.stdout.write(text.endsWith('\n') ? text : text + '\n');
}

function need(value: string | undefined, what: string): string {
  if (!value) throw new UserError(`Missing ${what}. See "asm --help".`);
  return value;
}

/** Report a run after a command changed it. The exit code is 1 only when the run failed. */
function report(run: RunState, flags: Flags): void {
  if (flags.json) print(JSON.stringify(runSummary(run), null, 2));
  else print('\n' + describeRun(run));
  if (run.status === 'failed') process.exitCode = 1;
}

function say(flags: Flags): ((m: string) => void) | undefined {
  return flags.json ? undefined : (m) => process.stderr.write(m + '\n');
}

/**
 * Do a step of a run's work, then carry on every run a handoff station started, one after
 * another, and report them all. `asm serve` works on such runs side by side instead.
 */
async function drive(project: Project, flags: Flags, run: RunState, step: (deps: EngineDeps) => Promise<unknown>): Promise<void> {
  const started: RunState[] = [];
  const deps = (r: RunState) => depsFor(project, r, say(flags), undefined, { onSpawn: (c) => started.push(c) });
  await step(deps(run));
  const all = [run];
  while (started.length) {
    const child = started.shift()!;
    say(flags)?.(`\nCarrying on run ${child.id} on ${child.line.name}`);
    await advance(child, deps(child));
    all.push(child);
  }
  if (flags.json) print(JSON.stringify(all.length === 1 ? runSummary(run) : { ...runSummary(run), started: all.slice(1).map(runSummary) }, null, 2));
  else for (const r of all) print('\n' + describeRun(r));
  if (all.some((r) => r.status === 'failed')) process.exitCode = 1;
}

function cmdCheckout(project: Project, sub: string | undefined, args: string[], flags: Flags): void | Promise<void> {
  const runs = listRunIds(project.dir).map((id) => loadRun(project.dir, id));
  const open = openCheckouts(runs);
  switch (sub ?? 'list') {
    case 'list': {
      if (flags.json) return print(JSON.stringify(open, null, 2));
      if (!open.length) return print('No run has a checkout on disk.');
      for (const c of open) print(`${c.run.padEnd(48)} ${c.status.padEnd(18)} ${c.branch}\n  ${c.dir}`);
      return;
    }
    case 'clean': {
      // Checkouts of runs that are still going are never removed.
      const over = (s: string) => s === 'done' || s === 'cancelled' || (s === 'failed' && (flags.failed || args.length > 0));
      const wanted = args.length ? args.map((a) => loadRun(project.dir, a).id) : undefined;
      const out: string[] = [];
      for (const c of open) {
        if (wanted && !wanted.includes(c.run)) continue;
        if (!over(c.status)) {
          if (wanted) throw new UserError(`Run ${c.run} is ${c.status}. Cancel it first: asm cancel ${c.run}`);
          continue;
        }
        const run = runs.find((r) => r.id === c.run)!;
        const closed = closeCheckout(run);
        run.checkout!.closed = closed;
        saveRun(run);
        logEvent(run, { type: 'checkout.closed', data: { ...closed } });
        out.push(`Removed the checkout of ${c.run}.${closed.branch ? ` Its work is on branch ${closed.branch}${closed.saved ? ' (uncommitted changes were committed there)' : ''}.` : ' It had no changes.'}`);
      }
      const left = openCheckouts(runs.filter((r) => !r.checkout?.closed?.removed)).filter((c) => !wanted || wanted.includes(c.run));
      if (!out.length) out.push('Nothing to remove.');
      const failed = left.filter((c) => c.status === 'failed').length;
      if (failed && !flags.failed && !wanted) out.push(`${failed} failed run(s) still have a checkout. Remove them too with: asm checkout clean --failed`);
      return print(out.join('\n'));
    }
    case 'update': {
      const run = loadRun(project.dir, need(args[0], 'run to bring up to date'));
      return drive(project, flags, run, (deps) => updateRun(run, deps, { merge: flags.merge }));
    }
    default:
      throw new UserError(`Unknown checkout command "${sub}". Use "asm checkout list", "asm checkout clean" or "asm checkout update".`);
  }
}

function cmdInit(project: Project, flags: Flags): void {
  const dir = project.dir;
  const cfgFile = repoConfigFile(dir);
  if (!exists(cfgFile)) {
    writeFile(
      cfgFile,
      [
        '# Settings for this project. Everyone who works here shares them.',
        '# Personal settings go in ~/.assembly-line/config.yaml and win over these.',
        '',
        '# Catalogs of shared templates, for example your team\'s:',
        '# catalogs:',
        '#   - name: platform',
        '#     source: https://github.com/your-org/assembly-line-catalog.git',
        '',
        '# Who does which kind of station. A line names roles, never models.',
        '# routing:',
        '#   roles:',
        '#     planner:     { harness: claude-code, tier: strong }',
        '#     implementer: { harness: claude-code, tier: standard }',
        '#     reviewer:    { harness: codex }',
        '#   independence: prefer-cross-family   # reviewers from another lab when one is installed',
        '',
        '# autonomy: auto   # skip ordinary approval gates (required ones still stop)',
        '',
        '# When every harness is rate limited, wait and try again instead of failing:',
        '# limits: { rate_limit_retries: 3, rate_limit_wait_minutes: 10 }',
        '',
        '# Shell commands run around stations. A failing before_station hook stops the run.',
        '# hooks:',
        '#   on_gate:   ["./scripts/notify.sh \\"$ASM_LINE is waiting at $ASM_STATION\\""]',
        '#   on_finish: ["./scripts/notify.sh \\"$ASM_LINE ended: $ASM_STATUS\\""]',
        '',
      ].join('\n'),
    );
  }
  fs.mkdirSync(localLinesDir(dir), { recursive: true });
  const ignore = path.join(dir, '.gitignore');
  const cur = exists(ignore) ? fs.readFileSync(ignore, 'utf8') : '';
  if (!cur.includes('.assembly-line/runs')) {
    fs.writeFileSync(ignore, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}.assembly-line/runs/\n`);
  }
  print(`Set up ${path.join(dir, '.assembly-line')}`);
  if (flags.harness) cmdInstall(openProject(dir), flags.harness, flags);
  print('\nNext:\n  asm line list                         see what you can run\n  asm run <line> "what you want done"   start a work order');
}

function cmdInstall(project: Project, harness: string, flags: Flags): void {
  const specs = harnessSpecs(project.loaded.config);
  const res = installFrontDoor(project.dir, harness, specs, { mcp: flags.mcp });
  print(`Installed the assembly-line skill for ${installTargets(specs)[harness]!.label}:`);
  for (const f of res.written) print(`  ${path.relative(project.dir, f)}`);
  for (const n of res.notes) print(`Note: ${n}`);
}

function cmdDoctor(project: Project, flags: Flags): void {
  const cfg = project.loaded.config;
  const specs = harnessSpecs(cfg);
  const harnesses = Object.entries(specs).map(([id, spec]) => ({
    id,
    label: spec.label ?? id,
    installed: spec.cloud ? (isReady(spec) ? `key in ${spec.cloud.key_env}` : null) : (findBinary(spec) ?? null),
    cloud: !!spec.cloud,
    needs: spec.cloud ? `set ${spec.cloud.key_env}` : undefined,
    allowed: isAllowed(cfg, id),
    family: spec.family ?? 'depends on model',
    verified: spec.verified ?? 'defined in config',
  }));
  if (flags.json) {
    print(JSON.stringify({ project: project.dir, harnesses, catalogs: project.loaded.catalogs, layers: project.loaded.layers, locked: project.loaded.locked, overridden: project.loaded.overridden, config: cfg }, null, 2));
    return;
  }
  print(`Project: ${project.dir}\n\nHarnesses:`);
  for (const h of harnesses) {
    const state = !h.allowed ? 'not allowed by policy' : h.cloud ? (h.installed ? `ready (${h.installed})` : `cloud agent, not set up: ${h.needs}`) : h.installed ? `installed at ${h.installed}` : 'not installed';
    print(`  ${h.id.padEnd(12)} ${state}\n  ${' '.repeat(12)} ${h.verified}`);
  }
  if (!harnesses.some((h) => h.installed && h.allowed)) {
    print('  None is installed. Runs still work: agent stations wait for whoever drives the run (use --host).');
  }
  print('\nCatalogs:');
  for (const c of project.loaded.catalogs) {
    print(`  ${c.name.padEnd(16)} ${c.available ? `${listTemplates(c).length} template(s), ${countSkills(c)} skill(s)` : `UNAVAILABLE: ${c.problem}`}  [${c.scope}] ${c.source}`);
  }
  print('\nSettings come from (later wins):');
  for (const l of project.loaded.layers) print(`  ${l.name}${l.file ? `  ${l.file}` : ''}`);
  const locked = Object.entries(project.loaded.locked);
  if (locked.length) {
    print('\nLocked by policy:');
    for (const [p, by] of locked) print(`  ${p}  (catalog ${by})`);
  }
  for (const o of project.loaded.overridden) {
    print(`Warning: ${o.attemptedBy} sets ${o.path}, but catalog ${o.lockedBy} enforces its own value.`);
  }
  print(`\nRouting: default ${JSON.stringify(cfg.routing.default)}, independence ${cfg.routing.independence}`);
  for (const [role, r] of Object.entries(cfg.routing.roles)) print(`  ${role.padEnd(12)} ${JSON.stringify(r)}`);
  print(`\nLimits: ${cfg.limits.max_attempts} attempts per station, ${cfg.limits.station_timeout_minutes} minute timeout, ` +
    (cfg.limits.rate_limit_retries ? `wait ${cfg.limits.rate_limit_wait_minutes} minute(s) up to ${cfg.limits.rate_limit_retries} time(s) when rate limited` : 'no waiting when rate limited'));
  const co = cfg.checkout ?? {};
  print(co.mode === 'per-run'
    ? `\nRuns work in: a checkout and branch of their own, from ${co.base ?? 'the last commit'}${co.setup ? `, prepared with "${co.setup}"` : ''}${co.keep ? ', kept when the run is done' : ''}. "asm serve" works on up to ${cfg.limits.concurrent_runs ?? 3} at once.`
    : '\nRuns work in: this folder, one at a time. Set "checkout: { mode: per-run }" to give each run its own checkout and branch.');
  const hooks = Object.entries(cfg.hooks ?? {}).filter(([, cmds]) => cmds?.length);
  if (hooks.length) {
    print('\nHooks (shell commands this project runs around stations):');
    for (const [event, cmds] of hooks) for (const c of cmds!) print(`  ${event.padEnd(15)} ${c}`);
  }
}

function cmdCatalog(project: Project, sub: string | undefined, args: string[], flags: Flags): void {
  const scope = flags.repo ? 'repo' : 'user';
  switch (sub) {
    case undefined:
    case 'list': {
      if (flags.json) return print(JSON.stringify(project.loaded.catalogs, null, 2));
      for (const c of project.loaded.catalogs) {
        print(`${c.name.padEnd(14)} [${c.scope}] ${c.source}${c.ref ? ` @ ${c.ref}` : ''}`);
        print(`  ${c.available ? `${listTemplates(c).length} template(s)${c.description ? `. ${c.description}` : ''}` : `UNAVAILABLE: ${c.problem}`}`);
      }
      return;
    }
    case 'add': {
      const name = need(args[0], 'catalog name');
      let source = need(args[1], 'catalog path or git URL');
      checkName('Catalog', name);
      if (project.loaded.catalogs.some((c) => c.name === name)) throw new UserError(`A catalog named "${name}" is already registered`);
      if (!isGitSource(source)) {
        const abs = path.resolve(source);
        if (!exists(abs)) throw new UserError(`No such folder: ${abs}`);
        source = scope === 'repo' ? path.relative(project.dir, abs) || '.' : abs;
      }
      const file = editCatalogEntries(scope, project.dir, (list) => [...list, { name, source, ...(flags.ref ? { ref: flags.ref } : {}) }]);
      const cat = openProject(project.dir).loaded.catalogs.find((c) => c.name === name)!;
      if (!cat.available) {
        editCatalogEntries(scope, project.dir, (list) => list.filter((e) => e.name !== name));
        throw new UserError(`Could not open catalog "${name}": ${cat.problem}`);
      }
      print(`Added catalog "${name}" (${listTemplates(cat).length} template(s)) to ${file}`);
      if (scope === 'user') print('Tip: add --repo to record it in this project instead, so teammates get it too.');
      return;
    }
    case 'remove': {
      const name = need(args[0], 'catalog name');
      const cat = project.loaded.catalogs.find((c) => c.name === name);
      if (!cat || cat.scope === 'builtin') throw new UserError(`No removable catalog named "${name}"`);
      editCatalogEntries(cat.scope as 'user' | 'repo', project.dir, (list) => list.filter((e) => e.name !== name));
      if (cat.git) removeClone(name);
      print(`Removed catalog "${name}"`);
      return;
    }
    case 'update': {
      const targets = project.loaded.catalogs.filter((c) => c.git && (!args[0] || c.name === args[0]));
      if (args[0] && targets.length === 0) throw new UserError(`No git catalog named "${args[0]}"`);
      if (targets.length === 0) print('No git catalogs to update.');
      for (const c of targets) print(`${c.name}: now at ${updateCatalog(c)}`);
      return;
    }
    case 'init': {
      const dir = path.resolve(need(args[0], 'folder for the new catalog'));
      const name = flags.name ?? path.basename(dir);
      initCatalog(dir, name, flags.owner);
      print(`Created catalog "${name}" in ${dir}`);
      print(`Next:\n  asm catalog add ${name} ${dir}\n  asm template publish <line> --catalog ${name}\n  Put the folder in a git repo to share it with your team.`);
      return;
    }
    default:
      throw new UserError(`Unknown catalog command "${sub}"`);
  }
}

function describeAdded(a: Added): string {
  const version = a.version ?? a.hash;
  const what = !a.changed ? `${version}, already current` : a.previous && a.previous !== a.version ? `${a.previous} -> ${version}` : version;
  return `  ${a.name}  ${what}${a.at ? `  (staying at ${a.at})` : ''}  from ${a.from}`;
}

function cmdSkill(project: Project, sub: string | undefined, args: string[], flags: Flags): void {
  const harnesses = flags.harness ? flags.harness.split(',').map((h) => h.trim()).filter(Boolean) : undefined;
  switch (sub ?? 'list') {
    case 'list': {
      const cats = project.loaded.catalogs.filter((c) => !flags.catalog || c.name === flags.catalog);
      if (flags.catalog && cats.length === 0) throw new UserError(`Unknown catalog "${flags.catalog}". See "asm catalog list".`);
      const all = cats.flatMap((c) => listSkills(c));
      if (flags.json) return print(JSON.stringify(all, null, 2));
      if (all.length === 0) return print('No shared skills found. Publish one with "asm skill publish <skill> --catalog <name>".');
      for (const s of all) {
        const d = (s.description ?? '').replace(/\s+/g, ' ');
        print(`${s.ref}${s.version ? `  ${s.version}` : ''}${s.license ? `  [${s.license}]` : ''}`);
        if (d) print(`    ${d.length > 150 ? `${d.slice(0, 147)}...` : d}`);
      }
      return;
    }
    case 'show': {
      const info = findSkill(project.loaded.catalogs, need(args[0], 'skill reference, like pstack/unslop'));
      if (flags.json) return print(JSON.stringify(info, null, 2));
      print(`${info.ref}${info.version ? `  version ${info.version}` : ''}${info.license ? `  license ${info.license}` : ''}`);
      print(`Folder: ${info.dir}\n`);
      print(fs.readFileSync(info.file, 'utf8').trimEnd());
      const log = path.join(info.dir, 'CHANGELOG.md');
      if (exists(log)) print(`\n${fs.readFileSync(log, 'utf8').trimEnd()}`);
      return;
    }
    case 'add': {
      if (args.length === 0) need(undefined, 'skill reference, like pstack/unslop');
      const added = addSkills(project, args, { harnesses, at: flags.at, force: flags.force });
      if (flags.json) return print(JSON.stringify(added, null, 2));
      print(`Added ${added.length} skill(s) to ${[...new Set(added.flatMap((a) => a.dirs.map((d) => path.dirname(d))))].join(', ')}:`);
      for (const a of added) print(describeAdded(a));
      print('Recorded in .assembly-line/skills.yaml. Commit that file; teammates run "asm skill sync" to get the same versions.');
      return;
    }
    case 'status': {
      const states = skillStatus(project);
      if (flags.json) return print(JSON.stringify(states, null, 2));
      if (states.length === 0) return print('This project uses no shared skills yet. See "asm skill list".');
      for (const s of states) {
        const notes: string[] = [];
        if (s.state === 'missing') notes.push(`not installed in ${s.where.join(', ')}: run "asm skill sync"`);
        if (s.state === 'changed here') notes.push(`edited in ${s.where.join(', ')}: "asm skill publish ${s.name} --catalog <name>" shares the edit, "asm skill sync --force" discards it`);
        if (s.latest && s.at) notes.push(`staying at ${s.at}; the catalog has ${s.latest.version ?? s.latest.hash}`);
        else if (s.latest) notes.push(`the catalog has ${s.latest.version && s.latest.version !== s.version ? s.latest.version : 'a changed copy'}: run "asm skill update ${s.name}"`);
        if (s.problem) notes.push(s.problem);
        print(`${s.name}  ${s.version ?? '(no version)'}  from ${s.from}  ${notes.length ? '' : 'up to date'}`);
        for (const n of notes) print(`    ${n}`);
      }
      return;
    }
    case 'sync': {
      const res = syncSkills(project, { force: flags.force });
      if (flags.json) return print(JSON.stringify(res, null, 2));
      for (const d of res.installed) print(`Installed ${d}`);
      for (const d of res.kept) print(`Left alone (edited here): ${d}. Pass --force to replace it.`);
      for (const p of res.problems) print(`Problem: ${p}`);
      if (res.installed.length + res.kept.length + res.problems.length === 0) print('Every skill already matches skills.yaml.');
      if (res.problems.length) process.exitCode = 1;
      return;
    }
    case 'update': {
      const added = updateSkills(project, args, { force: flags.force });
      if (flags.json) return print(JSON.stringify(added, null, 2));
      if (added.length === 0) return print('This project uses no shared skills yet.');
      for (const a of added) print(describeAdded(a));
      if (added.some((a) => a.changed)) print('Commit .assembly-line/skills.yaml so teammates move to the same versions.');
      return;
    }
    case 'remove': {
      const name = need(args[0], 'skill name');
      const removed = removeSkill(project, name);
      print(`Removed "${name}"${removed.length ? ` from ${removed.join(', ')}` : ''}`);
      return;
    }
    case 'check': {
      const arg = need(args[0], 'skill name or folder');
      const direct = path.resolve(project.dir, arg);
      const dir = exists(path.join(direct, 'SKILL.md')) ? direct
        : Object.values(installTargets(harnessSpecs(project.loaded.config))).map((t) => path.join(project.dir, t.skills_dir, arg)).find((d) => exists(path.join(d, 'SKILL.md')));
      if (!dir) throw new UserError(`No skill found at "${arg}"`);
      const res = checkSkill(dir);
      if (flags.json) print(JSON.stringify({ dir, ...res }, null, 2));
      else {
        for (const p of res.problems) print(`Problem: ${p}`);
        for (const w of res.warnings) print(`Warning: ${w}`);
        print(res.problems.length ? `${path.relative(project.dir, dir) || dir}: ${res.problems.length} problem(s)` : `${path.relative(project.dir, dir) || dir}: well formed`);
      }
      if (res.problems.length) process.exitCode = 1;
      return;
    }
    case 'publish': {
      const name = need(args[0], 'name of the skill to publish');
      const catName = need(flags.catalog, '--catalog <name>');
      const cat = project.loaded.catalogs.find((c) => c.name === catName);
      if (!cat) throw new UserError(`Unknown catalog "${catName}". See "asm catalog list".`);
      const res = publishSkill(project, name, cat, { from: flags.from, version: flags.release, bump: flags.bump, note: flags.note, commit: flags.commit });
      if (flags.json) return print(JSON.stringify(res, null, 2));
      print(`Published ${res.ref} ${res.version}${res.previous ? ` (was ${res.previous})` : ''} to ${res.dir}`);
      if (res.committed) {
        print(`Committed ${res.committed.commit} and tagged ${res.committed.tag} in ${res.committed.root}`);
        print(`To share it, push that commit and tag: git -C ${res.committed.root} push origin HEAD ${res.committed.tag}`);
      } else print(`To share it, commit and push in ${cat.dir} (or publish with --commit)`);
      print(`Teammates get it with: asm catalog update ${cat.name} && asm skill update ${name}`);
      return;
    }
    default:
      throw new UserError(`Unknown skill command "${sub}"`);
  }
}

function cmdTemplate(project: Project, sub: string | undefined, args: string[], flags: Flags): void | Promise<void> {
  switch (sub) {
    case undefined:
    case 'list': {
      const all = project.loaded.catalogs.flatMap((c) => listTemplates(c));
      const shown = flags.audience ? all.filter((t) => t.audience?.includes(flags.audience!)) : all;
      if (flags.json) return print(JSON.stringify(shown, null, 2));
      if (shown.length === 0) return print('No templates found.');
      for (const t of shown) {
        print(`${t.ref}${t.version ? ` v${t.version}` : ''}${t.audience?.length ? `  [${t.audience.join(', ')}]` : ''}${t.extends ? `  extends ${t.extends}` : ''}`);
        if (t.description) print(`  ${t.description}`);
      }
      return;
    }
    case 'show':
      return cmdLine(project, 'show', args, flags);
    case 'use': {
      const ref = need(args[0], 'template reference, like starter/software-feature');
      const file = useTemplate(project, ref, { as: flags.as, fork: flags.fork, values: parseParams(flags.param) });
      const name = path.basename(file, '.yaml');
      print(`${flags.fork ? 'Forked' : 'Linked'} ${ref} as "${name}": ${path.relative(project.dir, file)}`);
      print(flags.fork
        ? 'It is now a full copy: edit it freely. It no longer receives updates from the template.'
        : 'Edit the file to set parameters or patch stations. It keeps receiving updates from the template.');
      print(`Run it with: asm run ${name} "<request>"`);
      return;
    }
    case 'publish': {
      const lineName = need(args[0], 'name of the line to publish');
      const catName = need(flags.catalog, '--catalog <name>');
      const cat = project.loaded.catalogs.find((c) => c.name === catName);
      if (!cat) throw new UserError(`Unknown catalog "${catName}". See "asm catalog list".`);
      const name = flags.as ?? lineName;
      const current = listTemplates(cat).find((t) => t.name === name)?.version;
      const version = flags.release || flags.bump || flags.commit ? nextVersion(current, { version: flags.release, bump: flags.bump }) : undefined;
      const res = publishTemplate(project, lineName, cat, { as: flags.as, version, flatten: flags.flatten });
      print(`Published ${res.ref}${version ? ` ${version}${current ? ` (was ${current})` : ''}` : ''} to ${res.dir}`);
      print(`Others can use it with: asm template use ${res.ref}`);
      if (flags.commit) {
        const summary = (flags.note ?? '').trim().split('\n')[0];
        const done = commitCatalog(cat, [path.join('templates', name)], `template ${name} ${version}${summary ? `: ${summary}` : ''}`, `template/${name}@${version}`);
        print(`Committed ${done.commit} and tagged ${done.tag} in ${done.root}`);
        print(`To share it, push that commit and tag: git -C ${done.root} push origin HEAD ${done.tag}`);
      } else if (exists(path.join(cat.dir, '.git')) || cat.git) print(`To share it, commit and push in ${cat.dir}`);
      return;
    }
    default:
      throw new UserError(`Unknown template command "${sub}"`);
  }
}

async function cmdLine(project: Project, sub: string | undefined, args: string[], flags: Flags): Promise<void> {
  switch (sub) {
    case undefined:
    case 'list': {
      const only = (flags.only ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      const lines = listRunnable(project).filter((l) => !only.length || only.some((g) => globMatch(g, l.ref) || globMatch(g, l.name)));
      if (flags.json) return print(JSON.stringify(lines, null, 2));
      const local = lines.filter((l) => l.source === 'local');
      const shared = lines.filter((l) => l.source !== 'local');
      if (local.length) {
        print('This project:');
        for (const l of local) print(`  ${l.ref.padEnd(34)} ${l.error ? `BROKEN: ${l.error.split('\n')[0]}` : `${l.extends ? `(extends ${l.extends}) ` : ''}${l.description ?? ''}`}`);
        print('');
      }
      print('Shared templates:');
      for (const l of shared) print(`  ${l.ref.padEnd(34)} ${l.description ?? ''}`);
      return;
    }
    case 'show': {
      const line = resolveLine(need(args[0], 'line name'), project.ctx);
      if (flags.json) return print(JSON.stringify({ ...line, stations: instantiate(line, {}, true).stations }, null, 2));
      return print(describeLine(line));
    }
    case 'validate': {
      const refs = args[0] ? [args[0]] : listLocalLines(project.dir).map((l) => `local:${l.name}`);
      if (refs.length === 0) return print('This project has no lines of its own to validate.');
      let bad = 0;
      for (const ref of refs) {
        try {
          const line = resolveLine(ref, project.ctx);
          instantiate(line, {}, true);
          print(`ok    ${ref} (${line.stations.length} stations)`);
        } catch (e) {
          bad += 1;
          print(`FAIL  ${ref}\n${(e as Error).message.split('\n').map((l) => `      ${l}`).join('\n')}`);
        }
      }
      if (bad) process.exitCode = 1;
      return;
    }
    case 'test': {
      const results = await testLines(project, args, { catalog: flags.catalog });
      if (flags.json) print(JSON.stringify(results, null, 2));
      else if (results.length === 0) {
        print(`No fixtures found. Add one under .assembly-line/fixtures/<line>/, or name a line: asm line test <line>.`);
      } else {
        for (const r of results) {
          print(`${r.ok ? 'ok   ' : 'FAIL '} ${r.line}: ${r.fixture}`);
          for (const p of r.problems) print(`       ${p}`);
        }
        const bad = results.filter((r) => !r.ok).length;
        print(`\n${results.length - bad} of ${results.length} fixture(s) passed.`);
      }
      if (results.some((r) => !r.ok)) process.exitCode = 1;
      return;
    }
    default:
      throw new UserError(`Unknown line command "${sub}"`);
  }
}

function readPriority(value: string | undefined): Priority | undefined {
  if (value === undefined) return undefined;
  if (value !== 'high' && value !== 'normal' && value !== 'low') throw new UserError(`--priority is high, normal or low, not "${value}"`);
  return value;
}

/** An unfinished run in a few fields: what a sorter needs to tell whether a new request is already being handled. */
function briefly(r: RunState): Record<string, unknown> {
  return {
    id: r.id,
    line: r.line.name,
    status: r.status,
    station: currentStation(r)?.id,
    started: r.createdAt,
    by: r.createdBy,
    request: r.request.length > 600 ? `${r.request.slice(0, 600)}...` : r.request,
  };
}

async function cmdRun(project: Project, args: string[], flags: Flags): Promise<void> {
  const ref = need(args[0], 'line to run');
  let request = args.slice(1).join(' ').trim() || (process.stdin.isTTY || flags.ticket ? '' : fs.readFileSync(0, 'utf8').trim());
  const line = resolveLine(ref, project.ctx);
  let ticket;
  if (flags.ticket) {
    const got = await fetchTicket(project.loaded.config, flags.ticket);
    ticket = got.ticket;
    request = ticketRequest(got.ticket, got.body, request);
    say(flags)?.(`Read ${got.ticket.kind} ticket ${got.ticket.ref}: ${got.ticket.title}`);
  }
  const run = startRun({
    ...runSetup(project, line, flags.checkout),
    request,
    ticket,
    params: parseParams(flags.param),
    host: flags.host !== undefined,
    hostHarness: flags.host,
    auto: flags.auto || project.loaded.config.autonomy === 'auto',
    harness: flags.harness,
    actor: whoami(project.dir),
    priority: readPriority(flags.priority),
  });
  say(flags)?.(`Started run ${run.id} on ${line.name}`);
  if (run.checkout) {
    say(flags)?.(`It works in its own checkout, on branch ${run.checkout.branch}: ${run.checkout.dir}`);
    if (run.checkout.uncommitted) say(flags)?.('Note: the checkout starts from the last commit. Your uncommitted changes are not in it.');
  }
  await drive(project, flags, run, (deps) => advance(run, deps));
}

function parseOutputs(pairs: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs ?? []) {
    const eq = pair.indexOf('=');
    if (eq <= 0) throw new UserError(`--output expects name=file, got "${pair}"`);
    const file = pair.slice(eq + 1);
    if (!exists(file)) throw new UserError(`No such file: ${file}`);
    out[pair.slice(0, eq)] = fs.readFileSync(file, 'utf8');
  }
  return out;
}

function serverSummary(cfg: ServerConfig, file: string): string {
  const out = [`Server settings: ${file}`, '', 'Projects'];
  for (const p of cfg.projects) out.push(`  ${p.name.padEnd(20)} ${p.dir}`);
  out.push('', `Sign-in: ${cfg.auth.mode === 'tokens' ? 'API tokens' : cfg.auth.mode === 'header' ? `single sign-on header "${cfg.auth.header}" from ${cfg.auth.trusted_proxies.join(', ')}, and API tokens` : 'off (this machine only)'}`);
  out.push(`People not listed below get the role: ${cfg.default_role}`);
  if (cfg.public_url) out.push(`Public address: ${cfg.public_url}`);
  out.push('', 'People');
  const users = Object.entries(cfg.users);
  if (!users.length) out.push('  (none yet: "asm server token <user> --role admin")');
  for (const [user, u] of users) {
    const tokens = cfg.tokens.filter((t) => t.user === user).map((t) => t.name);
    out.push(`  ${user.padEnd(28)} ${(u.role ?? cfg.default_role).padEnd(9)} ${u.groups?.length ? `groups: ${u.groups.join(', ')}  ` : ''}${tokens.length ? `tokens: ${tokens.join(', ')}` : ''}`.trimEnd());
  }
  if (cfg.rules.length) {
    out.push('', 'Rules');
    for (const r of cfg.rules) out.push(`  ${r.lines.padEnd(28)} ${(['view', 'run', 'approve'] as const).filter((k) => r[k]).map((k) => `${k}: ${r[k]!.join(', ')}`).join('; ')}`);
  }
  if (cfg.separate_approver) out.push('', 'A required sign-off must come from someone other than the person who started the run.');
  if (cfg.slack) out.push('', `Slack approvals: on, ${Object.keys(cfg.slack.users ?? {}).length} linked account(s)`);
  return out.join('\n');
}

async function cmdServer(sub: string | undefined, args: string[], flags: Flags): Promise<void> {
  const file = flags.config ? path.resolve(flags.config) : serverConfigFile();
  switch (sub) {
    case 'init': {
      if (exists(file)) throw new UserError(`${file} already exists. Edit it, or add projects with "asm server add <name> <dir>".`);
      const projects = args.map((pair) => {
        const eq = pair.indexOf('=');
        if (eq <= 0) throw new UserError(`Projects are given as name=dir, got "${pair}"`);
        return { name: pair.slice(0, eq), dir: path.resolve(pair.slice(eq + 1)) };
      });
      if (!projects.length) {
        const dir = findProjectDir();
        projects.push({ name: slugify(path.basename(dir)) || 'project', dir });
      }
      const mode = flags.auth ?? 'tokens';
      if (mode !== 'tokens' && mode !== 'header' && mode !== 'none') throw new UserError('--auth must be tokens, header or none');
      const cfg: ServerConfig = { ...structuredClone(DEFAULT_SERVER_CONFIG), projects, auth: { ...DEFAULT_SERVER_CONFIG.auth, mode }, ...(flags.url ? { public_url: flags.url } : {}) };
      saveServerConfig(cfg, file);
      loadServerConfig(file);
      print(`Wrote ${file}\n`);
      print(mode === 'none'
        ? 'Sign-in is off, so the server only answers on this machine. Start it with "asm serve".'
        : 'Next: create yourself a token with "asm server token <your-email> --role admin", then "asm serve".');
      return;
    }
    case 'add': {
      const cfg = loadServerConfig(file);
      const name = need(args[0], 'project name');
      const dir = path.resolve(need(args[1], 'project directory'));
      if (cfg.projects.some((p) => p.name === name)) throw new UserError(`There is already a project named "${name}".`);
      cfg.projects.push({ name, dir });
      saveServerConfig(cfg, file);
      loadServerConfig(file);
      return print(`Added project ${name} (${dir}). Restart the server to pick it up.`);
    }
    case 'token': {
      const cfg = loadServerConfig(file);
      const user = need(args[0], 'user (usually an email address)').toLowerCase();
      const name = flags.name ?? 'default';
      if (flags.revoke) {
        if (!removeToken(cfg, user, name)) throw new UserError(`${user} has no token named "${name}".`);
        saveServerConfig(cfg, file);
        return print(`Revoked ${user}'s token "${name}". Restart the server for this to take effect.`);
      }
      const token = addToken(cfg, user, name, flags.role as Role | undefined);
      saveServerConfig(cfg, file);
      print(`Token for ${user} (${cfg.users[user]!.role}), shown once:\n\n  ${token}\n`);
      print('Paste it into the web page, or run: asm login <server address> --token <token>');
      print('Restart the server if it is already running.');
      return;
    }
    case 'show':
      return print(serverSummary(loadServerConfig(file), file));
    default:
      throw new UserError('Use "asm server init", "add", "token" or "show". See "asm --help".');
  }
}

async function cmdServe(flags: Flags): Promise<void> {
  const file = flags.config ? path.resolve(flags.config) : serverConfigFile();
  const cfg = loadServerConfig(file);
  const port = flags.port === undefined ? 4680 : Number(flags.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UserError('--port must be a number between 0 and 65535');
  const host = flags.host ?? '127.0.0.1';
  const { url } = await listen(cfg, { port, host }, { log: (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`), localUser: whoami(process.cwd()) });
  print(`Assembly line is serving ${cfg.projects.map((p) => p.name).join(', ')} at ${url}`);
  print(cfg.auth.mode === 'none' ? 'Sign-in is off: anyone using this machine is an admin.' : `Sign-in: ${cfg.auth.mode === 'tokens' ? 'API tokens' : 'single sign-on header, and API tokens'}.`);
  if (host === '127.0.0.1' && cfg.auth.mode !== 'none') print('Listening on this machine only. Put it behind your HTTPS proxy, or pass --host 0.0.0.0 on a trusted network.');
  print('Press Ctrl+C to stop.');
  await new Promise(() => undefined);
}

async function main(): Promise<void> {
  const { values: flags, positionals } = parseArgs({ options: OPTIONS, allowPositionals: true, strict: true });
  const [cmd, ...rest] = positionals;
  if (flags.version) return print('0.1.0');
  if (flags.help || !cmd || cmd === 'help') return print(HELP);
  if (cmd === 'server') return cmdServer(rest[0], rest.slice(1), flags);
  if (cmd === 'serve') return cmdServe(flags);
  if (cmd === 'login') return print(await login(need(rest[0], 'server address'), { token: flags.token ?? process.env.ASM_TOKEN, project: flags.project }));
  if (cmd === 'remote') return print(await remote(rest, flags, (line) => process.stderr.write(line + '\n')));

  const projectDir = flags.project ? path.resolve(flags.project) : cmd === 'init' ? process.cwd() : findProjectDir();
  if (cmd === 'mcp') return serveMcp(projectDir);
  const project = openProject(projectDir);
  const runOf = (id?: string) => loadRun(project.dir, id);

  switch (cmd) {
    case 'init':
      return cmdInit(project, flags);
    case 'doctor':
      return cmdDoctor(project, flags);
    case 'install':
      return cmdInstall(project, need(rest[0], `harness name (one of: ${Object.keys(installTargets(harnessSpecs(project.loaded.config))).join(', ')})`), flags);
    case 'catalog':
      return cmdCatalog(project, rest[0], rest.slice(1), flags);
    case 'template':
      return cmdTemplate(project, rest[0], rest.slice(1), flags);
    case 'skill':
    case 'skills':
      return cmdSkill(project, rest[0], rest.slice(1), flags);
    case 'line':
    case 'lines':
      return cmdLine(project, rest[0], rest.slice(1), flags);
    case 'run':
      return cmdRun(project, rest, flags);
    case 'checkout':
    case 'checkouts':
      return cmdCheckout(project, rest[0], rest.slice(1), flags);
    case 'status': {
      if (flags.all || flags.open) {
        let runs = listRunIds(project.dir).map((id) => runOf(id));
        if (flags.open) {
          // Runs that only pass a request on (intake) are left out, and so is the run asking.
          const over = ['done', 'failed', 'cancelled'];
          runs = runs.filter((r) => !over.includes(r.status) && r.id !== process.env.ASM_RUN_ID && !r.line.stations.some((s) => s.kind === 'handoff'));
          if (flags.json) return print(JSON.stringify(runs.map(briefly), null, 2));
          if (runs.length === 0) return print('No unfinished runs.');
        }
        if (flags.json) return print(JSON.stringify(runs.map(runSummary), null, 2));
        if (runs.length === 0) return print('No runs yet.');
        for (const r of runs) print(`${r.id.padEnd(48)} ${r.status.padEnd(18)} ${r.line.name}${currentStation(r) && r.status !== 'done' ? ` @ ${currentStation(r)!.id}` : ''}`);
        return;
      }
      const run = runOf(rest[0]);
      return print(flags.json ? JSON.stringify(runSummary(run), null, 2) : describeRun(run));
    }
    case 'log':
      return print(describeLog(project, runOf(rest[0])));
    case 'approve':
    case 'reject': {
      const run = runOf(rest[0]);
      return drive(project, flags, run, (deps) => decide(run, deps, cmd, cmd === 'approve' ? flags.note : flags.feedback));
    }
    case 'station': {
      const run = runOf(rest[1]);
      const st = currentStation(run);
      if (rest[0] === 'show') {
        if (run.status !== 'awaiting-host' || !st) return print(describeRun(run));
        return print(fs.readFileSync(packetPath(run, st.id), 'utf8'));
      }
      if (rest[0] === 'done') {
        const verdict = flags.verdict?.toUpperCase();
        if (verdict && verdict !== 'APPROVE' && verdict !== 'REVISE') throw new UserError('--verdict must be approve or revise');
        return drive(project, flags, run, (deps) =>
          completeHostStation(run, deps, {
            outputs: parseOutputs(flags.output),
            verdict: verdict as 'APPROVE' | 'REVISE' | undefined,
          }),
        );
      }
      throw new UserError('Use "asm station show" or "asm station done".');
    }
    case 'retry': {
      const run = runOf(rest[0]);
      return drive(project, flags, run, (deps) => retry(run, deps, { from: flags.from, force: flags.force }));
    }
    case 'cancel': {
      const run = runOf(rest[0]);
      await cancel(run, depsFor(project, run));
      return report(run, flags);
    }
    case 'stats': {
      const stats = collectStats(project, { line: flags.line });
      return print(flags.json ? JSON.stringify(stats, null, 2) : describeStats(stats));
    }
    case 'lessons': {
      if (flags.by && flags.by !== 'person' && flags.by !== 'reviewer' && flags.by !== 'check') throw new UserError('--by must be person, reviewer or check');
      const lessons = collectLessons(project, { line: flags.line, by: flags.by as 'person' | 'reviewer' | 'check' | undefined });
      return print(flags.json ? JSON.stringify(lessons, null, 2) : describeLessons(lessons));
    }
    default:
      throw new UserError(`Unknown command "${cmd}". See "asm --help".`);
  }
}

// Output piped into something that stops reading early (such as `head`) is not an error.
process.stdout.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EPIPE') process.exit(0);
  throw e;
});

main().catch((e: unknown) => {
  if (e instanceof UserError || (e as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')) {
    process.stderr.write(`asm: ${(e as Error).message}\n`);
  } else {
    process.stderr.write(`asm: unexpected error\n${(e as Error).stack ?? e}\n`);
  }
  process.exitCode = 1;
});
