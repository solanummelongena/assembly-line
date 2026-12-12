import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RunState } from '../types.js';
import { type AttentionSettings, checkAttention } from './control.js';
import { UserError, exists, globMatch, homeDir, isObject, readYaml, writeYaml } from '../util.js';

// Who may do what on a shared server. Identity comes from an API token, or from a
// header set by the company's single sign-on proxy. What an identity may do is decided
// here, on the server, so it cannot be changed from someone's own machine.

// viewer: look. requester: also send requests to the shared inbox and answer questions about
// their own. runner: also start runs on a line of their choice. approver: also sign off.
export type Role = 'viewer' | 'requester' | 'runner' | 'approver' | 'admin';
export type Action = 'view' | 'request' | 'run' | 'approve' | 'admin';
const RANK: Record<Role, number> = { viewer: 0, requester: 1, runner: 2, approver: 3, admin: 4 };
const NEEDS: Record<Action, Role> = { view: 'viewer', request: 'requester', run: 'runner', approve: 'approver', admin: 'admin' };
export const ROLES = Object.keys(RANK) as Role[];

export interface Rule {
  /** Pattern for a line's name or reference, e.g. `payments/*`. */
  lines: string;
  /** Groups that may see, start or approve runs of matching lines. Unset means anyone with the role. */
  view?: string[];
  run?: string[];
  approve?: string[];
}

export interface ServerConfig {
  projects: { name: string; dir: string }[];
  auth: {
    /** `tokens`: API tokens only. `header`: also trust a sign-on proxy's header. `none`: one local user. */
    mode: 'tokens' | 'header' | 'none';
    header: string;
    groups_header: string;
    /** Addresses the sign-on header is accepted from. */
    trusted_proxies: string[];
  };
  /** The address people open, used in links sent to chat and tickets. */
  public_url?: string;
  users: Record<string, { role?: Role; groups?: string[] }>;
  /** Role for a signed-in person who is not listed under `users`. `none` turns them away. */
  default_role: Role | 'none';
  tokens: { name: string; user: string; sha256: string }[];
  rules: Rule[];
  /** A required sign-off cannot be given by the person who started the run. */
  separate_approver: boolean;
  /**
   * Ways for other systems to start a run: each starts one fixed line in one project, and
   * is called at POST /trigger/<name> with its own secret (named by environment variable).
   */
  triggers?: { name: string; project: string; line: string; secret_env: string; request?: string; params?: Record<string, string> }[];
  /**
   * Approvals and requests from Slack: the app's signing secret (by environment variable)
   * and who each Slack user is here. `requests_from: anyone` lets people of the workspace
   * who are not listed send requests too, as requesters.
   */
  slack?: { signing_secret_env: string; users: Record<string, string>; requests_from?: 'linked' | 'anyone' };
  /**
   * The shared inbox: where a request goes when whoever sent it did not pick a line.
   * `line` sorts it (default `starter/intake`), `params` are that line's settings, and
   * `project` is used when the sender cannot say which project (Slack, with several projects).
   */
  inbox?: { line?: string; params?: Record<string, string>; project?: string; off?: boolean };
  /**
   * New GitHub issues become requests in the inbox. The webhook's secret is named by
   * environment variable. With `label`, only issues that carry that label. `repos` says
   * which project a repository's issues go to, when there are several projects.
   */
  github?: { webhook_secret_env: string; label?: string; project?: string; repos?: Record<string, string> };
  /** When the control page lists a run as needing attention. Unset values keep their defaults. */
  attention?: Partial<AttentionSettings>;
}

export interface Identity {
  user: string;
  role: Role;
  groups: string[];
  via: 'token' | 'header' | 'local' | 'slack';
}

export const DEFAULT_SERVER_CONFIG: ServerConfig = {
  projects: [],
  auth: { mode: 'tokens', header: 'x-forwarded-email', groups_header: 'x-forwarded-groups', trusted_proxies: ['127.0.0.1', '::1'] },
  users: {},
  default_role: 'viewer',
  tokens: [],
  rules: [],
  separate_approver: false,
};

export function serverConfigFile(): string {
  return path.join(homeDir(), 'server.yaml');
}

export function loadServerConfig(file = serverConfigFile()): ServerConfig {
  if (!exists(file)) throw new UserError(`No server settings at ${file}. Create them with "asm server init".`);
  const raw = readYaml<unknown>(file);
  if (!isObject(raw)) throw new UserError(`${file} must hold a mapping of settings`);
  const cfg: ServerConfig = {
    ...structuredClone(DEFAULT_SERVER_CONFIG),
    ...(raw as Partial<ServerConfig>),
    auth: { ...DEFAULT_SERVER_CONFIG.auth, ...((raw.auth as object) ?? {}) },
  };
  if (!['tokens', 'header', 'none'].includes(cfg.auth.mode)) throw new UserError(`${file}: auth.mode must be tokens, header or none`);
  if (!Array.isArray(cfg.projects) || cfg.projects.length === 0) throw new UserError(`${file}: list at least one project under "projects"`);
  for (const p of cfg.projects) {
    if (!isObject(p) || typeof p.name !== 'string' || typeof p.dir !== 'string') throw new UserError(`${file}: each project needs a name and a dir`);
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(p.name)) throw new UserError(`${file}: project name "${p.name}" must be lowercase letters, digits, dashes or underscores`);
    if (!exists(p.dir)) throw new UserError(`${file}: project "${p.name}" points at ${p.dir}, which does not exist`);
  }
  for (const [user, u] of Object.entries(cfg.users ?? {})) {
    if (u?.role && !(u.role in RANK)) throw new UserError(`${file}: user ${user} has unknown role "${u.role}" (${ROLES.join(', ')})`);
  }
  if (cfg.default_role !== 'none' && !(cfg.default_role in RANK)) throw new UserError(`${file}: default_role must be one of ${ROLES.join(', ')}, or none`);
  for (const [what, name] of [['inbox.project', cfg.inbox?.project], ['github.project', cfg.github?.project], ...Object.entries(cfg.github?.repos ?? {}).map(([repo, p]) => [`github.repos.${repo}`, p])] as [string, string | undefined][]) {
    if (name && !cfg.projects.some((p) => p.name === name)) throw new UserError(`${file}: ${what} names project "${name}", which is not listed under projects`);
  }
  checkAttention(cfg.attention, file);
  if (cfg.github && !cfg.github.webhook_secret_env) throw new UserError(`${file}: github needs webhook_secret_env, the name of the environment variable that holds the webhook's secret`);
  if (cfg.slack?.requests_from && !['linked', 'anyone'].includes(cfg.slack.requests_from)) throw new UserError(`${file}: slack.requests_from is "linked" or "anyone"`);
  for (const t of cfg.triggers ?? []) {
    if (!isObject(t) || !t.name || !t.line || !t.secret_env) throw new UserError(`${file}: each trigger needs a name, a project, a line and a secret_env`);
    if (!cfg.projects.some((p) => p.name === t.project)) throw new UserError(`${file}: trigger "${t.name}" names project "${t.project}", which is not listed under projects`);
  }
  cfg.auth.header = cfg.auth.header.toLowerCase();
  cfg.auth.groups_header = cfg.auth.groups_header.toLowerCase();
  return cfg;
}

export function saveServerConfig(cfg: ServerConfig, file = serverConfigFile()): void {
  writeYaml(file, cfg);
  fs.chmodSync(file, 0o600);
}

const sha = (text: string) => crypto.createHash('sha256').update(text).digest('hex');

/** Create an API token for a person. Only its hash is stored; the token itself is shown once. */
export function addToken(cfg: ServerConfig, user: string, name: string, role?: Role): string {
  if (role && !(role in RANK)) throw new UserError(`Unknown role "${role}". Use one of: ${ROLES.join(', ')}.`);
  if (cfg.tokens.some((t) => t.name === name && t.user === user)) throw new UserError(`${user} already has a token named "${name}". Pick another name, or remove it first.`);
  const token = `asm_${crypto.randomBytes(24).toString('base64url')}`;
  cfg.tokens.push({ name, user, sha256: sha(token) });
  cfg.users[user] = { ...(cfg.users[user] ?? {}), ...(role ? { role } : {}) };
  if (!cfg.users[user]!.role) cfg.users[user]!.role = cfg.default_role === 'none' ? 'viewer' : cfg.default_role;
  return token;
}

export function removeToken(cfg: ServerConfig, user: string, name: string): boolean {
  const before = cfg.tokens.length;
  cfg.tokens = cfg.tokens.filter((t) => !(t.user === user && t.name === name));
  return cfg.tokens.length < before;
}

/** The role and groups the settings give a named person, or nothing when they are turned away. */
export function known(cfg: ServerConfig, user: string, via: Identity['via'], extraGroups: string[] = []): Identity | undefined {
  const entry = cfg.users[user];
  const role = entry?.role ?? (cfg.default_role === 'none' ? undefined : cfg.default_role);
  if (!role) return undefined;
  return { user, role, groups: [...new Set([...(entry?.groups ?? []), ...extraGroups])], via };
}

/** Work out who is making a request. Returns nothing when they cannot be identified. */
export function identify(cfg: ServerConfig, headers: Record<string, string | string[] | undefined>, remoteAddress: string, localUser = 'local'): Identity | undefined {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const bearer = /^Bearer\s+(.+)$/i.exec(one(headers.authorization) ?? '')?.[1]?.trim();
  if (bearer) {
    const hash = Buffer.from(sha(bearer));
    const hit = cfg.tokens.find((t) => t.sha256.length === hash.length && crypto.timingSafeEqual(Buffer.from(t.sha256), hash));
    return hit ? known(cfg, hit.user, 'token') : undefined;
  }
  if (cfg.auth.mode === 'none') return { user: localUser, role: 'admin', groups: [], via: 'local' };
  if (cfg.auth.mode === 'header') {
    const from = remoteAddress.replace(/^::ffff:/, '');
    if (!cfg.auth.trusted_proxies.includes(from)) return undefined;
    const user = one(headers[cfg.auth.header])?.trim().toLowerCase();
    if (!user) return undefined;
    const groups = (one(headers[cfg.auth.groups_header]) ?? '').split(',').map((g) => g.trim()).filter(Boolean);
    return known(cfg, user, 'header', groups);
  }
  return undefined;
}

type LineRef = Pick<RunState['line'], 'name' | 'ref' | 'lineage'>;

/** Why this person may not do this, or nothing when they may. */
export function denied(cfg: ServerConfig, who: Identity, action: Action, line?: LineRef): string | undefined {
  if (RANK[who.role] < RANK[NEEDS[action]]) {
    return `${who.user} has the role "${who.role}"; this needs "${NEEDS[action]}" or higher`;
  }
  if (!line || who.role === 'admin' || action === 'admin') return undefined;
  // A project's own line that extends a shared template is covered by the template's rules too.
  const names = [line.name, line.ref, ...(line.lineage ?? [])];
  for (const rule of cfg.rules ?? []) {
    const groups = rule[action as 'view' | 'run' | 'approve'];
    if (!groups || !names.some((n) => globMatch(rule.lines, n))) continue;
    if (!groups.some((g) => who.groups.includes(g))) {
      const verb = action === 'view' ? 'see' : action === 'run' ? 'start or work on' : 'approve';
      return `only ${groups.join(', ')} may ${verb} runs of "${rule.lines}"`;
    }
  }
  return undefined;
}

/** Why this person may not decide the gate a run is waiting at, or nothing when they may. */
export function deniedDecision(cfg: ServerConfig, who: Identity, run: RunState): string | undefined {
  const st = run.line.stations[run.cursor];
  // A question about a request is for whoever sent the request.
  if (st?.gate === 'when-asked' && run.createdBy === who.user && RANK[who.role] >= RANK.requester) return undefined;
  const no = denied(cfg, who, 'approve', run.line);
  if (no) return no;
  const required = st?.gate === 'required-approval';
  if (cfg.separate_approver && required && run.createdBy === who.user) {
    return `${who.user} started this run, and a required sign-off must come from someone else`;
  }
  return undefined;
}
