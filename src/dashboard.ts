import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { assertNoSecrets } from './config.ts';
import { collectSecrets, redactString } from './events.ts';
import { CSS, esc } from './report-html.ts';
import { compareStrings } from './util.ts';
import { CHECK_NAMES } from './verifier.ts';
import type { CheckName } from './verifier.ts';

// ---------------------------------------------------------------------------------------------
// Input model: plain, already-validated data. Everything read from disk is normalized here, so the
// renderer never sees a malformed value.
// ---------------------------------------------------------------------------------------------

export interface DashboardFs {
  /** File text, or null when the file is missing or unreadable. */
  read(path: string): string | null;
  /** Entry names of a directory, sorted; empty when it is missing. */
  list(path: string): string[];
}

export const nodeFs: DashboardFs = {
  read(path) {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  },
  list(path) {
    try {
      return readdirSync(path).sort(compareStrings);
    } catch {
      return [];
    }
  },
};

export interface DashEntry {
  issueKey: string;
  target: string;
  rule: string;
  file: string;
  line: number | null;
  message: string;
  state: string;
  prUrl: string | null;
  prNumber: number | null;
  receiptPath: string | null;
  reason: string | null;
  step: string | null;
  sessionId: string | null;
  costUsd: number;
  merged: boolean;
}

export interface LedgerSnapshot {
  /** Path relative to the repository root, e.g. `runs/ledger.run2.json`. */
  file: string;
  entries: DashEntry[];
}

export interface DashReceipt {
  file: string;
  issueKey: string;
  verdict: string;
  checks: Record<CheckName, boolean>;
  oneLineDiff: string;
}

export interface DashEvent {
  type?: unknown;
  [key: string]: unknown;
}

export interface EventsFile {
  file: string;
  events: DashEvent[];
}

export interface TextFile {
  file: string;
  text: string;
}

export interface TirionSession {
  file: string;
  name: string;
  sessionId: string | null;
  outcome: string;
  costUsd: number | null;
  finalText: string;
}

export interface SonarInfo {
  file: string;
  projectKey: string | null;
  organization: string | null;
  /** `.github/workflows/sonar.yml` exists: the gate runs in CI. */
  gateWorkflow: boolean;
}

export type PrState = 'MERGED' | 'CLOSED' | 'OPEN';

/** One line of `runs/pr-outcomes.json`: what GitHub said about a pull request. */
export interface PrOutcome {
  url: string;
  state: PrState;
  mergedAt: string | null;
  closedAt: string | null;
  note: string;
}

export interface DashboardInput {
  /** Prefix for links to evidence files, e.g. `../` when the page is written one level below the root. */
  linkPrefix: string;
  ledgers: LedgerSnapshot[];
  receipts: DashReceipt[];
  events: EventsFile[];
  hold: TextFile | null;
  rounds: TextFile | null;
  qualifyingLive: TextFile | null;
  /** `runs/rehearsal-live*.log`, oldest first. */
  rehearsalLogs: TextFile[];
  /** `runs/pr-outcomes.json`; null when absent or unreadable. */
  prOutcomes: PrOutcome[] | null;
  demo: TextFile | null;
  nightLog: TextFile | null;
  nightJsonl: EventsFile | null;
  /** `runs/tirion/*.result.json`: the sessions that built Vigil. */
  builds: TirionSession[];
  /** `runs/<run>/tirion/*.json`: the agent sessions of individual findings. */
  agentSessions: TirionSession[];
  sonar: SonarInfo | null;
  judges: boolean;
  /** Evidence that was expected and not found (or not readable). */
  missing: string[];
}

// ---------------------------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------------------------

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asStr(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function asNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function normEntry(v: unknown): DashEntry | null {
  if (!isObj(v)) return null;
  const key = asStr(v.issueKey);
  if (!key) return null;
  const pr = isObj(v.pr) ? v.pr : {};
  const withheld = isObj(v.withheld) ? v.withheld : {};
  const failure = isObj(v.failure) ? v.failure : {};
  const tirion = isObj(v.tirion) ? v.tirion : {};
  return {
    issueKey: key,
    target: asStr(v.target) ?? '',
    rule: asStr(v.rule) ?? '',
    file: asStr(v.file) ?? '',
    line: asNum(v.line) ?? null,
    message: asStr(v.message) ?? '',
    state: asStr(v.state) ?? 'unknown',
    prUrl: asStr(pr.url) ?? null,
    prNumber: asNum(pr.number) ?? null,
    receiptPath: asStr(v.receiptPath) ?? null,
    reason: asStr(withheld.reason) ?? asStr(failure.reason) ?? asStr(v.skipReason) ?? null,
    step: asStr(withheld.step) ?? asStr(failure.step) ?? null,
    sessionId: asStr(tirion.sessionId) ?? null,
    costUsd: asNum(tirion.costUsd) ?? 0,
    merged: isObj(v.merge) && asStr(v.merge.sha) !== undefined,
  };
}

function normLedger(file: string, v: unknown): LedgerSnapshot | null {
  if (!isObj(v) || !isObj(v.entries)) return null;
  const entries = Object.values(v.entries)
    .map(normEntry)
    .filter((e): e is DashEntry => e !== null)
    .sort((a, b) => compareStrings(a.issueKey, b.issueKey));
  return { file, entries };
}

function normReceipt(file: string, v: unknown): DashReceipt | null {
  if (!isObj(v) || v.schema !== 'vigil.receipt/1') return null;
  const checks = isObj(v.checks) ? v.checks : {};
  const ok = {} as Record<CheckName, boolean>;
  for (const name of CHECK_NAMES) {
    const c = checks[name];
    ok[name] = isObj(c) && c.ok === true;
  }
  return { file, issueKey: asStr(v.issueKey) ?? '', verdict: asStr(v.verdict) ?? 'unknown', checks: ok, oneLineDiff: asStr(v.oneLineDiff) ?? '' };
}

function normSession(file: string, v: unknown): TirionSession | null {
  if (!isObj(v)) return null;
  const usage = isObj(v.usage) ? v.usage : {};
  const session = isObj(usage.session) ? usage.session : isObj(usage.turn) ? usage.turn : {};
  const micros = asNum(session.estimated_usd_micros);
  const base = file.slice(file.lastIndexOf('/') + 1);
  return {
    file,
    name: base.replace(/\.result\.json$|\.json$/, ''),
    sessionId: asStr(v.session_id) ?? null,
    outcome: (isObj(v.outcome) ? asStr(v.outcome.status) : undefined) ?? 'unknown',
    costUsd: micros === undefined ? null : micros / 1e6,
    finalText: asStr(v.final_text) ?? '',
  };
}

const PR_STATES: ReadonlySet<string> = new Set(['MERGED', 'CLOSED', 'OPEN']);

function normOutcome(v: unknown): PrOutcome | null {
  if (!isObj(v)) return null;
  const url = asStr(v.url);
  const state = asStr(v.state)?.toUpperCase();
  if (!url || state === undefined || !PR_STATES.has(state)) return null;
  return { url, state: state as PrState, mergedAt: asStr(v.mergedAt) ?? null, closedAt: asStr(v.closedAt) ?? null, note: asStr(v.note) ?? '' };
}

/** The array of outcomes (entries that are not valid are dropped), or null when the file is not an array. */
function normOutcomes(v: unknown): PrOutcome[] | null {
  return Array.isArray(v) ? v.map(normOutcome).filter((o): o is PrOutcome => o !== null) : null;
}

function parseEvents(text: string): DashEvent[] {
  const out: DashEvent[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const v = parseJson(line);
    if (isObj(v)) out.push(v);
  }
  return out;
}

/** The two keys the page shows. No other property is read, so a token in the file can never reach the page. */
function parseSonar(file: string, text: string, gateWorkflow: boolean): SonarInfo {
  const pick = (key: string): string | null => {
    for (const line of text.split('\n')) {
      const m = /^\s*([\w.]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (m && m[1] === key && m[2] !== '') return m[2];
    }
    return null;
  };
  return { file, projectKey: pick('sonar.projectKey'), organization: pick('sonar.organization'), gateWorkflow };
}

/** The crash-point rehearsal transcripts, oldest first: a later run supersedes an earlier one. */
const REHEARSAL_LOGS: readonly string[] = ['rehearsal-live.log', 'rehearsal-live2.log', 'rehearsal-live3.log', 'rehearsal-live4.log'];

/** Read every evidence file that exists. A missing, unreadable or malformed file is skipped and listed in `missing`. */
export function loadDashboardInput(root: string, fs: DashboardFs = nodeFs): DashboardInput {
  const missing: string[] = [];
  const abs = (rel: string): string => join(root, ...rel.split('/'));
  const text = (rel: string, label = rel): TextFile | null => {
    const t = fs.read(abs(rel));
    if (t === null) {
      missing.push(label);
      return null;
    }
    return { file: rel, text: t };
  };
  /** Read and parse each named JSON file; unreadable or invalid ones are listed. */
  const jsonFiles = <T>(dir: string, names: string[], norm: (file: string, v: unknown) => T | null): T[] => {
    const out: T[] = [];
    for (const name of names) {
      const rel = `${dir}/${name}`;
      const t = fs.read(abs(rel));
      const item = t === null ? null : norm(rel, parseJson(t));
      if (item === null) missing.push(`${rel} (${t === null ? 'unreadable' : 'invalid'})`);
      else out.push(item);
    }
    return out;
  };

  const runNames = fs.list(abs('runs'));
  const ledgers = jsonFiles('runs', runNames.filter((n) => /^ledger\..+\.json$/.test(n)), normLedger);
  if (ledgers.length === 0) missing.push('runs/ledger.*.json');

  const receipts: DashReceipt[] = [];
  const events: EventsFile[] = [];
  const agentSessions: TirionSession[] = [];
  for (const name of runNames) {
    const dir = `runs/${name}`;
    receipts.push(...jsonFiles(`${dir}/receipts`, fs.list(abs(`${dir}/receipts`)).filter((n) => n.endsWith('.json')), normReceipt));
    agentSessions.push(...jsonFiles(`${dir}/tirion`, fs.list(abs(`${dir}/tirion`)).filter((n) => n.endsWith('.json')), normSession));
    const ev = fs.read(abs(`${dir}/events.jsonl`));
    if (ev !== null) events.push({ file: `${dir}/events.jsonl`, events: parseEvents(ev) });
  }
  if (receipts.length === 0) missing.push('runs/*/receipts/*.json');
  if (events.length === 0) missing.push('runs/*/events.jsonl');

  const hold = text('runs/qualifying/hold.log');
  const rounds = text('runs/qualifying/rounds.log');
  // Optional: only the end time of the six-hour run lives here, so a missing file is not reported.
  const liveText = fs.read(abs('runs/qualifying-live.log'));
  const rehearsalLogs = REHEARSAL_LOGS.flatMap((n) => text(`runs/${n}`) ?? []);
  const outcomesText = fs.read(abs('runs/pr-outcomes.json'));
  const prOutcomes = outcomesText === null ? null : normOutcomes(parseJson(outcomesText));
  if (prOutcomes === null) missing.push(outcomesText === null ? 'runs/pr-outcomes.json' : 'runs/pr-outcomes.json (invalid)');
  const demo = text('runs/demo-kill-restart.log');
  const nightLog = text('runs/watch/night.log');
  const nightText = fs.read(abs('runs/watch/night.jsonl'));
  if (nightText === null) missing.push('runs/watch/night.jsonl');

  const builds = jsonFiles('runs/tirion', fs.list(abs('runs/tirion')).filter((n) => n.endsWith('.result.json')), normSession);
  if (builds.length === 0) missing.push('runs/tirion/*.result.json');

  const sonarText = fs.read(abs('sonar-project.properties'));
  if (sonarText === null) missing.push('sonar-project.properties');
  const gateWorkflow = fs.read(abs('.github/workflows/sonar.yml')) !== null;
  const judgesText = fs.read(abs('docs/JUDGES.md'));
  if (judgesText === null) missing.push('docs/JUDGES.md');

  return {
    linkPrefix: '',
    ledgers,
    receipts,
    events,
    hold,
    rounds,
    qualifyingLive: liveText === null ? null : { file: 'runs/qualifying-live.log', text: liveText },
    rehearsalLogs,
    prOutcomes,
    demo,
    nightLog,
    nightJsonl: nightText === null ? null : { file: 'runs/watch/night.jsonl', events: parseEvents(nightText) },
    builds,
    agentSessions,
    sonar: sonarText === null ? null : parseSonar('sonar-project.properties', sonarText, gateWorkflow),
    judges: judgesText !== null,
    missing,
  };
}

// ---------------------------------------------------------------------------------------------
// Analysis: every number on the page is computed here from the input
// ---------------------------------------------------------------------------------------------

const STATE_RANK: ReadonlyMap<string, number> = new Map([
  ['pr_opened', 5],
  ['verified', 4],
  ['withheld', 3],
  ['failed', 2],
  ['skipped', 1],
]);

const rankOf = (e: DashEntry): number => STATE_RANK.get(e.state) ?? 0;

/** One entry per issue key across all snapshots: the furthest-progressed one (the first wins a tie). */
export function mergeEntries(ledgers: readonly LedgerSnapshot[]): DashEntry[] {
  const best = new Map<string, DashEntry>();
  for (const l of [...ledgers].sort((a, b) => compareStrings(a.file, b.file))) {
    for (const e of l.entries) {
      const cur = best.get(e.issueKey);
      if (!cur || rankOf(e) > rankOf(cur)) best.set(e.issueKey, e);
    }
  }
  return [...best.values()].sort((a, b) => compareStrings(a.issueKey, b.issueKey));
}

export type PointStatus = 'PASS' | 'FAIL' | 'none';

export interface CrashPoint {
  name: string;
  /** The result of the latest block for this point: its `PASS` or `FAIL` lines; `none` when the block has neither. */
  status: PointStatus;
  /** The log the latest block came from. */
  file: string;
  /** Exit code of the killed process, when the block records one. */
  exitCode: number | null;
  resumed: boolean | null;
  /** The first recorded failure reason of the latest block. */
  detail: string | null;
  /** Results of the earlier blocks for this point, oldest first. */
  earlier: PointStatus[];
  /** States of the entries in `runs/ledger.rehearsal-<name>.json`. */
  ledgerStates: string[];
}

const MAX_DETAIL_CHARS = 200;

/**
 * Blocks start with `--- crash point: <name>` and end at the next block or a `===` line; their `PASS` and
 * `FAIL` lines are the result. Logs are read in the order given and, for every distinct point, the latest
 * block wins, so a harness failure in an early log is superseded by a later run. Points keep the order
 * in which they first appeared.
 */
export function parseRehearsal(logs: readonly TextFile[], ledgers: readonly LedgerSnapshot[]): CrashPoint[] {
  const points = new Map<string, CrashPoint>();
  for (const log of logs) {
    let cur: CrashPoint | null = null;
    for (const line of log.text.split('\n')) {
      const head = /^--- crash point: (.+?)\s*$/.exec(line);
      if (head) {
        const before = points.get(head[1] as string);
        cur = { name: head[1] as string, status: 'none', file: log.file, exitCode: null, resumed: null, detail: null, earlier: before ? [...before.earlier, before.status] : [], ledgerStates: [] };
        points.set(cur.name, cur);
      } else if (/^===/.test(line)) {
        cur = null;
      } else if (cur) {
        const killed = /crashed as planned \(exit (\d+)\)/.exec(line);
        if (killed) cur.exitCode = Number(killed[1]);
        const resumed = /(?:resume|fresh run) exit (\d+)/.exec(line);
        if (resumed) cur.resumed = Number(resumed[1]) === 0;
        if (/^FAIL\b/.test(line)) {
          const rest = line.replace(/^FAIL\s*/, '');
          const cut = rest.indexOf(': ');
          const detail = (cut >= 0 ? rest.slice(cut + 2) : rest).slice(0, MAX_DETAIL_CHARS);
          if (detail !== '') cur.detail ??= detail;
          cur.status = 'FAIL';
        } else if (/^PASS\b/.test(line) && cur.status === 'none') {
          cur.status = 'PASS';
        }
      }
    }
  }
  for (const p of points.values()) {
    const snap = ledgers.find((l) => l.file === `runs/ledger.rehearsal-${p.name}.json`);
    p.ledgerStates = [...new Set(snap?.entries.map((e) => e.state) ?? [])].sort(compareStrings);
  }
  return [...points.values()];
}

export interface Demo {
  startedAt: string | null;
  killed: string | null;
  resumed: boolean;
  outcome: string | null;
  finishedAt: string | null;
}

export function parseDemo(text: string): Demo {
  const demo: Demo = { startedAt: null, killed: null, resumed: false, outcome: null, finishedAt: null };
  for (const line of text.split('\n')) {
    const start = /demo, (\S+?),/.exec(line);
    if (start && line.startsWith('===') && demo.startedAt === null) demo.startedAt = start[1] as string;
    const killed = /pipeline killed, exit code (\d+)/.exec(line);
    if (killed) demo.killed = `exit code ${killed[1]}`;
    if (/^\[4\/4\] Resuming/.test(line)) demo.resumed = true;
    const outcome = /^run=\S+ outcome=(\w+)/.exec(line);
    if (outcome && demo.resumed) demo.outcome = outcome[1] as string;
    const end = /demo finished, (\S+)/.exec(line);
    if (end) demo.finishedAt = end[1] as string;
  }
  return demo;
}

export interface SixHour {
  ticks: number;
  firstMinute: number | null;
  lastMinute: number | null;
  /** The hold log holds nothing but `held:` lines. */
  supervisionOnly: boolean;
  start: string | null;
  end: string | null;
  rounds: number;
  /** Length of the unattended window in minutes; null when nothing records one. */
  minutes: number | null;
}

const minutesBetween = (a: string | null, b: string | null): number | null => {
  if (a === null || b === null) return null;
  const ms = Date.parse(b) - Date.parse(a);
  return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms / 60000) : null;
};

export function analyzeHold(hold: TextFile, rounds: TextFile | null, live: TextFile | null): SixHour {
  const minutes: number[] = [];
  let other = 0;
  for (const line of hold.text.split('\n')) {
    const m = /^held: (\d+) minutes?\s*$/.exec(line);
    if (m) minutes.push(Number(m[1]));
    else if (line.trim() !== '') other += 1;
  }
  const roundLines = (rounds?.text ?? '').split('\n').filter((l) => /^--- \S/.test(l));
  const roundStart = /^--- (\S+)/.exec(roundLines[0] ?? '')?.[1] ?? null;
  const liveStart = /run started (\S+?),/.exec(live?.text ?? '')?.[1] ?? null;
  const end = /run finished (\S+)/.exec(live?.text ?? '')?.[1] ?? null;
  const start = roundStart ?? liveStart;
  const last = minutes.length > 0 ? Math.max(...minutes) : null;
  const spans = [minutesBetween(start, end), last].filter((n): n is number => n !== null);
  return {
    ticks: minutes.length,
    firstMinute: minutes.length > 0 ? Math.min(...minutes) : null,
    lastMinute: last,
    supervisionOnly: other === 0,
    start,
    end,
    rounds: roundLines.length,
    minutes: spans.length > 0 ? Math.max(...spans) : null,
  };
}

export function formatMinutes(total: number | null): string {
  if (total === null) return 'n/a';
  return `${Math.floor(total / 60)}h ${String(total % 60).padStart(2, '0')}m`;
}

export interface WatchView {
  firstLine: string | null;
  lastLine: string | null;
  rounds: number | null;
  stoppedBecause: string | null;
  spentUsd: number | null;
}

const MAX_LINE_CHARS = 300;

function keyValues(line: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of line.matchAll(/(\w+)=("(?:[^"\\]|\\.)*"|\S+)/g)) {
    const raw = m[2] as string;
    const parsed = raw.startsWith('"') ? parseJson(raw) : raw;
    out.set(m[1] as string, typeof parsed === 'string' ? parsed : raw);
  }
  return out;
}

export function analyzeWatch(log: TextFile | null, jsonl: EventsFile | null): WatchView {
  const lines = (log?.text ?? '').split('\n').filter((l) => l.trim() !== '');
  const view: WatchView = {
    firstLine: lines[0]?.slice(0, MAX_LINE_CHARS) ?? null,
    lastLine: lines.at(-1)?.slice(0, MAX_LINE_CHARS) ?? null,
    rounds: null,
    stoppedBecause: null,
    spentUsd: null,
  };
  const finished = jsonl?.events.findLast((e) => e.type === 'watch.finished');
  if (finished) {
    view.rounds = asNum(finished.rounds) ?? null;
    view.stoppedBecause = asStr(finished.stoppedBecause) ?? null;
    view.spentUsd = asNum(finished.spentUsd) ?? null;
    return view;
  }
  const line = lines.findLast((l) => / watch finished\b/.test(l));
  if (line) {
    const kv = keyValues(line);
    const rounds = Number(kv.get('rounds'));
    const spent = Number(kv.get('spentUsd'));
    view.rounds = kv.has('rounds') && Number.isFinite(rounds) ? rounds : null;
    view.stoppedBecause = kv.get('stoppedBecause') ?? null;
    view.spentUsd = kv.has('spentUsd') && Number.isFinite(spent) ? spent : null;
  }
  return view;
}

export interface Counters {
  examined: number;
  /** Entries a passing receipt vouches for (verified or pull request opened). */
  verified: number;
  prs: number;
  /** Pull requests recorded as merged; null when no pull request has a recorded outcome. */
  merged: number | null;
  /** Pull requests recorded as closed without merging; null when no outcome is recorded. */
  closed: number | null;
  withheld: number;
  longestMinutes: number | null;
  crashPoints: number;
  crashSurvived: number;
  buildUsd: number;
  runUsd: number;
  totalUsd: number;
}

const sum = (xs: readonly number[]): number => Math.round(xs.reduce((a, b) => a + b, 0) * 1e6) / 1e6;

/** `statuses` holds the outcome of each pull request. */
export function computeCounters(entries: readonly DashEntry[], points: readonly CrashPoint[], window: SixHour | null, builds: readonly TirionSession[], statuses: readonly PrStatus[] = []): Counters {
  const buildUsd = sum(builds.map((b) => b.costUsd ?? 0));
  const runUsd = sum(entries.map((e) => e.costUsd));
  const recorded = statuses.some((s) => s.state !== null);
  return {
    examined: entries.length,
    verified: entries.filter((e) => e.state === 'verified' || e.state === 'pr_opened').length,
    prs: entries.filter((e) => e.prUrl !== null || e.prNumber !== null).length,
    merged: recorded ? statuses.filter((s) => s.state === 'MERGED').length : null,
    closed: recorded ? statuses.filter((s) => s.state === 'CLOSED').length : null,
    withheld: entries.filter((e) => e.state === 'withheld' || e.state === 'failed').length,
    longestMinutes: window?.minutes ?? null,
    crashPoints: points.length,
    crashSurvived: points.filter((p) => p.status === 'PASS').length,
    buildUsd,
    runUsd,
    totalUsd: sum([buildUsd, runUsd]),
  };
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** One sentence derived from the counters. Outcomes are named only when they are recorded; receipts alone prove a fix, not that anyone accepted it. */
export function headline(c: Counters): string {
  const fixes =
    c.merged === null || c.closed === null
      ? plural(c.verified, 'fix verified by receipt', 'fixes verified by receipt')
      : `${plural(c.merged, 'fix merged', 'fixes merged')}, ${c.closed} closed after review`;
  return `${fixes}, ${plural(c.withheld, 'finding withheld', 'findings withheld')}, ${plural(c.crashSurvived, 'crash survived', 'crashes survived')}.`;
}

/** Plain-language reason and next step for each recorded withhold or failure reason. */
const REASONS: ReadonlyMap<string, readonly [string, string]> = new Map([
  ['no_failing_test', ['Vigil could not write a test that fails on the unfixed code, so it could not prove the finding is a real bug. It is likely a false positive.', 'Read the finding in Sonar. If it is real, write the failing test by hand; if not, mark it as a false positive.']],
  ['fix_not_effective', ['The generated fix did not make the new test pass.', 'Review the work branch and fix the code by hand, or let a later run try again.']],
  ['regression', ['The fix broke tests that passed before it.', 'Look at the suite output in the receipt, then fix the regression by hand.']],
  ['diff_scope', ['The fix touched files it is not allowed to change.', 'Check the diff on the work branch and keep only the intended change.']],
  ['sonar_check_failed', ['Sonar did not accept the patch.', 'Open the pull request analysis in Sonar and read the failing condition.']],
  ['sonar_timeout', ['Sonar did not finish its analysis in time.', 'Run Vigil again later; nothing needs fixing.']],
  ['flaky', ['The new test passed and failed on repeated runs, so it proves nothing.', 'Make the test deterministic by hand, or drop the finding.']],
  ['verification_failed', ['The verifier rejected the fix without naming a check.', 'Read the receipt for the details.']],
  ['reviewer_veto', ['A second, read-only agent reviewed the verified patch and objected, so a person should look before it ships.', 'Read the reviewer reasons on this card, then the diff on the work branch: fix it by hand, drop the finding, or run Vigil again.']],
  ['branch_has_commits', ['The work branch already had commits that Vigil did not make.', 'Inspect the branch. Delete it if it is stale, then run Vigil again.']],
  ['unexpected_commits', ['The work branch held commits Vigil did not expect.', 'Inspect the branch. Delete it if it is stale, then run Vigil again.']],
  ['out_of_scope', ['The agent edited files outside the allowed paths and Vigil reverted the edits.', 'Run Vigil again, or make the change by hand.']],
  ['test_passes_without_fix', ['The new test already passed before the fix, so it proves nothing.', 'Write a test that fails on the base code, or drop the finding.']],
  ['fix_failed', ['The agent could not produce a working fix within its rounds.', 'Fix the code by hand, or run Vigil again.']],
  ['no_passing_receipt', ['No passing receipt vouched for the fix, so no pull request was opened.', 'Run the verifier again and read its receipt.']],
  ['branch_head_mismatch', ['The work branch changed after it was verified, so Vigil did not open a pull request.', 'Verify the current head, then open the pull request by hand.']],
  ['sonar_unavailable', ['Sonar could not be reached.', 'Check the Sonar service and token, then run Vigil again.']],
  ['infrastructure_error', ['A step failed for a reason outside the finding.', 'Read the run events and run Vigil again.']],
]);

const UNKNOWN_REASON: readonly [string, string] = ['Vigil recorded this reason but has no plain-language note for it.', 'Read the run events and the receipt for the details.'];

export const reasonText = (reason: string | null): readonly [string, string] => (reason === null ? UNKNOWN_REASON : (REASONS.get(reason) ?? UNKNOWN_REASON));

const MAX_QUOTE_CHARS = 400;

/** Markdown to plain text: drops bold markers, backticks and leading list dashes; line breaks stay. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/^\s*- /, '').replace(/\*\*|`/g, '').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The agent's own closing words for this finding, from a Tirion session of the entry, as plain text capped at 400 characters. */
export function explanationFor(e: DashEntry, sessions: readonly TirionSession[]): string | null {
  const mine = [...sessions]
    .sort((a, b) => compareStrings(a.file, b.file))
    .filter((s) => s.finalText.trim() !== '' && ((e.sessionId !== null && s.sessionId === e.sessionId) || s.name.startsWith(`${e.issueKey}-`)));
  const text = plainText(mine.at(-1)?.finalText ?? '');
  if (text === '') return null;
  return text.length > MAX_QUOTE_CHARS ? `${text.slice(0, MAX_QUOTE_CHARS)}…` : text;
}

export function receiptFor(e: DashEntry, receipts: readonly DashReceipt[]): DashReceipt | null {
  const byPath = e.receiptPath === null ? undefined : receipts.find((r) => r.file === e.receiptPath);
  if (byPath) return byPath;
  const mine = receipts.filter((r) => r.issueKey === e.issueKey).sort((a, b) => compareStrings(a.file, b.file));
  return mine.find((r) => r.verdict === 'pass') ?? mine[0] ?? null;
}

export interface PrNote {
  state: 'MERGED' | 'CLOSED';
  text: string;
}

/** "Merged by hand" or "Closed" only when the ledger or an event records it. */
export function prNote(e: DashEntry, events: readonly EventsFile[]): PrNote | null {
  const merged: PrNote = { state: 'MERGED', text: 'Merged (recorded by Vigil)' };
  let note: PrNote | null = e.merged ? merged : null;
  for (const f of events) {
    for (const ev of f.events) {
      if (ev.issueKey !== e.issueKey) continue;
      if (ev.type === 'merge.done') note = merged;
      const seen = ev.type === 'babysit.observed' ? asStr(ev.prState)?.toUpperCase() : undefined;
      if (seen === 'MERGED' && note === null) note = { state: 'MERGED', text: 'Merged by hand' };
      if (seen === 'CLOSED') note = { state: 'CLOSED', text: 'Closed' };
    }
  }
  return note;
}

export interface PrStatus {
  /** Null when nothing records what became of the pull request. */
  state: PrState | null;
  /** The badge text, e.g. `Merged 2026-12-17`. */
  label: string;
  note: string | null;
}

const MAX_NOTE_CHARS = 300;

function shortDate(s: string | null): string | null {
  if (s === null || s.trim() === '') return null;
  return /^\d{4}-\d{2}-\d{2}/.exec(s)?.[0] ?? s.slice(0, 40);
}

const LABELS: Readonly<Record<PrState, string>> = { MERGED: 'Merged', CLOSED: 'Closed', OPEN: 'Open' };

/** What became of a pull request: `runs/pr-outcomes.json` first (joined by URL), then what the ledger or events record. */
export function prStatus(e: DashEntry, outcomes: readonly PrOutcome[] | null, events: readonly EventsFile[]): PrStatus {
  const hit = e.prUrl === null ? undefined : outcomes?.findLast((o) => o.url === e.prUrl);
  if (hit) {
    const date = shortDate(hit.state === 'MERGED' ? hit.mergedAt : hit.state === 'CLOSED' ? hit.closedAt : null);
    const note = hit.note.trim();
    return { state: hit.state, label: `${LABELS[hit.state]}${date === null ? '' : ` ${date}`}`, note: note === '' ? null : note.slice(0, MAX_NOTE_CHARS) };
  }
  const seen = prNote(e, events);
  if (seen) return { state: seen.state, label: seen.text, note: null };
  return { state: null, label: 'outcome not recorded', note: null };
}

// ---------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------

/** Control-room additions to the report theme. Every animation is switched off for reduced motion. */
const DASH_CSS = `
html{scroll-behavior:smooth;scroll-padding-top:4rem}
nav.top{position:sticky;top:0;z-index:5;display:flex;flex-wrap:wrap;gap:.3rem 1.2rem;align-items:baseline;margin:-2.5rem -2rem 2rem;padding:.65rem 2rem;background:rgba(251,252,253,.94);border-bottom:1px solid var(--line);backdrop-filter:blur(6px)}
nav.top a{color:var(--muted);font-size:.9rem;text-decoration:none}
nav.top a:hover,nav.top a:focus-visible{color:var(--ink);text-decoration:underline;text-underline-offset:4px}
nav.top .brand{color:var(--ink);font:700 1.25rem/1 var(--display);letter-spacing:.01em;margin-right:.6rem}
.hero{display:grid;grid-template-columns:minmax(0,1fr) minmax(17rem,24rem);gap:2.5rem;align-items:start;margin-bottom:1rem}
.hero-text h1{font-size:clamp(2.6rem,6vw,4.4rem)}
.headline{font:600 1.55rem/1.25 var(--display);color:var(--ink);margin:.4rem 0 1rem;max-width:30rem}
.receipt-wrap{filter:drop-shadow(0 10px 14px rgba(20,32,43,.16));transform:rotate(1.2deg)}
.receipt{background:#fff;padding:1.4rem 1.5rem 2.3rem;font:.84rem/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#1b2631;-webkit-mask:conic-gradient(from -45deg at bottom,#0000,#000 1deg 89deg,#0000 90deg) 50% 100%/14px 51% repeat-x,linear-gradient(#000 0 0) 0 0/100% calc(100% - 7px) no-repeat;mask:conic-gradient(from -45deg at bottom,#0000,#000 1deg 89deg,#0000 90deg) 50% 100%/14px 51% repeat-x,linear-gradient(#000 0 0) 0 0/100% calc(100% - 7px) no-repeat}
.receipt p{margin:0}
.rc-head{text-align:center;font-weight:700;letter-spacing:.12em;text-transform:uppercase;padding-bottom:.8rem;margin-bottom:.6rem!important;border-bottom:2px dashed #9fb0c0}
.rc-row{display:flex;align-items:baseline;gap:.4rem}
.rc-row i{flex:1;border-bottom:2px dotted #9fb0c0;transform:translateY(-.25rem)}
.rc-row b{font-weight:700}
.rc-foot{margin-top:.9rem!important;padding-top:.7rem;border-top:2px dashed #9fb0c0;text-align:center;font-weight:700}
.rc-head,.rc-row,.rc-foot{animation:feed .45s steps(6,end) both;animation-delay:calc(var(--i,0)*130ms + 150ms)}
@keyframes feed{from{clip-path:inset(0 0 100% 0);transform:translateY(-.5rem)}to{clip-path:inset(0);transform:none}}
.stamp{display:inline-block;transform:rotate(-4deg);padding:.15rem .7rem;border:3px double currentColor;border-radius:4px;font:700 1rem/1.3 var(--display);letter-spacing:.09em;text-transform:uppercase;opacity:.88;mix-blend-mode:multiply}
.stamp.m{color:var(--pass)}.stamp.c{color:var(--fail)}.stamp.w{color:var(--lamp-ink)}.stamp.o{color:var(--ink)}
.card{position:relative}
.card{padding-top:1.7rem;transition:box-shadow .15s,transform .15s}
.card:hover{box-shadow:0 8px 20px rgba(20,32,43,.12);transform:translateY(-2px)}
.card:has(.chip:not(.state)){border-left-color:var(--fail)}
.card:has(.chip.state){border-left-color:var(--muted)}
.card .stamp,.card p.status{position:absolute;top:-.95rem;right:1rem;margin:0;background:var(--paper);padding:0 .3rem;z-index:1}
.card .stamp{padding:.1rem .7rem}
.card p.status span{display:inline-block;transform:rotate(-3deg);padding:.1rem .65rem;border:3px double currentColor;border-radius:4px;background:none;font:700 .9rem/1.3 var(--display);letter-spacing:.08em;text-transform:uppercase}
.card p.status .badge.pass{color:var(--pass)}.card p.status .chip{color:var(--fail)}.card p.status .chip.state{color:var(--muted)}
.card h3{padding-right:0;font:700 1.35rem/1.15 var(--display);margin-bottom:.4rem}
.card h3 a{text-decoration-thickness:1px;text-underline-offset:3px}
.card .badges{grid-template-columns:1fr 1fr;gap:.1rem .8rem;margin:.8rem 0;padding:.6rem 0;border-top:1px dashed var(--line);border-bottom:1px dashed var(--line)}
.card .badge{font-size:.78rem;font-weight:500;white-space:normal;overflow-wrap:anywhere;line-height:1.35}
.card .badge.fail{color:var(--fail)}
.card>p:has(>code:only-child){margin:.5rem 0;font-size:.74rem;color:var(--muted);text-transform:none}
.card>p:has(>code:only-child) code{display:block;margin-top:.25rem;padding:.5rem .7rem;border-left:3px solid var(--ink);background:#eef2f6;color:var(--ink);font-size:.8rem;line-height:1.5;white-space:pre-wrap;word-break:break-word}
.card .muted:last-child{margin-bottom:0;font-size:.88rem;font-style:italic}
.cols{display:grid;gap:1.2rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,19rem),1fr));align-items:start}
.cols .card{margin:0;overflow-wrap:anywhere}
.card.human{border-left-color:var(--lamp)}
blockquote{margin:.6rem 0;padding:.5rem .9rem;border-left:3px solid var(--lamp);background:#f1f4f7;color:#2b3947;white-space:pre-wrap;font-size:.92rem}
.todo{color:#0a5ba6}
.src{font-size:.78rem}
.scroll{overflow-x:auto}
.ticks{display:flex;flex-wrap:wrap;gap:3px;margin:.8rem 0;padding-bottom:.4rem;border-bottom:2px solid var(--ink)}
.ticks i{display:block;width:.5rem;height:1.6rem;background:var(--ink)}
ol.tl{list-style:none;margin:.6rem 0;padding:0}
ol.tl li{margin:.35rem 0;padding:.4rem .8rem;border-left:4px solid var(--line);background:var(--paper);font-size:.9rem;overflow-wrap:anywhere}
ol.tl li.kill{border-color:var(--fail)}
ol.tl li.ok{border-color:var(--pass)}
section{scroll-margin-top:4rem}
@media (max-width:760px){
.hero{grid-template-columns:1fr}
.receipt-wrap{transform:none;max-width:26rem}
}
@media (max-width:600px){
body{padding:1.5rem 1rem 3rem}
nav.top{margin:-1.5rem -1rem 1.2rem;padding:.5rem 1rem}
.headline{font-size:1.25rem}
.row{grid-template-columns:minmax(5rem,9rem) 1fr 4rem}
}
@media (prefers-reduced-motion:reduce){
*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}
}
@media print{
nav.top{position:static;margin:0 0 1rem;padding:0;background:none;border:0}
.receipt-wrap{filter:none;transform:none}
.stamp{mix-blend-mode:normal}
details:not([open])>*:not(summary){display:block}
}
`;

const MAX_TICKS = 1500;
const PR_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/;
const SAFE_PATH = /^[\w./@+-]+$/;
const usd = (n: number): string => `$${n.toFixed(2)}`;

/** A relative link to an evidence file; anything that is not a plain relative path is shown as text. */
function pathLink(prefix: string, path: string): string {
  const ok = SAFE_PATH.test(path) && !path.split('/').includes('..') && /^(?:\.\.\/)*$/.test(prefix);
  return ok ? `<a href="${esc(prefix + path)}">${esc(path)}</a>` : `<code>${esc(path)}</code>`;
}

function from(items: readonly [pattern: string, count: number][]): string {
  const parts = items.map(([p, n]) => `<code>${esc(p)}</code> (${n === 0 ? 'not found' : `${n} file${n === 1 ? '' : 's'}`})`);
  return `<p class="muted src">Source: ${parts.join(', ')}.</p>`;
}

function section(id: string, title: string, body: readonly string[]): string {
  return [`<section id="${id}">`, `<h2>${esc(title)}</h2>`, ...body, '</section>'].join('\n');
}

const fileCount = (...files: readonly (unknown | null)[]): number => files.filter((f) => f !== null).length;

interface Model {
  input: DashboardInput;
  entries: DashEntry[];
  /** Outcome of each pull request entry, by issue key. */
  statuses: Map<string, PrStatus>;
  counters: Counters;
  points: CrashPoint[];
  window: SixHour | null;
  demo: Demo | null;
  watch: WatchView | null;
}

const hasPr = (e: DashEntry): boolean => e.prUrl !== null || e.prNumber !== null;

function analyze(input: DashboardInput): Model {
  const entries = mergeEntries(input.ledgers);
  const points = parseRehearsal(input.rehearsalLogs, input.ledgers);
  const window = input.hold ? analyzeHold(input.hold, input.rounds, input.qualifyingLive) : null;
  const statuses = new Map(entries.filter(hasPr).map((e) => [e.issueKey, prStatus(e, input.prOutcomes, input.events)] as const));
  return {
    input,
    entries,
    statuses,
    counters: computeCounters(entries, points, window, input.builds, [...statuses.values()]),
    points,
    window,
    demo: input.demo ? parseDemo(input.demo.text) : null,
    watch: input.nightLog || input.nightJsonl ? analyzeWatch(input.nightLog, input.nightJsonl) : null,
  };
}

function counter(value: string, label: string): string {
  return `<div class="counter"><b>${esc(value)}</b><span>${esc(label)}</span></div>`;
}

function shareRow(label: string, n: number, of: number): string {
  const pct = of > 0 ? Math.min(100, (n / of) * 100) : 0;
  return `<li class="row"><span class="label">${esc(label)}</span><span class="track"><span class="bar grow" style="width:${pct.toFixed(1)}%"></span></span><span class="dur">${n}</span></li>`;
}

function receiptRow(i: number, label: string, value: string): string {
  return `<p class="rc-row" style="--i:${i}"><span>${esc(label)}</span><i></i><b>${esc(value)}</b></p>`;
}

/** The night's tally as a till receipt: the one place the numbers are shown as numbers. */
function receipt(m: Model): string {
  const c = m.counters;
  const rows: [string, string][] = [
    ['Findings examined', String(c.examined)],
    ['Verified by receipt', String(c.verified)],
    ['Pull requests opened', String(c.prs)],
    ['Merged', c.merged === null ? 'n/a' : String(c.merged)],
    ['Closed after review', c.closed === null ? 'n/a' : String(c.closed)],
    ['Withheld', String(c.withheld)],
    ['Longest unattended run', formatMinutes(c.longestMinutes)],
    ['Crash points rehearsed', `${c.crashSurvived} of ${c.crashPoints} clean`],
    ['Total recorded spend', usd(c.totalUsd)],
  ];
  return [
    '<aside class="receipt-wrap" aria-label="The night, as a receipt">',
    '<div class="receipt">',
    '<p class="rc-head">Vigil<br>Night receipt</p>',
    ...rows.map(([l, v], i) => receiptRow(i + 1, l, v)),
    '<p class="rc-foot" style="--i:11">No receipt, no PR.</p>',
    '</div>',
    '</aside>',
  ].join('\n');
}

function headerSection(m: Model): string {
  return [
    '<header id="top" class="hero">',
    '<div class="hero-text">',
    '<p><span class="stamp o">Merge is off by default</span></p>',
    '<h1>Vigil morning dashboard</h1>',
    `<p class="headline">${esc(headline(m.counters))}</p>`,
    '<p class="muted">Vigil opens pull requests only on the operator\'s own fork. Every number on this page is computed from the evidence files under <code>runs/</code>.</p>',
    '</div>',
    receipt(m),
    '</header>',
  ].join('\n');
}

function glanceSection(m: Model): string {
  const c = m.counters;
  return section('glance', 'Night at a glance', [
    '<ol class="timeline">',
    shareRow('Verified by receipt', c.verified, c.examined),
    shareRow('Pull requests', c.prs, c.examined),
    ...(c.merged === null || c.closed === null ? [] : [shareRow('Merged', c.merged, c.examined), shareRow('Closed after review', c.closed, c.examined)]),
    shareRow('Withheld', c.withheld, c.examined),
    '</ol>',
    `<p class="muted">Spend: ${esc(usd(c.buildUsd))} building Vigil with Tirion plus ${esc(usd(c.runUsd))} across the findings.</p>`,
    from([
      ['runs/ledger.*.json', m.input.ledgers.length],
      ['runs/pr-outcomes.json', fileCount(m.input.prOutcomes)],
      ['runs/rehearsal-live*.log', m.input.rehearsalLogs.length],
      ['runs/qualifying/hold.log', fileCount(m.input.hold)],
      ['runs/tirion/*.result.json', m.input.builds.length],
    ]),
  ]);
}

function chips(r: DashReceipt | null): string {
  if (r === null) return '<div class="badges"><span class="chip state">no receipt found</span></div>';
  const items = CHECK_NAMES.map((n) => `<span class="badge ${r.checks[n] ? 'pass' : 'fail'}">${r.checks[n] ? '✓' : '✗'} ${esc(n)}: ${r.checks[n] ? 'pass' : 'fail'}</span>`);
  return `<div class="badges">${items.join('')}</div>`;
}

const where = (e: DashEntry): string => `${e.file}${e.line === null ? '' : `:${e.line}`}`;

function prCard(m: Model, e: DashEntry): string {
  const url = e.prUrl === null ? null : PR_URL.exec(e.prUrl);
  const repo = url ? `${url[1]}/${url[2]}` : e.target;
  const number = e.prNumber ?? (url ? Number(url[3]) : null);
  const label = `${esc(repo)} #${number === null ? '?' : esc(String(number))}`;
  const head = url ? `<a href="${esc(url[0])}" rel="noopener noreferrer">${label}</a>` : label;
  const r = receiptFor(e, m.input.receipts);
  const st = m.statuses.get(e.issueKey) ?? prStatus(e, m.input.prOutcomes, m.input.events);
  const cls = st.state === 'MERGED' ? 'badge pass' : st.state === 'CLOSED' ? 'chip' : 'chip state';
  return [
    '<article class="card">',
    `<h3>${head}</h3>`,
    `<p><code>${esc(e.rule)}</code> in <code>${esc(where(e))}</code> <span class="key">${esc(e.issueKey)}</span></p>`,
    chips(r),
    r === null || r.oneLineDiff === '' ? '' : `<p>One-line diff: <code>${esc(r.oneLineDiff.slice(0, 200))}</code></p>`,
    `<p class="status"><span class="${cls}">${esc(st.label)}</span></p>`,
    st.note === null ? '' : `<p class="muted">${esc(st.note)}</p>`,
    '</article>',
  ].join('\n');
}

function prSection(m: Model): string {
  const prs = m.entries.filter(hasPr);
  const body = prs.length === 0 ? '<p class="muted">No pull requests are recorded.</p>' : `<div class="cols">\n${prs.map((e) => prCard(m, e)).join('\n')}\n</div>`;
  return section('prs', 'Pull requests', [
    body,
    from([
      ['runs/ledger.*.json', m.input.ledgers.length],
      ['runs/*/receipts/*.json', m.input.receipts.length],
      ['runs/*/events.jsonl', m.input.events.length],
      ['runs/pr-outcomes.json', fileCount(m.input.prOutcomes)],
    ]),
  ]);
}

function humanCard(m: Model, e: DashEntry): string {
  const [what, todo] = reasonText(e.reason);
  const quote = explanationFor(e, [...m.input.agentSessions, ...m.input.builds]);
  return [
    '<article class="card human">',
    '<span class="stamp w">Withheld</span>',
    `<h3><code>${esc(e.rule)}</code> in <code>${esc(where(e))}</code> <span class="key">${esc(e.issueKey)}</span></h3>`,
    e.message === '' ? '' : `<p>${esc(e.message)}</p>`,
    `<p><span class="chip state">${esc(e.state)}</span> <span class="chip">${esc(e.reason ?? 'unknown')}</span>${e.step === null ? '' : ` <span class="chip state">at ${esc(e.step)}</span>`}</p>`,
    `<p>${esc(what)}</p>`,
    quote === null ? '' : `<blockquote>${esc(quote)}</blockquote>`,
    `<p class="todo">What a person can do: ${esc(todo)}</p>`,
    '</article>',
  ].join('\n');
}

function humanSection(m: Model): string {
  const rows = m.entries.filter((e) => e.state === 'withheld' || e.state === 'failed');
  const body = rows.length === 0 ? '<p class="muted">Nothing needs a person.</p>' : `<div class="cols">\n${rows.map((e) => humanCard(m, e)).join('\n')}\n</div>`;
  return section('human', 'Needs a human', [
    body,
    from([
      ['runs/ledger.*.json', m.input.ledgers.length],
      ['runs/*/tirion/*.json', m.input.agentSessions.length],
    ]),
  ]);
}

function runSection(m: Model): string {
  const w = m.window;
  const src = from([
    ['runs/qualifying/hold.log', fileCount(m.input.hold)],
    ['runs/qualifying/rounds.log', fileCount(m.input.rounds)],
    ['runs/qualifying-live.log', fileCount(m.input.qualifyingLive)],
  ]);
  if (w === null) return section('run', 'The six-hour run', ['<p class="muted">No hold log was found.</p>', src]);
  const shown = Math.min(w.ticks, MAX_TICKS);
  const ticks = Array.from({ length: shown }, (_, i) => `<i style="--i:${i}"></i>`).join('');
  return section('run', 'The six-hour run', [
    `<p>${w.ticks} tick${w.ticks === 1 ? '' : 's'} held. Started ${esc(w.start ?? 'not recorded')}, ended ${esc(w.end ?? 'not recorded')}, longest unattended window ${esc(formatMinutes(w.minutes))}. Pipeline rounds logged: ${w.rounds}.</p>`,
    `<div class="ticks" role="img" aria-label="${w.ticks} hold ticks">${ticks}</div>`,
    w.ticks > shown ? `<p class="muted">${w.ticks - shown} more ticks not drawn.</p>` : '',
    w.supervisionOnly ? '<p class="restart">The hold loop is supervision only: it recorded <code>held:</code> ticks and started no pipeline run.</p>' : '',
    src,
  ]);
}

function pointResult(p: CrashPoint): string {
  const chip = p.status === 'PASS' ? '<span class="badge pass">PASS</span>' : p.status === 'FAIL' ? '<span class="badge fail">FAIL</span>' : '<span class="chip state">no result recorded</span>';
  const detail = p.detail === null ? '' : `<br><span class="muted src">${esc(p.detail)}</span>`;
  const earlier = p.earlier.length === 0 ? '' : `<br><span class="muted src">earlier runs: ${esc(p.earlier.map((s) => (s === 'none' ? 'no result' : s)).join(', '))}</span>`;
  return `${chip}${detail}${earlier}`;
}

function pointsTable(points: readonly CrashPoint[], prefix: string): string {
  const yes = (v: boolean | null): string => (v === null ? 'not recorded' : v ? 'yes' : 'no');
  const rows = points.map(
    (p) =>
      `<tr><td><code>${esc(p.name)}</code></td><td>${pointResult(p)}</td><td>${p.exitCode === null ? 'not recorded' : `exit ${p.exitCode}`}</td><td>${yes(p.resumed)}</td><td>${pathLink(prefix, p.file)}</td><td>${p.ledgerStates.length === 0 ? 'no ledger' : esc(p.ledgerStates.join(', '))}</td></tr>`,
  );
  return `<div class="scroll"><table><thead><tr><th>Kill point</th><th>Latest result</th><th>Killed</th><th>Resumed</th><th>From log</th><th>Ledger</th></tr></thead><tbody>${rows.join('\n')}</tbody></table></div>`;
}

function demoTimeline(d: Demo): string {
  const done = d.outcome === 'verified' || d.outcome === 'pr_opened';
  return [
    '<ol class="tl">',
    `<li>Start: ${esc(d.startedAt ?? 'not recorded')}</li>`,
    `<li class="kill">Kill: ${esc(d.killed ?? 'not recorded')}</li>`,
    `<li>Resume: ${d.resumed ? 'yes' : 'not recorded'}</li>`,
    `<li class="${done ? 'ok' : ''}">Verified: ${esc(d.outcome === null ? 'not recorded' : done ? `yes (${d.outcome})` : d.outcome)}${d.finishedAt === null ? '' : ` at ${esc(d.finishedAt)}`}</li>`,
    '</ol>',
  ].join('\n');
}

function plugSection(m: Model): string {
  return section('plug', 'Pull the plug', [
    m.points.length === 0 ? '<p class="muted">No crash-point rehearsal was found.</p>' : `${pointsTable(m.points, m.input.linkPrefix)}\n<p class="muted">${m.points.length} distinct kill points. Each shows the result of its latest block across the rehearsal logs, so a harness failure that a later run fixed does not count against it.</p>`,
    m.demo === null ? '<p class="muted">No kill-and-restart demo transcript was found.</p>' : `<h3>Kill and restart demo</h3>\n${demoTimeline(m.demo)}`,
    from([
      ['runs/rehearsal-live*.log', m.input.rehearsalLogs.length],
      ['runs/ledger.rehearsal-*.json', m.input.ledgers.filter((l) => l.file.startsWith('runs/ledger.rehearsal-')).length],
      ['runs/demo-kill-restart.log', fileCount(m.input.demo)],
    ]),
  ]);
}

function watchSection(m: Model): string {
  const w = m.watch;
  const src = from([
    ['runs/watch/night.log', fileCount(m.input.nightLog)],
    ['runs/watch/night.jsonl', fileCount(m.input.nightJsonl)],
  ]);
  if (w === null) return section('watch', 'Watch log', ['<p class="muted">No watch log was found.</p>', src]);
  const na = 'not recorded';
  return section('watch', 'Watch log', [
    `<p>Rounds: ${w.rounds === null ? na : w.rounds}. Stop reason: ${esc(w.stoppedBecause ?? na)}. Spend: ${w.spentUsd === null ? na : esc(usd(w.spentUsd))}.</p>`,
    w.firstLine === null ? '' : `<p class="muted">First line</p><pre>${esc(w.firstLine)}</pre>`,
    w.lastLine === null ? '' : `<p class="muted">Last line</p><pre>${esc(w.lastLine)}</pre>`,
    src,
  ]);
}

function builtSection(m: Model): string {
  const sessions = [...m.input.builds].sort((a, b) => compareStrings(a.file, b.file));
  const top = Math.max(0, ...sessions.map((s) => s.costUsd ?? 0));
  const rows = sessions.map((s) => {
    const pct = top > 0 ? ((s.costUsd ?? 0) / top) * 100 : 0;
    const cost = s.costUsd === null ? 'n/a' : usd(s.costUsd);
    return `<tr><td>${esc(s.name)}</td><td>${esc(s.outcome)}</td><td class="num">${esc(cost)}</td><td><span class="track"><span class="bar grow" style="width:${pct.toFixed(1)}%"></span></span></td></tr>`;
  });
  const table =
    sessions.length === 0
      ? '<p class="muted">No Tirion session files were found.</p>'
      : `<div class="scroll"><table><thead><tr><th>Session</th><th>Outcome</th><th class="num">Cost</th><th>Share</th></tr></thead><tbody>${rows.join('\n')}<tr><td><b>Total</b></td><td>${sessions.length} sessions</td><td class="num"><b>${esc(usd(m.counters.buildUsd))}</b></td><td></td></tr></tbody></table></div>`;
  return section('built', 'Built by Tirion', [table, '<p class="muted">Costs are the estimates Tirion recorded in each result file.</p>', from([['runs/tirion/*.result.json', sessions.length]])]);
}

function evidenceSection(m: Model): string {
  const i = m.input;
  const text = [i.hold, i.rounds, i.qualifyingLive, ...i.rehearsalLogs, i.demo, i.nightLog].filter((f): f is TextFile => f !== null).map((f) => f.file);
  const groups: [string, string[]][] = [
    ['Ledger snapshots', i.ledgers.map((l) => l.file)],
    ['Receipts', i.receipts.map((r) => r.file)],
    ['Event logs', [...i.events.map((e) => e.file), ...(i.nightJsonl ? [i.nightJsonl.file] : [])]],
    ['Pull request outcomes', i.prOutcomes === null ? [] : ['runs/pr-outcomes.json']],
    ['Logs', text],
    ['Tirion build sessions', i.builds.map((b) => b.file)],
    ['Tirion agent sessions', i.agentSessions.map((s) => s.file)],
    ['Docs', i.judges ? ['docs/JUDGES.md'] : []],
  ];
  const links = groups
    .filter(([, files]) => files.length > 0)
    .map(([title, files]) => `<details><summary>${esc(title)} (${files.length})</summary><ul class="plain">${[...files].sort(compareStrings).map((f) => `<li>${pathLink(i.linkPrefix, f)}</li>`).join('')}</ul></details>`);
  const sonar = i.sonar;
  const sonarText =
    sonar === null
      ? 'No Sonar project file was found.'
      : `Sonar project: ${sonar.projectKey ?? 'not recorded'}${sonar.organization === null ? '' : ` (organization ${sonar.organization})`}. Quality gate: ${sonar.gateWorkflow ? 'checked in CI by .github/workflows/sonar.yml' : 'no CI workflow was found'}.`;
  const missing = i.missing.length === 0 ? '<p class="muted">Every evidence source was found.</p>' : `<ul class="plain">${i.missing.map((f) => `<li><code>${esc(f)}</code></li>`).join('')}</ul>`;
  return section('evidence', 'Evidence', [
    ...links,
    `<p>${esc(sonarText)}</p>`,
    '<h3>Evidence not found</h3>',
    missing,
  ]);
}

const NAV: readonly (readonly [string, string])[] = [
  ['glance', 'Glance'],
  ['prs', 'Pull requests'],
  ['human', 'Needs a human'],
  ['run', 'Six-hour run'],
  ['plug', 'Pull the plug'],
  ['watch', 'Watch'],
  ['built', 'Built by Tirion'],
  ['evidence', 'Evidence'],
];

/** Pure: the same input always gives the same bytes. One self-contained page: no scripts, no external requests, system fonts only. */
export function buildDashboard(input: DashboardInput): string {
  const m = analyze(input);
  const nav = NAV.map(([id, label]) => `<a href="#${id}">${esc(label)}</a>`).join('\n');
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">',
    '<title>Vigil morning dashboard</title>',
    `<style>${CSS}${DASH_CSS}</style>`,
    '</head>',
    '<body>',
    `<nav class="top" aria-label="Sections"><a class="brand" href="#top">Vigil</a>\n${nav}\n</nav>`,
    '<main>',
    headerSection(m),
    glanceSection(m),
    prSection(m),
    humanSection(m),
    runSection(m),
    plugSection(m),
    watchSection(m),
    builtSection(m),
    evidenceSection(m),
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------------------------

export interface WriteDashboardOptions {
  /** Repository root holding `runs/`. */
  root: string;
  outFile: string;
  env?: Record<string, string | undefined>;
  fs?: DashboardFs;
}

/** Same temp-then-rename discipline as the report writer. */
function writeTextAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Build the page from the evidence and write it atomically. Refuses when the HTML holds a secret value or a credential-shaped string. */
export function writeDashboard(o: WriteDashboardOptions): string {
  const input = loadDashboardInput(o.root, o.fs);
  const rel = relative(dirname(o.outFile), o.root).split(sep).filter((p) => p !== '');
  input.linkPrefix = rel.length > 0 && rel.every((p) => p === '..') ? `${rel.join('/')}/` : '';
  const html = buildDashboard(input);
  assertNoSecrets(html, collectSecrets(o.env ?? {}));
  if (redactString(html, []) !== html) throw new Error('refusing to write: output contains a credential-shaped string');
  mkdirSync(dirname(o.outFile), { recursive: true });
  writeTextAtomic(o.outFile, html);
  return o.outFile;
}
