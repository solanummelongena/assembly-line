import crypto from 'node:crypto';
import type { EngineDeps } from './engine.js';
import { logEvent, readEvents } from './store.js';
import type { Config, RunState, Station, Ticket } from './types.js';
import { UserError, money } from './util.js';

// Chat and ticket systems. Everything here is plain HTTPS with keys read from
// environment variables, so a new system is a small function, not a dependency.
// Written from each service's published API reference and tested against local
// stand-ins; none of it has been run against the live services.

export interface ConnectOptions {
  /** Where a person can open the run, when a shared server is in use. */
  runUrl?: (run: RunState) => string | undefined;
  /** The server's name for this project. When set, chat messages carry Approve and Reject buttons. */
  project?: string;
  env?: NodeJS.ProcessEnv;
  /** How to address a person in chat so that they are notified (Slack: `<@U123>`), when the server knows. */
  mention?: (person: string) => string | undefined;
}

const TIMEOUT_MS = 15_000;

function secret(env: NodeJS.ProcessEnv, name: string | undefined, what: string): string {
  if (!name) throw new UserError(`${what} is not configured: name the environment variable that holds it`);
  const v = env[name];
  if (!v) throw new UserError(`${what}: the environment variable ${name} is not set`);
  return v;
}

async function call(url: string, init: RequestInit, what: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new UserError(`${what}: could not reach ${new URL(url).host} (${(e as Error).message})`);
  }
  const text = await res.text();
  if (!res.ok) throw new UserError(`${what}: ${new URL(url).host} answered ${res.status} ${text.slice(0, 200)}`.trim());
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return text;
  }
}

const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  body: JSON.stringify(body),
});

// ---------------------------------------------------------------- tickets

export interface TicketRef {
  kind: Ticket['kind'];
  ref: string;
}

/** `github:owner/repo#12`, `jira:KEY-1`, `linear:ENG-1`, or the address of a GitHub issue. */
export function parseTicketRef(text: string): TicketRef {
  const url = /^https?:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/.exec(text);
  if (url) return { kind: 'github', ref: `${url[1]}#${url[2]}` };
  const m = /^(github|jira|linear):(.+)$/.exec(text.trim());
  if (!m) throw new UserError(`Cannot read the ticket "${text}". Use github:owner/repo#12, jira:KEY-1 or linear:ENG-1.`);
  const kind = m[1] as Ticket['kind'];
  const ref = m[2]!.trim();
  if (kind === 'github' && !/^[\w.-]+\/[\w.-]+#\d+$/.test(ref)) throw new UserError(`A GitHub ticket looks like github:owner/repo#12, got "${text}"`);
  if (kind !== 'github' && !/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(ref)) throw new UserError(`A ${kind} ticket looks like ${kind}:KEY-12, got "${text}"`);
  return { kind, ref };
}

function githubHeaders(cfg: Config, env: NodeJS.ProcessEnv): Record<string, string> {
  const name = cfg.connectors?.github?.token_env;
  const token = name ? secret(env, name, 'GitHub token') : (env.GITHUB_TOKEN ?? env.GH_TOKEN);
  return {
    accept: 'application/vnd.github+json',
    'user-agent': 'assembly-line',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

function githubIssueUrl(cfg: Config, ref: string): string {
  const [repo, number] = ref.split('#');
  return `${(cfg.connectors?.github?.api_url ?? 'https://api.github.com').replace(/\/$/, '')}/repos/${repo}/issues/${number}`;
}

function jira(cfg: Config, env: NodeJS.ProcessEnv): { base: string; headers: Record<string, string> } {
  const j = cfg.connectors?.jira;
  if (!j?.base_url) throw new UserError('Jira is not configured: set connectors.jira.base_url (and token_env) in the config');
  const token = secret(env, j.token_env ?? 'JIRA_TOKEN', 'Jira token');
  const email = j.email_env ? secret(env, j.email_env, 'Jira account email') : env.JIRA_EMAIL;
  // Jira Cloud signs in with email and API token; Data Center takes a personal access token alone.
  const authorization = email ? `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}` : `Bearer ${token}`;
  return { base: j.base_url.replace(/\/$/, ''), headers: { authorization, accept: 'application/json' } };
}

function linear(cfg: Config, env: NodeJS.ProcessEnv): { url: string; headers: Record<string, string> } {
  const l = cfg.connectors?.linear;
  return { url: l?.api_url ?? 'https://api.linear.app/graphql', headers: { authorization: secret(env, l?.key_env ?? 'LINEAR_API_KEY', 'Linear API key') } };
}

/** Read a ticket's title and text, to use as a run's request. */
export async function fetchTicket(cfg: Config, text: string, opts: ConnectOptions = {}): Promise<{ ticket: Ticket; body: string }> {
  const env = opts.env ?? process.env;
  const { kind, ref } = parseTicketRef(text);
  if (kind === 'github') {
    const issue = (await call(githubIssueUrl(cfg, ref), { headers: githubHeaders(cfg, env) }, `Reading ${ref}`)) as { title?: string; body?: string; html_url?: string };
    return { ticket: { kind, ref, title: issue.title ?? ref, url: issue.html_url }, body: issue.body ?? '' };
  }
  if (kind === 'jira') {
    const j = jira(cfg, env);
    const issue = (await call(`${j.base}/rest/api/2/issue/${ref}?fields=summary,description`, { headers: j.headers }, `Reading ${ref}`)) as {
      fields?: { summary?: string; description?: unknown };
    };
    const d = issue.fields?.description;
    return { ticket: { kind, ref, title: issue.fields?.summary ?? ref, url: `${j.base}/browse/${ref}` }, body: typeof d === 'string' ? d : d ? JSON.stringify(d) : '' };
  }
  const l = linear(cfg, env);
  const out = (await call(
    l.url,
    json({ query: 'query($id: String!) { issue(id: $id) { id identifier title description url } }', variables: { id: ref } }, l.headers),
    `Reading ${ref}`,
  )) as { data?: { issue?: { id: string; title?: string; description?: string; url?: string } }; errors?: { message: string }[] };
  const issue = out.data?.issue;
  if (!issue) throw new UserError(`Reading ${ref}: ${out.errors?.map((e) => e.message).join('; ') ?? 'Linear returned no such issue'}`);
  return { ticket: { kind, ref, title: issue.title ?? ref, url: issue.url, id: issue.id }, body: issue.description ?? '' };
}

/** The request a run gets when it is started from a ticket. */
export function ticketRequest(ticket: Ticket, body: string, extra?: string): string {
  return [ticket.title, body.trim(), extra?.trim() ? `Additional instructions:\n${extra.trim()}` : '', `(From ${ticket.kind} ticket ${ticket.ref}${ticket.url ? `, ${ticket.url}` : ''})`]
    .filter(Boolean)
    .join('\n\n');
}

export async function commentOnTicket(cfg: Config, ticket: Ticket, text: string, opts: ConnectOptions = {}): Promise<void> {
  const env = opts.env ?? process.env;
  const what = `Commenting on ${ticket.ref}`;
  if (ticket.kind === 'github') {
    await call(`${githubIssueUrl(cfg, ticket.ref)}/comments`, json({ body: text }, githubHeaders(cfg, env)), what);
  } else if (ticket.kind === 'jira') {
    const j = jira(cfg, env);
    await call(`${j.base}/rest/api/2/issue/${ticket.ref}/comment`, json({ body: text }, j.headers), what);
  } else {
    const l = linear(cfg, env);
    const out = (await call(
      l.url,
      json({ query: 'mutation($id: String!, $body: String!) { commentCreate(input: { issueId: $id, body: $body }) { success } }', variables: { id: ticket.id ?? ticket.ref, body: text } }, l.headers),
      what,
    )) as { errors?: { message: string }[] };
    if (out.errors?.length) throw new UserError(`${what}: ${out.errors.map((e) => e.message).join('; ')}`);
  }
}

// ---------------------------------------------------------------- chat

function questions(run: RunState, st?: Station): string[] {
  return (st ? run.stations[st.id]?.asked : undefined) ?? [];
}

/** People whose later request was attached to this run, with the person who started it first. */
function askedBy(run: RunState): string[] {
  const also = readEvents(run.projectDir, run.id).filter((e) => e.type === 'run.also-requested').map((e) => String(e.data?.by ?? ''));
  return [...new Set([run.createdBy, ...also])].filter(Boolean);
}

function headline(event: 'gate' | 'finish', run: RunState, st?: Station): string {
  if (event === 'gate' && questions(run, st).length) return `"${run.line.name}" needs an answer from ${run.createdBy} before it can go on`;
  if (event === 'gate') return `"${run.line.name}" is waiting for ${st?.kind === 'human' ? 'a decision' : 'sign-off'} at "${st?.id}"`;
  if (run.status === 'done' && run.duplicateOf) return `This request is already being worked on: run ${run.duplicateOf.run} (${run.duplicateOf.line}) covers it`;
  if (run.status === 'done' && run.children?.length) return `"${run.line.name}" passed this request on to ${run.children.map((c) => `${c.line} (run ${c.run})`).join(' and ')}`;
  if (run.status === 'done') return `"${run.line.name}" finished`;
  if (run.status === 'cancelled') return `"${run.line.name}" was cancelled`;
  return `"${run.line.name}" failed: ${run.failure ?? 'see the run log'}`;
}

function details(run: RunState): string {
  return [`Run ${run.id}`, `started by ${run.createdBy}`, run.cost?.costUsd !== undefined ? `cost so far ${money(run.cost.costUsd)}` : ''].filter(Boolean).join(' · ');
}

/** What a gate or finish message says, as plain text. */
export function messageText(event: 'gate' | 'finish', run: RunState, st: Station | undefined, link?: string): string {
  const asked = event === 'gate' ? questions(run, st) : [];
  const lines = [headline(event, run, st), `Request: ${run.request.split('\n')[0]}`, ...asked.map((q) => `Question: ${q}`), details(run)];
  if (event === 'finish' && run.status === 'done' && run.checkout?.closed?.merged) lines.push(`Its changes are merged into ${run.checkout.closed.merged}.`);
  else if (event === 'finish' && run.status === 'done' && run.checkout?.closed?.branch) lines.push(`Its changes are on branch ${run.checkout.closed.branch}.`);
  if (link) lines.push(`Open: ${link}`);
  else if (asked.length) lines.push(`Answer with: asm reject ${run.id} --feedback "<your answer>"`);
  else if (event === 'gate') lines.push(`Decide with: asm approve ${run.id}   or   asm reject ${run.id} --feedback "..."`);
  return lines.join('\n');
}

export function slackAction(project: string, runId: string): string {
  return JSON.stringify({ p: project, r: runId });
}

async function slack(cfg: Config, opts: ConnectOptions, body: { text: string; blocks?: unknown[] }): Promise<void> {
  const s = cfg.connectors?.slack;
  const env = opts.env ?? process.env;
  if (!s) return;
  if (s.token_env && s.channel) {
    const out = (await call(
      `${(s.api_url ?? 'https://slack.com/api').replace(/\/$/, '')}/chat.postMessage`,
      json({ channel: s.channel, ...body }, { authorization: `Bearer ${secret(env, s.token_env, 'Slack bot token')}` }),
      'Posting to Slack',
    )) as { ok?: boolean; error?: string };
    if (out.ok === false) throw new UserError(`Posting to Slack: ${out.error ?? 'refused'}`);
  } else if (s.webhook_env) {
    await call(secret(env, s.webhook_env, 'Slack webhook'), json({ text: body.text }), 'Posting to Slack');
  } else {
    throw new UserError('connectors.slack needs webhook_env, or token_env together with channel');
  }
}

/** Call a Slack Web API method with the project's bot token. */
export async function slackApi(cfg: Config, method: string, body: unknown, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const s = cfg.connectors?.slack;
  const out = (await call(
    `${(s?.api_url ?? 'https://slack.com/api').replace(/\/$/, '')}/${method}`,
    json(body, { authorization: `Bearer ${secret(env, s?.token_env, 'Slack bot token')}` }),
    `Slack ${method}`,
  )) as { ok?: boolean; error?: string };
  if (out.ok === false) throw new UserError(`Slack ${method}: ${out.error ?? 'refused'}`);
}

/** Tell the configured chat and the run's ticket about a gate or an ending. */
export function makeNotifier(cfg: Config, opts: ConnectOptions = {}): EngineDeps['notify'] {
  const c = cfg.connectors;
  if (!c) return undefined;
  return async (event, run, st) => {
    const link = opts.runUrl?.(run);
    const text = messageText(event, run, st, link);
    const sent: string[] = [];
    const problems: string[] = [];
    const attempt = async (name: string, work: () => Promise<void>) => {
      try {
        await work();
        sent.push(name);
      } catch (e) {
        problems.push((e as Error).message);
      }
    };
    if (c.slack) {
      const s = c.slack;
      const buttons = event === 'gate' && opts.project && s.token_env && s.channel;
      const asked = event === 'gate' ? questions(run, st) : [];
      // The people who asked hear about a question, and about how it ends.
      const tell = asked.length || event === 'finish' ? askedBy(run).map((p) => opts.mention?.(p)).filter(Boolean) : [];
      const body = [
        `*${headline(event, run, st)}*`,
        `>${run.request.split('\n')[0]}`,
        ...asked.map((q) => `• ${q}`),
        details(run),
        tell.length ? `For: ${tell.join(' ')}` : '',
        link ? `<${link}|Open the run>` : '',
      ].filter(Boolean).join('\n');
      const blocks: unknown[] = [{ type: 'section', text: { type: 'mrkdwn', text: body } }];
      if (buttons) {
        const value = slackAction(opts.project!, run.id);
        blocks.push({
          type: 'actions',
          elements: asked.length
            ? [
                { type: 'button', style: 'primary', text: { type: 'plain_text', text: 'Answer…' }, action_id: 'asm_reject', value },
                { type: 'button', text: { type: 'plain_text', text: 'Carry on without an answer' }, action_id: 'asm_approve', value },
              ]
            : [
                { type: 'button', style: 'primary', text: { type: 'plain_text', text: 'Approve' }, action_id: 'asm_approve', value },
                { type: 'button', style: 'danger', text: { type: 'plain_text', text: 'Send back…' }, action_id: 'asm_reject', value },
              ],
        });
      }
      await attempt('slack', () => slack(cfg, opts, { text, blocks: s.token_env && s.channel ? blocks : undefined }));
    }
    if (run.ticket && c.comment_on_ticket !== false) {
      await attempt(run.ticket.kind, () => commentOnTicket(cfg, run.ticket!, text, opts));
    }
    if (sent.length) logEvent(run, { type: 'notify.sent', station: st?.id, data: { event, to: sent } });
    if (problems.length) throw new Error(problems.join('; '));
  };
}

/** Check that a webhook delivery really comes from GitHub: an HMAC of the body with the webhook's secret. */
export function verifyGithub(secretValue: string, rawBody: string, signature: string | undefined): boolean {
  if (!signature) return false;
  const expected = `sha256=${crypto.createHmac('sha256', secretValue).update(rawBody).digest('hex')}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Check that a request really comes from Slack: an HMAC of the body with the app's signing secret. */
export function verifySlack(signingSecret: string, timestamp: string | undefined, rawBody: string, signature: string | undefined, nowMs = Date.now()): boolean {
  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > 300) return false;
  const expected = `v0=${crypto.createHmac('sha256', signingSecret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
