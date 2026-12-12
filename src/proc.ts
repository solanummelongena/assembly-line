import type { ChildProcess } from 'node:child_process';

// Agents and shell stations start processes of their own. Stopping one (a timeout, a
// cancelled run, Ctrl+C) has to stop that whole family, or the leftovers keep running
// and keep our pipes open. So each is started as the head of its own process group,
// and stopping means signalling the group.

const live = new Set<number>();
let hooked = false;
const grouped = process.platform !== 'win32';

/** Spawn options that make the child the head of a new process group. */
export const OWN_GROUP: { detached?: boolean } = grouped ? { detached: true } : {};

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(grouped ? -pid : pid, signal);
  } catch {
    // already gone
  }
}

function stopAll(): void {
  for (const pid of live) signalGroup(pid, 'SIGKILL');
  live.clear();
}

/** Remember a child so it is stopped when this process ends. Call once, right after spawning. */
export function track(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  live.add(pid);
  child.once('close', () => live.delete(pid));
  if (hooked) return;
  hooked = true;
  process.on('exit', stopAll);
  // A child in its own group no longer gets the terminal's Ctrl+C, so pass it on.
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    process.on(signal, () => {
      stopAll();
      process.exit(code);
    });
  }
}

/** Stop a tracked child and everything it started. */
export function stop(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (child.pid === undefined) return;
  signalGroup(child.pid, signal);
}
