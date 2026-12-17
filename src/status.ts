import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { collectSecrets, redactString } from './events.ts';
import { PROGRESS_STATES, readJsonWithBackup, RunState } from './ledger.ts';
import { compareStrings } from './util.ts';

/** A heartbeat older than this (when it records no interval) counts as stale. */
export const DEFAULT_STALE_MS = 30 * 60_000;
const STALE_FACTOR = 3;
export const LAST_EVENT_COUNT = 10;
const TAIL_BYTES = 64 * 1024;
const EVENT_DETAIL_KEYS = ['round', 'target', 'outcome', 'reason', 'spentUsd', 'error'] as const;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const STATE_ORDER: readonly string[] = [...PROGRESS_STATES, 'withheld', 'failed', 'skipped'];

export interface StatusDeps {
  now?: () => number;
  /** Source of secret values to redact from anything shown; defaults to an empty environment. */
  env?: Record<string, string | undefined>;
  /** Whole file as text, or null when it does not exist. */
  readText?: (path: string) => string | null;
  /** The last `maxBytes` of a file starting at a line boundary, or null when it does not exist. */
  readTail?: (path: string, maxBytes: number) => string | null;
}

export interface StateCount {
  state: string;
  count: number;
}

export interface RunInfo {
  id: string | null;
  budgetUsd: number | null;
  spentUsd: number | null;
  prsOpened: number | null;
  maxPrs: number | null;
}

export interface RunStateInfo {
  runId: string;
  target: string | null;
  status: string | null;
  current: string | null;
  resumes: number | null;
}

export interface HeartbeatInfo {
  ts: string | null;
  ageMs: number | null;
  intervalMs: number | null;
  staleAfterMs: number;
  stale: boolean;
  round: number | null;
  status: string | null;
}

export interface StatusEvent {
  ts: string;
  type: string;
  detail: string;
}

export interface Status {
  generatedAt: string;
  ledger: { source: 'main' | 'backup'; total: number; counts: StateCount[] } | null;
  run: RunInfo | null;
  runState: RunStateInfo | null;
  heartbeat: HeartbeatInfo | null;
  events: StatusEvent[];
  /** Event lines in the tail that were not valid JSON (a torn write). */
  tornLines: number;
  problems: string[];
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function positive(v: unknown): number | null {
  const n = num(v);
  return n !== null && n > 0 ? n : null;
}

function singleLine(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f ? ' ' : ch;
  }
  return out;
}

/** Everything read from disk is untrusted: redact it, flatten it to one line and cap its length. */
function clean(v: unknown, secrets: readonly string[], max = 80): string | null {
  if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return null;
  const s = singleLine(redactString(String(v), secrets)).trim();
  return s === '' ? null : s.slice(0, max);
}

function errorText(err: unknown, secrets: readonly string[]): string {
  return clean((err as Error | undefined)?.message, secrets, 160) ?? 'unknown error';
}

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === 'ENOENT';
}

function defaultReadText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

function defaultReadTail(path: string, maxBytes: number): string | null {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    const read = readSync(fd, buf, 0, buf.length, start);
    const text = buf.subarray(0, read).toString('utf8');
    if (start === 0) return text;
    // The cut usually lands inside a line: drop that partial first line.
    const nl = text.indexOf('\n');
    return nl === -1 ? '' : text.slice(nl + 1);
  } finally {
    closeSync(fd);
  }
}

interface LedgerPart {
  ledger: Status['ledger'];
  run: RunInfo | null;
}

function orderedCounts(counts: Map<string, number>): StateCount[] {
  const known = STATE_ORDER.filter((s) => counts.has(s));
  const other = [...counts.keys()].filter((s) => !STATE_ORDER.includes(s)).sort(compareStrings);
  return [...known, ...other].map((state) => ({ state, count: counts.get(state) ?? 0 }));
}

/** Read-only: `readJsonWithBackup` never takes the ledger lock and never writes. */
function readLedger(file: string, secrets: readonly string[], problems: string[]): LedgerPart {
  const none: LedgerPart = { ledger: null, run: null };
  let loaded: { data: unknown; source: 'main' | 'backup' } | null;
  try {
    loaded = readJsonWithBackup<unknown>(file);
  } catch (err) {
    problems.push(`ledger unreadable: ${errorText(err, secrets)}`);
    return none;
  }
  if (loaded === null) return none;
  if (!isObj(loaded.data)) {
    problems.push('ledger has an unexpected shape');
    return none;
  }
  if (loaded.source === 'backup') problems.push('ledger.json is unreadable; showing ledger.json.bak');
  const data = loaded.data;
  const entries = isObj(data.entries) ? Object.values(data.entries) : [];
  const counts = new Map<string, number>();
  for (const e of entries) {
    const state = (isObj(e) ? clean(e.state, secrets, 30) : null) ?? 'unknown';
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  const r = data.run;
  const run: RunInfo | null = isObj(r)
    ? {
        id: clean(r.id, secrets),
        budgetUsd: num(r.budgetUsd),
        spentUsd: num(r.spentUsd),
        prsOpened: num(r.prsOpened),
        maxPrs: num(r.maxPrs),
      }
    : null;
  return { ledger: { source: loaded.source, total: entries.length, counts: orderedCounts(counts) }, run };
}

function listRunIds(runsDir: string): string[] {
  try {
    return readdirSync(runsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && RUN_ID.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => compareStrings(b, a));
  } catch {
    return [];
  }
}

/** The state of the ledger's run, or (with no ledger) of the newest run directory that has a readable state. */
function readRunState(runsDir: string, ledgerRunId: string | null, secrets: readonly string[], problems: string[]): RunStateInfo | null {
  let candidates: string[];
  if (ledgerRunId === null) candidates = listRunIds(runsDir);
  else candidates = RUN_ID.test(ledgerRunId) ? [ledgerRunId] : [];
  for (const id of candidates) {
    const file = join(runsDir, id, 'state.json');
    if (!existsSync(file)) continue;
    try {
      const st = RunState.peek(file);
      if (!isObj(st)) continue;
      return {
        runId: clean(st.runId, secrets) ?? id,
        target: clean(st.target, secrets),
        status: clean(st.status, secrets, 20),
        current: clean(st.current, secrets),
        resumes: num(st.resumes),
      };
    } catch (err) {
      problems.push(`run state of ${id} unreadable: ${errorText(err, secrets)}`);
    }
  }
  return null;
}

function readHeartbeat(file: string, now: number, readText: NonNullable<StatusDeps['readText']>, secrets: readonly string[], problems: string[]): HeartbeatInfo | null {
  let raw: unknown;
  try {
    const text = readText(file);
    if (text === null) return null;
    raw = JSON.parse(text);
  } catch (err) {
    problems.push(`heartbeat unreadable: ${errorText(err, secrets)}`);
    return null;
  }
  if (!isObj(raw)) {
    problems.push('heartbeat has an unexpected shape');
    return null;
  }
  const intervalSec = positive(raw.intervalSec);
  const intervalMs = positive(raw.intervalMs) ?? (intervalSec === null ? null : intervalSec * 1000);
  const staleAfterMs = intervalMs === null ? DEFAULT_STALE_MS : intervalMs * STALE_FACTOR;
  const rawTs = typeof raw.ts === 'string' ? Date.parse(raw.ts) : num(raw.ts);
  const tsMs = rawTs !== null && Number.isFinite(rawTs) ? rawTs : null;
  const ageMs = tsMs === null ? null : Math.max(0, now - tsMs);
  return {
    ts: tsMs === null ? null : new Date(tsMs).toISOString(),
    ageMs,
    intervalMs,
    staleAfterMs,
    // A heartbeat with no usable timestamp proves no liveness.
    stale: ageMs === null || ageMs > staleAfterMs,
    round: num(raw.round),
    status: clean(raw.status, secrets, 30),
  };
}

function readEvents(file: string, readTail: NonNullable<StatusDeps['readTail']>, secrets: readonly string[], problems: string[]): { events: StatusEvent[]; torn: number } {
  let text: string | null;
  try {
    text = readTail(file, TAIL_BYTES);
  } catch (err) {
    problems.push(`night log unreadable: ${errorText(err, secrets)}`);
    return { events: [], torn: 0 };
  }
  if (text === null) return { events: [], torn: 0 };
  const lines = text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .slice(-LAST_EVENT_COUNT);
  const events: StatusEvent[] = [];
  let torn = 0;
  for (const line of lines) {
    let rec: unknown;
    try {
      rec = JSON.parse(line);
    } catch {
      rec = null;
    }
    if (!isObj(rec)) {
      torn += 1;
      continue;
    }
    const detail = EVENT_DETAIL_KEYS.flatMap((k) => {
      const v = clean(rec[k], secrets);
      return v === null ? [] : [`${k}=${v}`];
    }).join(' ');
    events.push({ ts: clean(rec.ts, secrets, 40) ?? '?', type: clean(rec.type, secrets, 40) ?? 'event', detail });
  }
  return { events, torn };
}

/**
 * Gather the status of a Vigil checkout. Strictly read-only: it never takes the ledger lock, never
 * creates a file and tolerates every file being missing or torn (problems are listed, not thrown).
 */
export function collectStatus(cwd: string, deps: StatusDeps = {}): Status {
  const now = (deps.now ?? Date.now)();
  const secrets = collectSecrets(deps.env ?? {});
  const readText = deps.readText ?? defaultReadText;
  const readTail = deps.readTail ?? defaultReadTail;
  const problems: string[] = [];
  const runsDir = join(cwd, 'runs');
  const { ledger, run } = readLedger(join(runsDir, 'ledger.json'), secrets, problems);
  const runState = readRunState(runsDir, run?.id ?? null, secrets, problems);
  const heartbeat = readHeartbeat(join(runsDir, 'watch', 'heartbeat.json'), now, readText, secrets, problems);
  const { events, torn } = readEvents(join(runsDir, 'watch', 'night.jsonl'), readTail, secrets, problems);
  return { generatedAt: new Date(now).toISOString(), ledger, run, runState, heartbeat, events, tornLines: torn, problems };
}

function formatDuration(ms: number): string {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hours = Math.floor(min / 60);
  if (hours >= 48) return `${Math.floor(hours / 24)}d`;
  return min % 60 === 0 ? `${hours}h` : `${hours}h ${min % 60}m`;
}

function usd(n: number | null): string {
  return n === null ? '?' : `$${n.toFixed(2)}`;
}

function ledgerLine(s: Status): string {
  if (s.ledger === null) return 'ledger: none';
  const counts = s.ledger.counts.map((c) => `${c.state} ${c.count}`).join(', ');
  return `ledger: ${s.ledger.total} ${s.ledger.total === 1 ? 'entry' : 'entries'}${counts ? ` (${counts})` : ''}`;
}

function runLine(s: Status): string {
  if (s.runState === null) return `run: ${s.run?.id ?? 'none'}`;
  const r = s.runState;
  const parts = [`run: ${r.runId} (${r.status ?? 'unknown'})`];
  if (r.target) parts.push(`target ${r.target}`);
  parts.push(`current ${r.current ?? 'none'}`);
  return parts.join(', ');
}

function spendLine(s: Status): string {
  if (s.run === null) return 'spend: unknown';
  const { spentUsd, budgetUsd, prsOpened, maxPrs } = s.run;
  const pct = spentUsd !== null && budgetUsd !== null && budgetUsd > 0 ? ` (${Math.round((spentUsd / budgetUsd) * 100)}%)` : '';
  return `spend: ${usd(spentUsd)} of ${usd(budgetUsd)}${pct}, PRs ${prsOpened ?? '?'}/${maxPrs ?? '?'}`;
}

function heartbeatLine(s: Status): string {
  const h = s.heartbeat;
  if (h === null) return 'heartbeat: none';
  const extra = [h.round === null ? '' : `round ${h.round}`, h.status ?? ''].filter(Boolean).join(', ');
  const limit = formatDuration(h.staleAfterMs);
  const age = h.ageMs === null ? 'time unknown' : `${formatDuration(h.ageMs)} ago`;
  const flag = h.stale ? `STALE (limit ${limit})` : 'ok';
  return `heartbeat: ${age}, ${flag}${extra ? `, ${extra}` : ''}`;
}

/** A compact block of text; every value in it was already redacted and flattened by `collectStatus`. */
export function formatStatus(s: Status): string {
  const lines = ['Vigil status', ledgerLine(s), runLine(s), spendLine(s), heartbeatLine(s)];
  if (s.events.length === 0 && s.tornLines === 0) {
    lines.push('last events: none');
  } else {
    lines.push('last events:');
    for (const e of s.events) lines.push(`  ${e.ts} ${e.type}${e.detail ? ` ${e.detail}` : ''}`);
    if (s.tornLines > 0) lines.push(`  (${s.tornLines} unreadable ${s.tornLines === 1 ? 'line' : 'lines'} skipped)`);
  }
  if (s.problems.length > 0) {
    lines.push('problems:');
    for (const p of s.problems) lines.push(`  ${p}`);
  }
  return lines.join('\n');
}
