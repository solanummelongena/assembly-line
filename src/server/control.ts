import fs from 'node:fs';
import path from 'node:path';
import { currentStation } from '../engine.js';
import { listRunIds, loadRun, runDir } from '../store.js';
import type { Priority, RunEvent, RunState } from '../types.js';
import { UserError, exists } from '../util.js';

// The control page: one picture of every project on the server. What is being worked
// on, what waits and why, what a person has to look at, and what it has cost.
// Everything here is read from the runs' own files; the server adds what only it knows
// (its queue, and which runs it is working on right now).

/** When a run is worth a person's attention. Minutes unless the name says otherwise. */
export interface AttentionSettings {
  /** A run that has waited this long for a person. */
  waiting_minutes: number;
  /** A run being worked on with nothing recorded for this long. */
  quiet_minutes: number;
  /** A run that has stood in the queue this long. */
  queued_minutes: number;
  /** A station on this attempt or a later one. */
  sent_back: number;
  /** Spending that has reached this share of a budget. */
  budget_percent: number;
  /** How long a failed run, or one whose work could not be merged, stays on the list. */
  failed_days: number;
}

export const ATTENTION_DEFAULTS: AttentionSettings = { waiting_minutes: 120, quiet_minutes: 20, queued_minutes: 30, sent_back: 3, budget_percent: 80, failed_days: 3 };

export function checkAttention(raw: unknown, file: string): void {
  if (raw === undefined) return;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new UserError(`${file}: attention must be a mapping, for example "attention: { waiting_minutes: 60 }"`);
  for (const [key, value] of Object.entries(raw)) {
    if (!(key in ATTENTION_DEFAULTS)) throw new UserError(`${file}: attention has no setting "${key}" (${Object.keys(ATTENTION_DEFAULTS).join(', ')})`);
    if (typeof value !== 'number' || !(value > 0)) throw new UserError(`${file}: attention.${key} must be a number above 0`);
  }
}

/** How many days of spending the control page shows. */
export const DAYS = 14;
const RECENT = 6;

/** The day a moment falls on, on the server's own clock. Budgets are counted by that day. */
export function dayKey(at: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}

export interface Scanned {
  run: RunState;
  /** What the harnesses reported spending, by day. */
  days: Record<string, number>;
  /** The last few things recorded for the run, oldest first. */
  recent: RunEvent[];
  /** The last plan step reported done at the current station. */
  step?: { done: number; of: number };
}

/**
 * Reads every run of a project, and reads a run again only when its files have changed.
 * The control page asks every few seconds, and most runs are long finished.
 */
export class Scanner {
  private seen = new Map<string, { stamp: string; value: Scanned }>();

  scan(projectDir: string): Scanned[] {
    const out: Scanned[] = [];
    const live = new Set<string>();
    for (const id of listRunIds(projectDir)) {
      const dir = runDir(projectDir, id);
      const key = `${projectDir}\n${id}`;
      live.add(key);
      const stamp = ['run.json', 'events.jsonl']
        .map((name) => {
          try {
            const s = fs.statSync(path.join(dir, name));
            return `${s.mtimeMs}:${s.size}`;
          } catch {
            return '-';
          }
        })
        .join('|');
      const had = this.seen.get(key);
      if (had && had.stamp === stamp) {
        out.push(had.value);
        continue;
      }
      try {
        const value = read(projectDir, id);
        this.seen.set(key, { stamp, value });
        out.push(value);
      } catch {
        // A run that is being written this instant, or that is damaged, is left out this time round.
      }
    }
    for (const key of this.seen.keys()) if (key.startsWith(`${projectDir}\n`) && !live.has(key)) this.seen.delete(key);
    return out;
  }
}

function read(projectDir: string, id: string): Scanned {
  const run = loadRun(projectDir, id);
  const file = path.join(runDir(projectDir, id), 'events.jsonl');
  const days: Record<string, number> = {};
  const recent: RunEvent[] = [];
  let step: Scanned['step'];
  const st = currentStation(run);
  if (exists(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      let e: RunEvent;
      try {
        e = JSON.parse(line) as RunEvent;
      } catch {
        continue;
      }
      const cost = e.type === 'harness.finished' ? e.data?.costUsd : undefined;
      if (typeof cost === 'number') {
        const day = dayKey(new Date(e.ts));
        days[day] = (days[day] ?? 0) + cost;
      }
      if (e.type === 'station.started' && e.station === st?.id) step = undefined;
      if (e.type === 'step.done' && e.station === st?.id && typeof e.data?.step === 'number' && typeof e.data?.of === 'number') {
        step = { done: (step?.done ?? 0) + 1, of: e.data.of };
      }
      // Bookkeeping that says nothing about where the work stands.
      if (e.type === 'notify.sent' || e.type === 'hook.ran' || e.type === 'harness.finished') continue;
      recent.push(e);
      if (recent.length > RECENT) recent.shift();
    }
  }
  return { run, days, recent, step };
}

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const first = (text: unknown): string => String(text ?? '').split('\n')[0]!.trim();

/** One thing recorded for a run, in plain words. */
export function sayEvent(e: RunEvent): string {
  const d = e.data ?? {};
  const st = e.station ?? '';
  const who = e.actor ?? 'someone';
  switch (e.type) {
    case 'run.started':
      return `Started on ${String(d.line ?? 'its line').replace(/^local:/, '')}`;
    case 'station.started': {
      const by = [d.harness, d.model ? `(${String(d.model)})` : ''].filter(Boolean).join(' ');
      return `Started ${st}${by ? ` with ${by}` : d.command ? `: ${cut(first(d.command), 60)}` : ''}${typeof d.attempt === 'number' && d.attempt > 1 ? `, attempt ${d.attempt}` : ''}`;
    }
    case 'group.started':
      return `Started ${Array.isArray(d.stations) ? d.stations.join(', ') : 'a group of stations'} at the same time`;
    case 'station.done':
      return `Finished ${st}`;
    case 'station.verdict':
    case 'review.verdict':
      return `${st} judged the work: ${String(d.verdict ?? '').toLowerCase() === 'approve' ? 'approved' : 'changes needed'}`;
    case 'station.rejected':
      return `${st} sent the work back to ${String(d.goto ?? 'an earlier station')}`;
    case 'station.asked':
      return `${st} has a question for a person`;
    case 'steps.at-once':
      return `Steps ${Array.isArray(d.steps) ? d.steps.join(', ') : ''} of ${st} started at the same time`;
    case 'step.done':
      return `Step ${String(d.step)} of ${String(d.of)} done at ${st}${d.title ? `: ${cut(String(d.title), 60)}` : ''}`;
    case 'step.clashed':
      return `Step ${String(d.step)} at ${st} changed the same places as another step and is being redone`;
    case 'steps.in-sequence':
      return `Steps of ${st} are done one after the other`;
    case 'steps.missing':
      return `${st} found no step list and is done in one go`;
    case 'gate.waiting':
      return `Waiting for a person at ${st}`;
    case 'gate.approved':
      return `${who} approved ${st}`;
    case 'gate.rejected':
      return `${who} sent ${st} back`;
    case 'host.completed':
      return `${who} handed in ${st}`;
    case 'harness.failover':
      return `${st}: ${String(d.from ?? 'one harness')} could not do it, trying ${String(d.to ?? 'the next')}`;
    case 'harness.waiting':
      return `${st}: waiting for a rate limit to pass`;
    case 'budget.reached':
      return `Stopped at ${st}: a budget was reached`;
    case 'run.handoff':
      return `Handed on to ${Array.isArray(d.runs) ? `${d.runs.length} runs` : String(d.line ?? 'another line')}`;
    case 'run.duplicate':
      return 'Already covered by an open run; no new run started';
    case 'run.also-requested':
      return `${String(d.by ?? who)} asked for the same thing`;
    case 'run.priority':
      return `${who} set the priority to ${String(d.priority)}`;
    case 'run.updating':
    case 'checkout.updated':
      return d.state === 'conflict' ? `Clashed with ${String(d.from ?? 'the main branch')}; sent back to be settled` : `Brought up to date with ${String(d.from ?? 'the main branch')}`;
    case 'checkout.not-updated':
      return 'Could not be brought up to date with the main branch';
    case 'checkout.setup':
      return 'Set up its checkout';
    case 'checkout.reopened':
      return 'Its checkout was put back';
    case 'checkout.closed':
      return d.merged ? `Merged into ${String(d.merged)}` : d.branch ? `Work left on branch ${String(d.branch)}` : 'Checkout closed';
    case 'run.done':
      return 'Finished';
    case 'run.failed':
      return `Failed: ${cut(first(d.reason).replace(/\s*\(full output: .*$/, ''), 120)}`;
    case 'run.cancelled':
      return `Cancelled by ${who}`;
    case 'run.retried':
      return `Picked back up by ${who}`;
    case 'notify.failed':
      return 'A chat or ticket message could not be sent';
    default:
      return `${e.type.replace(/[.-]/g, ' ')}${st ? ` at ${st}` : ''}`;
  }
}

export type Footing = 'own' | 'shared' | 'light';

/** What the server knows about a run beyond its files. */
export interface Held {
  footing: Footing;
  /** Being worked on now, as opposed to waiting its turn. */
  started: boolean;
  /** For a run that waits: its place, and what it waits for. */
  position?: number;
  waiting?: number;
  why?: string;
}

export interface ProjectInput {
  name: string;
  scanned: Scanned[];
  /** Runs the server has queued or is working on, by run id. */
  held: Map<string, Held>;
  /** The last action on a run that did not go through, by run id. */
  problems: Map<string, string>;
  limits: { own: number; light: number; perLine?: Record<string, number>; perPerson?: number; runBudget?: number; dailyBudget?: number };
}

export interface ControlInput {
  now: Date;
  user: string;
  attention: AttentionSettings;
  projects: ProjectInput[];
  /** Whether this person may see a run at all. */
  visible: (run: RunState) => boolean;
  /** Whether they may change a run's priority, and decide its gate. */
  mayPrioritise: (run: RunState) => boolean;
  mayDecide: (run: RunState) => boolean;
  matches: (pattern: string, run: RunState) => boolean;
}

interface Brief {
  id: string;
  project: string;
  request: string;
  line: string;
  station?: string;
  status: string;
  created_by: string;
  priority: Priority;
  cost_usd?: number;
  updated_at: string;
  mine: boolean;
}

const minutesBetween = (from: string | undefined, now: Date): number => (from ? Math.max(0, Math.floor((now.getTime() - new Date(from).getTime()) / 60000)) : 0);

export function howLong(minutes: number): string {
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 60 * 48) return `${Math.floor(minutes / 60)} h${minutes % 60 && minutes < 600 ? ` ${minutes % 60} min` : ''}`;
  return `${Math.floor(minutes / 1440)} days`;
}

const money = (n: number): string => (n > 0 && n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);

/** Everything the control page shows, for one person. */
export function buildControl(input: ControlInput): Record<string, unknown> {
  const { now, attention: a } = input;
  const today = dayKey(now);
  const dayList: string[] = [];
  for (let i = DAYS - 1; i >= 0; i--) dayList.push(dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)));
  const attention: Record<string, unknown>[] = [];
  // `n` keeps things recorded in the same millisecond in the order they happened.
  const activity: { ts: string; n: number; project: string; run: string; request: string; text: string }[] = [];
  const totals = { working: 0, queued: 0, needs_person: 0, spent_today_usd: 0, daily_budget_usd: undefined as number | undefined, cost_reported: false };

  const projects = input.projects.map((p) => {
    const brief = (s: Scanned): Brief => ({
      id: s.run.id,
      project: p.name,
      request: cut(first(s.run.request), 160),
      line: s.run.line.name,
      station: currentStation(s.run)?.id,
      status: s.run.status,
      created_by: s.run.createdBy,
      priority: s.run.priority ?? 'normal',
      cost_usd: s.run.cost?.costUsd,
      updated_at: s.run.updatedAt,
      mine: s.run.createdBy === input.user,
    });
    const flag = (severity: 'stop' | 'wait', kind: string, text: string, since: string, s?: Scanned): void => {
      attention.push({ severity, kind, text, since, project: p.name, run: s ? brief(s) : undefined });
    };

    const working: Record<string, unknown>[] = [];
    const queue: Record<string, unknown>[] = [];
    const needs: Record<string, unknown>[] = [];
    const days: Record<string, number> = Object.fromEntries(dayList.map((d) => [d, 0]));
    const use = { own: 0, shared: 0, light: 0 };
    const byLine = Object.keys(p.limits.perLine ?? {}).map((pattern) => ({ pattern, limit: p.limits.perLine![pattern]!, working: 0 }));
    const byPerson = new Map<string, number>();
    let hiddenWorking = 0;
    let hiddenQueued = 0;
    let hiddenSpend = false;
    let costReported = false;

    for (const s of p.scanned) {
      const { run } = s;
      const held = p.held.get(run.id);
      const seen = input.visible(run);
      // How full the project is does not depend on who is looking.
      if (held?.started) {
        use[held.footing]++;
        const rule = byLine.find((l) => input.matches(l.pattern, run));
        if (rule) rule.working++;
        byPerson.set(run.createdBy, (byPerson.get(run.createdBy) ?? 0) + 1);
      }
      if (!seen) {
        if (held?.started) hiddenWorking++;
        else if (held) hiddenQueued++;
        if (Object.keys(s.days).some((d) => d in days)) hiddenSpend = true;
        continue;
      }
      for (const [day, usd] of Object.entries(s.days)) {
        if (day in days) days[day] = (days[day] ?? 0) + usd;
        costReported = true;
      }
      const st = currentStation(run);
      const ss = st ? run.stations[st.id] : undefined;
      const last = s.recent[s.recent.length - 1];
      const lastAt = last?.ts ?? run.updatedAt;
      const open = run.status === 'running' || run.status === 'awaiting-approval' || run.status === 'awaiting-host';
      const problem = p.problems.get(run.id);

      if (held?.started) {
        working.push({
          ...brief(s),
          since: ss?.startedAt ?? run.updatedAt,
          by: ss?.target ? [ss.target.harness, ss.target.model ? `(${ss.target.model})` : ''].filter(Boolean).join(' ') : st?.kind === 'shell' ? 'a command' : undefined,
          attempt: ss?.attempts,
          step: s.step,
          last: last ? { ts: last.ts, text: sayEvent(last) } : undefined,
        });
        const quiet = minutesBetween(lastAt, now);
        if (quiet >= a.quiet_minutes) flag('wait', 'quiet', `Nothing has been recorded for ${howLong(quiet)} while it is at ${st?.id ?? 'a station'}.`, lastAt, s);
      } else if (held) {
        queue.push({ ...brief(s), position: held.position, waiting: held.waiting, why: held.why, since: run.updatedAt, may_prioritise: input.mayPrioritise(run) });
        const stood = minutesBetween(run.updatedAt, now);
        if (stood >= a.queued_minutes) flag('wait', 'queued', `Has waited ${howLong(stood)} in the queue${held.why ? `: ${held.why}` : ''}.`, run.updatedAt, s);
      } else if (run.status === 'awaiting-approval' || run.status === 'awaiting-host') {
        const asked = !!ss?.asked?.length;
        const kind = run.status === 'awaiting-host' ? 'session' : asked ? 'answer' : 'sign-off';
        needs.push({ ...brief(s), kind, since: run.updatedAt, required: st?.gate === 'required-approval', may_decide: run.status === 'awaiting-approval' && input.mayDecide(run) });
        const waited = minutesBetween(run.updatedAt, now);
        if (waited >= a.waiting_minutes) {
          const what = kind === 'session' ? 'the agent session that drives it' : kind === 'answer' ? 'an answer' : 'sign-off';
          flag('wait', 'waiting', `Has waited ${howLong(waited)} for ${what} at ${st?.id ?? 'a station'}.`, run.updatedAt, s);
        }
      } else if (run.status === 'running') {
        // Marked as running, but the server is not working on it: it stopped mid-run.
        needs.push({ ...brief(s), kind: 'interrupted', since: run.updatedAt, may_decide: false });
        flag('stop', 'interrupted', 'The server stopped while this run was queued or being worked on. Nothing is working on it now; resume it from its page.', run.updatedAt, s);
      }

      if (problem) flag('stop', 'problem', `The last action on it did not go through: ${cut(first(problem), 200)}`, run.updatedAt, s);
      const recentEnough = minutesBetween(run.updatedAt, now) < a.failed_days * 1440;
      if (run.status === 'failed' && recentEnough) {
        // Where the full output is kept is on the run's page; here it only gets in the way.
        const reason = first(run.failure).replace(/\s*\(full output: .*$/, '');
        flag('stop', 'failed', `Failed${st ? ` at ${st.id}` : ''}: ${cut(reason || 'see its activity', 200)}`, run.updatedAt, s);
      }
      if (run.status === 'done' && run.checkout?.closed?.notMerged && recentEnough) {
        flag('wait', 'not-merged', `Finished, but its work was not merged: ${cut(first(run.checkout.closed.notMerged), 200)}. It is on branch ${run.checkout.closed.branch ?? run.checkout.branch}.`, run.updatedAt, s);
      }
      if (open) {
        const worst = run.line.stations.map((x) => ({ id: x.id, attempts: run.stations[x.id]?.attempts ?? 0 })).sort((x, y) => y.attempts - x.attempts)[0];
        if (worst && worst.attempts >= a.sent_back) flag('wait', 'sent-back', `${worst.id} is on attempt ${worst.attempts}; the work keeps being sent back.`, run.updatedAt, s);
        const spent = run.cost?.costUsd ?? 0;
        if (p.limits.runBudget && spent >= (p.limits.runBudget * a.budget_percent) / 100) {
          flag(spent >= p.limits.runBudget ? 'stop' : 'wait', 'run-budget', `Has cost ${money(spent)} of its ${money(p.limits.runBudget)} budget${spent >= p.limits.runBudget ? '; no more agent work starts on it' : ''}.`, run.updatedAt, s);
        }
      }
      for (const e of s.recent) activity.push({ ts: e.ts, n: activity.length, project: p.name, run: run.id, request: cut(first(run.request), 90), text: sayEvent(e) });
    }

    const spentToday = days[today] ?? 0;
    const daily = p.limits.dailyBudget;
    if (daily && !hiddenSpend && spentToday >= (daily * a.budget_percent) / 100) {
      const over = spentToday >= daily;
      flag(over ? 'stop' : 'wait', 'day-budget', `${p.name} has spent ${money(spentToday)} of today's ${money(daily)} budget${over ? '; no more agent work starts today' : ''}.`, now.toISOString());
    }
    queue.sort((x, y) => Number(x.position ?? 0) - Number(y.position ?? 0));
    working.sort((x, y) => String(x.since).localeCompare(String(y.since)));
    needs.sort((x, y) => String(x.since).localeCompare(String(y.since)));
    totals.working += working.length + hiddenWorking;
    totals.queued += queue.length + hiddenQueued;
    totals.needs_person += needs.length;
    totals.spent_today_usd += spentToday;
    if (daily) totals.daily_budget_usd = (totals.daily_budget_usd ?? 0) + daily;
    if (costReported) totals.cost_reported = true;

    return {
      name: p.name,
      capacity: {
        places: [
          { name: 'Runs with their own checkout', working: use.own, limit: p.limits.own },
          { name: 'Runs in the project folder', working: use.shared, limit: 1 },
          { name: 'Sorting and other runs that change no files', working: use.light, limit: p.limits.light },
        ],
        per_line: byLine,
        per_person: p.limits.perPerson !== undefined ? { limit: p.limits.perPerson, people: [...byPerson].map(([person, n]) => ({ person, working: n })).sort((x, y) => y.working - x.working) } : undefined,
      },
      working,
      queue,
      needs,
      hidden: { working: hiddenWorking, queued: hiddenQueued },
      budget: {
        today_usd: spentToday,
        daily_budget_usd: daily,
        run_budget_usd: p.limits.runBudget,
        days: dayList.map((date) => ({ date, usd: days[date] ?? 0 })),
        cost_reported: costReported,
        // Runs this person may not see are left out of the figures above.
        partial: hiddenSpend,
      },
    };
  });

  const rank = { stop: 0, wait: 1 } as const;
  attention.sort((x, y) => rank[x.severity as 'stop' | 'wait'] - rank[y.severity as 'stop' | 'wait'] || String(x.since).localeCompare(String(y.since)));
  activity.sort((x, y) => y.ts.localeCompare(x.ts) || y.n - x.n);
  const result = {
    generated_at: now.toISOString(),
    settings: a,
    totals: { ...totals, attention: attention.length },
    attention,
    projects,
    activity: activity.slice(0, 40).map(({ n: _n, ...rest }) => rest),
  };
  return { ...result, text: describeControl(result as unknown as ControlView) };
}

interface ControlView {
  totals: { working: number; queued: number; needs_person: number; attention: number; spent_today_usd: number; daily_budget_usd?: number; cost_reported: boolean };
  attention: { severity: string; text: string; project: string; run?: Brief }[];
  projects: {
    name: string;
    capacity: { places: { name: string; working: number; limit: number }[] };
    working: (Brief & { by?: string; since: string; step?: { done: number; of: number } })[];
    queue: (Brief & { position?: number; why?: string })[];
    needs: (Brief & { kind: string; since: string })[];
    budget: { today_usd: number; daily_budget_usd?: number; cost_reported: boolean };
  }[];
}

/** The same picture as text, for the command line. */
export function describeControl(v: ControlView): string {
  const out: string[] = [];
  const t = v.totals;
  out.push(
    `Working on ${t.working}, ${t.queued} queued, ${t.needs_person} waiting for a person, ${t.attention} needing attention.` +
      (t.cost_reported || t.daily_budget_usd ? ` Spent today: ${money(t.spent_today_usd)}${t.daily_budget_usd ? ` of ${money(t.daily_budget_usd)}` : ''}.` : ''),
  );
  out.push('', 'NEEDS ATTENTION');
  if (v.attention.length === 0) out.push('  Nothing.');
  for (const item of v.attention) out.push(`  ${item.severity === 'stop' ? '!' : '-'} ${item.run ? `[${item.project}] ${item.run.request}\n      ${item.text}\n      ${item.run.id}` : item.text}`);
  for (const p of v.projects) {
    out.push('', `PROJECT ${p.name}`);
    out.push(`  Places: ${p.capacity.places.map((c) => `${c.working} of ${c.limit} ${c.name.toLowerCase()}`).join('; ')}`);
    if (p.budget.cost_reported || p.budget.daily_budget_usd) out.push(`  Spent today: ${money(p.budget.today_usd)}${p.budget.daily_budget_usd ? ` of ${money(p.budget.daily_budget_usd)}` : ''}`);
    out.push('  Working now:');
    if (p.working.length === 0) out.push('    Nothing.');
    for (const r of p.working) out.push(`    ${r.request}\n      ${r.line} at ${r.station ?? '?'}${r.step ? `, step ${Math.min(r.step.done + 1, r.step.of)} of ${r.step.of}` : ''}${r.by ? `, ${r.by}` : ''}  ${r.id}`);
    out.push('  Queue:');
    if (p.queue.length === 0) out.push('    Empty.');
    for (const r of p.queue) out.push(`    ${r.position ?? '?'}. ${r.request}\n      ${r.line}, ${r.priority} priority${r.why ? `; waiting because ${r.why}` : ''}  ${r.id}`);
    out.push('  Waiting for a person:');
    if (p.needs.length === 0) out.push('    Nothing.');
    for (const r of p.needs) {
      const what = r.kind === 'answer' ? 'an answer' : r.kind === 'session' ? 'its agent session' : r.kind === 'interrupted' ? 'someone to resume it' : 'sign-off';
      out.push(`    ${r.request}\n      ${r.line}: ${what} at ${r.station ?? '?'}  ${r.id}`);
    }
  }
  return out.join('\n');
}
