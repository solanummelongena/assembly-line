import fs from 'node:fs';
import readline from 'node:readline';
import { depsFor, describeLine, describeRun, listRunnable, openProject, type Project } from './app.js';
import { completeHostStation, currentStation, decide, advance, startRun } from './engine.js';
import { resolveLine } from './line.js';
import { artifactPath, loadRun, packetPath } from './store.js';
import { UserError, exists, whoami } from './util.js';

// A small Model Context Protocol server over stdio, so chat apps without a
// shell can drive runs. The app's own model does the agent stations: it reads
// the work packet, then hands the outputs back as text.

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  call: (args: Record<string, unknown>, project: Project) => Promise<string>;
}

const runArg = { run: { type: 'string', description: 'Run id or a unique part of it. Omit for the most recent run.' } };

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function stationView(project: Project, runId?: string): string {
  const run = loadRun(project.dir, runId);
  const st = currentStation(run);
  const parts = [describeRun(run)];
  if (run.status === 'awaiting-host' && st) {
    parts.push('', '--- work packet ---', fs.readFileSync(packetPath(run, st.id), 'utf8'));
    parts.push(
      'If you cannot write files yourself, pass each output as text to complete_station instead,',
      'and use read_artifact to read the inputs.',
    );
  }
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
    description: 'Start a work order on a line. You do the agent stations yourself: after starting, read the work packet returned and follow it.',
    inputSchema: {
      type: 'object',
      properties: {
        line: { type: 'string', description: 'Line name or template reference, from list_lines.' },
        request: { type: 'string', description: "What should be done, in the user's words." },
        params: { type: 'object', additionalProperties: { type: 'string' }, description: 'Parameter values for the line.' },
      },
      required: ['line', 'request'],
    },
    call: async (a, project) => {
      const line = resolveLine(String(a.line), project.ctx);
      const run = startRun({
        line,
        request: String(a.request ?? ''),
        params: (a.params as Record<string, string>) ?? {},
        projectDir: project.dir,
        host: true,
        hostHarness: 'mcp',
        actor: whoami(project.dir),
      });
      await advance(run, depsFor(project, run));
      return stationView(project, run.id);
    },
  },
  {
    name: 'get_run',
    description: 'Show where a run stands and what it needs next, including the work packet when a station is waiting for you.',
    inputSchema: { type: 'object', properties: runArg },
    call: async (a, project) => stationView(project, str(a.run)),
  },
  {
    name: 'read_artifact',
    description: 'Read a file a station produced (for example spec.md).',
    inputSchema: { type: 'object', properties: { ...runArg, name: { type: 'string' } }, required: ['name'] },
    call: async (a, project) => {
      const run = loadRun(project.dir, str(a.run));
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
    call: async (a, project) => {
      const run = loadRun(project.dir, str(a.run));
      await completeHostStation(run, depsFor(project, run), {
        outputs: (a.outputs as Record<string, string>) ?? {},
        verdict: a.verdict as 'APPROVE' | 'REVISE' | undefined,
      });
      return stationView(project, run.id);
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
    call: async (a, project) => {
      const run = loadRun(project.dir, str(a.run));
      if (a.decision !== 'approve' && a.decision !== 'reject') throw new UserError('decision must be approve or reject');
      await decide(run, depsFor(project, run), a.decision, str(a.feedback));
      return stationView(project, run.id);
    },
  },
];

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

interface Request {
  jsonrpc: '2.0';
  id?: number | string | null;
  method: string;
  params?: Record<string, unknown>;
}

export async function handleMcp(msg: Request, projectDir: string): Promise<Record<string, unknown> | undefined> {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result });
  const error = (code: number, message: string) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
  const isNotification = msg.id === undefined;
  switch (msg.method) {
    case 'initialize': {
      const asked = String(msg.params?.protocolVersion ?? '');
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'assembly-line', version: '0.1.0' },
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
        const text = await tool.call((msg.params?.arguments as Record<string, unknown>) ?? {}, openProject(projectDir));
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
        out = await handleMcp(JSON.parse(line) as Request, projectDir);
      } catch (e) {
        out = { jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${(e as Error).message}` } };
      }
      if (out) process.stdout.write(JSON.stringify(out) + '\n');
    });
  });
  return new Promise((resolve) => rl.on('close', () => void chain.then(resolve)));
}
