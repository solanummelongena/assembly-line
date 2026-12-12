import type { RunEvent } from './types.js';
import type { Project } from './app.js';
import { listRunIds, loadRun, readEvents } from './store.js';

// A report over this project's run history: how runs ended, and how each harness and
// model did. It reads only the event files runs already keep.

export interface ModelStats {
  harness: string;
  model?: string;
  /** Times the harness was called. */
  calls: number;
  failed: number;
  rateLimited: number;
  /** Total time of the calls that finished, in milliseconds. */
  totalMs: number;
  /** Calls that built or wrote something (everything except judging). */
  built: number;
  /** Times work this model did was sent back by a check, a reviewer or a person. */
  sentBack: number;
  approvals: number;
  revisions: number;
}

export interface LineStats {
  line: string;
  runs: number;
  done: number;
  failed: number;
  open: number;
  /** Total start-to-finish time of the runs that finished, in milliseconds. */
  doneMs: number;
  /** Times any station sent work back. */
  reworks: number;
}

export interface Stats {
  runs: number;
  done: number;
  failed: number;
  open: number;
  lines: LineStats[];
  models: ModelStats[];
}

export function collectStats(project: Project, opts: { line?: string } = {}): Stats {
  const lines = new Map<string, LineStats>();
  const models = new Map<string, ModelStats>();
  const model = (harness: unknown, name: unknown): ModelStats => {
    const h = String(harness ?? 'unknown');
    const m = typeof name === 'string' ? name : undefined;
    const key = `${h}\u0000${m ?? ''}`;
    if (!models.has(key)) models.set(key, { harness: h, model: m, calls: 0, failed: 0, rateLimited: 0, totalMs: 0, built: 0, sentBack: 0, approvals: 0, revisions: 0 });
    return models.get(key)!;
  };
  const total = { runs: 0, done: 0, failed: 0, open: 0 };
  for (const id of listRunIds(project.dir)) {
    const run = loadRun(project.dir, id);
    if (opts.line && run.line.name !== opts.line && run.line.ref !== opts.line) continue;
    const ls = lines.get(run.line.name) ?? { line: run.line.name, runs: 0, done: 0, failed: 0, open: 0, doneMs: 0, reworks: 0 };
    lines.set(run.line.name, ls);
    const events: RunEvent[] = readEvents(project.dir, id);
    const outcome = run.status === 'done' ? 'done' : run.status === 'failed' || run.status === 'cancelled' ? 'failed' : 'open';
    ls.runs += 1;
    total.runs += 1;
    ls[outcome] += 1;
    total[outcome] += 1;
    if (run.status === 'done') {
      const end = [...events].reverse().find((e) => e.type === 'run.done');
      if (end) ls.doneMs += Math.max(0, Date.parse(end.ts) - Date.parse(run.createdAt));
    }
    for (const e of events) {
      const d = e.data ?? {};
      if (e.type === 'harness.finished') {
        const m = model(d.harness, d.model);
        m.calls += 1;
        if (d.ok) {
          m.totalMs += typeof d.durationMs === 'number' ? d.durationMs : 0;
          if (!d.judging) m.built += 1;
        } else {
          m.failed += 1;
          if (d.reason === 'rate-limit') m.rateLimited += 1;
        }
      } else if (e.type === 'station.rejected') {
        ls.reworks += 1;
        const b = d.builder as { harness?: string; model?: string } | undefined;
        if (b?.harness) model(b.harness, b.model).sentBack += 1;
      } else if ((e.type === 'station.verdict' && d.harness) || e.type === 'review.verdict') {
        const m = model(d.harness, d.model);
        if (d.verdict === 'APPROVE') m.approvals += 1;
        else m.revisions += 1;
      }
    }
  }
  return {
    ...total,
    lines: [...lines.values()].sort((a, b) => b.runs - a.runs),
    models: [...models.values()].sort((a, b) => b.calls - a.calls),
  };
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

function table(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, c) => Math.max(...rows.map((r) => r[c]!.length)));
  return rows.map((r) => '  ' + r.map((cell, c) => (c === 0 ? cell.padEnd(widths[c]!) : cell.padStart(widths[c]!))).join('  ').trimEnd());
}

export function describeStats(s: Stats): string {
  if (s.runs === 0) return 'No runs to report on yet.';
  const out = [`Runs: ${s.runs} (${s.done} done, ${s.failed} failed or cancelled, ${s.open} in progress)`, '', 'By line'];
  out.push(
    ...table([
      ['line', 'runs', 'done', 'failed', 'in progress', 'sent back', 'avg time when done'],
      ...s.lines.map((l) => [l.line, String(l.runs), String(l.done), String(l.failed), String(l.open), String(l.reworks), l.done ? duration(l.doneMs / l.done) : '-']),
    ]),
  );
  if (s.models.length) {
    out.push('', 'By harness and model');
    out.push(
      ...table([
        ['harness (model)', 'calls', 'failed', 'rate limited', 'avg time', 'work sent back', 'reviews: approve / revise'],
        ...s.models.map((m) => {
          const ok = m.calls - m.failed;
          return [
            `${m.harness}${m.model ? ` (${m.model})` : ''}`,
            String(m.calls),
            String(m.failed),
            String(m.rateLimited),
            ok ? duration(m.totalMs / ok) : '-',
            m.built || m.sentBack ? `${m.sentBack} of ${m.built}` : '-',
            m.approvals + m.revisions ? `${m.approvals} / ${m.revisions}` : '-',
          ];
        }),
      ]),
    );
    out.push('', '"Work sent back" counts how often something a model built was returned by a check, a reviewer or a person.');
  }
  return out.join('\n');
}
