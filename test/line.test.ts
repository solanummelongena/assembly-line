import test from 'node:test';
import assert from 'node:assert/strict';
import { instantiate, resolveLine } from '../src/line.js';
import { localLine, open, sandbox, write } from './helpers.js';
import path from 'node:path';

test('a starter template resolves, with its sub-line expanded in place', () => {
  const p = open(sandbox());
  const line = resolveLine('starter/software-feature', p.ctx);
  assert.deepEqual(line.stations.map((s) => s.id), ['spec', 'plan', 'build', 'verify', 'review.check', 'deliver']);
  const review = line.stations[4]!;
  assert.equal(review.verdict, true);
  assert.equal(review.independent, true);
  assert.deepEqual(review.on_fail, { goto: 'build', max_attempts: 3 });
  const inst = instantiate(line);
  assert.deepEqual(inst.stations[4]!.inputs, ['spec.md', 'build-notes.md']);
  assert.deepEqual(inst.stations[4]!.outputs, ['review.md']);
  assert.equal(inst.stations[3]!.run, 'npm test');
  assert.match(inst.stations[0]!.instructions!, /Acceptance criteria/);
});

test('every starter template is runnable', () => {
  const p = open(sandbox());
  for (const name of ['software-feature', 'product-brief', 'data-analysis', 'support-reply']) {
    assert.ok(instantiate(resolveLine(`starter/${name}`, p.ctx)).stations.length >= 4, name);
  }
});

test('a line can extend a template and patch it', () => {
  const sb = sandbox();
  localLine(sb, 'mine', `
extends: starter/software-feature
with: { test_command: "pytest -q" }
patch:
  - insert: { after: verify, station: { id: lint, run: "ruff check ." } }
  - insert: { before: spec, station: { id: triage, instructions: "Decide whether this is worth doing.", outputs: [triage.md] } }
  - update: { id: spec, set: { gate: required-approval }, append_instructions: "Mention the migration." }
  - remove: deliver
`);
  const line = resolveLine('mine', open(sb).ctx);
  assert.deepEqual(line.stations.map((s) => s.id), ['triage', 'spec', 'plan', 'build', 'verify', 'lint', 'review.check']);
  assert.deepEqual(line.lineage, ['starter/software-feature']);
  const inst = instantiate(line);
  const spec = inst.stations[1]!;
  assert.equal(spec.gate, 'required-approval');
  assert.match(spec.instructions!, /Acceptance criteria[\s\S]*Mention the migration\.$/);
  assert.equal(inst.stations[4]!.run, 'pytest -q');
  assert.equal(inst.stations[5]!.origin, 'local:mine');
});

test('removing a sub-line by its name removes all of its stations', () => {
  const sb = sandbox();
  localLine(sb, 'mine', 'extends: starter/software-feature\npatch:\n  - remove: review\n  - update: { id: deliver, set: { inputs: [spec.md, build-notes.md] } }\n');
  assert.deepEqual(resolveLine('mine', open(sb).ctx).stations.map((s) => s.id), ['spec', 'plan', 'build', 'verify', 'deliver']);
});

test('a locked station cannot be removed, replaced or changed by a line that extends it', () => {
  const sb = sandbox();
  localLine(sb, 'base', `
stations:
  - { id: build, instructions: "Build it.", workspace: write, outputs: [notes.md] }
  - { id: security, instructions: "Check it.", locked: true, verdict: true, inputs: [notes.md], outputs: [sec.md], on_fail: { goto: build } }
`);
  const p = open(sb);
  for (const patch of ['- remove: security', '- update: { id: security, set: { verdict: false } }', '- replace: { id: security, station: { id: security, instructions: "ok" } }']) {
    localLine(sb, 'child', `extends: local:base\npatch:\n  ${patch}\n`);
    assert.throws(() => resolveLine('child', p.ctx), /Station "security" is locked by local:base/);
  }
  localLine(sb, 'child', 'extends: local:base\npatch:\n  - insert: { after: security, station: { id: extra, run: "true" } }\n');
  assert.deepEqual(resolveLine('child', p.ctx).stations.map((s) => s.id), ['build', 'security', 'extra']);
});

test('parameters: required ones must be given, unknown ones are refused', () => {
  const sb = sandbox();
  localLine(sb, 'p', `
params:
  env: { description: Where to deploy, required: true }
  region: { default: eu }
stations:
  - { id: go, run: "deploy {{params.env}} {{ params.region }}" }
`);
  const line = resolveLine('p', open(sb).ctx);
  assert.throws(() => instantiate(line), /needs a value for: env/);
  assert.throws(() => instantiate(line, { env: 'prod', regoin: 'us' }), /no parameter "regoin"/);
  assert.equal(instantiate(line, { env: 'prod' }).stations[0]!.run, 'deploy prod eu');
  assert.equal(instantiate(line, {}, true).stations[0]!.run, 'deploy <env> eu');
});

test('problems in a line are reported together, in plain words', () => {
  const sb = sandbox();
  localLine(sb, 'bad', `
stations:
  - { id: a, instructions: "x", inputs: [missing.md] }
  - { id: a, run: "true" }
  - { id: c, kind: agent }
  - { id: d, run: "true", on_fail: { goto: zed } }
  - { id: e, instructions: "x", outputs: ["../escape.md"] }
`);
  assert.throws(
    () => instantiate(resolveLine('bad', open(sb).ctx)),
    (e: Error) =>
      /reads "missing.md", but no earlier station produces it/.test(e.message) &&
      /station "a" appears twice/.test(e.message) &&
      /station "c" has no instructions/.test(e.message) &&
      /on_fail goes to "zed"/.test(e.message) &&
      /output "..\/escape.md" must be a plain file name/.test(e.message),
  );
});

test('unknown station fields, circular extends and version pins are caught', () => {
  const sb = sandbox();
  const p = open(sb);
  localLine(sb, 'typo', 'stations:\n  - { id: a, instructions: "x", gates: approval }\n');
  assert.throws(() => resolveLine('typo', p.ctx), /unknown field "gates"/);
  localLine(sb, 'x', 'extends: local:y\n');
  localLine(sb, 'y', 'extends: local:x\n');
  assert.throws(() => resolveLine('x', p.ctx), /in a circle: local:x -> local:y -> local:x/);
  assert.equal(resolveLine('starter/software-feature@1.1.0', p.ctx).version, '1.1.0');
  assert.throws(() => resolveLine('starter/software-feature@9.9.9', p.ctx), /asks for version 9.9.9/);
  assert.throws(() => resolveLine('nope', p.ctx), /No line or template named "nope"/);
});

test('a prompt file must stay inside its line folder', () => {
  const sb = sandbox();
  write(path.join(sb.project, 'secret.md'), 'top secret');
  write(path.join(sb.project, '.assembly-line/lines/esc/line.yaml'), 'stations:\n  - { id: a, prompt: ../../../secret.md }\n');
  assert.throws(() => resolveLine('esc', open(sb).ctx), /prompt file must be inside/);
});
