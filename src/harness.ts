import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { Config, HarnessSpec, Tier, Workspace } from './types.js';
import { UserError, deepMerge, which } from './util.js';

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
    verified: 'flags checked against claude 2.1.346 --help',
  },
  codex: {
    label: 'Codex CLI',
    bin: ['codex'],
    family: 'openai',
    stdin: true,
    args: {
      base: ['exec'],
      read: ['--sandbox', 'read-only'],
      write: ['--sandbox', 'workspace-write'],
      model: ['--model', '{model}'],
      tail: ['-'],
    },
    skills_dir: '.agents/skills',
    verified: 'not checked against a real binary; correct in harnesses.definitions if needed',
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
}

export function buildArgv(spec: HarnessSpec, workspace: Workspace, model: string | undefined, prompt: string): string[] {
  const a = spec.args ?? {};
  const fill = (tpl: string[] | undefined, key: string, value: string) => (tpl ?? []).map((x) => x.split(`{${key}}`).join(value));
  return [
    ...(a.base ?? []),
    ...((workspace === 'write' ? a.write : a.read) ?? []),
    ...(model ? fill(a.model, 'model', model) : []),
    ...(a.tail ?? []),
    ...(spec.stdin ? [] : fill(a.prompt, 'prompt', prompt)),
  ];
}

export type Invoker = (req: InvokeRequest) => Promise<InvokeResult>;

/** Run a harness once, headless, and collect what it prints. */
export const invokeHarness: Invoker = (req) => {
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
    const child = spawn(bin, argv, { cwd: req.cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    let stdout = '';
    let stderr = '';
    let error: string | undefined;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      error = `stopped after ${Math.round(req.timeoutMs / 60000)} minutes without finishing`;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    }, req.timeoutMs);
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', (e) => {
      error = e.message;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0 && !error, stdout, stderr, exitCode: code, durationMs: Date.now() - started, argv, error, timedOut: timedOut || undefined });
    });
    child.stdin.on('error', () => {
      // the harness closed stdin early; its exit code tells the story
    });
    child.stdin.end(req.spec.stdin ? req.prompt : '');
  });
};
