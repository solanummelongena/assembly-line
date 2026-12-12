// Shared types. The vocabulary:
//   line     - a pipeline, defined in YAML
//   station  - one step of a line (agent work, a shell check, or a human decision)
//   run      - one work order moving down a line
//   catalog  - a folder or git repo of shareable line templates plus an optional policy
//   harness  - an agent CLI (Claude Code, Codex, Cursor, pi, ...) that can do a station

export type StationKind = 'agent' | 'shell' | 'human' | 'line' | 'handoff';
export type Workspace = 'none' | 'read' | 'write';
export type GateKind = 'approval' | 'required-approval' | 'when-asked';
export type Tier = 'strong' | 'standard' | 'fast';

export interface OnFail {
  goto: string;
  max_attempts?: number;
}

export interface Station {
  id: string;
  name?: string;
  kind: StationKind;
  /** Routing role for agent stations, e.g. planner, implementer, reviewer, mechanical. */
  role?: string;
  /** Markdown instructions. `prompt` (a file path) is read into this at load time. */
  instructions?: string;
  prompt?: string;
  inputs?: string[];
  outputs?: string[];
  /** Skills whose instructions are handed to whoever does the station: a name this project has, or `<catalog>/<name>`. */
  skills?: string[];
  workspace?: Workspace;
  /** Shell stations: the command to run in the project directory. */
  run?: string;
  /**
   * Handoff stations: the artifact that holds a `route` block naming the line to start a
   * new run on, with the request and parameters to give it.
   */
  route?: string;
  /** Handoff stations: the lines a request may be sent to, as names or patterns. Empty means any. */
  allow?: string[] | string;
  /** Line stations: reference to another line, expanded in place at load time. */
  line?: string;
  with?: Record<string, string>;
  /**
   * Human sign-off after the station's work is done. `when-asked` stops for a person only
   * if the station's output has a line starting `ASK:`.
   */
  gate?: GateKind;
  /** Agent must end with `VERDICT: APPROVE` or `VERDICT: REVISE`. */
  verdict?: boolean;
  /** Must not be judged by the builder's own context; see routing.independence. */
  independent?: boolean;
  on_fail?: OnFail;
  timeout_minutes?: number;
  /** Lines that extend this one may not remove, replace or update the station. */
  locked?: boolean;
  /**
   * Different wording for particular models. Keys are `model:<glob>`, a harness id or a
   * model family (anthropic, openai, ...); the most specific match wins.
   */
  variants?: Record<string, Variant>;
  /** Verdict stations: how many separate reviewers judge the work. */
  reviewers?: number;
  /** With several reviewers: all must approve (default), a majority, or any one. */
  pass?: 'all' | 'majority' | 'any';
  /**
   * An artifact holding a step list (a fenced `steps` block, or a YAML/JSON file). The
   * station is dispatched once per step, each routed by the step's own role.
   */
  each?: string;
  /** With `each`: how many steps may be worked on at the same time, where the plan says they do not depend on each other. Default 1. */
  at_once?: number;
  /**
   * Stations next to each other that carry the same name here are done at the same time.
   * The run moves on when all of them have passed.
   */
  parallel?: string;
  /**
   * Shell stations: run this check again after the main branch was merged into the run's
   * branch. Default: yes for a check that sends work back (`on_fail`), no otherwise.
   */
  recheck?: boolean;
  /** Which line definition the station came from (set by the loader). */
  origin?: string;
}

export interface Variant {
  instructions?: string;
  prompt?: string;
  append_instructions?: string;
}

/** One entry of a step list: a slice of a station's work that can go to its own model. */
export interface Step {
  title: string;
  detail?: string;
  role?: string;
  /**
   * The steps (counted from 0) that must be finished before this one. Unset: the step
   * before it. Steps whose needs are met can be done at the same time.
   */
  after?: number[];
}

export interface ParamDecl {
  description?: string;
  default?: string;
  required?: boolean;
}

export type PatchOp =
  | { insert: { after?: string; before?: string; station: Station } }
  | { remove: string }
  | { update: { id: string; set?: Partial<Station>; append_instructions?: string } }
  | { replace: { id: string; station: Station } };

/** A line file as written on disk. */
export interface LineDoc {
  name?: string;
  version?: string;
  description?: string;
  audience?: string[];
  owner?: string;
  tags?: string[];
  extends?: string;
  forked_from?: string;
  /** Where runs of this line stand in a shared server's queue unless told otherwise. */
  priority?: Priority;
  /** Where runs of this line work, whatever the project's setting: `shared` for a line that changes no files. */
  checkout?: 'shared' | 'per-run' | 'none';
  params?: Record<string, ParamDecl>;
  with?: Record<string, string>;
  stations?: Station[];
  patch?: PatchOp[];
}

/** A line after extends, patches and sub-lines are resolved. */
export interface ResolvedLine {
  name: string;
  version?: string;
  description?: string;
  audience?: string[];
  owner?: string;
  tags?: string[];
  checkout?: 'shared' | 'per-run' | 'none';
  priority?: Priority;
  /** Where it was loaded from, e.g. `local:my-feature` or `starter/software-feature`. */
  ref: string;
  /** Chain of line refs this one extends, nearest first. */
  lineage: string[];
  params: Record<string, ParamDecl>;
  /** Values supplied by `with:` blocks along the extends chain. */
  values: Record<string, string>;
  stations: Station[];
}

export interface Route {
  /** A harness id, `auto` (first installed, allowed harness) or `host` (the session driving the run). */
  harness?: string;
  model?: string;
  tier?: Tier;
  fallback?: Route[];
  /** Used instead of this route once the station has failed `escalate_after` times. */
  escalate?: Route;
  escalate_after?: number;
}

export type Independence = 'fresh-context' | 'prefer-cross-family' | 'require-cross-family';

export interface HarnessArgs {
  base?: string[];
  read?: string[];
  write?: string[];
  /** Template containing `{model}`; added only when a model is chosen. */
  model?: string[];
  /** Template containing `{prompt}`; omit when the prompt goes to stdin. */
  prompt?: string[];
  tail?: string[];
}

export interface HarnessSpec {
  label?: string;
  /** Executable names to look for on PATH, in order. */
  bin: string[];
  /** The lab whose models it runs, when it runs only one lab's. */
  family?: string;
  stdin?: boolean;
  args: HarnessArgs;
  tiers?: Partial<Record<Tier, string>>;
  /** Where project-level Agent Skills go for this harness. */
  skills_dir?: string;
  /** How the flags above were checked; shown by `asm doctor`. */
  verified?: string;
  /** How to read cost and token counts out of the CLI's structured output. */
  usage?: UsageSpec;
  /** Set for a hosted agent reached over HTTP instead of a local command. */
  cloud?: CloudSpec;
}

export interface UsageSpec {
  /** Extra arguments that make the CLI print structured output. */
  args: string[];
  format: 'json' | 'jsonl';
  /** Where the final message is. In jsonl, `<event type>:<path>`; the last match wins. */
  reply: string;
  /** Path to a true/false field that marks a failed call. */
  error?: string;
  cost_usd?: string;
  /** Paths to token counts; all matches are added up. `*` matches any key. */
  input_tokens?: string[];
  output_tokens?: string[];
}

/** What one call to a harness used. */
export interface Usage {
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** True when the cost was worked out from token counts and the `pricing` table. */
  estimated?: boolean;
}

/**
 * A hosted coding agent: start a job on a git repository, poll until it ends, then
 * collect its reply and the branch it pushed. Strings may use {prompt}, {repo},
 * {repo_slug}, {ref}, {branch}, {model} and {id}.
 */
export interface CloudSpec {
  base_url: string;
  /** Environment variable that holds the API key. */
  key_env: string;
  auth?: 'bearer' | 'basic';
  /** Send the key in this header instead of Authorization. */
  auth_header?: string;
  start: { path: string; body: unknown };
  /** Path to the job id in the start response. */
  id: string;
  poll: { path: string; interval_seconds?: number };
  /** Path to the job status in the poll response. */
  status: string;
  done: string[];
  failed?: string[];
  /** Path in the poll response to the branch the agent pushed. */
  branch?: string;
  /** Path in the poll response to a page a person can open. */
  link?: string;
  /** Path in the poll response to a summary, used when there is no reply to fetch. */
  summary?: string;
  /** A second request that returns the agent's messages. */
  reply?: { path: string; text: string; where?: Record<string, string> };
}

export interface CatalogEntry {
  name: string;
  /** A local path or a git URL. */
  source: string;
  ref?: string;
}

export interface Config {
  autonomy: 'gated' | 'auto';
  routing: {
    default: Route;
    roles: Record<string, Route>;
    independence: Independence;
  };
  harnesses: {
    prefer: string[];
    allow?: string[];
    definitions: Record<string, Partial<HarnessSpec>>;
  };
  limits: {
    max_attempts: number;
    station_timeout_minutes: number;
    /** When every candidate harness is rate limited: how many times to wait and try again. */
    rate_limit_retries: number;
    rate_limit_wait_minutes: number;
    /** On a shared server: how many runs with their own checkout are worked on at once, per project. Default 3. */
    concurrent_runs?: number;
    /** On a shared server: how many runs of a line are worked on at once, by line name pattern, e.g. `{ bug-fix: 1, "*": 2 }`. */
    per_line?: Record<string, number>;
    /** On a shared server: how many runs started by one person are worked on at once. */
    per_person?: number;
    /** Stop a run once the harnesses report it has cost this much, in US dollars. */
    run_budget_usd?: number;
    /** Stop starting agent work in this project once today's runs have cost this much. */
    daily_budget_usd?: number;
  };
  /** Whether each run works in a checkout of its own. */
  checkout?: CheckoutSettings;
  /** US dollars per million tokens, by model name pattern, for harnesses that report tokens but not cost. */
  pricing: Record<string, { input: number; output: number }>;
  /** Shell commands run around stations. A failing `before_station` hook stops the run. */
  hooks: Partial<Record<HookEvent, string[]>>;
  /** Chat and ticket systems. Secrets are named by environment variable, never written here. */
  connectors?: Connectors;
  catalogs: CatalogEntry[];
}

export interface Connectors {
  slack?: {
    /** Environment variable holding an incoming-webhook address. Enough for notifications. */
    webhook_env?: string;
    /** Environment variable holding a bot token. With `channel`, messages carry Approve and Reject buttons. */
    token_env?: string;
    channel?: string;
    api_url?: string;
  };
  github?: { token_env?: string; api_url?: string };
  jira?: { base_url: string; email_env?: string; token_env?: string };
  linear?: { key_env?: string; api_url?: string };
  /** Comment on the run's ticket when it waits at a gate or finishes. On unless set to false. */
  comment_on_ticket?: boolean;
}

/** The ticket a run was started from. */
export interface Ticket {
  kind: 'github' | 'jira' | 'linear';
  /** As the person wrote it: `owner/repo#12`, `KEY-1`, `ENG-1`. */
  ref: string;
  title: string;
  url?: string;
  /** The ticket system's own id, when comments need it. */
  id?: string;
}

export type HookEvent = 'before_station' | 'after_station' | 'on_gate' | 'on_finish';

export interface Target {
  harness: string;
  model?: string;
  family?: string;
  /** For independent stations: how independence from the builder was achieved. */
  independence?: 'cross-family' | 'fresh-context' | 'same-session';
  /** A hosted agent: it works in its own clone and cannot read this machine's files. */
  cloud?: boolean;
  notes: string[];
}

export type RunStatus = 'running' | 'awaiting-approval' | 'awaiting-host' | 'done' | 'failed' | 'cancelled';
export type StationStatus = 'pending' | 'running' | 'done' | 'failed';

export interface StationState {
  status: StationStatus;
  /** How many times the station's work has been started. */
  attempts: number;
  /** How many times the station has sent the run back to an earlier station. */
  failures: number;
  target?: Target;
  /** Every reviewer, when a station is judged by several. */
  targets?: Target[];
  /** Steps finished in the current attempt of an `each` station. */
  stepsDone?: number;
  /** Which steps those are (counted from 0), when they were not done in order. */
  stepsFinished?: number[];
  startedAt?: string;
  endedAt?: string;
  note?: string;
  /** Questions the station put to a person (lines starting `ASK:` in its output). */
  asked?: string[];
  /** What the station's calls cost, where the harness reports it. */
  cost?: Usage;
}

export interface Feedback {
  from: string;
  text: string;
}

export interface RunState {
  id: string;
  line: ResolvedLine;
  request: string;
  params: Record<string, string>;
  projectDir: string;
  status: RunStatus;
  /** Index into line.stations of the station being worked on. */
  cursor: number;
  /** `work`: the station still has to do its job. `gate`: the job is done, a human must sign off. */
  phase: 'work' | 'gate';
  stations: Record<string, StationState>;
  /** Feedback waiting to be handed to a station, keyed by station id. */
  feedback: Record<string, Feedback[]>;
  options: {
    host: boolean;
    hostHarness?: string;
    auto: boolean;
    /** Overrides routing.default.harness for this run only. */
    harness?: string;
  };
  failure?: string;
  /** Running total of what the harnesses reported for this run. */
  cost?: Usage;
  /** The ticket this run was started from, if any. */
  ticket?: Ticket;
  /** The run's own checkout, when it has one. Stations work there instead of in the project folder. */
  checkout?: RunCheckout;
  /** The run whose handoff station started this one. */
  parent?: { run: string; station: string };
  /** Runs this one started through a handoff station. */
  children?: { run: string; line: string; station: string }[];
  /** The run that already covers this request, when a handoff station found one instead of starting another. */
  duplicateOf?: { run: string; line: string };
  /** Where it stands in a shared server's queue. Default `normal`. */
  priority?: Priority;
  /** Set by a shared server for a request that came in through its inbox. */
  origin?: 'inbox';
  /** The skills its stations use, as they were when the run started. Keyed by the name the line uses. */
  skills?: Record<string, RunSkill>;
  /** Set once the on_finish hooks have run for the current outcome. */
  finishNotified?: boolean;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export interface CheckoutSettings {
  /** `shared`: every run works in the project folder (default). `per-run`: each run gets a git worktree and branch of its own. */
  mode?: 'shared' | 'per-run';
  /** What a run's checkout starts from: a branch, tag or commit. Default: the last commit (HEAD). */
  base?: string;
  /** A command run once in a new checkout before the first station, for example `npm ci`. */
  setup?: string;
  /** Leave the checkout on disk when the run finishes. */
  keep?: boolean;
  /**
   * Before a run finishes, merge what has landed on the branch it started from into its
   * own branch and run its checks again. Clashes go back to the station that built the work.
   */
  update?: boolean;
  /** `branch` (default): the run ends with its work on its own branch. `merge`: also bring the branch it started from up to it. */
  when_done?: 'branch' | 'merge';
  /** Folder the checkouts are made in. Default: under the asm home folder, outside the project. */
  root?: string;
}

export interface RunCheckout {
  /** Where stations work: the project's folder inside the checkout. */
  dir: string;
  /** The top of the checkout (the git worktree). */
  root: string;
  branch: string;
  /** The commit it started from. */
  base: string;
  baseRef: string;
  /** The branch the run started from, when it started from one. Updating and merging follow it. */
  baseBranch?: string;
  /** How many times that branch was merged into the run's branch. */
  syncs?: number;
  /** Bring the run's branch up to date with the branch it started from before the run finishes. */
  update?: boolean;
  /** `merge`: when the run finishes, the branch it started from is moved up to the run's work. */
  whenDone?: 'branch' | 'merge';
  /** Files where the last update clashed with the run's own changes; the merge waits for them to be settled. */
  conflicts?: string[];
  setup?: string;
  /** False until the setup command has run. */
  ready?: boolean;
  /** The project had uncommitted changes when the run started; they are not in the checkout. */
  uncommitted?: boolean;
  /** Set when the run finished and its checkout was dealt with. */
  closed?: { branch?: string; commits: number; saved?: boolean; removed: boolean; problem?: string; merged?: string; notMerged?: string };
}

/** What a handoff station reads: where a request goes next. */
export interface HandoffRoute {
  line: string;
  request?: string;
  params?: Record<string, string>;
}

/** Everything a route file can say: start one or more runs, or point at a run that already covers the request. */
export interface HandoffPlan {
  routes: HandoffRoute[];
  duplicateOf?: string;
}

export type Priority = 'high' | 'normal' | 'low';

/** One skill as a run was given it. */
export interface RunSkill {
  /** `<catalog>/<name>`, or the bare name of a skill that exists only in this project. */
  ref: string;
  version?: string;
  hash: string;
  /** Where the skill's other files were when the run started. */
  dir?: string;
  /** The body of its SKILL.md. */
  text: string;
}

export interface RunEvent {
  ts: string;
  type: string;
  station?: string;
  actor?: string;
  data?: Record<string, unknown>;
}
