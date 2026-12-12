import fs from 'node:fs';
import readline from 'node:readline';
import { depsFor, describeLine, describeRun, listRunnable, openProject, runSetup, type Project } from './app.js';
import { completeHostStation, currentStation, decide, advance, startRun, type EngineDeps } from './engine.js';
import { resolveLine } from './line.js';
import { artifactPath, loadRun, packetPath } from './store.js';
import type { ResolvedLine, RunState } from './types.js';
import { UserError, exists, whoami } from './util.js';

// A small Model Context Protocol server, so chat apps without a shell can drive runs.
// Over stdio it serves one person on their own machine. The shared server exposes the
// same tools over HTTP, with the caller's identity and permissions passed in as context.

export interface McpContext {
  /** Who is calling, for the audit trail. Defaults to the local git identity. */
  actor?: string;
  /** True when the caller is on another machine and cannot reach this one's files. */
  remote?: boolean;
  /** Throws a UserError when the caller may not see or work on runs of this line. */
  guard?: (action: 'view' | 'run', line: Pick<ResolvedLine, 'name' | 'ref' | 'lineage'>) => void;
  /** Throws a UserError when the caller may not decide the gate this run is waiting at. */
  guardDecision?: (run: RunState) => void;
  /** Runs engine work that may take minutes. The server does it in the background, with its own dependencies. */
  launch?: (run: RunState, work: (deps: EngineDeps) => Promise<unknown>) => Promise<void>;
  /** Can the machine holding the project launch an agent itself? */
  canWork?: (deps: EngineDeps) => boolean;
  /** Builds the engine's dependencies. The server supplies its own, with links and the caller's name. */
  deps?: (project: Project, run: RunState | undefined) => EngineDeps;
  /** Puts a request in the shared inbox, in the caller's name. Only a shared server has one. */
  request?: (text: string, ticket?: string) => Promise<RunState>;
}

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  call: (args: Record<string, unknown>, project: Project, ctx: McpContext) => Promise<string>;
}

const runArg = { run: { type: 'string', description: 'Run id or a unique part of it. Omit for the most recent run.' } };

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function depsAs(project: Project, run: RunState | undefined, ctx: McpContext): EngineDeps {
  return ctx.deps ? ctx.deps(project, run) : depsFor(project, run, undefined, undefined, { actor: ctx.actor });
}

async function go(project: Project, ctx: McpContext, run: RunState, work: (deps: EngineDeps) => Promise<unknown>): Promise<unknown> {
  if (ctx.launch) return ctx.launch(run, work);
  // Runs a handoff station starts are carried on here, one after another.
  const started: RunState[] = [];
  const deps = (r: RunState) => (ctx.deps ? ctx.deps(project, r) : depsFor(project, r, undefined, undefined, { actor: ctx.actor, onSpawn: (c) => started.push(c) }));
  const out = await work(deps(run));
  while (started.length) {
    const child = started.shift()!;
    await advance(child, deps(child));
  }
  return out;
}

function open(project: Project, ctx: McpContext, runId?: string): RunState {
  const run = loadRun(project.dir, runId);
  // People always see what became of their own request.
  if (!ctx.actor || run.createdBy !== ctx.actor) ctx.guard?.('view', run.line);
  return run;
}

function stationView(project: Project, ctx: McpContext, runId?: string): string {
  const run = open(project, ctx, runId);
  const st = currentStation(run);
  const parts = [describeRun(run)];
  if (run.status === 'awaiting-host' && st) {
    parts.push('', '--- work packet ---', fs.readFileSync(packetPath(run, st.id), 'utf8'));
    if (ctx.remote) {
      parts.push(
        'The paths above are on the server, which you cannot reach. Read each input with read_artifact,',
        'and pass each output as text to complete_station.',
      );
      if (st.workspace === 'write') {
        parts.push('This station changes project files, which cannot be done over this connection. It needs an agent on the server: ask for the run to be started with stations_by "server".');
      }
    } else {
      parts.push(
        'If you cannot write files yourself, pass each output as text to complete_station instead,',
        'and use read_artifact to read the inputs.',
      );
    }
  }
  if (run.status === 'running') parts.push('', 'The server is working on this run. Call get_run again in a little while.');
  return parts.join('\n');
}

const TOOLS: Tool[] = [
  {
    name: 'list_lines',
    description: 'List the lines (pipelines) and shared templates that can be run in this project.',
    inputSchema: { type: 'object', properties: {} },
    call: async (_a, project) =>
      listRunnable(project)
        .map((l) => `${l.ref}${l.version ? ` v${l.version}` : ''} [${l.source}]${l.audience?.length ? ` for ${l.audience.join(', ')}` : ''}\n  ${l.error ? `BROKEN: ${l.error}` : (l.description ?? '')}`)
        .join('\n') || 'No lines found.',
  },
  {
    name: 'show_line',
    description: 'Show the stations and parameters of one line or template.',
    inputSchema: { type: 'object', properties: { line: { type: 'string' } }, required: ['line'] },
    call: async (a, project) => describeLine(resolveLine(String(a.line), project.ctx)),
  },
  {
    name: 'start_run',
    description:
      'Start a work order on a line. By default you do the agent stations yourself: read the work packet returned and follow it. With stations_by "server", agents on the machine that holds the project do them, and you only check progress and relay decisions.',
    inputSchema: {
      type: 'object',
      properties: {
        line: { type: 'string', description: 'Line name or template reference, from list_lines.' },
        request: { type: 'string', description: "What should be done, in the user's words." },
        params: { type: 'object', additionalProperties: { type: 'string' }, description: 'Parameter values for the line.' },
        stations_by: { type: 'string', enum: ['me', 'server'], description: 'Who does the agent stations. Omit to let the server choose.' },
      },
      required: ['line', 'request'],
    },
    call: async (a, project, ctx) => {
      const line = resolveLine(String(a.line), project.ctx);
      ctx.guard?.('run', line);
      if (a.stations_by !== undefined && a.stations_by !== 'me' && a.stations_by !== 'server') throw new UserError('stations_by must be "me" or "server"');
      const probe = depsAs(project, undefined, ctx);
      // On a shared server, prefer its own agents when it has any: a remote caller cannot change project files.
      const byServer = a.stations_by ? a.stations_by === 'server' : !!ctx.remote && !!ctx.canWork?.(probe);
      const run = startRun({
        ...runSetup(project, line),
        request: String(a.request ?? ''),
        params: (a.params as Record<string, string>) ?? {},
        host: !byServer,
        hostHarness: byServer ? undefined : 'mcp',
        auto: project.loaded.config.autonomy === 'auto',
        actor: ctx.actor ?? whoami(project.dir),
      });
      await go(project, ctx, run, (deps) => advance(run, deps));
      return stationView(project, ctx, run.id);
    },
  },
  {
    name: 'send_request',
    description:
      'Hand over a feature request, bug report or any other piece of work without choosing a line. It is sorted to the line that should handle it (or split into several runs, or attached to a run that already covers it), and worked on from there. Use this when the user just says what they need.',
    inputSchema: {
      type: 'object',
      properties: {
        request: { type: 'string', description: "What is needed, in the user's words, with every detail they gave." },
        ticket: { type: 'string', description: 'Optional ticket to take the request from and report back on, e.g. github:owner/repo#12.' },
      },
      required: ['request'],
    },
    call: async (a, project, ctx) => {
      if (ctx.request) {
        const run = await ctx.request(String(a.request ?? ''), str(a.ticket));
        return `${stationView(project, ctx, run.id)}

The request is being sorted. Call get_run with this run id to see which line took it; the runs it started are listed there.`;
      }
      // On one machine there is no shared inbox: the intake line does the same sorting.
      const line = resolveLine('starter/intake', project.ctx);
      const run = startRun({
        ...runSetup(project, line),
        request: String(a.request ?? ''),
        params: {},
        host: true,
        hostHarness: 'mcp',
        auto: project.loaded.config.autonomy === 'auto',
        actor: ctx.actor ?? whoami(project.dir),
      });
      await go(project, ctx, run, (deps) => advance(run, deps));
      return stationView(project, ctx, run.id);
    },
  },
  {
    name: 'get_run',
    description: 'Show where a run stands and what it needs next, including the work packet when a station is waiting for you.',
    inputSchema: { type: 'object', properties: runArg },
    call: async (a, project, ctx) => stationView(project, ctx, str(a.run)),
  },
  {
    name: 'read_artifact',
    description: 'Read a file a station produced (for example spec.md).',
    inputSchema: { type: 'object', properties: { ...runArg, name: { type: 'string' } }, required: ['name'] },
    call: async (a, project, ctx) => {
      const run = open(project, ctx, str(a.run));
      const name = String(a.name);
      const known = new Set(run.line.stations.flatMap((s) => [...(s.outputs ?? []), `${s.id}.log`]));
      if (!known.has(name)) throw new UserError(`"${name}" is not an artifact of this run. Artifacts: ${[...known].join(', ')}`);
      const file = artifactPath(run, name);
      if (!exists(file)) throw new UserError(`"${name}" has not been produced yet.`);
      return fs.readFileSync(file, 'utf8');
    },
  },
  {
    name: 'complete_station',
    description: 'Report that you finished the station the run was waiting on. Pass each output file as text unless you already wrote it to the path in the packet.',
    inputSchema: {
      type: 'object',
      properties: {
        ...runArg,
        outputs: { type: 'object', additionalProperties: { type: 'string' }, description: 'Output file name -> full content.' },
        verdict: { type: 'string', enum: ['APPROVE', 'REVISE'], description: 'Only for stations that judge work.' },
      },
    },
    call: async (a, project, ctx) => {
      const run = open(project, ctx, str(a.run));
      ctx.guard?.('run', run.line);
      await go(project, ctx, run, (deps) =>
        completeHostStation(run, deps, {
          outputs: (a.outputs as Record<string, string>) ?? {},
          verdict: a.verdict as 'APPROVE' | 'REVISE' | undefined,
        }),
      );
      return stationView(project, ctx, run.id);
    },
  },
  {
    name: 'decide_gate',
    description: 'Record a human decision at an approval gate. Call this only after the user has explicitly approved or rejected; never decide for them.',
    inputSchema: {
      type: 'object',
      properties: {
        ...runArg,
        decision: { type: 'string', enum: ['approve', 'reject'] },
        feedback: { type: 'string', description: 'Required when rejecting: what should change, in the user\'s words.' },
      },
      required: ['decision'],
    },
    call: async (a, project, ctx) => {
      const run = open(project, ctx, str(a.run));
      const decision = a.decision;
      if (decision !== 'approve' && decision !== 'reject') throw new UserError('decision must be approve or reject');
      ctx.guardDecision?.(run);
      await go(project, ctx, run, (deps) => decide(run, deps, decision, str(a.feedback)));
      return stationView(project, ctx, run.id);
    },
  },
];

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export interface McpRequest {
  jsonrpc: '2.0';
  id?: number | string | null;
  method: string;
  params?: Record<string, unknown>;
}

export async function handleMcp(msg: McpRequest, projectDir: string, ctx: McpContext = {}): Promise<Record<string, unknown> | undefined> {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result });
  const error = (code: number, message: string) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
  const isNotification = msg.id === undefined;
  switch (msg.method) {
    case 'initialize': {
      const asked = String(msg.params?.protocolVersion ?? '');
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'assembly-line', version: '0.2.0' },
        instructions:
          'Runs work through gated lines. Start with list_lines, then start_run. After each call, the reply says what the run needs next. Ask the user before decide_gate.',
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return error(-32602, `Unknown tool: ${String(msg.params?.name)}`);
      try {
        const text = await tool.call((msg.params?.arguments as Record<string, unknown>) ?? {}, openProject(projectDir), ctx);
        return reply({ content: [{ type: 'text', text }] });
      } catch (e) {
        const text = e instanceof UserError ? e.message : `Internal error: ${(e as Error).stack ?? e}`;
        return reply({ content: [{ type: 'text', text }], isError: true });
      }
    }
    default:
      return isNotification ? undefined : error(-32601, `Method not found: ${msg.method}`);
  }
}

export function serveMcp(projectDir: string): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin });
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    chain = chain.then(async () => {
      let out: Record<string, unknown> | undefined;
      try {
        out = await handleMcp(JSON.parse(line) as McpRequest, projectDir);
      } catch (e) {
        out = { jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${(e as Error).message}` } };
      }
      if (out) process.stdout.write(JSON.stringify(out) + '\n');
    });
  });
  return new Promise((resolve) => rl.on('close', () => void chain.then(resolve)));
}
