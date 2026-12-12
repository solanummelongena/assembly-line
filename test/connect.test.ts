import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { depsFor, openProject } from '../src/app.js';
import { fetchTicket, parseTicketRef, ticketRequest, verifySlack } from '../src/connect.js';
import { advance, decide, startRun } from '../src/engine.js';
import { resolveLine } from '../src/line.js';
import { DEFAULT_SERVER_CONFIG, type ServerConfig, addToken } from '../src/server/auth.js';
import { listen } from '../src/server/index.js';
import { loadRun, readEvents } from '../src/store.js';
import { localLine, sandbox, write, type Sandbox } from './helpers.js';

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

/** A stand-in for GitHub, Jira, Linear and Slack on one local port. It records what it is sent. */
async function outside(answer: (req: Seen) => { status?: number; body?: unknown } | undefined = () => undefined) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      let body: unknown = raw;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        // not JSON
      }
      const entry: Seen = { method: req.method!, url: req.url!, headers: req.headers, body };
      seen.push(entry);
      const out = answer(entry) ?? { body: { ok: true } };
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.body ?? {}));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const LINE = `
name: fix
stations:
  - id: draft
    kind: agent
    instructions: Do it. {{ request }}
    outputs: [out.md]
    gate: approval
`;

function project(sb: Sandbox, connectors: string): void {
  write(path.join(sb.project, '.assembly-line', 'config.yaml'), `routing:\n  default: { harness: mock }\n${connectors}`);
  localLine(sb, 'fix', LINE);
}

test('tickets: references are read strictly', () => {
  assert.deepEqual(parseTicketRef('github:acme/shop#12'), { kind: 'github', ref: 'acme/shop#12' });
  assert.deepEqual(parseTicketRef('https://github.com/acme/shop/issues/12'), { kind: 'github', ref: 'acme/shop#12' });
  assert.deepEqual(parseTicketRef('jira:PAY-7'), { kind: 'jira', ref: 'PAY-7' });
  assert.deepEqual(parseTicketRef('linear:ENG-101'), { kind: 'linear', ref: 'ENG-101' });
  assert.throws(() => parseTicketRef('PAY-7'), /Use github:owner\/repo#12/);
  assert.throws(() => parseTicketRef('github:acme#12'), /looks like github:owner\/repo#12/);
  assert.throws(() => parseTicketRef('jira:../../x'), /looks like jira:KEY-12/);
});

test('tickets: a run takes its request from a GitHub issue and reports back on it', async () => {
  const gh = await outside((req) => (req.method === 'GET' ? { body: { title: 'Refunds fail over 100 EUR', body: 'Steps: pay 120, refund.', html_url: 'https://github.example/acme/shop/issues/12' } } : { status: 201, body: {} }));
  const sb = sandbox();
  project(sb, `connectors:\n  github: { token_env: MY_GH, api_url: "${gh.url}" }\n`);
  try {
    const p = openProject(sb.project);
    const env = { MY_GH: 'gh-secret' };
    const got = await fetchTicket(p.loaded.config, 'github:acme/shop#12', { env });
    assert.deepEqual(got.ticket, { kind: 'github', ref: 'acme/shop#12', title: 'Refunds fail over 100 EUR', url: 'https://github.example/acme/shop/issues/12' });
    assert.equal(gh.seen[0]!.url, '/repos/acme/shop/issues/12');
    assert.equal(gh.seen[0]!.headers.authorization, 'Bearer gh-secret');
    const request = ticketRequest(got.ticket, got.body, 'Keep the fix small.');
    assert.match(request, /^Refunds fail over 100 EUR\n\nSteps: pay 120, refund\.\n\nAdditional instructions:\nKeep the fix small\.\n\n\(From github ticket acme\/shop#12/);

    const run = startRun({ line: resolveLine('fix', p.ctx), request, projectDir: sb.project, actor: 'tester', ticket: got.ticket });
    const deps = depsFor(p, run, undefined, undefined, { actor: 'tester', connect: { env } });
    await advance(run, deps);
    assert.equal(run.status, 'awaiting-approval');
    const atGate = gh.seen.filter((s) => s.method === 'POST');
    assert.equal(atGate.length, 1);
    assert.equal(atGate[0]!.url, '/repos/acme/shop/issues/12/comments');
    assert.match(atGate[0]!.body.body, /"fix" is waiting for sign-off at "draft"/);
    assert.match(atGate[0]!.body.body, /asm approve/);

    await decide(run, deps, 'approve');
    assert.equal(run.status, 'done');
    const all = gh.seen.filter((s) => s.method === 'POST');
    assert.equal(all.length, 2);
    assert.match(all[1]!.body.body, /"fix" finished/);
    assert.deepEqual(readEvents(sb.project, run.id).filter((e) => e.type === 'notify.sent').map((e) => e.data), [{ event: 'gate', to: ['github'] }, { event: 'finish', to: ['github'] }]);
    assert.equal(loadRun(sb.project, run.id).ticket?.ref, 'acme/shop#12');

    // The token is named in the config, never written there; a missing one is said plainly.
    await assert.rejects(() => fetchTicket(p.loaded.config, 'github:acme/shop#12', { env: {} }), /environment variable MY_GH is not set/);
  } finally {
    await gh.close();
  }
});

test('tickets: Jira and Linear are read and commented on in their own ways', async () => {
  const out = await outside((req) => {
    if (req.url.startsWith('/rest/api/2/issue/PAY-7') && req.method === 'GET') return { body: { fields: { summary: 'Add Apple Pay', description: 'For the EU shop.' } } };
    if (req.url === '/graphql' && /query/.test(req.body.query)) return { body: { data: { issue: { id: 'uuid-1', title: 'Speed up search', description: 'p95 is 2 s.', url: 'https://linear.example/ENG-101' } } } };
    if (req.url === '/graphql') return { body: { data: { commentCreate: { success: true } } } };
    return { status: 201, body: {} };
  });
  const sb = sandbox();
  project(sb, `connectors:\n  jira: { base_url: "${out.url}", email_env: J_MAIL, token_env: J_TOK }\n  linear: { key_env: L_KEY, api_url: "${out.url}/graphql" }\n`);
  try {
    const p = openProject(sb.project);
    const env = { J_MAIL: 'bot@example.com', J_TOK: 'jt', L_KEY: 'lin_key' };
    const deps = (run: ReturnType<typeof startRun>) => depsFor(p, run, undefined, undefined, { actor: 'tester', connect: { env } });

    const jira = await fetchTicket(p.loaded.config, 'jira:PAY-7', { env });
    assert.deepEqual([jira.ticket.title, jira.body, jira.ticket.url], ['Add Apple Pay', 'For the EU shop.', `${out.url}/browse/PAY-7`]);
    assert.equal(out.seen[0]!.headers.authorization, `Basic ${Buffer.from('bot@example.com:jt').toString('base64')}`);
    const a = startRun({ line: resolveLine('fix', p.ctx), request: ticketRequest(jira.ticket, jira.body), projectDir: sb.project, actor: 'tester', ticket: jira.ticket });
    await advance(a, deps(a));
    const comment = out.seen.find((s) => s.url === '/rest/api/2/issue/PAY-7/comment');
    assert.match(comment!.body.body, /waiting for sign-off/);

    const lin = await fetchTicket(p.loaded.config, 'linear:ENG-101', { env });
    assert.deepEqual([lin.ticket.title, lin.ticket.id], ['Speed up search', 'uuid-1']);
    const b = startRun({ line: resolveLine('fix', p.ctx), request: ticketRequest(lin.ticket, lin.body), projectDir: sb.project, actor: 'tester', ticket: lin.ticket });
    await advance(b, deps(b));
    const mutation = out.seen.filter((s) => s.url === '/graphql').pop()!;
    assert.equal(mutation.headers.authorization, 'lin_key');
    assert.match(mutation.body.query, /commentCreate/);
    assert.equal(mutation.body.variables.id, 'uuid-1');
  } finally {
    await out.close();
  }
});

test('chat: a webhook hears about gates and endings, and a broken one never stops a run', async () => {
  let broken = false;
  const hook = await outside(() => (broken ? { status: 500, body: { error: 'down' } } : undefined));
  const sb = sandbox();
  project(sb, 'connectors:\n  slack: { webhook_env: HOOK }\n');
  try {
    const p = openProject(sb.project);
    const env = { HOOK: `${hook.url}/services/T/B/x` };
    const run = startRun({ line: resolveLine('fix', p.ctx), request: 'Fix the refund bug\nmore detail', projectDir: sb.project, actor: 'ana' });
    const deps = depsFor(p, run, undefined, undefined, { actor: 'ana', connect: { env, runUrl: (r) => `https://asm.example/#/shop/runs/${r.id}` } });
    await advance(run, deps);
    assert.equal(hook.seen.length, 1);
    assert.equal(hook.seen[0]!.url, '/services/T/B/x');
    assert.deepEqual(Object.keys(hook.seen[0]!.body), ['text']);
    assert.match(hook.seen[0]!.body.text, /"fix" is waiting for sign-off at "draft"\nRequest: Fix the refund bug\nRun .* · started by ana\nOpen: https:\/\/asm\.example\/#\/shop\/runs\//);

    broken = true;
    await decide(run, deps, 'approve');
    assert.equal(run.status, 'done');
    const failed = readEvents(sb.project, run.id).find((e) => e.type === 'notify.failed');
    assert.match(String(failed?.data?.error), /answered 500/);
  } finally {
    await hook.close();
  }
});

test('chat: Slack requests are only believed when signed with the app secret, and recently', () => {
  const secret = 'shh';
  const ts = String(Math.floor(Date.now() / 1000));
  const body = 'payload=%7B%7D';
  const sig = `v0=${crypto.createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`;
  assert.equal(verifySlack(secret, ts, body, sig), true);
  assert.equal(verifySlack(secret, ts, body + 'x', sig), false);
  assert.equal(verifySlack('other', ts, body, sig), false);
  assert.equal(verifySlack(secret, ts, body, undefined), false);
  const old = String(Math.floor(Date.now() / 1000) - 3600);
  assert.equal(verifySlack(secret, old, body, `v0=${crypto.createHmac('sha256', secret).update(`v0:${old}:${body}`).digest('hex')}`), false);
});

test('chat: Approve and Send back buttons in Slack decide the gate as the linked person', async () => {
  const slack = await outside();
  const sb = sandbox();
  project(sb, `connectors:\n  slack: { token_env: SLACK_BOT, channel: C123, api_url: "${slack.url}/api" }\n`);
  const cfg: ServerConfig = {
    ...structuredClone(DEFAULT_SERVER_CONFIG),
    projects: [{ name: 'shop', dir: sb.project }],
    public_url: 'https://asm.example',
    slack: { signing_secret_env: 'SLACK_SIGN', users: { U_BEN: 'ben', U_CY: 'cy' } },
  };
  const rae = addToken(cfg, 'rae', 'default', 'runner');
  addToken(cfg, 'ben', 'default', 'approver');
  addToken(cfg, 'cy', 'default', 'viewer');
  const env = { SLACK_BOT: 'xoxb-test', SLACK_SIGN: 'shh' };
  const at = await listen(cfg, { port: 0, host: '127.0.0.1' }, { env });
  const post = async (payload: unknown, sign = 'shh') => {
    const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
    const ts = String(Math.floor(Date.now() / 1000));
    const res = await fetch(`${at.url}/connect/slack/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': ts, 'x-slack-signature': `v0=${crypto.createHmac('sha256', sign).update(`v0:${ts}:${body}`).digest('hex')}` },
      body,
    });
    return { status: res.status, text: await res.text() };
  };
  const state = async (id: string) => {
    await at.app.idle();
    return loadRun(sb.project, id);
  };
  try {
    const started = await (await fetch(`${at.url}/api/projects/shop/runs`, { method: 'POST', headers: { authorization: `Bearer ${rae}`, 'content-type': 'application/json' }, body: JSON.stringify({ line: 'fix', request: 'Fix it' }) })).json() as { id: string; error?: string };
    assert.equal(started.error, undefined);
    assert.equal((await state(started.id)).status, 'awaiting-approval');

    // The gate message went to the channel with the bot token, a link, and two buttons.
    const msg = slack.seen.find((s) => s.url === '/api/chat.postMessage')!;
    assert.equal(msg.headers.authorization, 'Bearer xoxb-test');
    assert.equal(msg.body.channel, 'C123');
    assert.match(msg.body.blocks[0].text.text, /<https:\/\/asm\.example\/#\/shop\/runs\/.*\|Open the run>/);
    const buttons = msg.body.blocks[1].elements;
    assert.deepEqual(buttons.map((b: any) => b.action_id), ['asm_approve', 'asm_reject']);
    const value = buttons[0].value as string;
    const reply = `${slack.url}/reply`;
    const said = () => slack.seen.filter((s) => s.url === '/reply').map((s) => s.body.text as string);

    // Not from Slack: refused, nothing changes.
    assert.equal((await post({ type: 'block_actions', user: { id: 'U_BEN' }, actions: [{ action_id: 'asm_approve', value }] }, 'wrong')).status, 401);
    // A Slack user nobody linked, and one whose role cannot approve: told why, nothing changes.
    await post({ type: 'block_actions', user: { id: 'U_NOBODY' }, response_url: reply, actions: [{ action_id: 'asm_approve', value }] });
    await post({ type: 'block_actions', user: { id: 'U_CY' }, response_url: reply, actions: [{ action_id: 'asm_approve', value }] });
    assert.match(said()[0]!, /not linked to anyone/);
    assert.match(said()[1]!, /Not allowed: cy has the role "viewer"/);
    assert.equal((await state(started.id)).status, 'awaiting-approval');

    // Send back: the button opens a form; submitting it without text is refused, with text it sends the work back.
    await post({ type: 'block_actions', user: { id: 'U_BEN' }, trigger_id: 'trig-1', actions: [{ action_id: 'asm_reject', value }] });
    const modal = slack.seen.find((s) => s.url === '/api/views.open')!;
    assert.deepEqual([modal.body.trigger_id, modal.body.view.callback_id, modal.body.view.private_metadata], ['trig-1', 'asm_reject', value]);
    const submit = (text: string) => post({ type: 'view_submission', user: { id: 'U_BEN' }, view: { callback_id: 'asm_reject', private_metadata: value, state: { values: { fb: { text: { value: text } } } } } });
    assert.match((await submit('  ')).text, /"response_action":"errors".*Say what should change/);
    assert.equal((await submit('Handle partial refunds too')).text, '');
    const back = await state(started.id);
    assert.deepEqual([back.status, back.stations.draft!.attempts], ['awaiting-approval', 2]);
    const rejected = readEvents(sb.project, started.id).find((e) => e.type === 'gate.rejected')!;
    assert.deepEqual([rejected.actor, rejected.data?.feedback], ['ben', 'Handle partial refunds too']);

    // Approve.
    await post({ type: 'block_actions', user: { id: 'U_BEN' }, response_url: reply, actions: [{ action_id: 'asm_approve', value }] });
    assert.equal((await state(started.id)).status, 'done');
    assert.match(said().pop()!, /Approved by ben/);
    assert.equal(readEvents(sb.project, started.id).find((e) => e.type === 'gate.approved')?.actor, 'ben');
    // A stale button on a finished run says so.
    await post({ type: 'block_actions', user: { id: 'U_BEN' }, response_url: reply, actions: [{ action_id: 'asm_approve', value }] });
    assert.match(said().pop()!, /no longer waiting for a decision/);
  } finally {
    await at.app.idle();
    at.server.close();
    await slack.close();
  }
});
