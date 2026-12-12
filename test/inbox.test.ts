import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { makeNotifier } from '../src/connect.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import type { InvokeRequest, InvokeResult } from '../src/harness.js';
import { login, remote } from '../src/remote.js';
import { DEFAULT_SERVER_CONFIG, type ServerConfig, addToken } from '../src/server/auth.js';
import { type Listening, listen } from '../src/server/index.js';
import { loadRun, readEvents } from '../src/store.js';
import type { Config, RunState } from '../src/types.js';
import { git, localLine, sandbox, write, type Sandbox } from './helpers.js';

Object.assign(process.env, { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' });

const NOTE = `
name: note
stations:
  - id: draft
    run: echo drafted > "$ASM_ARTIFACTS/note.md"
    outputs: [note.md]
  - id: sign-off
    kind: human
    inputs: [note.md]
    on_fail: { goto: draft }
`;
// Waits until the file "go" appears in the gate folder.
const WAIT = `
name: wait
params:
  gate: { required: true }
stations:
  - id: wait
    run: for i in $(seq 400); do [ -f {{params.gate}}/go ] && exit 0; sleep 0.025; done; exit 1
`;
// Leaves its tag in a file, so the order runs were worked on in can be read back.
const MARK = `
name: mark
params:
  gate: { required: true }
  tag: { required: true }
stations:
  - id: mark
    run: echo {{params.tag}} >> {{params.gate}}/order.txt
`;
// Sorts by rule instead of by agent: it writes the route its parameters give it.
const SORT = `
name: sort
checkout: none
params:
  route: { default: "line: note" }
stations:
  - id: pick
    run: 'printf "%s\\n" "{{params.route}}" > "$ASM_ARTIFACTS/route.yaml"'
    outputs: [route.yaml]
  - id: start
    kind: handoff
    route: route.yaml
    on_fail: { goto: pick, max_attempts: 1 }
`;
// Sorts with an agent, which may ask the person who sent the request.
const ASK = `
name: ask
checkout: none
stations:
  - id: sort
    role: planner
    workspace: read
    instructions: Pick the line for this request. {{request}}
    outputs: [route.md]
    gate: when-asked
  - id: start
    kind: handoff
    route: route.md
    on_fail: { goto: sort, max_attempts: 3 }
`;

interface Rig {
  sb: Sandbox;
  cfg: ServerConfig;
  tokens: Record<string, string>;
  gate: string;
  at: Listening;
  call: (who: string | undefined, method: string, route: string, body?: unknown) => Promise<{ status: number; data: any }>;
  post: (route: string, raw: string, headers: Record<string, string>) => Promise<{ status: number; data: any }>;
  settle: (who: string, run: string) => Promise<any>;
  order: () => string[];
  close: () => Promise<void>;
}

const PEOPLE = [['ana', 'admin'], ['ben', 'approver'], ['rae', 'runner'], ['quin', 'requester'], ['rhea', 'requester'], ['cy', 'viewer']] as const;

/** A server over a throwaway git project whose runs get their own checkout. `replies` scripts its one agent. */
async function rig(limits: string, change: (cfg: ServerConfig) => void = () => undefined, replies: string[] = []): Promise<Rig> {
  const sb = sandbox();
  write(
    path.join(sb.project, '.assembly-line', 'config.yaml'),
    `routing:\n  default: { harness: scripted }\nharnesses:\n  prefer: [scripted]\n  definitions:\n    scripted: { label: scripted, bin: [node], stdin: true, args: {} }\ncheckout:\n  mode: per-run\nlimits:\n${limits}`,
  );
  write(path.join(sb.project, '.gitignore'), '.assembly-line/runs/\n');
  for (const [name, yaml] of Object.entries({ note: NOTE, wait: WAIT, mark: MARK, sort: SORT, ask: ASK })) localLine(sb, name, yaml);
  git(sb.project, 'init', '-q');
  git(sb.project, 'add', '.');
  git(sb.project, 'commit', '-q', '-m', 'start');
  const gate = path.join(sb.root, 'gate');
  fs.mkdirSync(gate);
  const cfg: ServerConfig = { ...structuredClone(DEFAULT_SERVER_CONFIG), projects: [{ name: 'shop', dir: sb.project }] };
  const tokens: Record<string, string> = {};
  for (const [user, role] of PEOPLE) tokens[user] = addToken(cfg, user, 'default', role);
  change(cfg);
  let n = 0;
  const invoke = async (req: InvokeRequest): Promise<InvokeResult> => {
    const reply = replies[Math.min(n++, replies.length - 1)] ?? 'nothing scripted';
    if (req.prompt.includes('Write these files')) {
      const section = req.prompt.split('## Outputs')[1]!.split('## Rules')[0]!;
      for (const m of section.matchAll(/^- `[^`]+`: (.+)$/gm)) write(m[1]!.trim(), reply);
    }
    return { ok: true, stdout: reply, stderr: '', exitCode: 0, durationMs: 1, argv: [] };
  };
  const at = await listen(cfg, { port: 0, host: '127.0.0.1' }, { invoke, env: { ...process.env, SLACK_SIGNING: 'slack-secret', GH_HOOK: 'hook-secret' } });
  const answer = async (res: Response) => {
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : undefined };
  };
  const call: Rig['call'] = async (who, method, route, body) =>
    answer(await fetch(`${at.url}${route}`, {
      method,
      headers: { ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }));
  const settle = async (who: string, run: string) => {
    for (let i = 0; i < 400; i++) {
      const { data } = await call(who, 'GET', `/api/projects/shop/runs/${run}`);
      if (!data.busy) return data;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('the run never settled');
  };
  return {
    sb, cfg, tokens, gate, at, call, settle,
    post: async (route, raw, headers) => answer(await fetch(`${at.url}${route}`, { method: 'POST', headers, body: raw })),
    order: () => (fs.existsSync(path.join(gate, 'order.txt')) ? fs.readFileSync(path.join(gate, 'order.txt'), 'utf8').trim().split('\n') : []),
    close: async () => void (await at.app.idle(), at.server.close()),
  };
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- the queue

test('queue: whoever waits is taken by priority, then by arrival; an approver can move a run up', async () => {
  const r = await rig('  concurrent_runs: 1\n');
  const start = (who: string, line: string, tag: string, priority?: string) =>
    r.call(who, 'POST', '/api/projects/shop/runs', { line, request: tag, params: { gate: r.gate, ...(line === 'mark' ? { tag } : {}) }, priority });
  try {
    const first = await start('rae', 'wait', 'holds the only place');
    const normal = await start('rae', 'mark', 'normal');
    assert.equal((await start('rae', 'mark', 'pushy', 'high')).status, 403, 'a runner cannot call their own work urgent');
    assert.equal((await start('rae', 'mark', 'x', 'soon')).status, 400);
    const high = await start('ben', 'mark', 'high', 'high');
    const low = await start('rae', 'mark', 'low', 'low');
    const late = await start('rae', 'mark', 'late');
    await pause(200);
    const view = async (id: string) => (await r.call('cy', 'GET', `/api/projects/shop/runs/${id}`)).data;
    assert.deepEqual([(await view(high.data.id)).queue, (await view(normal.data.id)).queue, (await view(low.data.id)).queue], [
      { position: 1, waiting: 4 }, { position: 2, waiting: 4 }, { position: 4, waiting: 4 },
    ]);
    assert.equal((await view(high.data.id)).priority, 'high');
    // A runner cannot reorder the queue; an approver can.
    assert.equal((await r.call('rae', 'POST', `/api/projects/shop/runs/${low.data.id}/priority`, { priority: 'high' })).status, 403);
    assert.equal((await r.call('ben', 'POST', `/api/projects/shop/runs/${low.data.id}/priority`, { priority: 'high' })).status, 200);
    assert.deepEqual((await view(low.data.id)).queue, { position: 2, waiting: 4 });
    // A run that is withdrawn while it waits stops at once, without waiting for a place.
    const gone = await r.call('rae', 'POST', `/api/projects/shop/runs/${late.data.id}/cancel`, {});
    assert.deepEqual([gone.data.status, gone.data.busy], ['cancelled', false]);
    assert.deepEqual(r.order(), [], 'nothing overtook the run that holds the place');

    fs.writeFileSync(path.join(r.gate, 'go'), '');
    for (const x of [first, normal, high, low]) assert.equal((await r.settle('rae', x.data.id)).status, 'done');
    assert.deepEqual(r.order(), ['high', 'low', 'normal']);
    assert.equal(loadRun(r.sb.project, low.data.id).priority, 'high');
    assert.ok(readEvents(r.sb.project, low.data.id).some((e) => e.type === 'run.priority' && e.actor === 'ben'));
  } finally {
    await r.close();
  }
});

test('queue: limits per person and per line keep one of them from taking every place', async () => {
  const r = await rig('  concurrent_runs: 3\n  per_person: 1\n  per_line: { wait: 1 }\n');
  const start = (who: string, line: string, tag: string) => r.call(who, 'POST', '/api/projects/shop/runs', { line, request: tag, params: { gate: r.gate, ...(line === 'mark' ? { tag } : {}) } });
  try {
    const held = await start('rae', 'wait', 'rae holds a place');
    const raes = await start('rae', 'mark', 'rae-second');
    const bens = await start('ben', 'mark', 'ben-first');
    const anas = await start('ana', 'wait', 'a second wait');
    assert.equal((await r.settle('ben', bens.data.id)).status, 'done', 'someone else goes straight through');
    await pause(150);
    assert.deepEqual(r.order(), ['ben-first']);
    const waiting = async (id: string) => (await r.call('cy', 'GET', `/api/projects/shop/runs/${id}`)).data.queued;
    assert.deepEqual([await waiting(raes.data.id), await waiting(anas.data.id)], [true, true], 'rae already has one going, and "wait" is at its limit');
    fs.writeFileSync(path.join(r.gate, 'go'), '');
    for (const x of [held, raes, anas]) assert.equal((await r.settle('rae', x.data.id)).status, 'done');
    assert.deepEqual(r.order(), ['ben-first', 'rae-second']);
  } finally {
    await r.close();
  }
});

// ---------------------------------------------------------------- the shared inbox

test('inbox: anyone with the requester role sends a request without picking a line, and follows what became of it', async () => {
  const r = await rig('  concurrent_runs: 3\n', (cfg) => {
    cfg.inbox = { line: 'sort' };
    // Only leads may start or even see runs of "note" themselves.
    cfg.rules = [{ lines: 'note', run: ['leads'], view: ['leads'] }];
    cfg.users.ben!.groups = ['leads'];
  });
  try {
    assert.deepEqual([(await r.call('quin', 'GET', '/api/me')).data.may_request, (await r.call('cy', 'GET', '/api/me')).data.may_request], [true, false]);
    assert.equal((await r.call('quin', 'GET', '/api/me')).data.may_start, false, 'a requester is not offered the list of lines to start');
    const refused = await r.call('cy', 'POST', '/api/projects/shop/requests', { request: 'x' });
    assert.deepEqual([refused.status, /needs "requester"/.test(refused.data.error)], [403, true]);
    assert.equal((await r.call('quin', 'POST', '/api/projects/shop/requests', { request: '  ' })).status, 400);
    assert.equal((await r.call('quin', 'POST', '/api/projects/shop/runs', { line: 'note', request: 'x' })).status, 403, 'a requester cannot start a line directly');

    const sent = await r.call('quin', 'POST', '/api/projects/shop/requests', { request: 'The export gives an empty file' });
    assert.equal(sent.status, 200);
    const sorted = await r.settle('quin', sent.data.id);
    assert.deepEqual([sorted.status, sorted.line, sorted.created_by, sorted.origin, sorted.checkout], ['done', 'sort', 'quin', 'inbox', undefined]);
    const work = await r.settle('quin', sorted.children[0].run);
    assert.deepEqual([work.line, work.status, work.created_by, work.request, work.mine], ['note', 'awaiting-approval', 'quin', 'The export gives an empty file', true]);
    assert.deepEqual([work.gate.may_decide, work.may_run], [false, false], 'the requester watches; signing off is for an approver');
    assert.equal((await r.call('quin', 'POST', `/api/projects/shop/runs/${work.id}/decision`, { decision: 'approve' })).status, 403);

    // The requester sees their own runs even on a line they could not otherwise see; other people do not.
    const mine = (await r.call('quin', 'GET', '/api/projects/shop/runs?mine=1')).data.runs.map((x: any) => x.line).sort();
    assert.deepEqual(mine, ['note', 'sort']);
    assert.deepEqual((await r.call('rhea', 'GET', '/api/projects/shop/runs')).data.runs.map((x: any) => x.line), ['sort']);
    assert.equal((await r.call('rhea', 'GET', `/api/projects/shop/runs/${work.id}`)).status, 403);

    // The command line and a chat app use the same inbox.
    await login(r.at.url, { token: r.tokens.rhea, project: 'shop' });
    assert.match(await remote(['request', 'Please', 'add', 'a', 'dark', 'mode'], {}), /Line: sort /);
    await r.at.app.idle();
    assert.match(await remote(['status'], { mine: true }), / note @ sign-off/);
    const mineNow = (await r.call('rhea', 'GET', '/api/projects/shop/runs?mine=1')).data.runs;
    assert.equal((await r.call('rhea', 'POST', `/api/projects/shop/runs/${mineNow.find((x: any) => x.line === 'note').id}/cancel`, {})).data.status, 'cancelled');
    const viaMcp = await r.call('rhea', 'POST', '/mcp?project=shop', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_request', arguments: { request: 'Please add a dark mode' } } });
    assert.match(viaMcp.data.result.content[0].text, /Line: sort .*being sorted/s);
    await r.at.app.idle();
    const rheas = (await r.call('rhea', 'GET', '/api/projects/shop/runs?mine=1')).data.runs;
    assert.deepEqual(rheas.filter((x: any) => x.status !== 'cancelled').map((x: any) => [x.line, x.created_by, x.status]).sort(), [['note', 'rhea', 'awaiting-approval'], ['sort', 'rhea', 'done'], ['sort', 'rhea', 'done']]);

    // An approver signs the work off; a requester may withdraw their own request.
    assert.equal((await r.call('ben', 'POST', `/api/projects/shop/runs/${work.id}/decision`, { decision: 'approve' })).status, 200);
    assert.equal((await r.settle('quin', work.id)).status, 'done');
    const theirs = rheas.find((x: any) => x.line === 'note' && x.status !== 'cancelled');
    assert.equal((await r.call('quin', 'POST', `/api/projects/shop/runs/${theirs.id}/cancel`, {})).status, 403);
    assert.equal((await r.call('rhea', 'POST', `/api/projects/shop/runs/${theirs.id}/cancel`, {})).data.status, 'cancelled');
  } finally {
    await r.close();
  }
});

test('inbox: a question goes to whoever sent the request; a repeat is attached to the run already open; one request can become two runs', async () => {
  const replies = [
    'Could be either.\n\nASK: Is the export wrong, or just slow?\n',
    'It is wrong, so it is a note for the team.\n\n```route\nline: note\nrequest: The export gives wrong numbers.\n```\n',
  ];
  const r = await rig('  concurrent_runs: 3\n', (cfg) => void (cfg.inbox = { line: 'ask' }), replies);
  try {
    const sent = await r.call('quin', 'POST', '/api/projects/shop/requests', { request: 'Make the export better' });
    const asked = await r.settle('quin', sent.data.id);
    assert.deepEqual([asked.status, asked.asked], ['awaiting-approval', ['Is the export wrong, or just slow?']]);
    assert.equal(asked.gate.may_decide, true, 'the question is for the person who sent the request');
    assert.equal((await r.call('rhea', 'GET', `/api/projects/shop/runs/${asked.id}`)).data.gate.may_decide, false);
    assert.equal((await r.call('rhea', 'POST', `/api/projects/shop/runs/${asked.id}/decision`, { decision: 'reject', feedback: 'Slow.' })).status, 403);
    assert.equal((await r.call('quin', 'POST', `/api/projects/shop/runs/${asked.id}/decision`, { decision: 'reject', feedback: 'It gives wrong numbers.' })).status, 200);
    const sorted = await r.settle('quin', asked.id);
    assert.equal(sorted.status, 'done');
    const work = await r.settle('quin', sorted.children[0].run);
    assert.deepEqual([work.line, work.status, work.request], ['note', 'awaiting-approval', 'The export gives wrong numbers.']);

    // Someone else reports the same thing: no second run, and they are named on the first.
    r.cfg.inbox = { line: 'sort', params: { route: `same_as: ${sorted.id}` } };
    const again = await r.call('rhea', 'POST', '/api/projects/shop/requests', { request: 'Export numbers are off' });
    const dup = await r.settle('rhea', again.data.id);
    assert.deepEqual([dup.status, dup.children, dup.same_as], ['done', undefined, { run: work.id, line: 'note' }], 'named by its sorting run, attached to the run that does the work');
    assert.match(dup.next, new RegExp(`Run ${work.id} \\(note\\) already covers this request`));
    assert.deepEqual((await r.call('ben', 'GET', `/api/projects/shop/runs/${work.id}`)).data.also_requested_by, ['rhea']);
    assert.match((await r.call('ben', 'GET', `/api/projects/shop/runs/${work.id}`)).data.text, /Also asked for by: rhea/);
    assert.equal((await r.call('ana', 'GET', '/api/projects/shop/runs')).data.runs.filter((x: any) => x.line === 'note').length, 1);

    // A request that is two pieces of work.
    r.cfg.inbox = { line: 'sort', params: { route: 'runs: [{ line: note, request: First part }, { line: note, request: Second part }]' } };
    const both = await r.settle('quin', (await r.call('quin', 'POST', '/api/projects/shop/requests', { request: 'Two things' })).data.id);
    assert.deepEqual(both.children.map((c: any) => c.line), ['note', 'note']);
    await r.at.app.idle();
    const parts = (await r.call('quin', 'GET', '/api/projects/shop/runs?mine=1')).data.runs.filter((x: any) => x.parent?.run === both.id);
    assert.deepEqual(parts.map((x: any) => x.request).sort(), ['First part', 'Second part']);
  } finally {
    await r.close();
  }
});

// ---------------------------------------------------------------- Slack and GitHub

const slackSigned = (raw: string, secret = 'slack-secret') => {
  const ts = String(Math.floor(Date.now() / 1000));
  return {
    'content-type': 'application/x-www-form-urlencoded',
    'x-slack-request-timestamp': ts,
    'x-slack-signature': `v0=${crypto.createHmac('sha256', secret).update(`v0:${ts}:${raw}`).digest('hex')}`,
  };
};

test('inbox: a Slack command puts a request in the inbox in the sender\'s name', async () => {
  const r = await rig('  concurrent_runs: 3\n', (cfg) => {
    cfg.inbox = { line: 'sort' };
    cfg.slack = { signing_secret_env: 'SLACK_SIGNING', users: { U1: 'quin' } };
  });
  const command = (text: string, user = 'U1') => new URLSearchParams({ command: '/asm', text, user_id: user, user_name: 'someone' }).toString();
  try {
    const raw = command('The export gives an empty file');
    assert.equal((await r.post('/connect/slack/command', raw, slackSigned(raw, 'wrong'))).status, 401);
    const ok = await r.post('/connect/slack/command', raw, slackSigned(raw));
    assert.deepEqual([ok.status, ok.data.response_type], [200, 'ephemeral']);
    assert.match(ok.data.text, /Got it\. It is being sorted now/);
    await r.at.app.idle();
    let runs = (await r.call('ana', 'GET', '/api/projects/shop/runs')).data.runs;
    assert.deepEqual(runs.map((x: any) => [x.line, x.created_by]).sort(), [['note', 'quin'], ['sort', 'quin']]);

    const help = command('');
    assert.match((await r.post('/connect/slack/command', help, slackSigned(help))).data.text, /Say what you need, for example/);
    // Someone the server does not know is turned away, unless the workspace as a whole may send requests.
    const stranger = command('Add a dark mode', 'U9');
    assert.match((await r.post('/connect/slack/command', stranger, slackSigned(stranger))).data.text, /not linked to anyone/);
    r.cfg.slack!.requests_from = 'anyone';
    assert.match((await r.post('/connect/slack/command', stranger, slackSigned(stranger))).data.text, /Got it/);
    await r.at.app.idle();
    runs = (await r.call('ana', 'GET', '/api/projects/shop/runs')).data.runs;
    assert.equal(runs.filter((x: any) => x.created_by === 'slack:U9').length, 2);
    // Naming the project in front works where there are several; an unknown word is just part of the request.
    const named = command('shop: Fix the footer');
    await r.post('/connect/slack/command', named, slackSigned(named));
    await r.at.app.idle();
    runs = (await r.call('ana', 'GET', '/api/projects/shop/runs')).data.runs;
    assert.ok(runs.some((x: any) => x.request === 'Fix the footer'));
  } finally {
    await r.close();
  }
});

test('inbox: a new GitHub issue becomes a request, once, with the issue attached', async () => {
  const r = await rig('  concurrent_runs: 3\n', (cfg) => {
    cfg.inbox = { line: 'sort' };
    cfg.github = { webhook_secret_env: 'GH_HOOK', label: 'factory' };
  });
  const deliver = (event: string, body: unknown, secret = 'hook-secret') => {
    const raw = JSON.stringify(body);
    return r.post('/connect/github/webhook', raw, { 'content-type': 'application/json', 'x-github-event': event, 'x-hub-signature-256': `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}` });
  };
  const issue = { number: 7, title: 'Export gives an empty file', body: 'Steps: open reports, press Export.', html_url: 'https://github.com/acme/shop/issues/7', user: { login: 'octo' }, labels: [] as { name: string }[] };
  const repository = { full_name: 'acme/shop' };
  try {
    assert.equal((await deliver('ping', { zen: 'x' })).data.ok, true);
    assert.equal((await deliver('issues', { action: 'opened', issue, repository }, 'wrong')).status, 401);
    assert.match((await deliver('issues', { action: 'opened', issue, repository })).data.ignored, /only issues given the label "factory"/);
    assert.match((await deliver('push', {})).data.ignored, /not used/);
    const taken = await deliver('issues', { action: 'labeled', label: { name: 'factory' }, issue: { ...issue, labels: [{ name: 'factory' }] }, repository });
    assert.equal(taken.status, 200);
    const sorted = await r.settle('ana', taken.data.id);
    assert.deepEqual([sorted.created_by, sorted.origin, sorted.ticket.ref, sorted.ticket.kind], ['github:octo', 'inbox', 'acme/shop#7', 'github']);
    const work = await r.settle('ana', sorted.children[0].run);
    assert.match(work.request, /Export gives an empty file/);
    assert.match(work.request, /Steps: open reports, press Export\./);
    assert.equal(work.ticket.ref, 'acme/shop#7', 'the run that does the work reports back on the issue');
    // GitHub delivers again when it hears nothing in time.
    const again = await deliver('issues', { action: 'labeled', label: { name: 'factory' }, issue, repository });
    assert.deepEqual([again.data.id, again.data.already], [taken.data.id, true]);
    assert.equal((await r.call('ana', 'GET', '/api/projects/shop/runs')).data.runs.length, 2);
  } finally {
    await r.close();
  }
});

test('inbox: the chat message for a question names the person it is for and offers to answer', async () => {
  const sb = sandbox();
  const posted: any[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    posted.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  try {
    const cfg: Config = { ...structuredClone(DEFAULT_CONFIG), connectors: { slack: { token_env: 'BOT', channel: 'C1' } } } as Config;
    const notify = makeNotifier(cfg, { project: 'shop', env: { BOT: 'xoxb-test' }, mention: (p) => (p === 'quin' ? '<@U1>' : undefined) })!;
    const st = { id: 'sort', kind: 'agent', gate: 'when-asked' } as RunState['line']['stations'][number];
    const run = {
      id: 'r1', projectDir: sb.project, request: 'Make the export better', createdBy: 'quin', status: 'awaiting-approval',
      line: { name: 'intake', ref: 'starter/intake', stations: [st] }, stations: { sort: { status: 'done', attempts: 1, failures: 0, asked: ['Is it wrong, or slow?'] } },
    } as unknown as RunState;
    fs.mkdirSync(path.join(sb.project, '.assembly-line', 'runs', 'r1'), { recursive: true });
    await notify('gate', run, st);
    const msg = posted[0];
    assert.match(msg.text, /needs an answer from quin.*Question: Is it wrong, or slow\?/s);
    assert.match(msg.blocks[0].text.text, /• Is it wrong, or slow\?.*For: <@U1>/s);
    assert.deepEqual(msg.blocks[1].elements.map((e: any) => [e.text.text, e.action_id]), [['Answer…', 'asm_reject'], ['Carry on without an answer', 'asm_approve']]);
  } finally {
    globalThis.fetch = real;
  }
});
