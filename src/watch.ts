import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { collectSecrets, createEventLog, redactString } from './events.ts';
import { DEFAULT_ATOMIC_OPS } from './ledger.ts';
import type { AtomicOps } from './ledger.ts';
import type { RunSummary } from './workflow.ts';

/** Defaults for a night of unattended supervision. */
export const WATCH_DEFAULTS = {
  intervalMinutes: 20,
  maxHours: 8,
  budgetUsd: 20,
  maxPrs: 3,
  /** Idle backoff never sleeps longer than this many times the base interval. */
  maxIdleMultiplier: 4,
  /** A target that throws this many times in a row is skipped for the rest of the night. */
  maxConsecutiveFailures: 3,
} as const;

export type StopReason = 'time' | 'budget' | 'pr_cap' | 'rounds' | 'stop_file' | 'no_targets';

/** The remaining (not total) caps handed to each target call. */
export interface TargetCaps {
  budgetUsd: number;
  maxPrs: number;
}

/** Filesystem seam for the night log, the STOP file and the torn-line repair. */
export interface WatchFs {
  exists(path: string): boolean;
  mkdirp(dir: string): void;
  append(file: string, text: string): void;
  /** True when the file is missing, empty or its last byte is a newline. */
  endsWithNewline(file: string): boolean;
}

export interface WatchOptions {
  /** Repository root; everything lives under `<cwd>/runs/watch/`. */
  cwd: string;
  /** Round-robin order; duplicates are ignored. */
  targets: string[];
  intervalMinutes?: number;
  maxHours?: number;
  /** Total across the whole night. */
  budgetUsd?: number;
  /** Total across the whole night. */
  maxPrs?: number;
  maxRounds?: number;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Called with the REMAINING caps. A throw counts as a failure of that target. */
  runTarget(target: string, caps: TargetCaps): Promise<RunSummary[]>;
  resumeInterrupted(): Promise<RunSummary[]>;
  /** Values of secret-looking variables are redacted from everything written. */
  env?: Record<string, string | undefined>;
  fs?: WatchFs;
  /** Used for the heartbeat: temp file first, then rename. */
  ops?: AtomicOps;
}

export interface TargetStats {
  /** Calls to `runTarget`, including the ones that threw. */
  runs: number;
  /** Calls that threw, over the whole night. */
  failures: number;
  skipped: boolean;
}

export interface WatchSummary {
  /** Rounds started (the round a stop interrupted counts). */
  rounds: number;
  spentUsd: number;
  prsOpened: number;
  stoppedBecause: StopReason;
  perTarget: Record<string, TargetStats>;
}

const NODE_FS: WatchFs = {
  exists: (path) => existsSync(path),
  mkdirp: (dir) => {
    mkdirSync(dir, { recursive: true });
  },
  append: (file, text) => appendFileSync(file, text, { flag: 'a' }),
  endsWithNewline(file) {
    if (!existsSync(file)) return true;
    const fd = openSync(file, 'r');
    try {
      const size = fstatSync(fd).size;
      if (size === 0) return true;
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      return last[0] === 0x0a;
    } finally {
      closeSync(fd);
    }
  },
};

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MAX_ERROR_CHARS = 200;
const BARE_TOKEN = /^[\w.:/@+-]+$/;

function nonNegative(name: string, value: number | undefined, fallback: number): number {
  const v = value ?? fallback;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new RangeError(`${name} must be a non-negative number`);
  return v;
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** A finite, non-negative number from a summary field; anything else counts as zero. */
function safeAmount(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
}

const usd = (n: number): string => n.toFixed(2);

function describeError(err: unknown, secrets: readonly string[]): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return redactString(text, secrets).slice(0, MAX_ERROR_CHARS);
}

/** Redacted value for a log line; anything that is not a plain word is JSON-quoted, so it can never span lines. */
function token(value: string | number, secrets: readonly string[]): string {
  const text = redactString(String(value), secrets);
  return BARE_TOKEN.test(text) ? text : JSON.stringify(text);
}

/** ` key=value`, or nothing when the value is undefined. */
function field(key: string, value: string | number | undefined, secrets: readonly string[]): string {
  return value === undefined ? '' : ` ${key}=${token(value, secrets)}`;
}

export async function watch(o: WatchOptions): Promise<WatchSummary> {
  const intervalMinutes = nonNegative('intervalMinutes', o.intervalMinutes, WATCH_DEFAULTS.intervalMinutes);
  const maxHours = nonNegative('maxHours', o.maxHours, WATCH_DEFAULTS.maxHours);
  const budgetUsd = nonNegative('budgetUsd', o.budgetUsd, WATCH_DEFAULTS.budgetUsd);
  const maxPrs = nonNegative('maxPrs', o.maxPrs, WATCH_DEFAULTS.maxPrs);
  if (o.maxRounds !== undefined && !(Number.isInteger(o.maxRounds) && o.maxRounds >= 0)) {
    throw new RangeError('maxRounds must be a non-negative integer');
  }
  const maxRounds = o.maxRounds;

  const fs = o.fs ?? NODE_FS;
  const ops = o.ops ?? DEFAULT_ATOMIC_OPS;
  const secrets = collectSecrets(o.env ?? {});
  const targets = [...new Set(o.targets)];

  const dir = join(o.cwd, 'runs', 'watch');
  const logFile = join(dir, 'night.log');
  const jsonlFile = join(dir, 'night.jsonl');
  const heartbeatFile = join(dir, 'heartbeat.json');
  const stopFile = join(dir, 'STOP');

  fs.mkdirp(dir);
  // A crash can leave a half-written last line; start on a fresh line so new records stay parseable.
  for (const file of [logFile, jsonlFile]) if (!fs.endsWithNewline(file)) fs.append(file, '\n');
  const events = createEventLog({ file: jsonlFile, secrets, now: o.now, appendLine: (file, line) => fs.append(file, line) });

  const startedAt = o.now();
  const deadline = startedAt + maxHours * MS_PER_HOUR;
  let round = 0;
  let spentUsd = 0;
  let prsOpened = 0;
  let multiplier = 1;
  const active = [...targets];
  const streak = new Map<string, number>();
  const perTarget: Record<string, TargetStats> = {};
  for (const t of targets) perTarget[t] = { runs: 0, failures: 0, skipped: false };

  const remainingUsd = (): number => Math.max(0, round6(budgetUsd - spentUsd));
  const remainingPrs = (): number => Math.max(0, maxPrs - prsOpened);

  const heartbeat = (status: string): void => {
    const tmp = `${heartbeatFile}.tmp`;
    ops.writeTemp(tmp, `${JSON.stringify({ ts: new Date(o.now()).toISOString(), round, status, spentUsd, prsOpened })}\n`);
    ops.rename(tmp, heartbeatFile);
  };

  /** One step: a JSONL event, a human line and a heartbeat. `text` is the human line after the timestamp. */
  const emit = (type: string, status: string, data: Record<string, unknown>, text: string): void => {
    events.append(type, data);
    fs.append(logFile, `${new Date(o.now()).toISOString().slice(0, 19)}Z ${text}\n`);
    heartbeat(status);
  };
  const at = (): string => `round ${round}:`;
  const who = (t: string): string => `target ${token(t, secrets)}`;

  /** `rounds` only matters between rounds; inside a round the remaining targets still run. */
  const checkStop = (betweenRounds = true): StopReason | null => {
    if (fs.exists(stopFile)) return 'stop_file';
    if (o.now() >= deadline) return 'time';
    if (remainingUsd() <= 0) return 'budget';
    if (remainingPrs() <= 0) return 'pr_cap';
    if (betweenRounds && maxRounds !== undefined && round >= maxRounds) return 'rounds';
    return null;
  };
  const checkStopOrIdle = (): StopReason | null => checkStop() ?? (active.length === 0 ? 'no_targets' : null);

  const tally = (summaries: readonly RunSummary[]): { spent: number; prs: number } => {
    let spent = 0;
    let prs = 0;
    for (const s of summaries) {
      spent += safeAmount(s.spentUsd);
      prs += Math.floor(safeAmount(s.prsOpened));
    }
    spentUsd = round6(spentUsd + spent);
    prsOpened += prs;
    return { spent: round6(spent), prs };
  };

  emit(
    'watch.started',
    'starting',
    { targets, intervalMinutes, maxHours, budgetUsd, maxPrs, maxRounds },
    `watch started${field('targets', targets.join(',') || '-', secrets)}${field('intervalMinutes', intervalMinutes, secrets)}${field('maxHours', maxHours, secrets)}${field('budgetUsd', usd(budgetUsd), secrets)}${field('maxPrs', maxPrs, secrets)}`,
  );

  let stopped = checkStop();
  if (!stopped) {
    let resumed: RunSummary[] = [];
    let error: string | undefined;
    try {
      resumed = await o.resumeInterrupted();
    } catch (err) {
      error = describeError(err, secrets);
    }
    const { spent, prs } = tally(resumed);
    emit(
      'watch.resumed',
      'resumed',
      { runs: resumed.length, outcomes: resumed.map((s) => s.outcome), spentUsd: spent, prsOpened: prs, error },
      `watch resumed${field('runs', resumed.length, secrets)}${field('spentUsd', usd(spent), secrets)}${field('prsOpened', prs, secrets)}${field('error', error, secrets)}`,
    );
  }

  stopped = stopped ?? checkStopOrIdle();
  while (!stopped) {
    round += 1;
    emit(
      'round.started',
      'running',
      { round, remainingUsd: remainingUsd(), remainingPrs: remainingPrs(), active: [...active] },
      `${at()} started${field('remainingUsd', usd(remainingUsd()), secrets)}${field('remainingPrs', remainingPrs(), secrets)}`,
    );

    const roundSummaries: RunSummary[] = [];
    for (const target of [...active]) {
      stopped = checkStop(false);
      if (stopped) break;

      const caps: TargetCaps = { budgetUsd: remainingUsd(), maxPrs: remainingPrs() };
      const stats = perTarget[target];
      stats.runs += 1;
      emit(
        'target.started',
        'running',
        { round, target, budgetUsd: caps.budgetUsd, maxPrs: caps.maxPrs },
        `${at()} ${who(target)} started${field('budgetUsd', usd(caps.budgetUsd), secrets)}${field('maxPrs', caps.maxPrs, secrets)}`,
      );

      let summaries: RunSummary[];
      try {
        summaries = await o.runTarget(target, caps);
      } catch (err) {
        stats.failures += 1;
        const failures = (streak.get(target) ?? 0) + 1;
        streak.set(target, failures);
        const error = describeError(err, secrets);
        emit(
          'target.failed',
          'running',
          { round, target, error, consecutiveFailures: failures },
          `${at()} ${who(target)} failed${field('error', error, secrets)}${field('consecutiveFailures', failures, secrets)}`,
        );
        if (failures >= WATCH_DEFAULTS.maxConsecutiveFailures) {
          stats.skipped = true;
          active.splice(active.indexOf(target), 1);
          const reason = `${failures} consecutive failures`;
          emit('target.skipped', 'running', { round, target, reason }, `${at()} ${who(target)} skipped${field('reason', reason, secrets)}`);
        }
        continue;
      }

      streak.set(target, 0);
      roundSummaries.push(...summaries);
      const { spent, prs } = tally(summaries);
      const last = summaries.at(-1);
      emit(
        'target.finished',
        'running',
        {
          round,
          target,
          runs: summaries.length,
          outcomes: summaries.map((s) => s.outcome),
          outcome: last?.outcome ?? 'none',
          reason: last?.reason,
          spentUsd: spent,
          prsOpened: prs,
        },
        `${at()} ${who(target)} finished${field('outcome', last?.outcome ?? 'none', secrets)}${field('reason', last?.reason, secrets)}${field('spentUsd', usd(spent), secrets)}`,
      );
    }
    if (!stopped) stopped = checkStopOrIdle();
    if (stopped) break;

    // Idle backoff: a round in which every run found nothing to do doubles the wait, up to the cap.
    if (roundSummaries.length > 0 && roundSummaries.every((s) => s.outcome === 'no_candidate')) {
      multiplier = Math.min(multiplier * 2, WATCH_DEFAULTS.maxIdleMultiplier);
      emit(
        'idle_backoff',
        'running',
        { round, multiplier, intervalMinutes: intervalMinutes * multiplier },
        `${at()} idle backoff${field('multiplier', multiplier, secrets)}${field('intervalMinutes', intervalMinutes * multiplier, secrets)}`,
      );
    } else if (roundSummaries.length > 0 && multiplier > 1) {
      multiplier = 1;
      emit(
        'idle_backoff',
        'running',
        { round, multiplier, intervalMinutes, reset: true },
        `${at()} idle backoff reset${field('multiplier', multiplier, secrets)}${field('intervalMinutes', intervalMinutes, secrets)}`,
      );
    }

    // Never sleep past the deadline; the next loop check then ends the night on time.
    const sleepMs = Math.min(intervalMinutes * multiplier * MS_PER_MINUTE, deadline - o.now());
    emit(
      'sleeping',
      'sleeping',
      { round, ms: sleepMs, minutes: sleepMs / MS_PER_MINUTE },
      `${at()} sleeping${field('minutes', sleepMs / MS_PER_MINUTE, secrets)}`,
    );
    await o.sleep(sleepMs);
    stopped = checkStopOrIdle();
  }

  const summary: WatchSummary = { rounds: round, spentUsd, prsOpened, stoppedBecause: stopped, perTarget };
  emit(
    'watch.finished',
    'finished',
    { ...summary },
    `watch finished${field('stoppedBecause', stopped, secrets)}${field('rounds', round, secrets)}${field('spentUsd', usd(spentUsd), secrets)}${field('prsOpened', prsOpened, secrets)}`,
  );
  return summary;
}
