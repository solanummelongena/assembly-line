import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describeRun, runSetup } from '../src/app.js';
import { type EngineDeps, advance, decide, nextStep, retry, startRun, updateRun } from '../src/engine.js';
import type { InvokeRequest } from '../src/harness.js';
import { resolveLine, validateStations } from '../src/line.js';
import { parseSteps } from '../src/packet.js';
import { artifactPath, packetPath, readEvents } from '../src/store.js';
import type { RunState } from '../src/types.js';
import { fakeDeps, git, localLine, open, sandbox, write, type Sandbox } from './helpers.js';

Object.assign(process.env, { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' });

function repo(config = ''): Sandbox {
  const sb = sandbox();
  write(path.join(sb.project, '.assembly-line', 'config.yaml'), config || 'autonomy: gated\n');
  write(path.join(sb.project, '.gitignore'), '.assembly-line/runs/\n');
  write(path.join(sb.project, 'README.md'), 'A project.\n');
  git(sb.project, 'init', '-q');
  git(sb.project, 'add', '.');
  git(sb.project, 'commit', '-q', '-m', 'start');
  return sb;
}

function begin(sb: Sandbox, line: string, request = 'Do it', params: Record<string, string> = {}): RunState {
  const p = open(sb);
  return startRun({ ...runSetup(p, resolveLine(line, p.ctx)), request, params, actor: 'tester' });
}

const types = (run: RunState) => readEvents(run.projectDir, run.id).map((e) => `${e.type}${e.station ? `:${e.station}` : ''}`);
const errorsOf = (sb: Sandbox, name: string) => validateStations(resolveLine(name, open(sb).ctx).stations);

/** A fake harness whose "agent" also does something in the folder it was started in. */
function worker(act: (req: InvokeRequest, station: string, n: number) => void, script?: Parameters<typeof fakeDeps>[0]): EngineDeps & { seen: { station: string; cwd: string; prompt: string }[] } {
  const deps = fakeDeps(script);
  const inner = deps.invoke;
  const seen: { station: string; cwd: string; prompt: string }[] = [];
  const counts: Record<string, number> = {};
  return {
    ...deps,
    seen,
    invoke: async (req) => {
      const station = /station `([^`]+)`/.exec(req.prompt)?.[1] ?? '?';
      const n = (counts[station] = (counts[station] ?? 0) + 1);
      seen.push({ station, cwd: req.cwd, prompt: req.prompt });
      await new Promise((r) => setTimeout(r, 20));
      act(req, station, n);
      return inner(req);
    },
  };
}

// ---------------------------------------------------------------- stations at the same time

const GROUP = `
name: checks
stations:
  - id: build
    run: echo built >> "$ASM_ARTIFACTS/built.txt"
  - id: lint
    parallel: checks
    run: sleep 0.3 && {{params.lint}}
    on_fail: { goto: build, max_attempts: 3 }
  - id: unit
    parallel: checks
    run: sleep 0.3 && {{params.unit}}
  - id: notes
    parallel: checks
    role: writer
    workspace: read
    instructions: Write the notes.
    outputs: [notes.md]
  - id: wrap
    run: "true"
params:
  lint: { default: "true" }
  unit: { default: "true" }
`;

test('parallel: stations of a group are worked on at the same time, and the run moves on when all have passed', async () => {
  const sb = repo();
  localLine(sb, 'checks', GROUP);
  const run = begin(sb, 'checks');
  const deps = fakeDeps();
  const t0 = Date.now();
  await advance(run, deps);
  assert.equal(run.status, 'done');
  const seen = types(run);
  const started = ['lint', 'unit', 'notes'].map((s) => seen.indexOf(`station.started:${s}`));
  const firstDone = Math.min(...['lint', 'unit', 'notes'].map((s) => seen.indexOf(`station.done:${s}`)));
  assert.ok(started.every((i) => i >= 0 && i < firstDone), `all three started before any finished: ${seen.join(' ')}`);
  assert.ok(Date.now() - t0 < 590, 'two 0.3 second checks took less than doing them one after the other');
  assert.ok(seen.indexOf('station.started:wrap') > Math.max(...['lint', 'unit', 'notes'].map((s) => seen.indexOf(`station.done:${s}`))));
  assert.deepEqual(readEvents(run.projectDir, run.id).find((e) => e.type === 'group.started')!.data, { group: 'checks', stations: ['lint', 'unit', 'notes'] });
  assert.equal(fs.existsSync(artifactPath(run, 'notes.md')), true);
});

test('parallel: one station sending the work back takes the whole group with it; a failure in one fails the run', async () => {
  const sb = repo();
  localLine(sb, 'checks', GROUP);
  // lint fails the first time only: it passes once "built.txt" has two lines.
  const run = begin(sb, 'checks', 'Do it', { lint: 'test $(wc -l < "$ASM_ARTIFACTS/built.txt") -ge 2' });
  await advance(run, fakeDeps());
  assert.equal(run.status, 'done');
  assert.deepEqual([run.stations.build!.attempts, run.stations.lint!.attempts, run.stations.unit!.attempts, run.stations.notes!.attempts], [2, 2, 2, 2]);
  assert.equal(run.stations.lint!.failures, 1);

  const bad = begin(sb, 'checks', 'Do it', { unit: 'false' });
  await advance(bad, fakeDeps());
  assert.equal(bad.status, 'failed');
  assert.match(bad.failure!, /the command at "unit" exited with code 1/);
  assert.equal(bad.stations.lint!.status, 'done', 'the others were not interrupted');
  assert.equal(bad.cursor, 1, 'the run stands at the start of the group');
  bad.params.unit = 'true';
  bad.line.stations[2]!.run = 'true';
  await retry(bad, fakeDeps());
  assert.equal(bad.status, 'done');
});

test('parallel: a line is refused when a group could not safely be done at once', () => {
  const sb = repo();
  const line = (stations: string) => `name: x\nstations:\n${stations}`;
  const check = (name: string, yaml: string, want: RegExp) => {
    localLine(sb, name, line(yaml).replace('name: x', `name: ${name}`));
    assert.match(errorsOf(sb, name).join('\n'), want, name);
  };
  check('apart', '  - { id: a, run: "true", parallel: g }\n  - { id: b, run: "true" }\n  - { id: c, run: "true", parallel: g }\n', /must be next to each other/);
  check('gated', '  - { id: a, run: "true", parallel: g, gate: approval }\n  - { id: b, run: "true", parallel: g }\n', /cannot have a gate/);
  check('writers', '  - { id: a, workspace: write, outputs: [a.md], parallel: g }\n  - { id: b, workspace: write, outputs: [b.md], parallel: g }\n', /more than one agent that changes project files/);
  check('inside', '  - { id: a, run: "true", parallel: g }\n  - { id: b, run: "true", parallel: g, on_fail: { goto: a } }\n', /must point to a station before parallel group/);
  check('reads', '  - { id: a, outputs: [a.md], parallel: g }\n  - { id: b, inputs: [a.md], outputs: [b.md], parallel: g }\n', /produces at the same time/);
  check('human', '  - { id: a, kind: human, parallel: g }\n  - { id: b, run: "true", parallel: g }\n', /only agent and shell stations/);
  localLine(sb, 'fine', line('  - { id: a, instructions: Do it., workspace: write, outputs: [a.md], parallel: g }\n  - { id: b, run: "true", parallel: g }\n').replace('name: x', 'name: fine'));
  assert.deepEqual(errorsOf(sb, 'fine'), []);
});

// ---------------------------------------------------------------- plan steps at the same time

const PLAN = `
\`\`\`steps
- title: Add the model
  detail: models/item.js
- title: Add the page
  after: []
  detail: pages/item.js
- title: Add the docs
  after: []
- title: Wire them up
  after: [1, 2]
\`\`\`
`;

const BUILD = `
name: build
stations:
  - id: plan
    role: planner
    workspace: read
    instructions: Plan it.
    outputs: [plan.md]
  - id: build
    instructions: Build it.
    workspace: write
    inputs: [plan.md]
    outputs: [build-notes.md]
    each: plan.md
    at_once: 3
  - id: check
    run: "true"
    on_fail: { goto: build }
`;

test('steps: "after" in a plan says which earlier steps a step needs', () => {
  const steps = parseSteps('plan.md', PLAN)!;
  assert.deepEqual(steps.map((s) => s.after), [undefined, [], [], [0, 1]]);
  // A step cannot wait for itself or a later one; such a step simply keeps its place in the sequence.
  assert.deepEqual(parseSteps('p.md', '```steps\n- title: a\n  after: [2]\n- title: b\n  after: 1\n```')!.map((s) => s.after), [undefined, [0]]);

  // Planners write details with colons in them, which is not valid YAML. The plan is still read.
  const loose = parseSteps('p.md', '```steps\n- title: Add percentOff\n  role: implementer\n  after: []\n  detail: Create src/discount.js. Tests covering: 10% of 100 is 90; errors: RangeError.\n    Change no other file.\n- title: "Wire up"\n  role: mechanical\n  after: [1]\n  detail: Export { percentOff } from src/index.js\n```')!;
  assert.deepEqual(loose.map((s) => [s.title, s.role, s.after]), [['Add percentOff', 'implementer', []], ['Wire up', 'mechanical', [0]]]);
  assert.equal(loose[0]!.detail, 'Create src/discount.js. Tests covering: 10% of 100 is 90; errors: RangeError. Change no other file.');
  assert.equal(parseSteps('p.md', '```steps\nnothing: here: at all\n```'), undefined);
});

test('steps: independent steps that change files each get a copy of the run\'s checkout, and their work is merged back', async () => {
  const sb = repo('checkout:\n  mode: per-run\n  keep: true\n');
  localLine(sb, 'build', BUILD);
  const run = begin(sb, 'build');
  const deps = worker((req, station) => {
    const step = /### Your step: (\d+) of/.exec(req.prompt)?.[1];
    if (station === 'build' && step) fs.writeFileSync(path.join(req.cwd, `step-${step}.txt`), `step ${step}\n`);
  }, { script: { plan: PLAN } });
  deps.cfg.checkout = { keep: true };
  await advance(run, deps);
  assert.equal(run.status, 'done', run.failure);
  const builds = deps.seen.filter((s) => s.station === 'build');
  assert.equal(builds.length, 4);
  const main = run.checkout!.dir;
  const inCopy = builds.filter((b) => b.cwd.includes(`${run.id}.steps`));
  assert.equal(inCopy.length, 3, 'the first three steps had nothing to wait for and each worked in a copy');
  assert.equal(new Set(inCopy.map((b) => b.cwd)).size, 3);
  assert.equal(builds[3]!.cwd, main, 'the last step waited for the others and worked in the run\'s own checkout');
  assert.match(inCopy[0]!.prompt, /Other steps are being done at the same time/);
  assert.match(inCopy[0]!.prompt, new RegExp(`You may change files in the project at ${inCopy[0]!.cwd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  for (const n of [1, 2, 3, 4]) assert.equal(fs.readFileSync(path.join(main, `step-${n}.txt`), 'utf8'), `step ${n}\n`);
  assert.equal(fs.existsSync(path.join(path.dirname(run.checkout!.root), `${run.id}.steps`)), false, 'the copies are removed, and the folder that held them');
  assert.deepEqual(git(sb.project, 'branch', '--format=%(refname:short)').trim().split('\n').sort(), [`asm/${run.id}`, 'main'], 'and so are their branches');
  assert.deepEqual(readEvents(run.projectDir, run.id).find((e) => e.type === 'steps.at-once')!.data, { steps: [1, 2, 3] });
  assert.match(fs.readFileSync(artifactPath(run, 'build-notes.md'), 'utf8'), /## Step 4: Wire them up/);
  assert.equal(git(main, 'status', '--porcelain').trim(), '', 'nothing is left uncommitted or half merged');
});

test('steps: two steps that change the same place are not merged blindly; the second is done again on top of the first', async () => {
  const sb = repo('checkout:\n  mode: per-run\n  keep: true\n');
  localLine(sb, 'build', BUILD);
  const run = begin(sb, 'build');
  const plan = '```steps\n- title: One\n- title: Two\n  after: []\n```\n';
  const deps = worker((req, station, n) => {
    if (station !== 'build') return;
    const file = path.join(req.cwd, 'README.md');
    // Each rewrites the same line in its own copy; the redo sees the first one's version and adds to it.
    if (n <= 2) fs.writeFileSync(file, `Written by call ${n}.\n`);
    else fs.writeFileSync(file, `${fs.readFileSync(file, 'utf8')}And by call ${n}.\n`);
  }, { script: { plan } });
  deps.cfg.checkout = { keep: true };
  await advance(run, deps);
  assert.equal(run.status, 'done', run.failure);
  const builds = deps.seen.filter((s) => s.station === 'build');
  assert.equal(builds.length, 3);
  assert.equal(builds[2]!.cwd, run.checkout!.dir);
  assert.match(builds[2]!.prompt, /Another step, done at the same time as this one, changed some of the same files: README\.md/);
  assert.equal(fs.readFileSync(path.join(run.checkout!.dir, 'README.md'), 'utf8'), 'Written by call 1.\nAnd by call 3.\n');
  assert.ok(types(run).includes('step.clashed:build'));
  assert.equal(run.stations.build!.status, 'done');
});

test('steps: in the shared project folder steps that change files stay one after the other; read-only steps still go at once', async () => {
  const sb = repo();
  localLine(sb, 'build', BUILD);
  const run = begin(sb, 'build');
  const deps = worker(() => {}, { script: { plan: PLAN } });
  await advance(run, deps);
  assert.equal(run.status, 'done', run.failure);
  assert.ok(types(run).includes('steps.in-sequence:build'));
  assert.ok(!types(run).includes('steps.at-once:build'));
  assert.equal(deps.seen.filter((s) => s.station === 'build').every((s) => s.cwd === sb.project), true);

  localLine(sb, 'look', BUILD.replace('name: build', 'name: look').replace('workspace: write', 'workspace: read'));
  const look = begin(sb, 'look');
  await advance(look, worker(() => {}, { script: { plan: PLAN } }));
  assert.equal(look.status, 'done', look.failure);
  assert.deepEqual(readEvents(look.projectDir, look.id).filter((e) => e.type === 'steps.at-once').map((e) => e.data!.steps), [[1, 2, 3]]);
});

// ---------------------------------------------------------------- keeping up with the main branch

const FEATURE = `
name: feature
stations:
  - id: build
    instructions: Build it.
    workspace: write
    outputs: [notes.md]
  - id: check
    run: "{{params.check}}"
    on_fail: { goto: build, max_attempts: 3 }
  - id: sign-off
    kind: human
params:
  check: { default: "true" }
`;

const commitOnMain = (sb: Sandbox, file: string, text: string) => {
  write(path.join(sb.project, file), text);
  git(sb.project, 'add', file);
  git(sb.project, 'commit', '-q', '-m', `main: ${file}`);
};

test('update: before a run finishes, what landed on the main branch is merged in and its checks run again', async () => {
  const sb = repo('checkout:\n  mode: per-run\n  update: true\n');
  localLine(sb, 'feature', FEATURE);
  const run = begin(sb, 'feature');
  assert.equal(run.checkout!.baseBranch, 'main');
  const deps = worker((req) => fs.writeFileSync(path.join(req.cwd, 'feature.txt'), 'the feature\n'));
  await advance(run, deps);
  assert.equal(run.status, 'awaiting-approval');
  commitOnMain(sb, 'other.txt', 'someone else\'s work\n');
  await decide(run, deps, 'approve');
  assert.equal(run.status, 'done', run.failure);
  const updated = readEvents(run.projectDir, run.id).find((e) => e.type === 'checkout.updated')!.data!;
  assert.deepEqual([updated.state, updated.from, updated.commits], ['merged', 'main', 1]);
  assert.equal(run.stations.check!.attempts, 2, 'the check ran again on the merged work');
  assert.equal(run.checkout!.closed!.merged, undefined);
  assert.equal(run.stations.build!.attempts, 1, 'nothing clashed, so nothing was rebuilt');
  const branch = run.checkout!.closed!.branch!;
  assert.deepEqual(git(sb.project, 'ls-tree', '--name-only', branch).trim().split('\n').filter((f) => f.endsWith('.txt')), ['feature.txt', 'other.txt']);
  assert.equal(git(sb.project, 'merge-base', '--is-ancestor', 'main', branch), '', 'the branch now holds everything on main');
  assert.equal(fs.existsSync(path.join(sb.project, 'feature.txt')), false, 'main itself is left alone unless asked');
});

test('update: with when_done: merge the main branch is moved up to the finished work; a check that fails after the merge sends the work back', async () => {
  const sb = repo('checkout:\n  mode: per-run\n  when_done: merge\n');
  localLine(sb, 'feature', FEATURE);
  // The check passes only while main's later change is absent or the builder has dealt with it.
  const run = begin(sb, 'feature', 'Do it', { check: '! test -f other.txt || test -f adapted.txt' });
  const deps = worker((req, _station, n) => fs.writeFileSync(path.join(req.cwd, n === 1 ? 'feature.txt' : 'adapted.txt'), 'x\n'));
  await advance(run, deps);
  commitOnMain(sb, 'other.txt', 'someone else\'s work\n');
  await decide(run, deps, 'approve');
  assert.equal(run.status, 'awaiting-approval', 'the merged work failed its check, was rebuilt, and is back for sign-off');
  assert.equal(run.stations.build!.attempts, 2);
  assert.match(deps.seen[1]!.prompt, /The command .* failed with exit code 1/);
  await decide(run, deps, 'approve');
  assert.equal(run.status, 'done', run.failure);
  assert.equal(run.checkout!.closed!.merged, 'main');
  assert.match(nextStep(run), /merged into main/);
  for (const f of ['feature.txt', 'adapted.txt', 'other.txt']) assert.equal(fs.existsSync(path.join(sb.project, f)), true, `${f} is in the project folder`);
  assert.equal(git(sb.project, 'rev-parse', 'main').trim(), git(sb.project, 'rev-parse', run.checkout!.closed!.branch!).trim());
  assert.equal(git(sb.project, 'status', '--porcelain', '--untracked-files=no').trim(), '');
});

test('update: a clash with the main branch goes back to the builder, and the merge is finished once it is settled', async () => {
  const sb = repo('checkout:\n  mode: per-run\n  update: true\n');
  localLine(sb, 'feature', FEATURE);
  const run = begin(sb, 'feature');
  const deps = worker((req, _station, n) => {
    const file = path.join(req.cwd, 'README.md');
    if (n === 1) fs.writeFileSync(file, 'A project, with the feature.\n');
    else {
      assert.match(fs.readFileSync(file, 'utf8'), /^<{7} /m, 'the builder finds both versions in the file');
      fs.writeFileSync(file, 'A renamed project, with the feature.\n');
    }
  });
  await advance(run, deps);
  commitOnMain(sb, 'README.md', 'A renamed project.\n');
  await decide(run, deps, 'approve');
  assert.equal(run.status, 'awaiting-approval', 'rebuilt and checked, it waits for sign-off again');
  assert.match(deps.seen[1]!.prompt, /other work landed on `main`.*clashes with this run's changes in: README\.md.*remove every marker/s);
  await decide(run, deps, 'approve');
  assert.equal(run.status, 'done', run.failure);
  const branch = run.checkout!.closed!.branch!;
  assert.equal(git(sb.project, 'show', `${branch}:README.md`), 'A renamed project, with the feature.\n');
  assert.equal(git(sb.project, 'rev-list', '--count', '--merges', `main..${branch}`).trim(), '1', 'the merge is on the branch');
  assert.equal(git(sb.project, 'merge-base', '--is-ancestor', 'main', branch), '');
});

test('update: markers left in a file are not committed as if settled; a line with no builder fails with what to do', async () => {
  const sb = repo('checkout:\n  mode: per-run\n  update: true\n');
  localLine(sb, 'feature', FEATURE.replace('kind: human', 'kind: human\n    on_fail: { goto: build }'));
  const run = begin(sb, 'feature');
  const lazy = worker((req, _s, n) => {
    if (n === 1) fs.writeFileSync(path.join(req.cwd, 'README.md'), 'Mine.\n');
  });
  await advance(run, lazy);
  commitOnMain(sb, 'README.md', 'Theirs.\n');
  await decide(run, lazy, 'approve');
  await decide(run, lazy, 'approve');
  assert.equal(run.status, 'awaiting-approval');
  assert.equal(run.stations.build!.attempts, 3, 'sent back again, because the markers were still there');
  assert.equal(readEvents(run.projectDir, run.id).filter((e) => e.type === 'checkout.updated' && e.data!.state === 'conflict').length, 2);

  // A line made of commands only has nobody to settle a clash.
  localLine(sb, 'script', 'name: script\nstations:\n  - id: edit\n    run: echo Scripted. > README.md\n  - id: ok\n    kind: human\n');
  const script = begin(sb, 'script');
  const deps = fakeDeps();
  await advance(script, deps);
  commitOnMain(sb, 'README.md', 'Theirs again.\n');
  await decide(script, deps, 'approve');
  assert.equal(script.status, 'failed');
  assert.match(script.failure!, /changed the same places \(README\.md\).*Merge main into asm\/.* by hand in .*asm retry/s);
  assert.equal(git(script.checkout!.dir, 'status', '--porcelain').trim(), '', 'the half-done merge was undone');
  git(script.checkout!.dir, 'merge', '-q', '-X', 'ours', 'main', '-m', 'merge main by hand');
  await retry(script, deps);
  assert.equal(script.status, 'done', script.failure);
});

test('update: "asm checkout update" brings a run that finished earlier up to date, and can merge it', async () => {
  const sb = repo('checkout:\n  mode: per-run\n');
  localLine(sb, 'feature', FEATURE.replace('  - id: sign-off\n    kind: human\n', ''));
  const run = begin(sb, 'feature');
  const deps = worker((req) => fs.writeFileSync(path.join(req.cwd, 'feature.txt'), 'the feature\n'));
  await advance(run, deps);
  assert.equal(run.status, 'done');
  const branch = run.checkout!.closed!.branch!;
  assert.equal(run.checkout!.closed!.removed, true);
  commitOnMain(sb, 'other.txt', 'later work\n');
  // Uncommitted work in the project folder that the merge would overwrite stops the merge, not the update.
  write(path.join(sb.project, 'feature.txt'), 'my own scratch file\n');
  await updateRun(run, deps, { merge: true });
  assert.equal(run.status, 'done', run.failure);
  assert.equal(run.stations.check!.attempts, 2);
  assert.equal(git(sb.project, 'merge-base', '--is-ancestor', 'main', branch), '');
  assert.match(run.checkout!.closed!.notMerged!, /main could not be moved up to/);
  assert.match(nextStep(run), /They were not merged: main could not be moved/);
  fs.rmSync(path.join(sb.project, 'feature.txt'));
  await updateRun(run, deps, { merge: true });
  assert.equal(run.checkout!.closed!.merged, 'main');
  assert.equal(fs.readFileSync(path.join(sb.project, 'feature.txt'), 'utf8'), 'the feature\n');
  await assert.rejects(() => updateRun(run, deps), /already merged into main/);
  assert.match(describeRun(run), /merged into main/);
  assert.equal(fs.existsSync(packetPath(run, 'build')), true);
});

test('packet: a station that reads a check\'s log is told which command the line ran and that it passed', async () => {
  const sb = repo();
  localLine(sb, 'checked', 'name: checked\nstations:\n  - id: check\n    run: echo all good\n  - id: review\n    role: reviewer\n    workspace: read\n    instructions: Review it.\n    inputs: [check.log]\n    outputs: [review.md]\n');
  const run = begin(sb, 'checked');
  const deps = worker(() => {});
  await advance(run, deps);
  assert.equal(run.status, 'done');
  assert.match(deps.seen[0]!.prompt, /- `check\.log`: .*check\.log \(the output of `echo all good`, run by the line itself at station `check`; it exited with code 0, so it passed\)/);
  assert.doesNotMatch(deps.seen[0]!.prompt, /## Checks the line has run/, 'a log that is already an input is not listed twice');

  // A station that was not given the log still learns that the check passed.
  localLine(sb, 'unseen', 'name: unseen\nstations:\n  - id: check\n    name: Run the tests\n    run: echo all good\n  - id: review\n    role: reviewer\n    workspace: read\n    instructions: Review it.\n    outputs: [review.md]\n');
  const other = begin(sb, 'unseen');
  const seen = worker(() => {});
  await advance(other, seen);
  assert.match(seen.seen[0]!.prompt, /## Checks the line has run\n\nThe line ran these commands itself, outside any agent.*\n- `check` \(Run the tests\): `echo all good`\. Its output: .*check\.log/);
});

test('checkout: each station that changes files leaves its work as a commit, and later stations are told how to see the whole change', async () => {
  const sb = repo('checkout:\n  mode: per-run\n  keep: true\n');
  localLine(sb, 'two', 'name: two\nstations:\n  - id: build\n    name: Build it\n    instructions: Build it.\n    workspace: write\n    outputs: [notes.md]\n  - id: look\n    role: reviewer\n    workspace: read\n    instructions: Look at it.\n    outputs: [look.md]\n');
  const run = begin(sb, 'two');
  const seenByLook: string[] = [];
  const deps = worker((req, station) => {
    if (station === 'build') fs.writeFileSync(path.join(req.cwd, 'new-file.txt'), 'new\n');
    else seenByLook.push(git(req.cwd, 'status', '--porcelain').trim(), git(req.cwd, 'diff', '--name-only', run.checkout!.base).trim(), git(req.cwd, 'log', '-1', '--format=%s').trim());
  });
  deps.cfg.checkout = { keep: true };
  await advance(run, deps);
  assert.equal(run.status, 'done', run.failure);
  assert.deepEqual(seenByLook, ['', 'new-file.txt', 'two: Build it'], 'the reviewer finds a clean checkout with the new file in the diff against the start');
  const base = run.checkout!.base.slice(0, 10);
  assert.match(deps.seen[0]!.prompt, /The line commits your work to that branch when you finish, so you need not commit\./);
  assert.ok(deps.seen[1]!.prompt.includes(`started from commit \`${base}\`. The line commits each station's work to it. \`git diff ${base}\` shows everything the run has changed so far, new files included. A plain \`git diff\` shows only what is not committed yet, which may be nothing.`));
});
