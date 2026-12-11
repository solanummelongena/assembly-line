import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { advance, cancel, completeHostStation, currentStation, decide, retry, startRun } from '../src/engine.js';
import { resolveLine } from '../src/line.js';
import { artifactPath, loadRun, packetPath, readEvents } from '../src/store.js';
import type { RunState } from '../src/types.js';
import { fakeDeps, localLine, open, sandbox, type Sandbox } from './helpers.js';

const FEATURE = `
stations:
  - { id: spec, role: planner, instructions: "Write the spec for: {{request}}", outputs: [spec.md], gate: approval }
  - { id: build, workspace: write, instructions: "Build it.", inputs: [spec.md], outputs: [notes.md] }
  - { id: verify, run: "test -f ok.flag", on_fail: { goto: build, max_attempts: 3 } }
  - { id: review, role: reviewer, verdict: true, independent: true, instructions: "Judge it.", inputs: [spec.md, notes.md], outputs: [review.md], on_fail: { goto: build, max_attempts: 2 } }
  - { id: ship, kind: human, gate: required-approval, instructions: "Ship it?", outputs: [ship.md] }
`;

function start(sb: Sandbox, line: string, opts: Partial<Parameters<typeof startRun>[0]> = {}): RunState {
  const p = open(sb);
  return startRun({ line: resolveLine(line, p.ctx), request: 'Add a login page', projectDir: sb.project, actor: 'tester', ...opts });
}

const read = (run: RunState, name: string) => fs.readFileSync(artifactPath(run, name), 'utf8');

test('a run goes station by station, stops at gates, and finishes', async () => {
  const sb = sandbox();
  localLine(sb, 'feature', FEATURE);
  fs.writeFileSync(`${sb.project}/ok.flag`, '');
  const deps = fakeDeps({ script: { review: 'Looks right.\n\nVERDICT: APPROVE' } });
  const run = start(sb, 'feature');

  await advance(run, deps);
  assert.equal(run.status, 'awaiting-approval');
  assert.equal(currentStation(run)!.id, 'spec');
  assert.equal(read(run, 'spec.md'), 'output of spec\n', 'a read-only station with one output has its reply saved as that file');
  assert.match(deps.calls[0]!.prompt, /Write the spec for: Add a login page/);
  assert.equal(deps.calls[0]!.model, 'opus', 'the planner role maps to the strong tier of the installed harness');

  await decide(run, deps, 'approve');
  assert.equal(run.status, 'awaiting-approval');
  assert.equal(currentStation(run)!.id, 'ship');
  assert.deepEqual(deps.calls.map((c) => `${c.station}:${c.workspace}:${c.model}`), ['spec:read:opus', 'build:write:sonnet', 'review:read:opus']);
  assert.match(deps.calls[2]!.prompt, /You are judging work, not doing it/);
  assert.equal(run.stations.review!.target!.independence, 'fresh-context');

  await decide(run, deps, 'approve', 'go');
  assert.equal(run.status, 'done');
  assert.match(read(run, 'ship.md'), /Approved by tester[\s\S]*go/);

  const saved = loadRun(sb.project, run.id);
  assert.equal(saved.status, 'done');
  const types = readEvents(sb.project, run.id).map((e) => e.type);
  assert.deepEqual(types.filter((t) => t.startsWith('run.') || t.startsWith('gate.')), ['run.started', 'gate.waiting', 'gate.approved', 'gate.waiting', 'gate.approved', 'run.done']);
});

test('a REVISE verdict sends the work back with the feedback, then gives up after max attempts', async () => {
  const sb = sandbox();
  localLine(sb, 'feature', FEATURE);
  fs.writeFileSync(`${sb.project}/ok.flag`, '');
  const deps = fakeDeps({ script: { review: ['The logout link is missing.\nVERDICT: REVISE', 'Still missing.\nVERDICT: REVISE'] } });
  const run = start(sb, 'feature', { auto: true });
  await advance(run, deps);

  assert.equal(run.status, 'failed');
  assert.match(run.failure!, /"review" did not pass after 2 attempt/);
  const builds = deps.calls.filter((c) => c.station === 'build');
  assert.equal(builds.length, 2);
  assert.doesNotMatch(builds[0]!.prompt, /Feedback to address/);
  assert.match(builds[1]!.prompt, /Feedback to address[\s\S]*From `review`:[\s\S]*The logout link is missing\./);
  assert.match(builds[1]!.prompt, /Your earlier `notes.md`: .*\.previous\/build-1\/notes\.md/);

  // After the cause is fixed, the run can be picked up where it stopped.
  deps.calls.length = 0;
  const again = fakeDeps({ script: { review: 'Fine now.\nVERDICT: APPROVE' } });
  await retry(run, again);
  assert.equal(run.status, 'awaiting-approval');
  assert.deepEqual(again.calls.map((c) => c.station), ['review']);
});

test('a failing shell check sends the work back with the command output', async () => {
  const sb = sandbox();
  localLine(sb, 'feature', FEATURE);
  const deps = fakeDeps({
    script: {
      build: (_c, n) => {
        if (n === 2) fs.writeFileSync(`${sb.project}/ok.flag`, '');
        return `build ${n}`;
      },
      review: 'VERDICT: APPROVE',
    },
  });
  const run = start(sb, 'feature', { auto: true });
  await advance(run, deps);
  assert.equal(run.status, 'awaiting-approval', 'a required approval is not skipped by --auto');
  assert.equal(currentStation(run)!.id, 'ship');
  assert.equal(run.stations.verify!.attempts, 2);
  assert.match(deps.calls[2]!.prompt, /From `verify`:[\s\S]*test -f ok\.flag` failed with exit code 1/);
  assert.equal(fs.existsSync(artifactPath(run, 'verify.log')), true);
});

test('rejecting at a gate reruns the station with the person\'s feedback', async () => {
  const sb = sandbox();
  localLine(sb, 'feature', FEATURE);
  const deps = fakeDeps();
  const run = start(sb, 'feature');
  await advance(run, deps);
  await assert.rejects(decide(run, deps, 'reject'), /reject needs --feedback/);
  assert.equal(run.status, 'awaiting-approval', 'a refused command leaves the run as it was');
  await decide(run, deps, 'reject', 'Cover password reset too.');
  assert.equal(run.status, 'awaiting-approval');
  assert.equal(deps.calls.length, 2);
  assert.match(deps.calls[1]!.prompt, /From `tester`:\s+Cover password reset too\./);
  await assert.rejects(completeHostStation(run, deps), /not waiting on the host session/);
});

test('in host mode the run waits for the driving session to do each agent station', async () => {
  const sb = sandbox();
  localLine(sb, 'feature', FEATURE);
  fs.writeFileSync(`${sb.project}/ok.flag`, '');
  const deps = fakeDeps({ installed: [] });
  const run = start(sb, 'feature', { host: true, hostHarness: 'claude-code', auto: true });
  await advance(run, deps);
  assert.equal(run.status, 'awaiting-host');
  const packet = fs.readFileSync(packetPath(run, 'spec'), 'utf8');
  assert.match(packet, /Write these files[\s\S]*spec\.md[\s\S]*asm station done/);

  await assert.rejects(completeHostStation(run, deps), /Still missing:\s+spec\.md/);
  assert.equal(run.status, 'awaiting-host');
  await assert.rejects(completeHostStation(run, deps, { outputs: { 'other.md': 'x' } }), /does not produce "other.md"/);

  await completeHostStation(run, deps, { outputs: { 'spec.md': 'the spec' } });
  assert.equal(currentStation(run)!.id, 'build');
  fs.writeFileSync(artifactPath(run, 'notes.md'), 'built');
  await completeHostStation(run, deps);
  assert.equal(currentStation(run)!.id, 'review', 'the shell check ran on its own in between');
  assert.equal(run.stations.review!.target!.independence, 'same-session');
  assert.match(fs.readFileSync(packetPath(run, 'review'), 'utf8'), /sub-agent with a fresh context/);

  await assert.rejects(completeHostStation(run, deps, { outputs: { 'review.md': 'no verdict here' } }), /needs a verdict/);
  await completeHostStation(run, deps, { verdict: 'APPROVE' });
  assert.equal(currentStation(run)!.id, 'ship');
  assert.equal(deps.calls.length, 0, 'no harness was launched');
});

test('a harness that breaks fails the run with its reason, and nothing is lost', async () => {
  const sb = sandbox();
  localLine(sb, 'feature', FEATURE);
  const deps = fakeDeps({ script: { build: new Error('rate limit reached') as never } });
  deps.invoke = async (req) =>
    req.prompt.includes('station `build`')
      ? { ok: false, stdout: '', stderr: '', exitCode: 1, durationMs: 1, argv: [], error: 'rate limit reached' }
      : { ok: true, stdout: 'spec text', stderr: '', exitCode: 0, durationMs: 1, argv: [] };
  const run = start(sb, 'feature', { auto: true });
  await advance(run, deps);
  assert.equal(run.status, 'failed');
  assert.match(run.failure!, /Claude Code could not finish station "build": rate limit reached/);
  assert.equal(read(run, 'spec.md'), 'spec text\n');
  assert.equal(run.stations.spec!.status, 'done');
});

test('stations that finish without their outputs or verdict fail clearly', async () => {
  const sb = sandbox();
  localLine(sb, 'two', 'stations:\n  - { id: a, instructions: "x", outputs: [one.md, two.md] }\n');
  const run = start(sb, 'two');
  const deps = fakeDeps();
  deps.invoke = async () => ({ ok: true, stdout: 'hi', stderr: '', exitCode: 0, durationMs: 1, argv: [] });
  await advance(run, deps);
  assert.match(run.failure!, /finished without producing: one.md, two.md/);

  localLine(sb, 'judge', 'stations:\n  - { id: j, instructions: "x", verdict: true, outputs: [r.md] }\n');
  const run2 = start(sb, 'judge');
  await advance(run2, fakeDeps({ script: { j: 'I am not sure.' } }));
  assert.match(run2.failure!, /gave no "VERDICT: APPROVE" or "VERDICT: REVISE" line/);
});

test('a cancelled run stops and can be resumed; an empty request is refused', async () => {
  const sb = sandbox();
  localLine(sb, 'feature', FEATURE);
  const deps = fakeDeps();
  const run = start(sb, 'feature');
  await advance(run, deps);
  cancel(run, deps);
  assert.equal(loadRun(sb.project).status, 'cancelled');
  await retry(run, deps);
  assert.equal(run.status, 'awaiting-approval');
  assert.throws(() => start(sb, 'feature', { request: '  ' }), /needs a request/);
});
