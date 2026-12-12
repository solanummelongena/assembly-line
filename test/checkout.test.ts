import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { depsFor, describeRun, listRunnable, runSetup, runSummary } from '../src/app.js';
import { closeCheckout, mainProjectOf, openCheckouts } from '../src/checkout.js';
import { type EngineDeps, advance, cancel, currentStation, decide, nextStep, retry, startRun } from '../src/engine.js';
import { testLines } from '../src/fixture.js';
import { resolveLine, validateStations } from '../src/line.js';
import { parseAsks, parseRoute } from '../src/packet.js';
import { artifactPath, listRunIds, loadRun, packetPath, readEvents } from '../src/store.js';
import type { RunState } from '../src/types.js';
import { fakeDeps, git, localLine, open, sandbox, write, type Sandbox } from './helpers.js';

Object.assign(process.env, { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' });

const CHANGE = `
name: change
params:
  file: { required: true }
  check: { default: "true" }
stations:
  - id: edit
    run: echo "{{params.file}} changed" > {{params.file}} && pwd
  - id: check
    run: "{{params.check}}"
  - id: sign-off
    kind: human
    instructions: Look at the change.
`;

/** A project that is a git repository with one commit, as a run's own checkout needs. */
function repo(config = ''): Sandbox {
  const sb = sandbox();
  write(path.join(sb.project, '.assembly-line', 'config.yaml'), config || 'autonomy: gated\n');
  write(path.join(sb.project, '.gitignore'), '.assembly-line/runs/\n');
  write(path.join(sb.project, 'README.md'), 'A project.\n');
  localLine(sb, 'change', CHANGE);
  git(sb.project, 'init', '-q');
  git(sb.project, 'add', '.');
  git(sb.project, 'commit', '-q', '-m', 'start');
  return sb;
}

function begin(sb: Sandbox, line: string, request: string, params: Record<string, string> = {}, mode?: string): RunState {
  const p = open(sb);
  return startRun({ ...runSetup(p, resolveLine(line, p.ctx), mode), request, params, actor: 'tester' });
}

const branches = (sb: Sandbox) => git(sb.project, 'branch', '--format=%(refname:short)').trim().split('\n').sort();

test('checkout: two runs each work in a checkout and branch of their own, and neither touches the project', async () => {
  const sb = repo('checkout:\n  mode: per-run\n');
  const deps = fakeDeps();
  const a = begin(sb, 'change', 'first', { file: 'a.txt' });
  const b = begin(sb, 'change', 'second', { file: 'b.txt' });
  assert.notEqual(a.checkout!.dir, b.checkout!.dir);
  assert.equal(a.checkout!.branch, `asm/${a.id}`);
  assert.equal(fs.existsSync(path.join(a.checkout!.dir, 'README.md')), true, 'the checkout holds the project as last committed');
  assert.equal(a.checkout!.dir.startsWith(fs.realpathSync(sb.home)), true, 'checkouts live outside the project');

  // Both are part-way through at the same time.
  await Promise.all([advance(a, deps), advance(b, deps)]);
  assert.deepEqual([a.status, b.status], ['awaiting-approval', 'awaiting-approval']);
  assert.equal(fs.readFileSync(path.join(a.checkout!.dir, 'a.txt'), 'utf8'), 'a.txt changed\n');
  assert.equal(fs.existsSync(path.join(a.checkout!.dir, 'b.txt')), false, 'one run does not see the other\'s files');
  assert.equal(fs.existsSync(path.join(sb.project, 'a.txt')), false, 'the project itself is untouched');
  assert.match(fs.readFileSync(artifactPath(a, 'edit.log'), 'utf8'), new RegExp(a.id), 'the station ran inside the run\'s checkout');
  assert.match(describeRun(a), new RegExp(`Checkout: .*${a.id}\\s+Branch: asm/${a.id}`));
  assert.deepEqual(openCheckouts([a, b]).map((c) => c.run), [a.id, b.id]);

  // The run state is kept with the project, where every run is listed, also when asked from inside a checkout.
  assert.deepEqual(listRunIds(sb.project).sort(), [a.id, b.id].sort());
  assert.equal(mainProjectOf(a.checkout!.dir), fs.realpathSync(sb.project));
  assert.equal(loadRun(a.checkout!.dir, b.id).id, b.id);

  // Finishing commits what the run left uncommitted to its branch and removes the checkout.
  await decide(a, deps, 'approve');
  assert.equal(a.status, 'done');
  assert.deepEqual(a.checkout!.closed, { branch: `asm/${a.id}`, commits: 1, saved: true, removed: true });
  assert.equal(fs.existsSync(a.checkout!.root), false);
  assert.equal(git(sb.project, 'show', `asm/${a.id}:a.txt`), 'a.txt changed\n');
  assert.match(git(sb.project, 'log', '-1', '--format=%s%n%b', `asm/${a.id}`), /change: first[\s\S]*assembly-line run/);
  assert.match(nextStep(a), new RegExp(`changes are on branch asm/${a.id}.*git merge asm/${a.id}`));
  assert.equal(git(sb.project, 'status', '--porcelain').trim(), '', 'nothing changed in the project\'s own working tree');
  assert.equal(readEvents(sb.project, a.id).some((e) => e.type === 'checkout.closed'), true);
  assert.equal((runSummary(a) as { checkout: { open: boolean } }).checkout.open, false);

  // The other run is still open and unaffected.
  assert.equal(fs.existsSync(path.join(b.checkout!.dir, 'b.txt')), true);
  await decide(b, deps, 'approve');
  assert.deepEqual(branches(sb), [`asm/${a.id}`, `asm/${b.id}`, 'main'].sort());
});

test('checkout: a failed run keeps its checkout, can be retried there, and cleaning it keeps the work on a branch', async () => {
  const sb = repo();
  const deps = fakeDeps();
  const run = begin(sb, 'change', 'needs a flag', { file: 'c.txt', check: 'test -f ok.flag' }, 'per-run');
  await advance(run, deps);
  assert.equal(run.status, 'failed');
  assert.equal(fs.existsSync(path.join(run.checkout!.dir, 'c.txt')), true, 'the work is still there to look at');
  assert.match(nextStep(run), /Its checkout is kept at/);

  // The checkout is removed while the run is failed; its work goes to the branch.
  run.checkout!.closed = closeCheckout(run);
  assert.equal(fs.existsSync(run.checkout!.root), false);
  assert.equal(git(sb.project, 'show', `asm/${run.id}:c.txt`), 'c.txt changed\n');

  // Retrying puts the checkout back from that branch and carries on.
  write(path.join(sb.project, 'unrelated.txt'), 'x');
  await retry(run, deps, { from: 'check' });
  assert.equal(run.status, 'failed', 'still no flag');
  assert.equal(fs.readFileSync(path.join(run.checkout!.dir, 'c.txt'), 'utf8'), 'c.txt changed\n', 'the earlier work came back with the checkout');
  fs.writeFileSync(path.join(run.checkout!.dir, 'ok.flag'), '');
  await retry(run, deps);
  assert.equal(run.status, 'awaiting-approval');
  await decide(run, deps, 'approve');
  assert.equal(run.status, 'done');
  assert.equal(run.checkout!.closed!.commits, 2);
  assert.equal(git(sb.project, 'show', `asm/${run.id}:ok.flag`), '');

  // A cancelled run keeps its checkout too.
  const other = begin(sb, 'change', 'stop me', { file: 'd.txt' }, 'per-run');
  await advance(other, deps);
  await cancel(other, deps);
  assert.equal(fs.existsSync(other.checkout!.dir), true);
  assert.match(nextStep(other), /asm checkout clean/);
});

test('checkout: a run that changes nothing leaves no branch, the setup command runs first, and the shared checkout is still the default', async () => {
  const sb = repo('checkout:\n  setup: echo installed > .deps && echo ready\n');
  localLine(sb, 'look', 'name: look\nstations:\n  - id: look\n    run: cat .deps\n');
  const deps = { ...fakeDeps(), cfg: open(sb).loaded.config } as EngineDeps;

  const shared = begin(sb, 'look', 'x');
  assert.equal(shared.checkout, undefined, 'without the setting, runs share the project\'s checkout as before');

  write(path.join(sb.project, '.gitignore'), '.assembly-line/runs/\n.deps\n');
  git(sb.project, 'commit', '-qam', 'ignore deps');
  const run = begin(sb, 'look', 'x', {}, 'per-run');
  assert.equal(run.checkout!.ready, undefined);
  await advance(run, deps);
  assert.equal(run.status, 'done');
  assert.equal(fs.readFileSync(artifactPath(run, 'checkout.log'), 'utf8').trim(), 'ready');
  assert.equal(fs.readFileSync(artifactPath(run, 'look.log'), 'utf8').trim(), 'installed', 'the setup command ran in the checkout before the first station');
  assert.deepEqual(run.checkout!.closed, { branch: undefined, commits: 0, saved: false, removed: true });
  assert.deepEqual(branches(sb), ['main'], 'a run that changed nothing leaves no branch behind');

  // A setup command that fails stops the run before any station.
  const bad = begin(sb, 'look', 'x', {}, 'per-run');
  bad.checkout!.setup = 'echo no network; exit 3';
  await advance(bad, deps);
  assert.equal(bad.status, 'failed');
  assert.match(bad.failure!, /setup command.*exited with code 3/);
  assert.equal(bad.stations.look?.attempts ?? 0, 0);

  // Clear messages when a checkout cannot be made.
  assert.throws(() => begin(sb, 'look', 'x', {}, 'sideways'), /"shared" or "per-run"/);
  const plain = sandbox();
  localLine(plain, 'look', 'name: look\nstations:\n  - id: look\n    run: "true"\n');
  assert.throws(() => begin(plain, 'look', 'x', {}, 'per-run'), /only have its own checkout in a git repository/);
  git(plain.project, 'init', '-q');
  assert.throws(() => begin(plain, 'look', 'x', {}, 'per-run'), /has none yet\. Commit first/);
  assert.equal(listRunIds(plain.project).length, 0, 'no run is left behind when its checkout could not be made');
});

const FIX = `
name: fix
description: Fix a bug.
params:
  repro: { description: A command that shows the bug, required: true }
stations:
  - id: fix
    run: echo "fixing with {{params.repro}}" > fixed.txt
`;

const ROUTE = (line: string, extra = '') => `Because.\n\n\`\`\`route\nline: ${line}\n${extra}\`\`\`\n`;

/** The real wiring a command uses, with a scripted agent, carrying on the runs a handoff starts. */
async function drive(sb: Sandbox, run: RunState, script: Parameters<typeof fakeDeps>[0], step: (deps: EngineDeps) => Promise<unknown>): Promise<RunState[]> {
  const fake = fakeDeps(script);
  const started: RunState[] = [];
  const p = open(sb);
  const deps = (r: RunState): EngineDeps => ({ ...depsFor(p, r, undefined, fake.invoke, { actor: 'tester', onSpawn: (c) => started.push(c) }), installed: fake.installed });
  await step(deps(run));
  for (const child of started) await advance(child, deps(child));
  return started;
}

test('intake: a request is sorted to a line, the run is started there with what the line needs, and both runs say so', async () => {
  const sb = repo('checkout:\n  mode: per-run\n');
  localLine(sb, 'fix', FIX);
  const lines = listRunnable(open(sb));
  assert.equal(lines.find((l) => l.ref === 'fix')!.params!.repro!.required, true, 'the list a sorter reads says what each line needs');
  assert.equal(lines.some((l) => l.ref === 'starter/intake'), true);

  const run = begin(sb, 'starter/intake', 'Export downloads an empty file', { lines: 'fix, change' });
  assert.equal(run.checkout, undefined, 'sorting changes no files, so intake never gets a checkout of its own');
  const script = { script: { sort: ROUTE('fix', 'request: Export downloads an empty file. See test/export.test.js.\nparams:\n  repro: npm test -- export\n') } };
  const [child] = await drive(sb, run, script, (deps) => advance(run, deps));

  assert.equal(run.status, 'done');
  assert.deepEqual(run.children, [{ run: child!.id, line: 'fix', station: 'start' }]);
  assert.match(nextStep(run), new RegExp(`carries on in run ${child!.id} \\(fix\\)`));
  assert.match(fs.readFileSync(artifactPath(run, 'lines.log'), 'utf8'), /"ref": "fix"[\s\S]*"repro"/, 'the sorter was shown the lines it may use');
  assert.doesNotMatch(fs.readFileSync(artifactPath(run, 'lines.log'), 'utf8'), /software-feature/, 'and only those');

  assert.deepEqual(child!.parent, { run: run.id, station: 'start' });
  assert.equal(child!.request, 'Export downloads an empty file. See test/export.test.js.');
  assert.equal(child!.createdBy, 'tester');
  assert.equal(child!.status, 'done');
  assert.ok(child!.checkout, 'the started run follows the project\'s setting and gets its own checkout');
  assert.equal(git(sb.project, 'show', `asm/${child!.id}:fixed.txt`), 'fixing with npm test -- export\n');
  assert.match(describeRun(child!), new RegExp(`Started by: run ${run.id}`));
  const handoff = readEvents(sb.project, run.id).find((e) => e.type === 'run.handoff')!;
  assert.deepEqual(handoff.data, { to: child!.id, line: 'local:fix' });
  assert.equal(readEvents(sb.project, child!.id).find((e) => e.type === 'run.started')!.data!.parent !== undefined, true);
});

test('intake: a wrong route is sent back with the reason, and an unsure sorter waits for a person even with --auto', async () => {
  const sb = repo();
  localLine(sb, 'fix', FIX);

  // Not allowed, unknown line, missing a required value: each is sent back to the sorter, then it gets it right.
  const run = begin(sb, 'starter/intake', 'Export is broken', { lines: 'fix' });
  const replies = [ROUTE('change'), ROUTE('fix'), ROUTE('fix', 'params: { repro: make test }\n')];
  const fake = { script: { sort: replies } };
  const started = await drive(sb, run, fake, (deps) => advance(run, deps));
  assert.equal(run.status, 'done');
  assert.equal(started.length, 1);
  const packet = fs.readFileSync(packetPath(run, 'sort'), 'utf8');
  assert.match(packet, /could not be started on "fix".*repro/s, 'the sorter is told what the line still needs');
  assert.equal(readEvents(sb.project, run.id).filter((e) => e.type === 'station.rejected' && e.station === 'start').length, 2);

  // A sorter that cannot tell asks; nothing is started until a person answers.
  const unsure = startRun({ ...runSetup(open(sb), resolveLine('starter/intake', open(sb).ctx)), request: 'Make export better', params: {}, actor: 'tester', auto: true });
  const asking = { script: { sort: ['Could be either.\n\nASK: Is export wrong (fix) or just slow (change)?\n', ROUTE('fix', 'params: { repro: make test }\n')] } };
  assert.deepEqual(await drive(sb, unsure, asking, (deps) => advance(unsure, deps)), []);
  assert.equal(unsure.status, 'awaiting-approval');
  assert.equal(currentStation(unsure)!.id, 'sort');
  assert.deepEqual(unsure.stations.sort!.asked, ['Is export wrong (fix) or just slow (change)?']);
  assert.match(nextStep(unsure), /needs an answer.*Is export wrong.*asm reject/s);
  assert.match(describeRun(unsure), /Questions for you:\n  - Is export wrong/);
  assert.deepEqual(runSummary(unsure).asked, ['Is export wrong (fix) or just slow (change)?']);

  const fake2 = fakeDeps({ script: { sort: ROUTE('fix', 'params: { repro: make test }\n') } });
  const after: RunState[] = [];
  const deps: EngineDeps = { ...depsFor(open(sb), unsure, undefined, fake2.invoke, { actor: 'tester', onSpawn: (c) => after.push(c) }), installed: fake2.installed };
  await decide(unsure, deps, 'reject', 'It gives wrong numbers. Treat it as a bug.');
  assert.equal(unsure.status, 'done');
  assert.equal(after.length, 1);
  assert.match(fake2.calls[0]!.prompt, /It gives wrong numbers\. Treat it as a bug\./, 'the answer reaches the sorter');
  assert.equal(unsure.stations.sort!.asked, undefined);
});

test('intake: lines that hand on to each other stop after five hops instead of going round for ever', async () => {
  const sb = repo();
  const hop = (to: string) => `name: x\ncheckout: shared\nstations:\n  - id: pick\n    run: 'echo "line: ${to}" > "$ASM_ARTIFACTS/route.yaml"'\n    outputs: [route.yaml]\n  - id: start\n    kind: handoff\n    route: route.yaml\n    on_fail: { goto: pick, max_attempts: 1 }\n`;
  localLine(sb, 'ping', hop('pong').replace('name: x', 'name: ping'));
  localLine(sb, 'pong', hop('ping').replace('name: x', 'name: pong'));
  const run = begin(sb, 'ping', 'Round and round');
  const started = await drive(sb, run, {}, (deps) => advance(run, deps));
  // drive() carries on every run that gets started, so the whole chain has played out here.
  const all = listRunIds(sb.project).map((id) => loadRun(sb.project, id));
  assert.equal(all.length, 6);
  assert.equal(all.filter((r) => r.status === 'done').length, 5);
  const last = all.find((r) => r.status === 'failed')!;
  assert.match(readEvents(sb.project, last.id).find((e) => e.type === 'station.rejected')!.data!.text as string, /already been handed from line to line 5 times/);
  assert.ok(started.length >= 1);
});

test('intake: a route is read from the last block that holds one, whatever else the reply quotes', () => {
  const wrapped = '```route\nWhy: it is a bug.\n\n```route\nline: fix\nparams:\n  repro: npm test\n```\n';
  assert.deepEqual(parseRoute('route.md', wrapped), { routes: [{ line: 'fix', request: undefined, params: { repro: 'npm test' } }] });
  assert.deepEqual(parseRoute('route.md', 'x\n```route\nline: a\n```\nOn reflection:\n```route\nline: b\n```'), { routes: [{ line: 'b', request: undefined, params: {} }] });
  assert.match(parseRoute('route.md', 'No idea.') as string, /has no route block/);
  assert.match(parseRoute('route.md', '```route\nrequest: x\n```') as string, /names no line/);
  assert.deepEqual(parseRoute('route.yaml', 'line: a\nrequest: Do it\n'), { routes: [{ line: 'a', request: 'Do it', params: {} }] });
  assert.deepEqual(parseAsks('Hmm.\nASK: Which one?\n- **ASK:** And when?\nnot an ASK: no'), ['Which one?', 'And when?']);
});

test('intake: handoff and when-asked are checked when a line is loaded, and the starter fixtures cover them', async () => {
  const sb = repo();
  const errors = (yaml: string) => {
    localLine(sb, 'bad', yaml);
    try {
      return validateStations(resolveLine('bad', open(sb).ctx).stations).join('\n');
    } catch (e) {
      return (e as Error).message;
    }
  };
  assert.match(errors('name: bad\nstations:\n  - id: go\n    kind: handoff\n    route: route.md\n'), /no earlier station produces it/);
  assert.match(errors('name: bad\nstations:\n  - id: a\n    run: "true"\n    gate: when-asked\n'), /when-asked/);
  assert.match(errors('name: bad\ncheckout: nowhere\nstations:\n  - id: a\n    run: "true"\n'), /"shared", "per-run" or "none"/);
  fs.rmSync(path.join(sb.project, '.assembly-line', 'lines', 'bad.yaml'));

  const results = await testLines(open(sb), ['starter/intake']);
  assert.equal(results.length, 8);
  assert.deepEqual(results.filter((r) => !r.ok), []);
});

test('checkout: an agent reads and writes the run\'s files inside its checkout, and they end up with the run', async () => {
  const sb = repo('checkout:\n  mode: per-run\n');
  localLine(sb, 'build', `
name: build
stations:
  - id: plan
    role: planner
    outputs: [plan.md]
    instructions: Plan it.
  - id: build
    workspace: write
    inputs: [plan.md]
    outputs: [notes.md]
    instructions: Build it.
  - id: review
    role: reviewer
    verdict: true
    inputs: [notes.md]
    outputs: [review.md]
    instructions: Judge it.
    on_fail: { goto: build }
  - id: stamp
    run: echo built > built.txt
`);
  const deps = fakeDeps({ script: { build: ['first try', 'second try'], review: ['Not yet.\n\nVERDICT: REVISE', 'Good.\n\nVERDICT: APPROVE'] } });
  const run = begin(sb, 'build', 'Build a thing');
  await advance(run, deps);
  assert.equal(run.status, 'done');

  // Harnesses only let an agent write inside its working folder, so that is where it is pointed.
  const build = deps.calls.filter((c) => c.station === 'build');
  const inside = new RegExp(`- \`notes\\.md\`: ${run.checkout!.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.asm-run/artifacts/notes\\.md`);
  assert.match(build[0]!.prompt, inside);
  assert.match(build[0]!.prompt, new RegExp(`- \`plan\\.md\`: ${run.checkout!.root}/\\.asm-run/artifacts/plan\\.md`), 'inputs are given from the same place');
  assert.match(build[1]!.prompt, /Your earlier `notes\.md`: .*\.asm-run\/artifacts\/\.previous\/build-1\/notes\.md/);

  // What it wrote is kept with the run, in the project, and never committed to the run's branch.
  assert.equal(fs.readFileSync(artifactPath(run, 'notes.md'), 'utf8'), 'second try');
  assert.equal(fs.readFileSync(artifactPath(run, 'plan.md'), 'utf8').trim(), 'output of plan');
  assert.equal(run.checkout!.closed!.commits, 1);
  assert.equal(git(sb.project, 'show', '--format=', '--name-only', `asm/${run.id}`).trim(), 'built.txt', 'the copy of the run\'s files inside the checkout is not part of the work');
  assert.match(fs.readFileSync(path.join(sb.project, '.git', 'info', 'exclude'), 'utf8'), /^\/\.asm-run\/$/m);
});
