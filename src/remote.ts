import fs from 'node:fs';
import path from 'node:path';
import { UserError, exists, homeDir, readYaml, writeYaml } from './util.js';

// The command line as a thin client of a shared server: the same commands as on your
// own machine, but the runs live on the server and it checks who may do what.

export interface RemoteSettings {
  url: string;
  token?: string;
  project?: string;
}

export interface RemoteFlags {
  json?: boolean;
  all?: boolean;
  force?: boolean;
  param?: string[];
  output?: string[];
  verdict?: string;
  feedback?: string;
  note?: string;
  from?: string;
  line?: string;
  project?: string;
  by?: string;
  ticket?: string;
  harness?: string;
  priority?: string;
  mine?: boolean;
}

export function remoteFile(): string {
  return path.join(homeDir(), 'remote.yaml');
}

export function loadRemote(env: NodeJS.ProcessEnv = process.env): RemoteSettings {
  const saved = exists(remoteFile()) ? (readYaml<Partial<RemoteSettings>>(remoteFile()) ?? {}) : {};
  const url = env.ASM_SERVER ?? saved.url;
  if (!url) throw new UserError('Not connected to a server. Run "asm login <address> --token <token>" first.');
  return { url: url.replace(/\/$/, ''), token: env.ASM_TOKEN ?? saved.token, project: env.ASM_PROJECT ?? saved.project };
}

async function request(s: RemoteSettings, method: 'GET' | 'POST', route: string, body?: unknown): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(`${s.url}${route}`, {
      method,
      headers: {
        ...(s.token ? { authorization: `Bearer ${s.token}` } : {}),
        'x-asm-client': 'cli',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    throw new UserError(`Could not reach ${s.url}: ${(e as Error).cause instanceof Error ? ((e as Error).cause as Error).message : (e as Error).message}`);
  }
  const text = await res.text();
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new UserError(`${s.url} answered ${res.status} with something that is not from an assembly-line server.`);
  }
  if (!res.ok) throw new UserError(String(data.error ?? `The server answered ${res.status}.`));
  return data;
}

/** Check the address and token, remember them, and say who the server thinks you are. */
export async function login(url: string, opts: { token?: string; project?: string }): Promise<string> {
  const s: RemoteSettings = { url: url.replace(/\/$/, ''), token: opts.token };
  if (!/^https?:\/\//.test(s.url)) throw new UserError(`"${url}" is not an address. It should start with http:// or https://.`);
  const me = await request(s, 'GET', '/api/me');
  const projects = (me.projects as string[]) ?? [];
  if (opts.project && !projects.includes(opts.project)) throw new UserError(`The server has no project "${opts.project}". It has: ${projects.join(', ')}`);
  s.project = opts.project ?? (projects.length === 1 ? projects[0] : undefined);
  writeYaml(remoteFile(), s);
  fs.chmodSync(remoteFile(), 0o600);
  return [
    `Signed in to ${s.url} as ${me.user} (${me.role}).`,
    s.project ? `Project: ${s.project}` : `Projects: ${projects.join(', ')}. Pick one with --project, or sign in again with --project <name>.`,
    `Saved to ${remoteFile()}. Try "asm remote line list".`,
  ].join('\n');
}

function pairs(list: string[] | undefined, what: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of list ?? []) {
    const eq = pair.indexOf('=');
    if (eq <= 0) throw new UserError(`${what} expects name=value, got "${pair}"`);
    out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

const REMOTE_HELP = `asm remote - the same commands, on a shared server

  asm remote projects
  asm remote control                       every project at once: work in progress, the queue and why runs wait,
                                           what needs a person or attention, and what was spent today
  asm remote line list | line show <line>
  asm remote request "<what you need>" [--ticket <ref>]
                                           put a request in the shared inbox; it is sorted to the right line
  asm remote run <line> "<request>" [--param k=v] [--ticket <ref>] [--by server|me] [--priority high|normal|low]
  asm remote status [<run>] [--all] [--mine]
  asm remote log [<run>]                   asm remote priority <run> high|normal|low
  asm remote watch [<run>]                 follow a run until it needs someone or ends
  asm remote approve [<run>] [--note ...]  asm remote reject [<run>] --feedback "..."
  asm remote station show [<run>]          asm remote station done [<run>] --output name=file
  asm remote artifact <name> [<run>]       asm remote retry [<run>] [--from <station>] [--force]
  asm remote cancel [<run>]                asm remote stats [--line <name>]
  asm remote lessons [--line <name>]       why work was sent back
`;

/** Run one remote command and return what to print. */
export async function remote(args: string[], flags: RemoteFlags, say: (line: string) => void = () => undefined): Promise<string> {
  const [cmd, ...rest] = args;
  if (!cmd || cmd === 'help') return REMOTE_HELP;
  const s = loadRemote();
  const show = (data: Record<string, unknown>) => (flags.json ? JSON.stringify(data, null, 2) : String(data.text ?? JSON.stringify(data, null, 2)));
  if (cmd === 'projects') {
    const me = await request(s, 'GET', '/api/me');
    return flags.json ? JSON.stringify(me, null, 2) : `${me.user} (${me.role}) on ${s.url}\nProjects: ${(me.projects as string[]).join(', ')}${s.project ? `\nUsing: ${s.project}` : ''}`;
  }
  // One picture of every project: what is being worked on, what waits and why, what needs a person.
  if (cmd === 'control') return show(await request(s, 'GET', '/api/control'));
  const project = flags.project ?? s.project;
  if (!project) throw new UserError('Which project? Pass --project <name>, or sign in again with --project. "asm remote projects" lists them.');
  const base = `/api/projects/${encodeURIComponent(project)}`;
  const runAt = (id: string | undefined) => `${base}/runs/${encodeURIComponent(id ?? 'latest')}`;

  switch (cmd) {
    case 'line':
    case 'lines': {
      if (rest[0] === 'show' && rest[1]) return show(await request(s, 'GET', `${base}/lines/${rest[1].split('/').map(encodeURIComponent).join('/')}`));
      return show(await request(s, 'GET', `${base}/lines`));
    }
    case 'request': {
      const text = rest.join(' ').trim();
      if (!text && !flags.ticket) throw new UserError('Say what you need: asm remote request "<what you need>"');
      return show(await request(s, 'POST', `${base}/requests`, { request: text, ticket: flags.ticket }));
    }
    case 'priority': {
      if (!rest[0] || !rest[1]) throw new UserError('Use: asm remote priority <run> high|normal|low');
      return show(await request(s, 'POST', `${runAt(rest[0])}/priority`, { priority: rest[1] }));
    }
    case 'run': {
      if (!rest[0]) throw new UserError('Which line? See "asm remote line list".');
      if (flags.by && flags.by !== 'me' && flags.by !== 'server') throw new UserError('--by must be "server" or "me"');
      return show(
        await request(s, 'POST', `${base}/runs`, {
          line: rest[0], request: rest.slice(1).join(' '), params: pairs(flags.param, '--param'),
          stations_by: flags.by ?? 'server', ticket: flags.ticket, harness: flags.harness, priority: flags.priority,
        }),
      );
    }
    case 'status':
      return show(await request(s, 'GET', flags.mine ? `${base}/runs?mine=1` : flags.all ? `${base}/runs` : runAt(rest[0])));
    case 'log':
      return show(await request(s, 'GET', `${runAt(rest[0])}/log`));
    case 'watch': {
      let last = '';
      for (;;) {
        const run = await request(s, 'GET', runAt(rest[0]));
        const now = `${run.status}${run.station ? ` at ${run.station}` : ''}${run.queued ? ' (queued)' : ''}`;
        if (now !== last) say(`${new Date().toLocaleTimeString()}  ${now}`);
        last = now;
        if (run.status !== 'running' || run.interrupted) return show(run);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    case 'approve':
      return show(await request(s, 'POST', `${runAt(rest[0])}/decision`, { decision: 'approve', feedback: flags.note }));
    case 'reject':
      if (!flags.feedback) throw new UserError('Say what should change: --feedback "..."');
      return show(await request(s, 'POST', `${runAt(rest[0])}/decision`, { decision: 'reject', feedback: flags.feedback }));
    case 'station': {
      if (rest[0] === 'show') return show(await request(s, 'GET', `${runAt(rest[1])}/packet`));
      if (rest[0] === 'done') {
        const outputs: Record<string, string> = {};
        for (const [name, file] of Object.entries(pairs(flags.output, '--output'))) {
          if (!exists(file)) throw new UserError(`No such file: ${file}`);
          outputs[name] = fs.readFileSync(file, 'utf8');
        }
        return show(await request(s, 'POST', `${runAt(rest[1])}/station`, { outputs, verdict: flags.verdict }));
      }
      throw new UserError('Use "asm remote station show" or "asm remote station done".');
    }
    case 'artifact': {
      if (!rest[0]) throw new UserError('Which artifact? "asm remote status" lists what a run has produced.');
      const got = await request(s, 'GET', `${runAt(rest[1])}/artifacts/${rest[0].split('/').map(encodeURIComponent).join('/')}`);
      return flags.json ? JSON.stringify(got, null, 2) : String(got.content);
    }
    case 'retry':
      return show(await request(s, 'POST', `${runAt(rest[0])}/retry`, { from: flags.from, force: flags.force === true }));
    case 'cancel':
      return show(await request(s, 'POST', `${runAt(rest[0])}/cancel`, {}));
    case 'lessons':
      return show(await request(s, 'GET', `${base}/lessons${flags.line ? `?line=${encodeURIComponent(flags.line)}` : ''}`));
    case 'stats':
      return show(await request(s, 'GET', `${base}/stats${flags.line ? `?line=${encodeURIComponent(flags.line)}` : ''}`));
    default:
      throw new UserError(`Unknown remote command "${cmd}".\n\n${REMOTE_HELP}`);
  }
}
