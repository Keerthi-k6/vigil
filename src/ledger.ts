import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { compareStrings } from './util.ts';

export const PROGRESS_STATES = [
  'candidate',
  'scouted',
  'worktree_ready',
  'test_written',
  'fix_ok',
  'verified',
  'pr_opened',
] as const;
export type ProgressState = (typeof PROGRESS_STATES)[number];
export type TerminalState = 'withheld' | 'failed' | 'skipped';
export type EntryState = ProgressState | TerminalState;

/** A failed entry is retried on the next run only while it has fewer attempts than this. */
export const MAX_ATTEMPTS = 2;

export interface HistoryItem {
  state: EntryState;
  at: string;
  note?: string;
}

/**
 * Where the PR babysitter (`src/babysit.ts`) left a pull request. Data on the entry, not a state: the
 * forward-only state machine is unchanged and entries without it stay valid.
 */
export interface BabysitRecord {
  /** Repair rounds used so far, across nights. */
  rounds: number;
  lastObservedSha: string;
  status: 'green' | 'pending' | 'repaired' | 'gave_up';
  reason?: string;
  updatedAt: string;
}

/**
 * Where `src/merge.ts` merged a pull request: the merge commit and when. Data on the entry, not a state:
 * the forward-only state machine is unchanged and entries without it stay valid.
 */
export interface MergeRecord {
  sha: string;
  mergedAt: string;
}

export interface LedgerEntry {
  issueKey: string;
  target: string;
  rule: string;
  file: string;
  line: number | null;
  message: string;
  severity: string;
  state: EntryState;
  branch: string;
  worktree: string;
  baseSha?: string;
  testSha?: string;
  testFile?: string;
  patchSha?: string;
  tirion?: { sessionId: string | null; rounds: number; costUsd: number };
  receiptPath?: string;
  pr?: { number: number; url: string };
  withheld?: { reason: string; step: string };
  failure?: { reason: string; step: string; fromState: ProgressState };
  skipReason?: string;
  babysit?: BabysitRecord;
  merge?: MergeRecord;
  attempts: number;
  history: HistoryItem[];
}

export type NewEntry = Pick<
  LedgerEntry,
  'issueKey' | 'target' | 'rule' | 'file' | 'line' | 'message' | 'severity' | 'branch' | 'worktree'
>;

/** Fields a step may change without moving the state machine. */
export type EntryPatch = Partial<Omit<LedgerEntry, 'issueKey' | 'state' | 'history' | 'attempts'>>;

export interface RunCounters {
  id: string;
  budgetUsd: number;
  spentUsd: number;
  prsOpened: number;
  maxPrs: number;
}

export interface LedgerData {
  version: 1;
  run: RunCounters;
  entries: Record<string, LedgerEntry>;
}

export class IllegalTransitionError extends Error {
  constructor(key: string, from: EntryState, to: EntryState) {
    super(`illegal ledger transition for ${key}: ${from} -> ${to}`);
    this.name = 'IllegalTransitionError';
  }
}

export class LedgerLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerLockError';
  }
}

// ---------------------------------------------------------------------------------------------
// Atomic JSON files
// ---------------------------------------------------------------------------------------------

export interface AtomicOps {
  /** Write `text` to `file`, flushed to disk before returning. */
  writeTemp(file: string, text: string): void;
  rename(from: string, to: string): void;
}

export const DEFAULT_ATOMIC_OPS: AtomicOps = {
  writeTemp(file, text) {
    const fd = openSync(file, 'w');
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  },
  rename: renameSync,
};

function isParsable(path: string): boolean {
  try {
    JSON.parse(readFileSync(path, 'utf8'));
    return true;
  } catch {
    return false;
  }
}

function syncDir(dir: string): void {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Directory fsync is not supported everywhere; the file itself was already flushed.
  }
}

/**
 * Temp file in the same directory, fsync, keep the previous generation as `<path>.bak`, rename over
 * the target. A failure before the rename leaves the old file untouched.
 */
export function atomicWriteJson(path: string, data: unknown, ops: AtomicOps = DEFAULT_ATOMIC_OPS, midWrite?: () => void): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    ops.writeTemp(tmp, `${JSON.stringify(data, null, 2)}\n`);
    // Never replace a good backup with a corrupt main file.
    if (existsSync(path) && isParsable(path)) copyFileSync(path, `${path}.bak`);
    midWrite?.();
    ops.rename(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  syncDir(dir);
}

/** Read `path`, falling back to `<path>.bak` when it is missing or does not parse. Null when neither exists. */
export function readJsonWithBackup<T>(path: string): { data: T; source: 'main' | 'backup' } | null {
  const candidates: ['main' | 'backup', string][] = [
    ['main', path],
    ['backup', `${path}.bak`],
  ];
  let corrupt = false;
  for (const [source, file] of candidates) {
    if (!existsSync(file)) continue;
    try {
      return { data: JSON.parse(readFileSync(file, 'utf8')) as T, source };
    } catch {
      corrupt = true;
    }
  }
  if (corrupt) throw new Error(`${path} and its backup are both unreadable`);
  return null;
}

/** Delete torn `<name>*.tmp` files left by a crash between the temp write and the rename. */
export function removeStaleTemps(dir: string, namePrefix: string): string[] {
  if (!existsSync(dir)) return [];
  const stale = readdirSync(dir)
    .filter((f) => f.startsWith(namePrefix) && f.endsWith('.tmp'))
    .sort(compareStrings);
  for (const f of stale) rmSync(join(dir, f), { force: true });
  return stale;
}

// ---------------------------------------------------------------------------------------------
// Single-writer lock
// ---------------------------------------------------------------------------------------------

export function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface LockOptions {
  pid?: number;
  isAlive?: (pid: number) => boolean;
}

function readLockPid(path: string): number | null {
  try {
    const pid = (JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown }).pid;
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Create the lock file exclusively. When it exists and its pid is dead (or unreadable) the lock is
 * taken over once; a live holder makes this throw. Returns the release function.
 */
export function acquireLock(path: string, opts: LockOptions = {}): () => void {
  const pid = opts.pid ?? process.pid;
  const isAlive = opts.isAlive ?? defaultIsAlive;
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, JSON.stringify({ pid }), { flag: 'wx' });
      return () => {
        if (readLockPid(path) === pid) rmSync(path, { force: true });
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const holder = readLockPid(path);
    if (holder !== null && isAlive(holder)) throw new LedgerLockError(`ledger is locked by live pid ${holder}`);
    rmSync(path, { force: true });
  }
  throw new LedgerLockError('could not take over the ledger lock');
}

// ---------------------------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------------------------

export interface LedgerOptions extends LockOptions {
  /** Directory holding `ledger.json` (normally `runs/`). */
  dir: string;
  runId: string;
  budgetUsd: number;
  maxPrs: number;
  now?: () => number;
  ops?: AtomicOps;
  /** Fires between the ledger temp write and the rename (VIGIL_CRASH_AT=ledger_midwrite). */
  onMidWrite?: () => void;
}

export type CapReason = 'budget' | 'max_prs';

const TERMINAL: readonly EntryState[] = ['withheld', 'failed', 'skipped'];

export function isTerminal(state: EntryState): state is TerminalState {
  return TERMINAL.includes(state);
}

export function isLegalTransition(from: EntryState, to: EntryState): boolean {
  if (isTerminal(from) || from === 'pr_opened') return false;
  if (isTerminal(to)) return true;
  return PROGRESS_STATES.indexOf(to) === PROGRESS_STATES.indexOf(from) + 1;
}

export class Ledger {
  readonly path: string;
  readonly lockPath: string;
  private readonly data: LedgerData;
  private readonly ops: AtomicOps;
  private readonly now: () => number;
  private readonly unlock: () => void;
  /** VIGIL_CRASH_AT=ledger_midwrite fires here, between the temp write and the rename. */
  private onMidWrite?: () => void;
  /** Where the data came from when opened: a fresh file, the main file or its backup. */
  readonly loadedFrom: 'new' | 'main' | 'backup';
  readonly removedTemps: string[];

  private constructor(o: LedgerOptions) {
    this.onMidWrite = o.onMidWrite;
    this.path = join(o.dir, 'ledger.json');
    this.lockPath = join(o.dir, 'ledger.lock');
    this.ops = o.ops ?? DEFAULT_ATOMIC_OPS;
    this.now = o.now ?? Date.now;
    this.unlock = acquireLock(this.lockPath, o);
    try {
      this.removedTemps = removeStaleTemps(o.dir, 'ledger.json');
      const loaded = readJsonWithBackup<LedgerData>(this.path);
      this.loadedFrom = loaded === null ? 'new' : loaded.source;
      const data: LedgerData = loaded?.data ?? { version: 1, run: freshRun(o), entries: {} };
      if (data.run.id !== o.runId) data.run = freshRun(o);
      data.run.budgetUsd = o.budgetUsd;
      data.run.maxPrs = o.maxPrs;
      this.data = data;
      const hook = this.onMidWrite;
      this.onMidWrite = undefined; // the first save only (re)creates the file: nothing to recover
      this.save();
      this.onMidWrite = hook;
    } catch (e) {
      this.unlock();
      throw e;
    }
  }

  static open(o: LedgerOptions): Ledger {
    return new Ledger(o);
  }

  release(): void {
    this.unlock();
  }

  private save(): void {
    atomicWriteJson(this.path, this.data, this.ops, this.onMidWrite);
  }

  private at(): string {
    return new Date(this.now()).toISOString();
  }

  get run(): Readonly<RunCounters> {
    return this.data.run;
  }

  get(key: string): LedgerEntry | undefined {
    return this.data.entries[key];
  }

  require(key: string): LedgerEntry {
    const e = this.data.entries[key];
    if (!e) throw new Error(`no ledger entry for ${key}`);
    return e;
  }

  entries(): LedgerEntry[] {
    return Object.values(this.data.entries).sort((a, b) => compareStrings(a.issueKey, b.issueKey));
  }

  /** Attempted = anything but never-started (`skipped`) or a failure that still has a retry left. */
  isAttempted(key: string): boolean {
    const e = this.data.entries[key];
    if (!e) return false;
    if (e.state === 'skipped') return false;
    return !(e.state === 'failed' && e.attempts < MAX_ATTEMPTS);
  }

  /** Entries of `target` a run may pick up again: in progress, or failed with an attempt left. */
  resumable(target: string): LedgerEntry[] {
    return this.entries().filter(
      (e) =>
        e.target === target &&
        (e.state === 'failed' ? e.attempts < MAX_ATTEMPTS : !isTerminal(e.state) && e.state !== 'pr_opened'),
    );
  }

  capsReached(): CapReason | null {
    if (this.data.run.spentUsd >= this.data.run.budgetUsd) return 'budget';
    if (this.data.run.prsOpened >= this.data.run.maxPrs) return 'max_prs';
    return null;
  }

  /** Create an entry in `candidate`. A previously skipped entry is revived; any other existing entry is an error. */
  addCandidate(n: NewEntry): LedgerEntry {
    const existing = this.data.entries[n.issueKey];
    if (existing && existing.state !== 'skipped') throw new Error(`ledger already has ${n.issueKey} (${existing.state})`);
    const entry: LedgerEntry = {
      ...n,
      state: 'candidate',
      attempts: existing?.attempts ?? 0,
      history: [...(existing?.history ?? []), { state: 'candidate', at: this.at() }],
    };
    this.data.entries[n.issueKey] = entry;
    this.save();
    return entry;
  }

  private move(e: LedgerEntry, to: EntryState, note?: string): void {
    if (!isLegalTransition(e.state, to)) throw new IllegalTransitionError(e.issueKey, e.state, to);
    e.state = to;
    e.history.push({ state: to, at: this.at(), ...(note ? { note } : {}) });
  }

  /** One forward step (or a move to a terminal state), applied with `patch` in a single atomic write. */
  transition(key: string, to: EntryState, patch: EntryPatch = {}, note?: string): LedgerEntry {
    const e = this.require(key);
    this.move(e, to, note);
    Object.assign(e, patch);
    this.save();
    return e;
  }

  update(key: string, patch: EntryPatch): LedgerEntry {
    const e = this.require(key);
    Object.assign(e, patch);
    this.save();
    return e;
  }

  withhold(key: string, reason: string, step: string): LedgerEntry {
    return this.transition(key, 'withheld', { withheld: { reason, step } }, reason);
  }

  skip(key: string, reason: string): LedgerEntry {
    return this.transition(key, 'skipped', { skipReason: reason }, reason);
  }

  /** Infrastructure failure: counts an attempt and remembers where to resume. */
  fail(key: string, reason: string, step: string): LedgerEntry {
    const e = this.require(key);
    const fromState = e.state as ProgressState;
    this.move(e, 'failed', reason);
    e.attempts += 1;
    e.failure = { reason, step, fromState };
    this.save();
    return e;
  }

  /** The one sanctioned way back: a failed entry with attempts left returns to the state it failed in. */
  reopenFailed(key: string): LedgerEntry {
    const e = this.require(key);
    if (e.state !== 'failed' || !e.failure || e.attempts >= MAX_ATTEMPTS) {
      throw new IllegalTransitionError(key, e.state, 'candidate');
    }
    e.state = e.failure.fromState;
    e.history.push({ state: e.state, at: this.at(), note: `retry after ${e.failure.reason}` });
    delete e.failure;
    this.save();
    return e;
  }

  /** Mark the entry `pr_opened` and count the PR in the same write, so a crash cannot split them. */
  recordPr(key: string, pr: { number: number; url: string }): LedgerEntry {
    const e = this.require(key);
    this.move(e, 'pr_opened');
    e.pr = pr;
    this.data.run.prsOpened += 1;
    this.save();
    return e;
  }

  addSpend(usd: number): void {
    if (!Number.isFinite(usd) || usd <= 0) return;
    this.data.run.spentUsd = Math.round((this.data.run.spentUsd + usd) * 1e6) / 1e6;
    this.save();
  }

  /** Entries that have not started real work become `skipped(reason)`. */
  skipPending(target: string, reason: string): string[] {
    const keys = this.entries()
      .filter((e) => e.target === target && ['candidate', 'scouted', 'worktree_ready'].includes(e.state))
      .map((e) => e.issueKey);
    for (const k of keys) this.skip(k, reason);
    return keys;
  }
}

function freshRun(o: LedgerOptions): RunCounters {
  return { id: o.runId, budgetUsd: o.budgetUsd, spentUsd: 0, prsOpened: 0, maxPrs: o.maxPrs };
}

// ---------------------------------------------------------------------------------------------
// Per-run state.json
// ---------------------------------------------------------------------------------------------

export interface RunStateData {
  version: 1;
  runId: string;
  target: string;
  status: 'running' | 'done' | 'halted';
  startedAt: string;
  /** Issue key being worked on, so a resume reuses it instead of re-picking. */
  current: string | null;
  /** Process group leaders of in-flight children, for the orphan sweep after a crash. */
  pids: number[];
  resumes: number;
  /** The run was started with `--once`; a resume must not go on to a second finding. */
  once?: boolean;
}

export class RunState {
  readonly path: string;
  private readonly data: RunStateData;
  private readonly ops: AtomicOps;

  private constructor(path: string, data: RunStateData, ops: AtomicOps) {
    this.path = path;
    this.data = data;
    this.ops = ops;
  }

  /** Load the existing state of a run (marking a resume) or create it. */
  static openOrCreate(
    path: string,
    init: { runId: string; target: string; startedAt: string; once?: boolean },
    ops: AtomicOps = DEFAULT_ATOMIC_OPS,
  ): { state: RunState; resumed: boolean } {
    removeStaleTemps(dirname(path), 'state.json');
    const loaded = readJsonWithBackup<RunStateData>(path);
    const resumed = loaded !== null;
    const data: RunStateData = loaded?.data ?? { version: 1, ...init, status: 'running', current: null, pids: [], resumes: 0 };
    const state = new RunState(path, data, ops);
    if (resumed) data.resumes += 1;
    data.status = 'running';
    state.save();
    return { state, resumed };
  }

  /** Read a state file without modifying it. */
  static peek(path: string): RunStateData | null {
    return readJsonWithBackup<RunStateData>(path)?.data ?? null;
  }

  private save(): void {
    atomicWriteJson(this.path, this.data, this.ops);
  }

  get snapshot(): Readonly<RunStateData> {
    return this.data;
  }

  setCurrent(key: string | null): void {
    this.data.current = key;
    this.save();
  }

  addPid(pid: number): void {
    if (!this.data.pids.includes(pid)) this.data.pids.push(pid);
    this.save();
  }

  removePid(pid: number): void {
    this.data.pids = this.data.pids.filter((p) => p !== pid);
    this.save();
  }

  clearPids(): void {
    this.data.pids = [];
    this.save();
  }

  setStatus(status: RunStateData['status']): void {
    this.data.status = status;
    this.save();
  }
}
