import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { login, remote } from '../src/remote.js';
import { DEFAULT_SERVER_CONFIG, type ServerConfig, addToken, loadServerConfig, saveServerConfig } from '../src/server/auth.js';
import { type Listening, listen } from '../src/server/index.js';
import { readEvents } from '../src/store.js';
import { git, localLine, sandbox, write, type Sandbox } from './helpers.js';

const NOTE = `
name: note
description: Draft a note and get it signed off.
stations:
  - id: draft
    kind: agent
    role: writer
    instructions: Write the note. {{ request }}
    outputs: [note.md]
  - id: sign-off
    kind: human
    gate: required-approval
    instructions: Read the note.
    inputs: [note.md]
    on_fail: { goto: draft }
`;

interface Rig {
  sb: Sandbox;
  cfg: ServerConfig;
  tokens: Record<string, string>;
  at: Listening;
  call: (who: string | undefined, method: string, route: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; data: any }>;
  settle: (who: string, run: string, project?: string) => Promise<any>;
  close: () => Promise<void>;
}

/** A server over a throwaway project whose agent stations are done by the built-in stand-in. */
async function rig(change: (cfg: ServerConfig) => void = () => undefined, lines: Record<string, string> = { note: NOTE }, env: Record<string, string> = {}): Promise<Rig> {
  const sb = sandbox();
  write(path.join(sb.project, '.assembly-line', 'config.yaml'), 'routing:\n  default: { harness: mock }\n');
  for (const [name, yaml] of Object.entries(lines)) localLine(sb, name, yaml);
  // A second project with no stand-in agent, for runs whose stations are done by the caller.
  const desk = path.join(sb.root, 'desk');
  for (const [name, yaml] of Object.entries(lines)) write(path.join(desk, '.assembly-line', 'lines', `${name}.yaml`), yaml);
  const cfg: ServerConfig = { ...structuredClone(DEFAULT_SERVER_CONFIG), projects: [{ name: 'shop', dir: sb.project }, { name: 'desk', dir: desk }] };
  const tokens: Record<string, string> = {};
  for (const [user, role] of [['ana', 'admin'], ['ben', 'approver'], ['rae', 'runner'], ['cy', 'viewer']] as const) tokens[user] = addToken(cfg, user, 'default', role);
  change(cfg);
  const at = await listen(cfg, { port: 0, host: '127.0.0.1' }, { localUser: 'me', env: { ...process.env, ...env } });
  const call: Rig['call'] = async (who, method, route, body, headers = {}) => {
    const res = await fetch(`${at.url}${route}`, {
      method,
      headers: { ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : undefined };
  };
  const settle = async (who: string, run: string, project = 'shop') => {
    for (let i = 0; i < 200; i++) {
      const { data } = await call(who, 'GET', `/api/projects/${project}/runs/${run}`);
      if (!data.busy) return data;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('the run never settled');
  };
  return { sb, cfg, tokens, at, call, settle, close: async () => void (await at.app.idle(), at.server.close()) };
}

test('server: a token decides who you are, and the role decides what you may do', async () => {
  const r = await rig();
  try {
    assert.equal((await r.call(undefined, 'GET', '/api/me')).status, 401);
    assert.equal((await fetch(`${r.at.url}/api/me`, { headers: { authorization: 'Bearer asm_wrong' } })).status, 401);
    const me = await r.call('cy', 'GET', '/api/me');
    assert.deepEqual([me.data.user, me.data.role, me.data.projects], ['cy', 'viewer', ['shop', 'desk']]);

    // A viewer can look, but not start.
    assert.equal((await r.call('cy', 'GET', '/api/projects/shop/lines')).data.lines.some((l: any) => l.ref === 'note'), true);
    const refused = await r.call('cy', 'POST', '/api/projects/shop/runs', { line: 'note', request: 'x' });
    assert.equal(refused.status, 403);
    assert.match(refused.data.error, /needs "runner"/);

    // A runner starts a run; the server's own agents take it to the gate.
    const started = await r.call('rae', 'POST', '/api/projects/shop/runs', { line: 'note', request: 'Say hello' });
    assert.equal(started.status, 200);
    const run = await r.settle('rae', started.data.id);
    assert.equal(run.status, 'awaiting-approval');
    assert.deepEqual([run.gate.station, run.gate.required, run.gate.review, run.gate.may_decide], ['sign-off', true, ['note.md'], false]);
    assert.match(run.gate.why_not, /needs "approver"/);
    assert.equal(run.created_by, 'rae');

    // A runner cannot sign off; an approver can, and the audit trail names them.
    assert.equal((await r.call('rae', 'POST', `/api/projects/shop/runs/${run.id}/decision`, { decision: 'approve' })).status, 403);
    assert.equal((await r.call('ben', 'POST', `/api/projects/shop/runs/${run.id}/decision`, { decision: 'approve' })).status, 200);
    assert.equal((await r.settle('ben', run.id)).status, 'done');
    const events = readEvents(r.sb.project, run.id);
    assert.equal(events.find((e) => e.type === 'run.started')?.actor, 'rae');
    assert.equal(events.find((e) => e.type === 'gate.approved')?.actor, 'ben');

    // Deciding twice is a clear mistake, not a crash.
    const twice = await r.call('ben', 'POST', `/api/projects/shop/runs/${run.id}/decision`, { decision: 'approve' });
    assert.equal(twice.status, 400);
    assert.match(twice.data.error, /not waiting for approval/);
  } finally {
    await r.close();
  }
});

test('server: a required sign-off can be kept away from the person who started the run', async () => {
  const r = await rig((cfg) => (cfg.separate_approver = true));
  try {
    const started = await r.call('ben', 'POST', '/api/projects/shop/runs', { line: 'note', request: 'Say hello' });
    const run = await r.settle('ben', started.data.id);
    assert.equal(run.gate.may_decide, false);
    const own = await r.call('ben', 'POST', `/api/projects/shop/runs/${run.id}/decision`, { decision: 'approve' });
    assert.equal(own.status, 403);
    assert.match(own.data.error, /must come from someone else/);
    assert.equal((await r.call('ana', 'POST', `/api/projects/shop/runs/${run.id}/decision`, { decision: 'approve' })).status, 200);
  } finally {
    await r.close();
  }
});

test('server: rules limit who sees, starts and approves runs of a line, by group', async () => {
  let pat = '';
  const r = await rig(
    (cfg) => {
      cfg.users.rae!.groups = ['payments'];
      pat = addToken(cfg, 'pat', 'default', 'approver');
      cfg.users.pat!.groups = ['payments-leads'];
      cfg.rules = [{ lines: 'payments-*', view: ['payments', 'payments-leads'], run: ['payments'], approve: ['payments-leads'] }];
    },
    { note: NOTE, 'payments-refund': NOTE.replace('name: note', 'name: payments-refund') },
  );
  r.tokens.pat = pat;
  try {
    // ben is an approver, but not in a payments group: the line and its runs do not exist for him.
    const lines = (await r.call('ben', 'GET', '/api/projects/shop/lines')).data.lines.map((l: any) => l.ref);
    assert.equal(lines.includes('payments-refund'), false);
    assert.equal(lines.includes('note'), true);
    assert.equal((await r.call('ben', 'POST', '/api/projects/shop/runs', { line: 'payments-refund', request: 'x' })).status, 403);

    const started = await r.call('rae', 'POST', '/api/projects/shop/runs', { line: 'payments-refund', request: 'Refund order 12' });
    assert.equal(started.status, 200);
    const run = await r.settle('rae', started.data.id);
    assert.equal((await r.call('ben', 'GET', `/api/projects/shop/runs/${run.id}`)).status, 403);
    assert.deepEqual((await r.call('ben', 'GET', '/api/projects/shop/runs')).data.runs, []);
    assert.equal((await r.call('ben', 'GET', '/api/projects/shop/stats')).data.stats.runs, 0);
    assert.equal((await r.call('ben', 'POST', `/api/projects/shop/runs/${run.id}/decision`, { decision: 'approve' })).status, 403);

    // pat leads payments: may see and approve, but not start.
    assert.equal((await r.call('pat', 'POST', '/api/projects/shop/runs', { line: 'payments-refund', request: 'x' })).status, 403);
    assert.equal((await r.call('pat', 'POST', `/api/projects/shop/runs/${run.id}/decision`, { decision: 'approve' })).status, 200);
    await r.settle('rae', run.id);
    assert.equal(readEvents(r.sb.project, run.id).find((e) => e.type === 'gate.approved')?.actor, 'pat');
    // An admin is not held back by group rules.
    assert.equal((await r.call('ana', 'GET', `/api/projects/shop/runs/${run.id}`)).status, 200);
  } finally {
    await r.close();
  }
});

test('server: single sign-on by proxy header, with protection against other websites', async () => {
  const r = await rig((cfg) => {
    cfg.auth.mode = 'header';
    cfg.users['dee@example.com'] = { role: 'runner' };
    cfg.default_role = 'none';
  });
  try {
    const sso = { 'x-forwarded-email': 'Dee@Example.com', 'x-forwarded-groups': 'eng, payments' };
    const me = await r.call(undefined, 'GET', '/api/me', undefined, sso);
    assert.deepEqual([me.data.user, me.data.role, me.data.groups, me.data.via], ['dee@example.com', 'runner', ['eng', 'payments'], 'header']);
    // Someone the company signed in, but this server does not list, is turned away.
    assert.equal((await r.call(undefined, 'GET', '/api/me', undefined, { 'x-forwarded-email': 'stranger@example.com' })).status, 401);

    const body = { line: 'note', request: 'x' };
    // A form on another website cannot set our header, and its Origin gives it away.
    const plain = await r.call(undefined, 'POST', '/api/projects/shop/runs', body, sso);
    assert.equal(plain.status, 403);
    const foreign = await r.call(undefined, 'POST', '/api/projects/shop/runs', body, { ...sso, 'x-asm-client': 'web', origin: 'https://evil.example' });
    assert.equal(foreign.status, 403);
    assert.match(foreign.data.error, /another website/);
    const ours = await r.call(undefined, 'POST', '/api/projects/shop/runs', body, { ...sso, 'x-asm-client': 'web', origin: r.at.url });
    assert.equal(ours.status, 200);

    // The header only counts from the proxy's address.
    r.cfg.auth.trusted_proxies = ['10.0.0.1'];
    assert.equal((await r.call(undefined, 'GET', '/api/me', undefined, sso)).status, 401);
  } finally {
    await r.close();
  }
});

test('server: with sign-in off it only serves this machine', async () => {
  const r = await rig((cfg) => (cfg.auth.mode = 'none'));
  try {
    const me = await r.call(undefined, 'GET', '/api/me');
    assert.deepEqual([me.data.user, me.data.role], ['me', 'admin']);
    // A page on another site that points a name at 127.0.0.1 sends its own Host.
    const status = await new Promise<number>((resolve, reject) => {
      http.get(`${r.at.url}/api/me`, { headers: { host: 'evil.example' } }, (res) => (res.resume(), resolve(res.statusCode ?? 0))).on('error', reject);
    });
    assert.equal(status, 403);
    await assert.rejects(() => listen(r.cfg, { port: 0, host: '0.0.0.0' }), /may only listen on this machine/);
  } finally {
    await r.close();
  }
});

test('server: settings file round trip keeps only token hashes and refuses bad settings', () => {
  const sb = sandbox();
  const cfg: ServerConfig = { ...structuredClone(DEFAULT_SERVER_CONFIG), projects: [{ name: 'shop', dir: sb.project }] };
  const token = addToken(cfg, 'ana', 'laptop', 'admin');
  const file = path.join(sb.home, 'server.yaml');
  saveServerConfig(cfg, file);
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text.includes(token), false);
  assert.equal((fs.statSync(file).mode & 0o077).toString(8), '0');
  assert.equal(loadServerConfig(file).tokens[0]!.user, 'ana');
  assert.throws(() => addToken(cfg, 'ana', 'laptop'), /already has a token named/);
  fs.writeFileSync(file, text.replace('mode: tokens', 'mode: anything'));
  assert.throws(() => loadServerConfig(file), /auth.mode must be/);
});

test('server: artifacts are served by name and nothing outside the run can be read', async () => {
  const r = await rig();
  try {
    const run = await r.settle('rae', (await r.call('rae', 'POST', '/api/projects/shop/runs', { line: 'note', request: 'Say hello' })).data.id);
    assert.deepEqual(run.artifacts.map((a: any) => a.name), ['note.md']);
    assert.match((await r.call('cy', 'GET', `/api/projects/shop/runs/${run.id}/artifacts/note.md`)).data.content, /Mock output/);
    for (const sneaky of ['..%2Frun.json', '..%2F..%2F..%2Fconfig.yaml', '.steps%2Fx', '%2Fetc%2Fpasswd']) {
      const got = await r.call('cy', 'GET', `/api/projects/shop/runs/${run.id}/artifacts/${sneaky}`);
      assert.ok(got.status === 400 || got.status === 404, `${sneaky} -> ${got.status}`);
    }
    assert.equal((await r.call('cy', 'GET', '/api/projects/other/runs')).status, 404);
    // The page itself, and nothing outside its folder.
    assert.match(await (await fetch(`${r.at.url}/`)).text(), /<title>Assembly line<\/title>/);
    assert.equal((await fetch(`${r.at.url}/..%2Fpackage.json`)).status, 404);
  } finally {
    await r.close();
  }
});

const SLOW = `
name: slow
stations:
  - id: wait
    kind: shell
    run: sleep 30 && echo finished
  - id: after
    kind: agent
    instructions: Carry on.
    outputs: [out.md]
`;

test('server: cancelling stops the command in flight; a run cut off by a restart can be resumed', async () => {
  const r = await rig(undefined, { slow: SLOW, note: NOTE });
  try {
    const started = await r.call('rae', 'POST', '/api/projects/shop/runs', { line: 'slow', request: 'go' });
    assert.deepEqual([started.data.status, started.data.busy], ['running', true]);
    // While it works, a second action on the same run is refused, and another run in the project waits its turn.
    assert.equal((await r.call('rae', 'POST', `/api/projects/shop/runs/${started.data.id}/retry`, { force: true })).status, 409);
    const second = await r.call('rae', 'POST', '/api/projects/shop/runs', { line: 'note', request: 'behind' });
    assert.deepEqual([second.data.status, second.data.queued], ['running', true]);

    const before = Date.now();
    const cancelled = await r.call('rae', 'POST', `/api/projects/shop/runs/${started.data.id}/cancel`, {});
    assert.equal(cancelled.data.status, 'cancelled');
    assert.ok(Date.now() - before < 5000, 'cancel should not wait for the command to finish');
    assert.equal(readEvents(r.sb.project, started.data.id).some((e) => e.type === 'run.cancelled' && e.actor === 'rae'), true);
    // The queued run then gets its turn.
    assert.equal((await r.settle('rae', second.data.id)).status, 'awaiting-approval');

    // A run the server was working on when it stopped: status says running, but nothing is.
    const file = path.join(r.sb.project, '.assembly-line', 'runs', second.data.id, 'run.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...state, status: 'running', phase: 'work', cursor: 0 }));
    const cut = (await r.call('rae', 'GET', `/api/projects/shop/runs/${second.data.id}`)).data;
    assert.deepEqual([cut.status, cut.busy, cut.interrupted], ['running', false, true]);
    assert.equal((await r.call('rae', 'POST', `/api/projects/shop/runs/${second.data.id}/retry`, {})).status, 400);
    assert.equal((await r.call('rae', 'POST', `/api/projects/shop/runs/${second.data.id}/retry`, { force: true })).status, 200);
    assert.equal((await r.settle('rae', second.data.id)).status, 'awaiting-approval');
  } finally {
    await r.close();
  }
});

test('server: chat apps drive it over MCP, as the person whose token they hold', async () => {
  const r = await rig();
  try {
    let id = 0;
    const mcp = async (who: string, method: string, params?: unknown, project = 'shop') =>
      (await r.call(who, 'POST', `/mcp?project=${project}`, { jsonrpc: '2.0', id: ++id, method, params })).data;
    const tool = async (who: string, name: string, args: unknown = {}, project = 'shop') => {
      const out = await mcp(who, 'tools/call', { name, arguments: args }, project);
      return { text: out.result.content[0].text as string, isError: !!out.result.isError };
    };
    assert.equal((await r.call(undefined, 'POST', '/mcp?project=shop', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
    assert.equal((await mcp('rae', 'initialize', { protocolVersion: '2025-06-18' })).result.serverInfo.name, 'assembly-line');
    assert.equal((await r.call('rae', 'POST', '/mcp?project=shop', { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    assert.equal((await mcp('rae', 'tools/list')).result.tools.some((t: any) => t.name === 'decide_gate'), true);

    // The server's agents do the stations.
    const started = await tool('rae', 'start_run', { line: 'note', request: 'Say hello', stations_by: 'server' });
    assert.equal(started.isError, false);
    const runId = /Run (\S+)/.exec(started.text)![1]!;
    await r.settle('rae', runId);
    assert.match((await tool('rae', 'get_run', { run: runId })).text, /Status: awaiting-approval/);
    assert.match((await tool('rae', 'read_artifact', { run: runId, name: 'note.md' })).text, /Mock output/);

    // The chat app cannot do more than its person may.
    const no = await tool('rae', 'decide_gate', { run: runId, decision: 'approve' });
    assert.equal(no.isError, true);
    assert.match(no.text, /Not allowed/);
    assert.equal((await tool('cy', 'start_run', { line: 'note', request: 'x' })).isError, true);
    assert.equal((await tool('ben', 'decide_gate', { run: runId, decision: 'reject', feedback: 'Shorter' })).isError, false);
    const again = await r.settle('rae', runId);
    assert.equal(again.stations[0].attempts, 2);

    // Or the chat app does the stations itself, handing outputs over as text.
    const mine = await tool('rae', 'start_run', { line: 'note', request: 'Say hello', stations_by: 'me' }, 'desk');
    assert.match(mine.text, /work packet/);
    assert.match(mine.text, /paths above are on the server/);
    const mineId = /Run (\S+)/.exec(mine.text)![1]!;
    const done = await tool('rae', 'complete_station', { run: mineId, outputs: { 'note.md': 'Hello from the chat app.' } }, 'desk');
    assert.equal(done.isError, false);
    assert.equal((await r.settle('rae', mineId, 'desk')).status, 'awaiting-approval');
    assert.equal((await tool('rae', 'read_artifact', { run: mineId, name: 'note.md' }, 'desk')).text, 'Hello from the chat app.');
    // No project named, and the server has two: say so.
    assert.equal((await r.call('rae', 'POST', '/mcp', { jsonrpc: '2.0', id: 9, method: 'tools/list' })).status, 404);
  } finally {
    await r.close();
  }
});

test('server: the command line works against it as a remote', async () => {
  const r = await rig();
  try {
    assert.match(await login(r.at.url, { token: r.tokens.rae }), /Projects: shop, desk\. Pick one/);
    await assert.rejects(() => remote(['line', 'list'], {}), /Which project\?/);
    await assert.rejects(() => login(r.at.url, { token: r.tokens.rae, project: 'nope' }), /no project "nope"/);
    const out = await login(r.at.url, { token: r.tokens.rae, project: 'desk' });
    assert.match(out, /Signed in to .* as rae \(runner\)/);
    assert.match(out, /Project: desk/);
    assert.equal((fs.statSync(path.join(r.sb.home, 'remote.yaml')).mode & 0o077).toString(8), '0');
    assert.match(await remote(['line', 'list'], {}), /^note \[local\]/m);
    assert.match(await remote(['line', 'show', 'note'], {}), /sign-off/);

    // Doing the stations from this machine: read the packet, hand the output in.
    assert.match(await remote(['run', 'note', 'Say', 'hello'], { by: 'me' }), /Status: awaiting-host/);
    assert.match(await remote(['station', 'show'], {}), /asm remote station done/);
    const file = path.join(r.sb.root, 'note.md');
    fs.writeFileSync(file, 'Hello from another machine.');
    await remote(['station', 'done'], { output: [`note.md=${file}`] });
    const seen: string[] = [];
    assert.match(await remote(['watch'], {}, (line) => seen.push(line)), /Status: awaiting-approval/);
    assert.equal(await remote(['artifact', 'note.md'], {}), 'Hello from another machine.');
    assert.match(await remote(['status'], {}), /"asm remote approve /);
    await assert.rejects(() => remote(['approve'], {}), /needs "approver"/);
    assert.match(await remote(['status', '--all'], { all: true }), /awaiting-approval\s+note @ sign-off/);
    assert.match(await remote(['log'], {}), /run\.started\s+rae/);
    assert.match(await remote(['stats'], {}), /Runs: 1/);
    assert.equal(JSON.parse(await remote(['status'], { json: true })).created_by, 'rae');
    await assert.rejects(() => login(r.at.url, { token: 'asm_nope' }), /Sign in with an API token/);
  } finally {
    await r.close();
  }
});

test('server: a trigger lets another system start one fixed line with its own secret; sent-back reasons are kept as lessons', async () => {
  const r = await rig(
    (cfg) => (cfg.triggers = [{ name: 'latency-alert', project: 'shop', line: 'note', secret_env: 'ALERT_SECRET', request: 'An alert fired. Write up what to check.' }]),
    undefined,
    { ALERT_SECRET: 's3cret' },
  );
  const fire = async (name: string, secret: string | undefined, body: string, method = 'POST') => {
    const res = await fetch(`${r.at.url}/trigger/${name}`, { method, headers: secret ? { authorization: `Bearer ${secret}` } : {}, body: method === 'POST' ? body : undefined });
    return { status: res.status, data: (await res.json()) as any };
  };
  try {
    // A wrong secret and a wrong name get the same answer.
    const wrong = await fire('latency-alert', 'nope', '{}');
    const unknown = await fire('no-such', 's3cret', '{}');
    assert.deepEqual([wrong.status, unknown.status], [401, 401]);
    assert.equal(wrong.data.error, unknown.data.error);
    assert.equal((await fire('latency-alert', undefined, '{}')).status, 401);
    assert.equal((await fire('latency-alert', 's3cret', '', 'GET')).status, 405);
    assert.deepEqual((await r.call('ana', 'GET', '/api/projects/shop/runs')).data.runs, []);

    const fired = await fire('latency-alert', 's3cret', JSON.stringify({ request: 'p95 latency of checkout is above 2 s' }));
    assert.equal(fired.status, 200);
    const run = await r.settle('ana', fired.data.id);
    assert.deepEqual([run.status, run.created_by, run.line], ['awaiting-approval', 'trigger:latency-alert', 'note']);
    assert.equal(run.request, 'An alert fired. Write up what to check.\n\np95 latency of checkout is above 2 s');
    // Plain text works too.
    const plain = await fire('latency-alert', 's3cret', 'disk is 91% full');
    assert.match((await r.settle('ana', plain.data.id)).request, /disk is 91% full$/);

    // A person sends the first one back; the reason shows up under lessons.
    await r.call('ben', 'POST', `/api/projects/shop/runs/${run.id}/decision`, { decision: 'reject', feedback: 'Name the dashboard to look at.' });
    await r.settle('ana', run.id);
    const { lessons, text } = (await r.call('cy', 'GET', '/api/projects/shop/lessons')).data;
    assert.equal(lessons.length, 1);
    assert.deepEqual([lessons[0].by, lessons[0].actor, lessons[0].station, lessons[0].sentTo, lessons[0].text], ['person', 'ben', 'sign-off', 'draft', 'Name the dashboard to look at.']);
    assert.match(text, /note: work at "draft" sent back 1 time\(s\)/);
    assert.match(text, /asm run starter\/lesson-to-check/);
  } finally {
    await r.close();
  }
});

const WAIT = `
name: wait
params:
  gate: { required: true }
stations:
  - id: wait
    run: for i in $(seq 200); do [ -f {{params.gate}}/go ] && echo waited > waited.txt && exit 0; sleep 0.05; done; exit 1
`;
const GO = `
name: go
params:
  gate: { required: true }
stations:
  - id: go
    run: touch {{params.gate}}/go
`;
// A line that sorts by rule instead of by agent: it writes the route itself.
const SORT = `
name: sort
checkout: shared
params:
  to: { required: true }
  gate: { default: "" }
stations:
  - id: pick
    run: 'printf "line: {{params.to}}\\nparams: { gate: \\"{{params.gate}}\\" }\\n" > "$ASM_ARTIFACTS/route.yaml"'
    outputs: [route.yaml]
  - id: start
    kind: handoff
    route: route.yaml
    on_fail: { goto: pick, max_attempts: 1 }
`;

/** Make the rig's project a git repository whose runs get a checkout of their own. */
function ownCheckouts(r: Rig, limit?: number): string {
  write(path.join(r.sb.project, '.assembly-line', 'config.yaml'), `routing:\n  default: { harness: mock }\ncheckout:\n  mode: per-run\n${limit ? `limits:\n  concurrent_runs: ${limit}\n` : ''}`);
  write(path.join(r.sb.project, '.gitignore'), '.assembly-line/runs/\n');
  git(r.sb.project, 'init', '-q');
  git(r.sb.project, 'add', '.');
  git(r.sb.project, 'commit', '-q', '-m', 'start');
  const gate = path.join(r.sb.root, 'gate');
  fs.mkdirSync(gate, { recursive: true });
  return gate;
}

test('server: runs with a checkout of their own are worked on at the same time, up to the limit', async () => {
  Object.assign(process.env, { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' });
  const r = await rig(undefined, { wait: WAIT, go: GO });
  try {
    // The first run can only finish once the second has run: one at a time would never get there.
    const gate = ownCheckouts(r);
    const a = await r.call('rae', 'POST', '/api/projects/shop/runs', { line: 'wait', request: 'wait for the other', params: { gate } });
    const b = await r.call('rae', 'POST', '/api/projects/shop/runs', { line: 'go', request: 'let it through', params: { gate } });
    assert.deepEqual([a.status, b.status], [200, 200]);
    const [doneA, doneB] = [await r.settle('rae', a.data.id), await r.settle('rae', b.data.id)];
    assert.deepEqual([doneA.status, doneB.status], ['done', 'done']);
    assert.equal(doneA.checkout.branch, `asm/${a.data.id}`);
    assert.equal(git(r.sb.project, 'show', `asm/${a.data.id}:waited.txt`), 'waited\n');
    assert.equal(fs.existsSync(path.join(r.sb.project, 'waited.txt')), false);

    // With room for one, the second waits its turn.
    fs.rmSync(path.join(gate, 'go'));
    ownCheckouts(r, 1);
    const c = await r.call('rae', 'POST', '/api/projects/shop/runs', { line: 'wait', request: 'first in', params: { gate } });
    const d = await r.call('rae', 'POST', '/api/projects/shop/runs', { line: 'go', request: 'second in', params: { gate } });
    await new Promise((res) => setTimeout(res, 300));
    const waiting = (await r.call('rae', 'GET', `/api/projects/shop/runs/${d.data.id}`)).data;
    assert.deepEqual([waiting.busy, waiting.queued, fs.existsSync(path.join(gate, 'go'))], [true, true, false]);
    fs.writeFileSync(path.join(gate, 'go'), '');
    assert.equal((await r.settle('rae', c.data.id)).status, 'done');
    assert.equal((await r.settle('rae', d.data.id)).status, 'done');
  } finally {
    await r.close();
  }
});

test('server: a handoff station starts a run the server then works on, if the person who asked may run that line', async () => {
  const r = await rig(
    (cfg) => {
      cfg.rules = [{ lines: 'go', run: ['leads'] }];
      cfg.triggers = [{ name: 'inbox', project: 'shop', line: 'sort', secret_env: 'INBOX_SECRET', params: { to: 'note' } }];
    },
    { wait: WAIT, go: GO, sort: SORT, note: NOTE },
    { INBOX_SECRET: 'letmein' },
  );
  try {
    const gate = ownCheckouts(r);
    fs.writeFileSync(path.join(gate, 'go'), '');
    const started = await r.call('rae', 'POST', '/api/projects/shop/runs', { line: 'sort', request: 'Sort me', params: { to: 'wait', gate } });
    const parent = await r.settle('rae', started.data.id);
    assert.equal(parent.status, 'done');
    assert.equal(parent.checkout, undefined);
    assert.deepEqual(parent.children.map((c: any) => [c.line, c.station]), [['wait', 'start']]);
    const child = await r.settle('rae', parent.children[0].run);
    assert.deepEqual([child.status, child.created_by, child.request, child.parent.run], ['done', 'rae', 'Sort me', parent.id]);
    assert.equal(git(r.sb.project, 'show', `asm/${child.id}:waited.txt`), 'waited\n');

    // The rules that stop rae from starting "go" herself also stop a run she started from doing it for her.
    const refused = await r.call('rae', 'POST', '/api/projects/shop/runs', { line: 'sort', request: 'Sort me', params: { to: 'go', gate } });
    const failed = await r.settle('rae', refused.data.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.children, undefined);
    assert.match(readEvents(r.sb.project, failed.id).find((e) => e.type === 'station.rejected')!.data!.text as string, /could not be started on "go": Not allowed/);
    const all = (await r.call('ana', 'GET', '/api/projects/shop/runs')).data.runs;
    assert.equal(all.filter((x: any) => x.line === 'go').length, 0);

    // An admin who picks the failed run back up vouches for it: the action is theirs.
    assert.equal((await r.call('ana', 'POST', `/api/projects/shop/runs/${failed.id}/retry`, {})).status, 200);
    const vouched = await r.settle('ana', failed.id);
    assert.equal(vouched.status, 'done');
    assert.equal((await r.settle('ana', vouched.children[0].run)).line, 'go');

    // A trigger an admin set up may hand its requests on.
    const res = await fetch(`${r.at.url}/trigger/inbox`, { method: 'POST', headers: { authorization: 'Bearer letmein' }, body: 'An alert fired' });
    const fired = await r.settle('ana', ((await res.json()) as any).id);
    assert.deepEqual([fired.status, fired.created_by, fired.children.length], ['done', 'trigger:inbox', 1]);
  } finally {
    await r.close();
  }
});
