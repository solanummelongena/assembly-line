import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../src/config.js';
import { advance, cancel, decide, retry, startRun } from '../src/engine.js';
import { testLines } from '../src/fixture.js';
import { instantiate, resolveLine } from '../src/line.js';
import { parseSteps } from '../src/packet.js';
import { collectStats, describeStats } from '../src/stats.js';
import { artifactPath, loadRun, readEvents, saveRun } from '../src/store.js';
import type { Config, RunState } from '../src/types.js';
import { fakeDeps, localLine, open, sandbox, write, type Sandbox } from './helpers.js';

function start(sb: Sandbox, line: string, opts: Partial<Parameters<typeof startRun>[0]> = {}): RunState {
  return startRun({ line: resolveLine(line, open(sb).ctx), request: 'Add a login page', projectDir: sb.project, actor: 'tester', ...opts });
}
const read = (run: RunState, name: string) => fs.readFileSync(artifactPath(run, name), 'utf8');
const events = (sb: Sandbox, run: RunState, type: string) => readEvents(sb.project, run.id).filter((e) => e.type === type);
const config = (change: (c: Config) => void): Config => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  change(cfg);
  return cfg;
};

const ONE = `
stations:
  - { id: work, instructions: "Do it.", outputs: [out.md] }
`;

test('a rate-limited or failing harness is skipped for the next installed one', async () => {
  const sb = sandbox();
  localLine(sb, 'one', ONE);
  const deps = fakeDeps({
    installed: ['claude-code', 'codex', 'gemini'],
    script: { work: (call) => (call.harness === 'claude-code' ? new Error('429: rate limit exceeded') : call.harness === 'codex' ? new Error('crashed') : 'done by gemini') },
  });
  const run = start(sb, 'one');
  await advance(run, deps);
  assert.equal(run.status, 'done');
  assert.deepEqual(deps.calls.map((c) => c.harness), ['claude-code', 'codex', 'gemini']);
  assert.equal(run.stations.work!.target!.harness, 'gemini', 'the run records who actually did the work');
  assert.equal(read(run, 'out.md'), 'done by gemini\n');
  assert.deepEqual(events(sb, run, 'harness.failover').map((e) => e.data!.reason), ['rate-limit', 'error']);
});

test('when every harness is rate limited the run waits and tries again, as often as the limits allow', async () => {
  const sb = sandbox();
  localLine(sb, 'one', ONE);
  const waits: number[] = [];
  const script = { work: (_c: unknown, n: number) => (n < 3 ? new Error('You have hit your usage limit') : 'third time lucky') };
  const cfg = config((c) => {
    c.limits.rate_limit_retries = 2;
    c.limits.rate_limit_wait_minutes = 7;
  });
  const deps = { ...fakeDeps({ cfg, script }), sleep: async (ms: number) => void waits.push(ms) };
  const run = start(sb, 'one');
  await advance(run, deps);
  assert.equal(run.status, 'done');
  assert.deepEqual(waits, [7 * 60000, 7 * 60000]);

  // Without retries configured, the same situation fails the run with the harness's own words.
  const plain = fakeDeps({ script: { work: new Error('You have hit your usage limit') as never } });
  plain.invoke = async () => ({ ok: false, stdout: '', stderr: '', exitCode: 1, durationMs: 1, argv: [], error: 'You have hit your usage limit' });
  const run2 = start(sb, 'one');
  await advance(run2, plain);
  assert.equal(run2.status, 'failed');
  assert.match(run2.failure!, /could not finish station "work": You have hit your usage limit/);
});

test('a harness that ran out of time is not failed over, and a host fallback takes over after errors', async () => {
  const sb = sandbox();
  localLine(sb, 'one', ONE);
  const slow = fakeDeps({ installed: ['claude-code', 'codex'], script: { work: () => new Error('stopped after 30 minutes without finishing') } });
  const run = start(sb, 'one');
  await advance(run, slow);
  assert.equal(run.status, 'failed');
  assert.equal(slow.calls.length, 1, 'the second harness would most likely run out of time as well');

  const cfg = config((c) => (c.routing.default = { harness: 'claude-code', fallback: [{ harness: 'host' }] }));
  const broken = fakeDeps({ cfg, script: { work: () => new Error('crashed') } });
  const run2 = start(sb, 'one');
  await advance(run2, broken);
  assert.equal(run2.status, 'awaiting-host');
  assert.equal(run2.stations.work!.target!.harness, 'host');
});

test('a station can word its instructions differently per model, harness or family', async () => {
  const sb = sandbox();
  localLine(sb, 'worded', `
stations:
  - id: plan
    role: planner
    instructions: Plan it.
    outputs: [plan.md]
    variants:
      anthropic: { append_instructions: "Family wording." }
      "model:op*": { instructions: "Plan it, for the strong model." }
  - id: build
    instructions: Build it.
    outputs: [notes.md]
    variants:
      codex: { append_instructions: "Harness wording." }
      anthropic: { append_instructions: "Family wording." }
  - id: tidy
    role: mechanical
    instructions: Tidy it.
    outputs: [tidy.md]
    variants:
      openai: { instructions: "Not for this model." }
`);
  const cfg = config((c) => (c.routing.roles.implementer = { harness: 'codex' }));
  const deps = fakeDeps({ cfg, installed: ['claude-code', 'codex'] });
  const run = start(sb, 'worded');
  await advance(run, deps);
  assert.equal(run.status, 'done');
  const [plan, build, tidy] = deps.calls.map((c) => c.prompt.split('## Your task')[1]!.split('## ')[0]!.trim());
  assert.equal(plan, 'Plan it, for the strong model.', 'a model match beats a family match');
  assert.equal(build, 'Build it.\n\nHarness wording.', 'a harness match beats a family match');
  assert.equal(tidy, 'Tidy it.', 'no matching variant leaves the instructions as written');

  localLine(sb, 'bad', 'stations:\n  - { id: check, run: "true", variants: { openai: { instructions: x } } }\n');
  assert.throws(() => instantiate(resolveLine('bad', open(sb).ctx), {}, true), /only agent stations have variants/);
});

const REVIEWED = (rule: string) => `
stations:
  - { id: build, workspace: write, instructions: "Build it.", outputs: [notes.md] }
  - id: review
    role: reviewer
    verdict: true
    independent: true
    reviewers: 3
    pass: ${rule}
    instructions: Judge it.
    inputs: [notes.md]
    outputs: [review.md]
    on_fail: { goto: build, max_attempts: 2 }
`;

test('several reviewers judge separately and the pass rule decides', async () => {
  const sb = sandbox();
  localLine(sb, 'majority', REVIEWED('majority'));
  localLine(sb, 'all', REVIEWED('all'));
  const verdicts = ['Fine.\n\nVERDICT: APPROVE', 'No tests.\n\nVERDICT: REVISE', 'Fine.\n\nVERDICT: APPROVE'];

  const deps = fakeDeps({ installed: ['claude-code', 'codex'], script: { review: verdicts } });
  const run = start(sb, 'majority');
  await advance(run, deps);
  assert.equal(run.status, 'done');
  const review = read(run, 'review.md');
  assert.match(review, /2 of 3 approved; the rule is "majority", so the result is APPROVE/);
  assert.match(review, /## Reviewer 2: [^\n]*REVISE\n\nNo tests\./);
  assert.match(review, /VERDICT: APPROVE\n$/);
  const reviewers = deps.calls.filter((c) => c.station === 'review');
  assert.equal(reviewers.length, 3);
  assert.deepEqual([...new Set(reviewers.map((c) => c.harness))].sort(), ['claude-code', 'codex'], 'reviewers are spread over the usable harnesses');
  assert.match(reviewers[0]!.prompt, /You are reviewer \d of 3/);
  assert.equal(run.stations.review!.targets!.length, 3);
  assert.equal(fs.readdirSync(path.join(path.dirname(artifactPath(run, 'x')), '.reviews', 'review')).length, 3);

  const strict = fakeDeps({ script: { review: verdicts } });
  const run2 = start(sb, 'all');
  await advance(run2, strict);
  assert.equal(run2.status, 'done', 'with "all", one objection sends the work back; the second round approves');
  assert.equal(strict.calls.filter((c) => c.station === 'build').length, 2);
  assert.equal(strict.calls.filter((c) => c.station === 'review').length, 6);
  assert.match(strict.calls.filter((c) => c.station === 'build')[1]!.prompt, /Feedback to address[\s\S]*No tests\./);

  localLine(sb, 'bad', 'stations:\n  - { id: a, instructions: x, outputs: [a.md], reviewers: 2 }\n');
  assert.throws(() => instantiate(resolveLine('bad', open(sb).ctx), {}, true), /several reviewers only make sense on a station that gives a verdict/);
});

const STEPPED = `
stations:
  - { id: plan, role: planner, instructions: "Plan it.", outputs: [plan.md] }
  - { id: build, workspace: write, instructions: "Build it.", inputs: [plan.md], outputs: [notes.md], each: plan.md }
  - { id: review, role: reviewer, verdict: true, instructions: "Judge it.", inputs: [notes.md], outputs: [review.md], on_fail: { goto: build } }
`;
const PLAN = 'Approach: simple.\n\n```steps\n- title: Add the form\n  detail: src/login.js\n- title: Rename the route\n  role: mechanical\n- Add tests\n```\n';

test('a station with "each" is dispatched once per plan step, each step to the model its role calls for', async () => {
  const sb = sandbox();
  localLine(sb, 'stepped', STEPPED);
  const deps = fakeDeps({
    script: {
      plan: PLAN,
      build: (call) => (/Your step: (\d)/.exec(call.prompt) ? `did step ${/Your step: (\d)/.exec(call.prompt)![1]}` : 'fixed after review'),
      review: ['Tests are thin.\n\nVERDICT: REVISE', 'VERDICT: APPROVE'],
    },
  });
  const run = start(sb, 'stepped');
  await advance(run, deps);
  assert.equal(run.status, 'done');
  const builds = deps.calls.filter((c) => c.station === 'build');
  assert.deepEqual(builds.map((c) => c.model), ['sonnet', 'haiku', 'sonnet', 'sonnet'], 'the mechanical step went to the fast model');
  assert.match(builds[0]!.prompt, /### Your step: 1 of 3\n\n\*\*Add the form\*\*\n\nsrc\/login\.js/);
  assert.match(builds[1]!.prompt, /Do this step only/);
  assert.doesNotMatch(builds[3]!.prompt, /Your step/, 'work sent back by a reviewer is fixed in one dispatch, with the feedback');
  assert.match(builds[3]!.prompt, /Tests are thin\./);
  assert.equal(events(sb, run, 'step.done').length, 3);
  const firstNotes = fs.readFileSync(path.join(path.dirname(artifactPath(run, 'x')), '.previous', 'build-1', 'notes.md'), 'utf8');
  assert.match(firstNotes, /## Step 2: Rename the route\n\ndid step 2/, 'step notes are collected into the station output');

  assert.deepEqual(parseSteps('steps.yaml', '- a\n- { title: b, role: mechanical }\n'), [
    { title: 'a' },
    { title: 'b', detail: undefined, role: 'mechanical' },
  ]);
  assert.equal(parseSteps('plan.md', 'no block here'), undefined);
  localLine(sb, 'bad', 'stations:\n  - { id: build, instructions: x, each: plan.md }\n');
  assert.throws(() => instantiate(resolveLine('bad', open(sb).ctx), {}, true), /takes its steps from "plan.md", but no earlier station produces it/);
});

test('a run that stops part way through the steps picks up at the step that failed', async () => {
  const sb = sandbox();
  localLine(sb, 'stepped', STEPPED);
  let broken = true;
  const deps = fakeDeps({
    script: {
      plan: PLAN,
      build: (call) => (broken && /Your step: 2/.test(call.prompt) ? new Error('crashed') : 'ok'),
      review: 'VERDICT: APPROVE',
    },
  });
  const run = start(sb, 'stepped');
  await advance(run, deps);
  assert.equal(run.status, 'failed');
  assert.match(run.failure!, /step 2 of 3: Rename the route/);
  assert.equal(run.stations.build!.stepsDone, 1);
  broken = false;
  await retry(run, deps);
  assert.equal(run.status, 'done');
  const steps = deps.calls.filter((c) => c.station === 'build').map((c) => /Your step: (\d)/.exec(c.prompt)![1]);
  assert.deepEqual(steps, ['1', '2', '2', '3'], 'step 1 is not done twice');

  // With no step list in the plan, the station is done in one go.
  const plain = fakeDeps({ script: { plan: 'Just do it.', review: 'VERDICT: APPROVE' } });
  const run2 = start(sb, 'stepped');
  await advance(run2, plain);
  assert.equal(run2.status, 'done');
  assert.equal(plain.calls.filter((c) => c.station === 'build').length, 1);
  assert.equal(events(sb, run2, 'steps.missing').length, 1);
});

test('hooks run around stations, at gates and when a run ends; a failing before_station hook stops the run', async () => {
  const sb = sandbox();
  localLine(sb, 'gated', 'stations:\n  - { id: spec, instructions: x, outputs: [spec.md], gate: approval }\n  - { id: check, run: "true" }\n');
  const log = path.join(sb.root, 'hooks.log');
  const note = (text: string) => `echo "${text}" >> "${log}"`;
  const cfg = config((c) => {
    c.hooks = {
      before_station: [note('before $ASM_STATION')],
      after_station: [note('after $ASM_STATION'), 'exit 3'],
      on_gate: [note('gate $ASM_STATION $ASM_LINE')],
      on_finish: [note('finish $ASM_STATUS $ASM_RUN_ID')],
    };
  });
  const deps = fakeDeps({ cfg });
  const run = start(sb, 'gated');
  await advance(run, deps);
  assert.equal(run.status, 'awaiting-approval');
  await decide(run, deps, 'approve');
  assert.equal(run.status, 'done', 'a failing after_station hook is recorded but does not stop the run');
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [
    'before spec', 'after spec', 'gate spec gated', 'before check', 'after check', `finish done ${run.id}`,
  ]);
  assert.equal(events(sb, run, 'hook.ran').filter((e) => e.data!.code === 3).length, 2);

  const blocking = fakeDeps({ cfg: config((c) => (c.hooks = { before_station: ['echo "change freeze" && exit 1'], on_finish: [note('finish $ASM_STATUS')] })) });
  const run2 = start(sb, 'gated');
  await advance(run2, blocking);
  assert.equal(run2.status, 'failed');
  assert.match(run2.failure!, /before_station hook .* failed with exit code 1: change freeze/);
  assert.equal(blocking.calls.length, 0, 'the station never started');
  await cancel(start(sb, 'gated'), blocking);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').slice(-2), ['finish failed', 'finish cancelled']);
});

test('fixtures run a line with scripted stations and report what differed from what was expected', async () => {
  const sb = sandbox();
  localLine(sb, 'checked', `
stations:
  - { id: build, workspace: write, instructions: x, outputs: [notes.md] }
  - { id: verify, run: "exit 99", on_fail: { goto: build, max_attempts: 3 } }
  - { id: review, role: reviewer, verdict: true, instructions: y, inputs: [notes.md], outputs: [review.md], on_fail: { goto: build }, gate: approval }
`);
  const dir = path.join(sb.project, '.assembly-line', 'fixtures', 'checked');
  write(path.join(dir, 'passes.yaml'), `
name: one failed check, one rejection at the gate
shell: { verify: [1, 0] }
replies: { review: "VERDICT: APPROVE" }
gates: { review: [reject, approve] }
expect:
  visits: { build: 3, verify: 3, review: 2 }
  order: [build, verify, build, verify, review, build, verify, review]
  artifacts: [notes.md, review.md]
`);
  write(path.join(dir, 'wrong.yaml'), 'shell: { verify: 1 }\nexpect: { status: done, visits: { build: 1 }, artifacts: [review.md] }\n');
  write(path.join(dir, 'typo.yaml'), 'replies: { reviw: "VERDICT: APPROVE" }\n');
  const results = await testLines(open(sb), []);
  assert.deepEqual(results.map((r) => [r.fixture, r.ok]), [
    ['one failed check, one rejection at the gate', true],
    ['typo.yaml', false],
    ['wrong', false],
  ]);
  assert.match(results[1]!.problems[0]!, /replies names "reviw", which is not a station of checked/);
  assert.deepEqual(results[2]!.problems.map((p) => p.replace(/ \(.*\)/, '')), [
    'ended "failed", expected "done"',
    'station "build" was started 3 time(s), expected 1',
    'artifact "review.md" was not produced',
  ]);
  assert.equal(fs.existsSync(path.join(sb.project, '.assembly-line', 'runs')), false, 'fixtures leave no runs behind in the project');
  assert.match((await testLines(open(sb), ['starter/support-reply']))[0]!.problems[0]!, /no fixtures found/);
});

test('every starter template that ships fixtures passes them', async () => {
  const results = await testLines(open(sandbox()), [], { catalog: 'starter' });
  assert.ok(results.length >= 6);
  assert.deepEqual(results.filter((r) => !r.ok), []);
  const tested = new Set(results.map((r) => r.line));
  for (const t of ['software-feature', 'software-feature-pr', 'design-spec', 'docs-update', 'ops-runbook']) assert.ok(tested.has(`starter/${t}`), t);
});

test('stats report how runs ended and how each harness and model did', async () => {
  const sb = sandbox();
  localLine(sb, 'feature', `
stations:
  - { id: build, workspace: write, instructions: x, outputs: [notes.md] }
  - { id: review, role: reviewer, verdict: true, instructions: y, inputs: [notes.md], outputs: [review.md], on_fail: { goto: build, max_attempts: 3 } }
`);
  assert.equal(describeStats(collectStats(open(sb))), 'No runs to report on yet.');
  const cfg = config((c) => (c.routing.roles.reviewer = { harness: 'codex', model: 'gpt-x' }));
  const good = fakeDeps({ cfg, installed: ['claude-code', 'codex'], script: { review: ['Thin.\n\nVERDICT: REVISE', 'VERDICT: APPROVE'] } });
  await advance(start(sb, 'feature'), good);
  const bad = fakeDeps({ cfg, installed: ['claude-code', 'codex'], script: { build: () => new Error('rate limit') } });
  await advance(start(sb, 'feature'), bad);

  const stats = collectStats(open(sb));
  assert.deepEqual([stats.runs, stats.done, stats.failed, stats.open], [2, 1, 1, 0]);
  assert.deepEqual(stats.lines.map((l) => [l.line, l.runs, l.done, l.reworks]), [['feature', 2, 1, 1]]);
  const by = Object.fromEntries(stats.models.map((m) => [`${m.harness}/${m.model}`, m]));
  const sonnet = by['claude-code/sonnet']!;
  assert.deepEqual([sonnet.calls, sonnet.failed, sonnet.rateLimited, sonnet.built, sonnet.sentBack], [3, 1, 1, 2, 1]);
  const gpt = by['codex/gpt-x']!;
  assert.deepEqual([gpt.calls, gpt.approvals, gpt.revisions, gpt.built], [2, 1, 1, 0]);
  const text = describeStats(stats);
  assert.match(text, /Runs: 2 \(1 done, 1 failed or cancelled, 0 in progress\)/);
  assert.match(text, /codex \(gpt-x\)\s+2\s+0\s+0\s+\S+\s+-\s+1 \/ 1/);
  assert.equal(collectStats(open(sb), { line: 'other' }).runs, 0);
});

test('a run left as "running" by a stopped process can be picked up with force', async () => {
  const sb = sandbox();
  localLine(sb, 'one', ONE);
  const run = start(sb, 'one');
  run.stations.work = { status: 'running', attempts: 1, failures: 0 };
  saveRun(run);
  const deps = fakeDeps();
  await assert.rejects(retry(loadRun(sb.project, run.id), deps), /still running[\s\S]*--force/);
  const again = loadRun(sb.project, run.id);
  await retry(again, deps, { force: true });
  assert.equal(again.status, 'done');
});
