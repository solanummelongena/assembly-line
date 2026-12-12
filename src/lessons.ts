import type { Project } from './app.js';
import { listRunIds, loadRun, readEvents } from './store.js';
import type { RunState } from './types.js';

// Every time work is sent back, the reason is in the audit trail. Collected, those
// reasons show what people and reviewers keep having to say, which is the raw
// material for a check that says it for them.

export interface Lesson {
  ts: string;
  run: string;
  line: string;
  /** Who sent the work back: a person at a gate, a reviewing model, or a failing command. */
  by: 'person' | 'reviewer' | 'check';
  actor: string;
  /** The station that objected, and the station that has to redo its work. */
  station: string;
  sentTo?: string;
  /** The model whose work was sent back, when known. */
  builder?: string;
  text: string;
}

export function collectLessons(project: Project, opts: { line?: string; by?: Lesson['by']; visible?: (run: RunState) => boolean } = {}): Lesson[] {
  const out: Lesson[] = [];
  for (const id of listRunIds(project.dir)) {
    const run = loadRun(project.dir, id);
    if (opts.line && run.line.name !== opts.line && run.line.ref !== opts.line) continue;
    if (opts.visible && !opts.visible(run)) continue;
    const events = readEvents(project.dir, id);
    events.forEach((e, i) => {
      if (e.type !== 'station.rejected' || !e.station) return;
      const st = run.line.stations.find((s) => s.id === e.station);
      const by: Lesson['by'] = e.actor && e.actor !== e.station ? 'person' : st?.kind === 'shell' ? 'check' : 'reviewer';
      if (opts.by && opts.by !== by) return;
      // Runs recorded before the reason was kept on this event: a person's words are on the gate event just before it.
      const before = events[i - 1];
      const text = typeof e.data?.text === 'string' ? e.data.text : before?.type === 'gate.rejected' && typeof before.data?.feedback === 'string' ? before.data.feedback : '';
      const b = e.data?.builder as { harness?: string; model?: string } | undefined;
      out.push({
        ts: e.ts, run: id, line: run.line.name, by, actor: e.actor ?? e.station, station: e.station,
        sentTo: typeof e.data?.goto === 'string' ? e.data.goto : undefined,
        builder: b?.harness ? `${b.harness}${b.model ? ` (${b.model})` : ''}` : undefined,
        text: text.trim(),
      });
    });
  }
  return out.sort((a, b) => b.ts.localeCompare(a.ts));
}

function brief(text: string): string {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l && !/^```/.test(l) && !/^VERDICT:/i.test(l));
  const shown = lines.slice(0, 3).map((l) => (l.length > 220 ? `${l.slice(0, 220)}...` : l));
  return shown.join('\n      ') + (lines.length > 3 ? `\n      (+${lines.length - 3} more lines)` : '');
}

export function describeLessons(lessons: Lesson[]): string {
  if (lessons.length === 0) return 'No work has been sent back in the runs here, so there is nothing to learn from yet.';
  const out: string[] = [];
  const count = (by: Lesson['by']) => lessons.filter((l) => l.by === by).length;
  out.push(`Work was sent back ${lessons.length} time(s): ${count('person')} by a person, ${count('reviewer')} by a reviewer, ${count('check')} by a failing check.`);
  const groups = new Map<string, Lesson[]>();
  for (const l of lessons) {
    const key = `${l.line}\u0000${l.sentTo ?? l.station}`;
    groups.set(key, [...(groups.get(key) ?? []), l]);
  }
  for (const [key, list] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
    const [line, station] = key.split('\u0000');
    out.push('', `${line}: work at "${station}" sent back ${list.length} time(s)`);
    for (const l of list.slice(0, 8)) {
      const who = l.by === 'person' ? l.actor : l.by === 'reviewer' ? `reviewer at ${l.station}` : `check ${l.station}`;
      out.push(`  ${l.ts.slice(0, 10)}  ${who}${l.builder ? `, on work by ${l.builder}` : ''}`);
      out.push(`      ${l.text ? brief(l.text) : '(no reason recorded)'}`);
    }
    if (list.length > 8) out.push(`  ... and ${list.length - 8} earlier`);
  }
  out.push('', 'Something said more than once is worth turning into a check that fails by itself:', '  asm run starter/lesson-to-check "<the correction, in a sentence>"');
  return out.join('\n');
}
