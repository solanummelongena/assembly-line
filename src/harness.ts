import { spawn } from 'node:child_process';
import { OWN_GROUP, stop, track } from './proc.js';
import fs from 'node:fs';
import type { Config, HarnessSpec, Tier, Usage, UsageSpec, Workspace } from './types.js';
import { cloudKey, invokeCloud } from './cloud.js';
import { UserError, collect, deepMerge, which } from './util.js';

/**
 * How to drive each agent CLI without a person at the keyboard.
 * These are data, not code, so a team can correct or add one in config
 * (`harnesses.definitions`) when a CLI changes its flags.
 */
export const BUILTIN_HARNESSES: Record<string, HarnessSpec> = {
  'claude-code': {
    label: 'Claude Code',
    bin: ['claude'],
    family: 'anthropic',
    stdin: true,
    args: {
      base: ['-p'],
      read: [],
      write: ['--permission-mode', 'acceptEdits'],
      model: ['--model', '{model}'],
    },
    tiers: { strong: 'opus', standard: 'sonnet', fast: 'haiku' },
    skills_dir: '.claude/skills',
    verified: 'flags checked against claude 2.1.346 --help, and real runs',
    usage: {
      args: ['--output-format', 'json'],
      format: 'json',
      reply: 'result',
      error: 'is_error',
      cost_usd: 'total_cost_usd',
      input_tokens: ['usage.input_tokens', 'usage.cache_read_input_tokens', 'usage.cache_creation_input_tokens'],
      output_tokens: ['usage.output_tokens'],
    },
  },
  codex: {
    label: 'Codex CLI',
    bin: ['codex'],
    family: 'openai',
    stdin: true,
    args: {
      base: ['exec', '--skip-git-repo-check'],
      read: ['--sandbox', 'read-only'],
      write: ['--sandbox', 'workspace-write'],
      model: ['--model', '{model}'],
      tail: ['-'],
    },
    skills_dir: '.agents/skills',
    verified: 'flags checked against codex-cli 0.177.3 exec --help; not run (no account here)',
  },
  cursor: {
    label: 'Cursor CLI',
    bin: ['cursor-agent', 'agent'],
    args: {
      base: ['-p', '--output-format', 'text'],
      read: [],
      write: ['--force'],
      model: ['--model', '{model}'],
      prompt: ['{prompt}'],
    },
    skills_dir: '.cursor/skills',
    verified: 'not checked against a real binary; correct in harnesses.definitions if needed',
  },
  gemini: {
    label: 'Gemini CLI',
    bin: ['gemini'],
    family: 'google',
    args: {
      read: [],
      write: ['--approval-mode', 'auto_edit'],
      model: ['-m', '{model}'],
      prompt: ['-p', '{prompt}'],
    },
    skills_dir: '.agents/skills',
    verified: 'flags checked against gemini 0.73.0 --help',
  },
  pi: {
    label: 'pi',
    bin: ['pi'],
    args: {
      base: ['-p', '--no-session'],
      read: ['--tools', 'read,grep,find,ls'],
      write: [],
      model: ['--model', '{model}'],
      prompt: ['{prompt}'],
    },
    skills_dir: '.agents/skills',
    verified: 'flags checked against pi 0.73.1 --help',
  },
  opencode: {
    label: 'OpenCode',
    bin: ['opencode'],
    args: {
      base: ['run'],
      read: ['--agent', 'plan'],
      write: ['--auto'],
      model: ['-m', '{model}'],
      prompt: ['{prompt}'],
    },
    skills_dir: '.agents/skills',
    verified: 'flags checked against opencode 1.19.6 run --help',
  },
  'cursor-cloud': {
    label: 'Cursor cloud agent',
    bin: [],
    args: {},
    cloud: {
      base_url: 'https://api.cursor.com',
      key_env: 'CURSOR_API_KEY',
      auth: 'bearer',
      start: {
        path: '/v0/agents',
        body: {
          prompt: { text: '{prompt}' },
          source: { repository: '{repo}', ref: '{ref}' },
          target: { branchName: '{branch}', autoCreatePr: false },
          model: '{model}',
        },
      },
      id: 'id',
      poll: { path: '/v0/agents/{id}', interval_seconds: 20 },
      status: 'status',
      done: ['FINISHED'],
      failed: ['ERROR', 'EXPIRED'],
      branch: 'target.branchName',
      link: 'target.url',
      summary: 'summary',
      reply: { path: '/v0/agents/{id}/conversation', text: 'messages.*.text', where: { type: 'assistant_message' } },
    },
    verified: 'written from the published v0 API reference; not run against the live service',
  },
};

/** Harnesses that only make sense as a front door: assembly-line installs skills for them but does not launch them. */
export const FRONT_DOOR_ONLY: Record<string, { label: string; skills_dir: string }> = {
  antigravity: { label: 'Antigravity', skills_dir: '.agents/skills' },
  agents: { label: 'Any agent that reads .agents/skills', skills_dir: '.agents/skills' },
};

/** `host` is the session driving the run; `mock` is a stand-in used for demos and tests. */
export const RESERVED = new Set(['host', 'auto', 'mock']);

export function harnessSpecs(cfg: Config): Record<string, HarnessSpec> {
  const out: Record<string, HarnessSpec> = structuredClone(BUILTIN_HARNESSES);
  for (const [id, def] of Object.entries(cfg.harnesses.definitions ?? {})) {
    if (RESERVED.has(id)) throw new UserError(`"${id}" is a reserved name and cannot be defined as a harness`);
    const merged = deepMerge(out[id] ?? ({ bin: [], args: {} } as HarnessSpec), def);
    if (merged.cloud) {
      const c = merged.cloud;
      for (const k of ['base_url', 'key_env', 'id', 'status'] as const) {
        if (typeof c[k] !== 'string' || !c[k]) throw new UserError(`Cloud harness "${id}" needs "cloud.${k}"`);
      }
      if (!c.start?.path || !c.poll?.path || !Array.isArray(c.done) || c.done.length === 0) {
        throw new UserError(`Cloud harness "${id}" needs "cloud.start.path", "cloud.poll.path" and a "cloud.done" list of statuses`);
      }
      out[id] = merged;
      continue;
    }
    if (!Array.isArray(merged.bin) || merged.bin.length === 0) {
      throw new UserError(`Harness "${id}" needs "bin": the command to run`);
    }
    if (!merged.stdin && !merged.args.prompt?.some((a) => a.includes('{prompt}'))) {
      throw new UserError(`Harness "${id}" needs "stdin: true" or an "args.prompt" containing {prompt}`);
    }
    out[id] = merged;
  }
  return out;
}

export function findBinary(spec: HarnessSpec): string | undefined {
  for (const b of spec.bin) {
    const hit = b.includes('/') ? (fs.existsSync(b) ? b : undefined) : which(b);
    if (hit) return hit;
  }
  return undefined;
}

/** Can this harness be used right now: its command is installed, or its API key is set. */
export function isReady(spec: HarnessSpec | undefined): boolean {
  if (!spec) return false;
  return spec.cloud ? !!cloudKey(spec.cloud) : !!findBinary(spec);
}

export function isAllowed(cfg: Config, id: string): boolean {
  return !cfg.harnesses.allow || cfg.harnesses.allow.includes(id);
}

/** The lab behind a model name, for harnesses that can run several labs' models. */
export function familyOfModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const m = model.toLowerCase();
  const rules: [RegExp, string][] = [
    [/(^|[/:-])(claude|opus|sonnet|haiku|fable|mythos)/, 'anthropic'],
    [/(^|[/:-])(gpt|o[1-9]|codex|chatgpt)/, 'openai'],
    [/(^|[/:-])(gemini|gemma)/, 'google'],
    [/(^|[/:-])grok/, 'xai'],
    [/(^|[/:-])(llama|muse)/, 'meta'],
    [/(^|[/:-])(mistral|codestral|devstral)/, 'mistral'],
    [/(^|[/:-])deepseek/, 'deepseek'],
    [/(^|[/:-])(qwen)/, 'alibaba'],
    [/(^|[/:-])(kimi|moonshot)/, 'moonshot'],
    [/(^|[/:-])(glm)/, 'zhipu'],
  ];
  for (const [re, family] of rules) if (re.test(m)) return family;
  return undefined;
}

export function familyOf(spec: HarnessSpec | undefined, model: string | undefined): string | undefined {
  return spec?.family ?? familyOfModel(model);
}

export function modelForTier(spec: HarnessSpec | undefined, tier: Tier | undefined): string | undefined {
  return tier ? spec?.tiers?.[tier] : undefined;
}

export interface InvokeRequest {
  harness: string;
  spec: HarnessSpec;
  prompt: string;
  cwd: string;
  workspace: Workspace;
  model?: string;
  timeoutMs: number;
  /** Branch a cloud agent should push its work to. */
  branch?: string;
  /** Fires when the run is cancelled while this call is in flight. */
  signal?: AbortSignal;
}

export interface InvokeResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  argv: string[];
  /** Set when the process could not be started or was stopped for running too long. */
  error?: string;
  timedOut?: boolean;
  /** Cost and tokens, when the harness reports them. */
  usage?: Usage;
}

/**
 * Read a CLI's structured output: the final message, whether it failed, and what it used.
 * Returns nothing when the output is not in the expected shape, so the caller can fall
 * back to treating it as plain text.
 */
export function parseUsage(spec: UsageSpec, stdout: string): { reply: string; failed: boolean; usage: Usage } | undefined {
  let events: unknown[];
  try {
    events = spec.format === 'jsonl' ? stdout.split('\n').filter((l) => l.trim().startsWith('{')).map((l) => JSON.parse(l)) : [JSON.parse(stdout)];
  } catch {
    return undefined;
  }
  if (events.length === 0) return undefined;
  // In jsonl a path may be written `<event type>:<path>` to read only events of that type.
  const read = (path: string): unknown[] => {
    const at = spec.format === 'jsonl' ? path.indexOf(':') : -1;
    const type = at > 0 ? path.slice(0, at) : undefined;
    const rest = at > 0 ? path.slice(at + 1) : path;
    return events.filter((e) => !type || (e as { type?: string })?.type === type).flatMap((e) => collect(e, rest));
  };
  const replies = read(spec.reply).filter((v): v is string => typeof v === 'string');
  if (replies.length === 0) return undefined;
  const add = (paths: string[] | undefined) => {
    const nums = (paths ?? []).flatMap(read).filter((v): v is number => typeof v === 'number');
    return nums.length ? nums.reduce((a, b) => a + b, 0) : undefined;
  };
  const cost = spec.cost_usd ? read(spec.cost_usd).filter((v): v is number => typeof v === 'number') : [];
  return {
    reply: replies[replies.length - 1]!,
    failed: spec.error ? read(spec.error).some((v) => v === true) : false,
    usage: { costUsd: cost.length ? cost.reduce((a, b) => a + b, 0) : undefined, inputTokens: add(spec.input_tokens), outputTokens: add(spec.output_tokens) },
  };
}

export function buildArgv(spec: HarnessSpec, workspace: Workspace, model: string | undefined, prompt: string): string[] {
  const a = spec.args ?? {};
  const fill = (tpl: string[] | undefined, key: string, value: string) => (tpl ?? []).map((x) => x.split(`{${key}}`).join(value));
  return [
    ...(a.base ?? []),
    ...((workspace === 'write' ? a.write : a.read) ?? []),
    ...(spec.usage?.args ?? []),
    ...(model ? fill(a.model, 'model', model) : []),
    ...(a.tail ?? []),
    ...(spec.stdin ? [] : fill(a.prompt, 'prompt', prompt)),
  ];
}

export type Invoker = (req: InvokeRequest) => Promise<InvokeResult>;

/** Run a harness once, headless, and collect what it prints. */
export const invokeHarness: Invoker = (req) => {
  if (req.spec.cloud) return invokeCloud(req);
  const bin = findBinary(req.spec);
  const argv = buildArgv(req.spec, req.workspace, req.model, req.prompt);
  const started = Date.now();
  if (!bin) {
    return Promise.resolve({
      ok: false, stdout: '', stderr: '', exitCode: null, durationMs: 0, argv,
      error: `${req.spec.label ?? req.harness} is not installed (looked for: ${req.spec.bin.join(', ')})`,
    });
  }
  return new Promise((resolve) => {
    const child = spawn(bin, argv, { cwd: req.cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env, ...OWN_GROUP });
    track(child);
    let stdout = '';
    let stderr = '';
    let error: string | undefined;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      error = `stopped after ${Math.round(req.timeoutMs / 60000)} minutes without finishing`;
      stop(child, 'SIGTERM');
      setTimeout(() => stop(child), 5000).unref();
    }, req.timeoutMs);
    const onAbort = () => {
      error = 'stopped because the run was cancelled';
      stop(child, 'SIGTERM');
      setTimeout(() => stop(child), 5000).unref();
    };
    if (req.signal?.aborted) onAbort();
    req.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', (e) => {
      error = e.message;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
      const parsed = req.spec.usage ? parseUsage(req.spec.usage, stdout) : undefined;
      if (parsed?.failed && !error) error = parsed.reply.trim().split('\n').slice(-3).join(' ') || 'the harness reported an error';
      resolve({
        ok: code === 0 && !error, stdout: parsed ? parsed.reply : stdout, stderr, exitCode: code,
        durationMs: Date.now() - started, argv, error, timedOut: timedOut || undefined, usage: parsed?.usage,
      });
    });
    child.stdin.on('error', () => {
      // the harness closed stdin early; its exit code tells the story
    });
    child.stdin.end(req.spec.stdin ? req.prompt : '');
  });
};
