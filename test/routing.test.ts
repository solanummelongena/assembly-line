import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/config.js';
import { buildArgv, familyOfModel, harnessSpecs, BUILTIN_HARNESSES } from '../src/harness.js';
import { resolveTarget, type RouteContext } from '../src/routing.js';
import type { Config, Station, Target } from '../src/types.js';

function ctx(over: Partial<RouteContext> & { installedList?: string[]; cfg?: Config } = {}): RouteContext {
  const cfg = over.cfg ?? structuredClone(DEFAULT_CONFIG);
  const installed = new Set(over.installedList ?? ['claude-code']);
  return { cfg, specs: harnessSpecs(cfg), installed: (id) => installed.has(id), host: false, priorAttempts: 0, ...over };
}
const st = (over: Partial<Station> = {}): Station => ({ id: 's', kind: 'agent', instructions: 'x', ...over });
const claudeBuilder: Target = { harness: 'claude-code', model: 'sonnet', family: 'anthropic', notes: [] };

test('with one harness installed, every role goes to it, with a model for the role\'s tier', () => {
  assert.deepEqual(pick(resolveTarget(st({ role: 'planner' }), ctx())), ['claude-code', 'opus', 'anthropic']);
  assert.deepEqual(pick(resolveTarget(st({ role: 'mechanical' }), ctx())), ['claude-code', 'haiku', 'anthropic']);
  assert.deepEqual(pick(resolveTarget(st({ role: 'made-up-role' }), ctx())), ['claude-code', undefined, 'anthropic']);
  assert.deepEqual(pick(resolveTarget(st(), ctx({ installedList: ['pi'] }))), ['pi', undefined, undefined]);
});

test('with no harness installed, or in host mode, the station goes to the driving session', () => {
  const none = resolveTarget(st(), ctx({ installedList: [] }));
  assert.equal(none.harness, 'host');
  assert.match(none.notes.join(' '), /no usable harness found/);
  const host = resolveTarget(st(), ctx({ host: true, hostHarness: 'claude-code' }));
  assert.deepEqual(pick(host), ['host', undefined, 'anthropic']);
});

test('a role can be pinned to a harness and model, with fallbacks when it is missing', () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.routing.roles.reviewer = { harness: 'codex', model: 'gpt-x', fallback: [{ harness: 'gemini' }, { harness: 'claude-code', tier: 'strong' }] };
  assert.deepEqual(pick(resolveTarget(st({ role: 'reviewer' }), ctx({ cfg, installedList: ['claude-code', 'codex'] }))), ['codex', 'gpt-x', 'openai']);
  const fell = resolveTarget(st({ role: 'reviewer' }), ctx({ cfg }));
  assert.deepEqual(pick(fell), ['claude-code', 'opus', 'anthropic']);
  assert.deepEqual(fell.notes, ['codex is not installed', 'gemini is not installed']);
  // An explicit route still applies when the run is driven from inside a harness.
  assert.equal(resolveTarget(st({ role: 'reviewer' }), ctx({ cfg, host: true, installedList: ['codex'] })).harness, 'codex');
  cfg.routing.roles.reviewer = { harness: 'nope' };
  assert.throws(() => resolveTarget(st({ role: 'reviewer' }), ctx({ cfg })), /unknown harness "nope"/);
});

test('a policy allowlist keeps work away from harnesses that are installed but not permitted', () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.harnesses.allow = ['codex'];
  assert.equal(resolveTarget(st(), ctx({ cfg, installedList: ['claude-code', 'codex'] })).harness, 'codex');
  assert.equal(resolveTarget(st(), ctx({ cfg, installedList: ['claude-code'] })).harness, 'host');
});

test('independent stations: fresh context by default, another model family when asked for', () => {
  const judge = st({ role: 'reviewer', independent: true });
  const both = ['claude-code', 'codex'];
  const plain = resolveTarget(judge, ctx({ installedList: both, builder: claudeBuilder }));
  assert.deepEqual([plain.harness, plain.independence], ['claude-code', 'fresh-context']);

  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.routing.independence = 'prefer-cross-family';
  const cross = resolveTarget(judge, ctx({ cfg, installedList: both, builder: claudeBuilder }));
  assert.deepEqual([cross.harness, cross.family, cross.independence], ['codex', 'openai', 'cross-family']);
  const alone = resolveTarget(judge, ctx({ cfg, builder: claudeBuilder }));
  assert.deepEqual([alone.harness, alone.independence], ['claude-code', 'fresh-context']);
  assert.match(alone.notes.join(' '), /no harness from a different model family/);

  cfg.routing.independence = 'require-cross-family';
  assert.throws(() => resolveTarget(judge, ctx({ cfg, builder: claudeBuilder })), /must be judged by a different model family than the builder \(anthropic\)/);
  assert.equal(resolveTarget(judge, ctx({ cfg, installedList: both, builder: claudeBuilder })).harness, 'codex');

  // Host built it and only the host is available: the packet will ask for a fresh sub-agent.
  const hostBuilder: Target = { harness: 'host', family: 'anthropic', notes: [] };
  const same = resolveTarget(judge, ctx({ host: true, hostHarness: 'claude-code', installedList: [], builder: hostBuilder }));
  assert.equal(same.independence, 'same-session');
});

test('a role can escalate to a stronger route after failed attempts', () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.routing.roles.implementer = { tier: 'fast', escalate: { tier: 'strong' }, escalate_after: 2 };
  assert.equal(resolveTarget(st(), ctx({ cfg, priorAttempts: 1 })).model, 'haiku');
  const up = resolveTarget(st(), ctx({ cfg, priorAttempts: 2 }));
  assert.equal(up.model, 'opus');
  assert.match(up.notes[0]!, /escalated/);
});

test('each built-in harness is launched with the right flags', () => {
  const h = BUILTIN_HARNESSES;
  assert.deepEqual(buildArgv(h['claude-code']!, 'write', 'opus', 'P'), ['-p', '--permission-mode', 'acceptEdits', '--output-format', 'json', '--model', 'opus']);
  assert.deepEqual(buildArgv(h['claude-code']!, 'read', undefined, 'P'), ['-p', '--output-format', 'json']);
  assert.deepEqual(buildArgv(h.codex!, 'read', 'm', 'P'), ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--model', 'm', '-']);
  assert.deepEqual(buildArgv(h.gemini!, 'write', undefined, 'P'), ['--approval-mode', 'auto_edit', '-p', 'P']);
  assert.deepEqual(buildArgv(h.pi!, 'read', 'x/y', 'P'), ['-p', '--no-session', '--tools', 'read,grep,find,ls', '--model', 'x/y', 'P']);
  assert.deepEqual(buildArgv(h.opencode!, 'write', undefined, 'P'), ['run', '--auto', 'P']);
  assert.deepEqual(buildArgv(h.cursor!, 'read', undefined, 'P'), ['-p', '--output-format', 'text', 'P']);
});

test('teams can define their own harness or correct a built-in one in config', () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.harnesses.definitions = {
    agy: { bin: ['agy'], family: 'google', args: { prompt: ['run', '{prompt}'] } },
    codex: { args: { write: ['--full-auto'] } },
  };
  const specs = harnessSpecs(cfg);
  assert.deepEqual(buildArgv(specs.agy!, 'read', undefined, 'P'), ['run', 'P']);
  assert.deepEqual(buildArgv(specs.codex!, 'write', undefined, 'P'), ['exec', '--skip-git-repo-check', '--full-auto', '-']);
  cfg.harnesses.definitions = { broken: { bin: ['x'], args: {} } };
  assert.throws(() => harnessSpecs(cfg), /needs "stdin: true" or an "args.prompt"/);
});

test('model names are mapped to the lab that makes them', () => {
  assert.equal(familyOfModel('claude-opus-5-5'), 'anthropic');
  assert.equal(familyOfModel('anthropic/sonnet'), 'anthropic');
  assert.equal(familyOfModel('openai/gpt-5'), 'openai');
  assert.equal(familyOfModel('o3'), 'openai');
  assert.equal(familyOfModel('gemini-3-pro'), 'google');
  assert.equal(familyOfModel('mystery'), undefined);
  assert.equal(familyOfModel(undefined), undefined);
});

function pick(t: Target): [string, string | undefined, string | undefined] {
  return [t.harness, t.model, t.family];
}
