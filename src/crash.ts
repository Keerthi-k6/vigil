/**
 * `VIGIL_CRASH_AT` support: named crash points for the kill -9 rehearsal. Setting the variable to
 * a known point makes the process kill itself with SIGKILL at that point, exactly as an external
 * `kill -9` would, so recovery can be rehearsed without a helper script firing at the right moment.
 */
import { killProcessGroup } from './procs.ts';

export type CrashPoint =
  | 'scouted'
  | 'worktree_created'
  | 'test_committed'
  | 'tirion_test_started'
  | 'fix_committed'
  | 'ledger_midwrite'
  | 'suite_started'
  | 'patch_pushed'
  | 'pr_created'
  | 'checkpoint_saved';

const POINTS: readonly CrashPoint[] = [
  'scouted',
  'worktree_created',
  'test_committed',
  'tirion_test_started',
  'fix_committed',
  'ledger_midwrite',
  'suite_started',
  'patch_pushed',
  'pr_created',
  'checkpoint_saved',
];

/** The point requested via VIGIL_CRASH_AT, or null when unset/unknown. */
export function crashPointFromEnv(env: Record<string, string | undefined> = process.env): CrashPoint | null {
  const raw = env.VIGIL_CRASH_AT?.trim();
  if (!raw) return null;
  const found = POINTS.find((p) => p === raw);
  if (!found) throw new Error(`unknown VIGIL_CRASH_AT point: ${JSON.stringify(raw)} (known: ${POINTS.join(', ')})`);
  return found;
}

/** Kill the process group immediately. Never returns. Exported for tests. */
export function selfKill(): never {
  const pid = process.pid;
  // Children run in their own groups (detached), so a group kill only helps when this process
  // leads one; either way the sweep-orphan step on restart cleans stragglers.
  const killedGroup = killProcessGroup(pid, 'SIGKILL');
  if (!killedGroup) process.kill(pid, 'SIGKILL');
  process.exit(75); // unreachable when the SIGKILL lands; the safety exit for a blocked signal
}

/**
 * Fire the crash when `point` is the requested one. Returns normally otherwise, so call sites stay
 * single-line. A point fires at most once per process (points are reached again on resume, and the
 * restart must be able to pass through).
 */
export function crashAt(point: CrashPoint, requested: CrashPoint | null): void {
  if (requested !== point || fired) return;
  fired = true;
  selfKill();
}

let fired = false;

/** Test seam: reset the once-per-process latch. */
export function resetCrashLatch(): void {
  fired = false;
}

export const CRASH_POINTS = POINTS;
