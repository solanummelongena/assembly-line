import test from 'node:test';
import assert from 'node:assert/strict';
import { advance, startRun } from '../src/engine.js';
import { collectLessons, describeLessons } from '../src/lessons.js';
import { resolveLine } from '../src/line.js';
import { fakeDeps, localLine, open, sandbox } from './helpers.js';

test('lessons: every reason work was sent back is collected, with who said it and whose work it was', async () => {
  const sb = sandbox();
  localLine(sb, 'page', `
name: page
stations:
  - { id: write, kind: agent, instructions: Write it., outputs: [page.md] }
  - { id: lint, kind: shell, run: "lint page.md", on_fail: { goto: write } }
  - id: review
    kind: agent
    verdict: true
    instructions: Judge it.
    inputs: [page.md]
    outputs: [review.md]
    on_fail: { goto: write }
`);
  const p = open(sb);
  const deps = fakeDeps({ script: { review: ['Handlers import the database layer directly.\n\nVERDICT: REVISE', 'Fine.\n\nVERDICT: APPROVE'] } });
  let lints = 0;
  deps.shell = async () => (++lints === 1 ? { code: 1, output: 'page.md:3 line too long\n' } : { code: 0, output: 'clean\n' });
  const run = await advance(startRun({ line: resolveLine('page', p.ctx), request: 'A page', projectDir: sb.project, actor: 't' }), deps);
  assert.equal(run.status, 'done');
  assert.equal(collectLessons(p, { line: 'other' }).length, 0);

  const lessons = collectLessons(p);
  assert.deepEqual(lessons.map((l) => [l.by, l.station, l.sentTo, l.builder]).sort(), [
    ['check', 'lint', 'write', 'claude-code (sonnet)'],
    ['reviewer', 'review', 'write', 'claude-code (sonnet)'],
  ]);
  assert.match(lessons.find((l) => l.by === 'check')!.text, /page\.md:3 line too long/);
  assert.match(lessons.find((l) => l.by === 'reviewer')!.text, /Handlers import the database layer directly/);
  assert.deepEqual(collectLessons(p, { by: 'reviewer' }).map((l) => l.station), ['review']);

  const text = describeLessons(lessons);
  assert.match(text, /Work was sent back 2 time\(s\): 0 by a person, 1 by a reviewer, 1 by a failing check\./);
  assert.match(text, /page: work at "write" sent back 2 time\(s\)/);
  assert.match(text, /reviewer at review, on work by claude-code \(sonnet\)\n      Handlers import the database layer directly\./);
  assert.equal(describeLessons([]).startsWith('No work has been sent back'), true);
});
