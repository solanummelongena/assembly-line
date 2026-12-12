import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { harnessSpecs } from '../src/harness.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { installFrontDoor } from '../src/install.js';
import { handleMcp } from '../src/mcp.js';
import { localLine, sandbox, write, type Sandbox } from './helpers.js';

const CLI = path.resolve(import.meta.dirname, '../src/cli.js');

function asm(sb: Sandbox, args: string[], env: Record<string, string> = {}): { out: string; err: string; code: number } {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: sb.project,
    env: { ...process.env, ASM_HOME: sb.home, ...env },
    encoding: 'utf8',
  });
  return { out: res.stdout, err: res.stderr, code: res.status ?? -1 };
}

test('command line: a whole run, from init to done, with machine-readable output', () => {
  const sb = sandbox();
  fs.rmSync(path.join(sb.project, '.assembly-line'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: sb.project });

  assert.match(asm(sb, ['init']).out, /Set up .*\.assembly-line/);
  assert.match(fs.readFileSync(path.join(sb.project, '.gitignore'), 'utf8'), /\.assembly-line\/runs\//);
  assert.match(asm(sb, ['line', 'list']).out, /starter\/support-reply/);
  assert.match(asm(sb, ['template', 'list', '--audience', 'customer-success']).out, /^starter\/support-reply v1\.0\.0  \[support, customer-success\]\n.*\n$/);

  const started = asm(sb, ['run', 'starter/support-reply', 'Customer asks where their refund is', '--harness', 'mock', '--auto', '--json'], {
    ASM_MOCK_VERDICTS: 'check.check=REVISE,APPROVE',
  });
  assert.equal(started.code, 0, started.err);
  const run = JSON.parse(started.out) as { id: string; status: string; station: string; review: string[]; stations: { id: string; attempts: number; harness?: string }[] };
  assert.equal(run.status, 'awaiting-approval', 'a required approval stops even an --auto run');
  assert.equal(run.station, 'send');
  assert.deepEqual(run.stations.map((s) => [s.id, s.attempts]), [['understand', 1], ['draft', 2], ['check.check', 2], ['send', 1]]);

  const status = asm(sb, ['status']).out;
  assert.match(status, /\[x\] draft +mock  2 attempts/);
  assert.match(status, /Nothing is sent automatically/);
  assert.match(status, /Next: Waiting for a decision at "send"/);

  assert.match(asm(sb, ['reject']).err, /reject needs --feedback/);
  const done = asm(sb, ['approve', run.id.slice(0, 15), '--note', 'send it', '--json']);
  assert.equal(JSON.parse(done.out).status, 'done');
  assert.match(asm(sb, ['log']).out, /gate\.approved +send +\S+ \{"note":"send it"\}/);
  assert.match(asm(sb, ['status', '--all']).out, new RegExp(`${run.id} +done +support-reply`));
});

test('command line: stepping through a run from inside a harness, and clear errors', () => {
  const sb = sandbox();
  localLine(sb, 'note', 'stations:\n  - { id: write, instructions: "Write a note about {{request}}.", outputs: [note.md], gate: approval }\n');
  const first = asm(sb, ['run', 'note', 'the', 'release', '--host', 'claude-code']);
  assert.match(first.out, /Status: awaiting-host[\s\S]*\[>\] write +host[\s\S]*asm station done/);
  assert.match(asm(sb, ['station', 'show']).out, /# Work packet: write[\s\S]*Write a note about the release\./);
  const early = asm(sb, ['station', 'done']);
  assert.equal(early.code, 1);
  assert.match(early.err, /asm: Station "write" is not finished\. Still missing:\s+note\.md/);
  write(path.join(sb.root, 'draft.md'), 'Release notes');
  assert.match(asm(sb, ['station', 'done', '--output', `note.md=${path.join(sb.root, 'draft.md')}`]).out, /Status: awaiting-approval[\s\S]*Review: .*artifacts\/note\.md/);
  assert.match(asm(sb, ['approve']).out, /Status: done/);

  assert.match(asm(sb, ['run', 'nope', 'x']).err, /^asm: No line or template named "nope"/);
  assert.match(asm(sb, ['run', 'note', 'x', '--param', 'a=b']).err, /has no parameter "a"/);
  assert.match(asm(sb, ['frobnicate']).err, /Unknown command "frobnicate"/);
  assert.match(asm(sb, ['status', '--bogus']).err, /^asm: Unknown option '--bogus'/);
  localLine(sb, 'bad', 'stations:\n  - { id: a, kind: agent }\n');
  const v = asm(sb, ['line', 'validate']);
  assert.equal(v.code, 1);
  assert.match(v.out, /FAIL  local:bad[\s\S]*has no instructions[\s\S]*ok    local:note/);
});

test('command line: catalogs can be created, added, listed and removed', () => {
  const sb = sandbox();
  const dir = path.join(sb.root, 'cat');
  assert.match(asm(sb, ['catalog', 'init', dir, '--name', 'design', '--owner', 'Design org']).out, /Created catalog "design"/);
  assert.match(asm(sb, ['catalog', 'add', 'design', dir, '--repo']).out, /Added catalog "design" \(0 template/);
  assert.match(fs.readFileSync(path.join(sb.project, '.assembly-line/config.yaml'), 'utf8'), /name: design\n\s+source: \.\.\/cat/);
  localLine(sb, 'crit', 'description: Design critique\naudience: [design]\nstations:\n  - { id: crit, instructions: "Critique it.", outputs: [crit.md] }\n');
  assert.match(asm(sb, ['template', 'publish', 'crit', '--catalog', 'design', '--release', '0.1.0']).out, /Published design\/crit/);
  assert.match(asm(sb, ['catalog', 'list']).out, /design +\[repo\] \.\.\/cat\n  1 template\(s\)\. Line templates shared by Design org/);
  assert.match(asm(sb, ['line', 'show', 'design/crit']).out, /crit v0\.1\.0  \(design\/crit\)\nDesign critique\nFor: design\nOwner: Design org/);
  assert.match(asm(sb, ['catalog', 'add', 'design', dir]).err, /already registered/);
  assert.match(asm(sb, ['catalog', 'add', 'x', path.join(sb.root, 'missing')]).err, /No such folder/);
  assert.match(asm(sb, ['catalog', 'remove', 'design']).out, /Removed catalog "design"/);
  assert.doesNotMatch(asm(sb, ['catalog', 'list']).out, /design/);
});

test('install writes an Agent Skill where each harness looks for it', () => {
  const sb = sandbox();
  const specs = harnessSpecs(structuredClone(DEFAULT_CONFIG));
  const rel = (files: string[]) => files.map((f) => path.relative(sb.project, f));

  assert.deepEqual(rel(installFrontDoor(sb.project, 'claude-code', specs, { mcp: true }).written), ['.claude/skills/assembly-line/SKILL.md', '.mcp.json']);
  const skill = fs.readFileSync(path.join(sb.project, '.claude/skills/assembly-line/SKILL.md'), 'utf8');
  assert.match(skill, /^---\nname: assembly-line\ndescription: .+\n---\n/);
  assert.match(skill, /--host claude-code/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(sb.project, '.mcp.json'), 'utf8')).mcpServers['assembly-line'].args, ['mcp', '--project', sb.project]);

  assert.deepEqual(rel(installFrontDoor(sb.project, 'cursor', specs).written), ['.cursor/skills/assembly-line/SKILL.md']);
  write(path.join(sb.project, 'AGENTS.md'), '# Our project\n');
  for (const h of ['codex', 'pi', 'antigravity', 'codex']) {
    assert.deepEqual(rel(installFrontDoor(sb.project, h, specs).written), ['.agents/skills/assembly-line/SKILL.md', 'AGENTS.md']);
  }
  const agents = fs.readFileSync(path.join(sb.project, 'AGENTS.md'), 'utf8');
  assert.match(agents, /^# Our project\n\n<!-- assembly-line:start -->/);
  assert.equal(agents.split('assembly-line:start').length, 2, 'installing again does not duplicate the block');
  assert.throws(() => installFrontDoor(sb.project, 'emacs', specs), /Unknown harness "emacs"\. Choose one of: .*antigravity/);
});

test('MCP: a chat app can list lines, run one, do the stations and record a decision', async () => {
  const sb = sandbox();
  localLine(sb, 'note', 'stations:\n  - { id: write, instructions: "Write a note.", outputs: [note.md], gate: approval }\n  - { id: check, verdict: true, instructions: "Judge.", inputs: [note.md], outputs: [check.md], on_fail: { goto: write } }\n');
  let id = 0;
  const rpc = (method: string, params?: Record<string, unknown>) => handleMcp({ jsonrpc: '2.0', id: ++id, method, params }, sb.project) as Promise<any>;
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await rpc('tools/call', { name, arguments: args })).result;
    return { text: r.content[0].text as string, isError: !!r.isError };
  };

  const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.equal(await handleMcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, sb.project), undefined);
  const tools = (await rpc('tools/list')).result.tools as { name: string; inputSchema: { type: string } }[];
  assert.deepEqual(tools.map((t) => t.name), ['list_lines', 'show_line', 'start_run', 'send_request', 'get_run', 'read_artifact', 'complete_station', 'decide_gate']);
  assert.ok(tools.every((t) => t.inputSchema.type === 'object'));
  assert.equal((await rpc('nope')).error.code, -32601);

  assert.match((await call('list_lines')).text, /^note \[local\]/);
  const started = await call('start_run', { line: 'note', request: 'Thank the team' });
  assert.match(started.text, /Status: awaiting-host[\s\S]*--- work packet ---[\s\S]*Write a note\./);
  const missing = await call('complete_station', {});
  assert.equal(missing.isError, true);
  assert.match(missing.text, /Still missing/);
  assert.match((await call('complete_station', { outputs: { 'note.md': 'Thanks, all.' } })).text, /Status: awaiting-approval/);
  assert.equal((await call('read_artifact', { name: 'note.md' })).text, 'Thanks, all.');
  assert.match((await call('read_artifact', { name: '../run.json' })).text, /is not an artifact of this run/);
  assert.match((await call('decide_gate', { decision: 'approve' })).text, /Status: awaiting-host[\s\S]*station `check`/);
  assert.match((await call('complete_station', { outputs: { 'check.md': 'Too short.' }, verdict: 'REVISE' })).text, /\[>\] write[\s\S]*From `check`:\s+Too short\./);
});
