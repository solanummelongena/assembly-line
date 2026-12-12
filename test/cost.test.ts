import test from 'node:test';
import assert from 'node:assert/strict';
import { describeRun } from '../src/app.js';
import { advance, retry, startRun } from '../src/engine.js';
import { BUILTIN_HARNESSES, parseUsage, type InvokeRequest } from '../src/harness.js';
import { resolveLine } from '../src/line.js';
import { collectStats } from '../src/stats.js';
import { readEvents } from '../src/store.js';
import type { Config, Usage } from '../src/types.js';
import { fakeDeps, localLine, open, sandbox } from './helpers.js';

const THREE = `
name: three
stations:
  - { id: one, kind: agent, instructions: First., outputs: [a.md] }
  - { id: two, kind: agent, instructions: Second., outputs: [b.md] }
  - { id: three, kind: agent, instructions: Third., outputs: [c.md] }
`;

/** A fake harness that also reports what each call cost. */
function paidDeps(cfg: Partial<Config>, usage: (req: InvokeRequest) => Usage) {
  const deps = fakeDeps({ cfg });
  const inner = deps.invoke;
  deps.invoke = async (req) => ({ ...(await inner(req)), usage: usage(req) });
  return deps;
}

test('cost: what Claude Code prints with --output-format json is read into a reply, a cost and token counts', () => {
  const spec = BUILTIN_HARNESSES['claude-code']!.usage!;
  const printed = JSON.stringify({
    type: 'result', is_error: false, result: 'All done.\nVERDICT: APPROVE', total_cost_usd: 0.0123,
    usage: { input_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 90, output_tokens: 42 },
  });
  assert.deepEqual(parseUsage(spec, printed), { reply: 'All done.\nVERDICT: APPROVE', failed: false, usage: { costUsd: 0.0123, inputTokens: 1000, outputTokens: 42 } });
  assert.equal(parseUsage(spec, JSON.stringify({ is_error: true, result: 'Credit balance is too low' }))?.failed, true);
  // Anything that is not the expected JSON is left alone and treated as plain text by the caller.
  assert.equal(parseUsage(spec, 'plain words'), undefined);
  assert.equal(parseUsage(spec, JSON.stringify({ other: 1 })), undefined);
});

test('cost: a stream of JSON events is read by event type, summing tokens across turns', () => {
  const out = [
    '{"type":"thread.started"}',
    'a stray log line',
    '{"type":"item.completed","item":{"type":"agent_message","text":"first"}}',
    '{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":10}}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"final answer"}}',
    '{"type":"turn.completed","usage":{"input_tokens":200,"output_tokens":20}}',
  ].join('\n');
  const got = parseUsage(
    { args: ['--json'], format: 'jsonl', reply: 'item.completed:item.text', input_tokens: ['turn.completed:usage.input_tokens'], output_tokens: ['turn.completed:usage.output_tokens'] },
    out,
  );
  assert.deepEqual(got, { reply: 'final answer', failed: false, usage: { costUsd: undefined, inputTokens: 300, outputTokens: 30 } });
});

test('cost: a run adds up what its calls cost; token counts are priced from the table when no cost is reported', async () => {
  const sb = sandbox();
  localLine(sb, 'three', THREE);
  const p = open(sb);
  const line = resolveLine('three', p.ctx);

  const reported = paidDeps({}, () => ({ costUsd: 0.02, inputTokens: 1000, outputTokens: 100 }));
  const a = await advance(startRun({ line, request: 'go', projectDir: sb.project, actor: 't' }), reported);
  assert.equal(a.status, 'done');
  assert.deepEqual([Number(a.cost!.costUsd!.toFixed(4)), a.cost!.inputTokens, a.cost!.outputTokens, a.cost!.estimated], [0.06, 3000, 300, undefined]);
  assert.equal(Number(a.stations.two!.cost!.costUsd!.toFixed(4)), 0.02);
  assert.match(describeRun(a), /Cost so far: \$0\.06, as reported by the harnesses/);

  // Tokens only: priced by the first matching model pattern, and marked as an estimate.
  const cfg = fakeDeps().cfg;
  const estimated = paidDeps(
    { routing: { ...cfg.routing, default: { harness: 'claude-code', model: 'big-model-2' } }, pricing: { 'big-*': { input: 3, output: 15 }, '*': { input: 100, output: 100 } } },
    () => ({ inputTokens: 1_000_000, outputTokens: 100_000 }),
  );
  const b = await advance(startRun({ line, request: 'go', projectDir: sb.project, actor: 't' }), estimated);
  assert.deepEqual([Number(b.cost!.costUsd!.toFixed(2)), b.cost!.estimated], [13.5, true]);
  assert.match(describeRun(b), /partly estimated from token counts/);
  const call = readEvents(sb.project, b.id).find((e) => e.type === 'harness.finished')!;
  assert.deepEqual([call.data!.costUsd, call.data!.costEstimated, call.data!.inputTokens], [4.5, true, 1_000_000]);

  // No price for the model: tokens are kept, no cost is invented.
  const unpriced = paidDeps({}, () => ({ inputTokens: 500, outputTokens: 50 }));
  const c = await advance(startRun({ line, request: 'go', projectDir: sb.project, actor: 't' }), unpriced);
  assert.deepEqual([c.cost!.costUsd, c.cost!.inputTokens], [undefined, 1500]);

  const stats = collectStats(p);
  assert.equal(Number(stats.costUsd.toFixed(2)), 13.56);
  assert.equal(stats.models.reduce((n, m) => n + m.inputTokens, 0), 3000 + 3_000_000 + 1500);
});

test('cost: a run stops when it reaches its budget, and carries on once the budget is raised', async () => {
  const sb = sandbox();
  localLine(sb, 'three', THREE);
  const p = open(sb);
  const base = fakeDeps().cfg;
  const deps = paidDeps({ limits: { ...base.limits, run_budget_usd: 0.05 } }, () => ({ costUsd: 0.03 }));
  const run = await advance(startRun({ line: resolveLine('three', p.ctx), request: 'go', projectDir: sb.project, actor: 't' }), deps);
  // One and two ran (3 then 6 cents); three was not started.
  assert.equal(run.status, 'failed');
  assert.deepEqual(deps.calls.map((c) => c.station), ['one', 'two']);
  assert.match(run.failure!, /this run has cost \$0\.06, which reaches its budget of \$0\.05 \(limits\.run_budget_usd\)\. Raise the budget, then "asm retry"/);
  assert.equal(readEvents(sb.project, run.id).some((e) => e.type === 'budget.reached' && e.station === 'three'), true);

  // Retrying without raising it stops again, without spending more.
  await retry(run, deps);
  assert.equal(run.status, 'failed');
  assert.equal(deps.calls.length, 2);

  deps.cfg.limits.run_budget_usd = 1;
  await retry(run, deps);
  assert.equal(run.status, 'done');
  assert.deepEqual(deps.calls.map((c) => c.station), ['one', 'two', 'three']);
});

test('cost: a daily budget counts every run in the project since midnight', async () => {
  const sb = sandbox();
  localLine(sb, 'three', THREE);
  const p = open(sb);
  const base = fakeDeps().cfg;
  const line = resolveLine('three', p.ctx);
  const deps = paidDeps({ limits: { ...base.limits, daily_budget_usd: 0.1 } }, () => ({ costUsd: 0.04 }));
  const first = await advance(startRun({ line, request: 'first', projectDir: sb.project, actor: 't' }), deps);
  assert.equal(first.status, 'done'); // 4, 8, then 12 cents: the last call was started under the limit
  const second = await advance(startRun({ line, request: 'second', projectDir: sb.project, actor: 't' }), deps);
  assert.equal(second.status, 'failed');
  assert.equal(deps.calls.length, 3);
  assert.match(second.failure!, /runs in this project have cost \$0\.12 today, which reaches the daily budget of \$0\.10/);
});
