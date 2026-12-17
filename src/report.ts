import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertNoSecrets } from './config.ts';
import type { LedgerEntry, RunCounters } from './ledger.ts';
import type { Receipt } from './verifier.ts';
import { compareStrings } from './util.ts';
import { renderReportHtml } from './report-html.ts';

export interface ReportEvent {
  type?: unknown;
  [key: string]: unknown;
}

export interface ReportInput {
  runId: string;
  entries: readonly LedgerEntry[];
  run: Readonly<RunCounters>;
  /** Receipts by issue key; entries without one are listed without evidence. */
  receipts: ReadonlyMap<string, Receipt>;
  events: readonly ReportEvent[];
}

/** A code fence longer than any backtick run inside `text`, so output can never close it early. */
function fence(text: string): string {
  let longest = 2;
  for (const m of text.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return '`'.repeat(longest + 1);
}

function block(text: string): string {
  const body = text.trim() === '' ? '(no output)' : text.trimEnd();
  const f = fence(body);
  return `${f}\n${body}\n${f}`;
}

/** Verified or PR-opened entries whose receipt passed: the only ones the report claims. */
export function shippedEntries(entries: readonly LedgerEntry[], receipts: ReadonlyMap<string, Receipt>): LedgerEntry[] {
  return entries.filter((e) => (e.state === 'verified' || e.state === 'pr_opened') && receipts.get(e.issueKey)?.verdict === 'pass');
}

function shipped(entries: readonly LedgerEntry[], receipts: ReadonlyMap<string, Receipt>): string[] {
  const out = ['## Bugs you would have shipped', ''];
  const good = shippedEntries(entries, receipts);
  if (good.length === 0) return [...out, 'None this run.', ''];
  for (const e of good) {
    const r = receipts.get(e.issueKey) as Receipt;
    const base = r.checks.testFailsOnBase;
    out.push(`### ${e.rule} in \`${e.file}${e.line === null ? '' : `:${e.line}`}\``, '');
    out.push(`- Issue: ${e.issueKey}. ${e.message}`);
    out.push(`- State: ${e.state}${e.pr ? ` (${e.pr.url})` : ''}`);
    out.push(`- One-line diff: \`${r.oneLineDiff.replace(/`/g, "'")}\``);
    if (typeof base.excerpt === 'string') out.push(`- Expected/actual: ${base.excerpt}`);
    out.push('', 'Failing output on the base:', '', block(r.failingOutput), '', 'Passing output on the patch:', '', block(r.passingOutput), '');
  }
  return out;
}

export function reasonOf(e: LedgerEntry): string {
  return e.withheld?.reason ?? e.failure?.reason ?? e.skipReason ?? 'unknown';
}

function withheld(entries: readonly LedgerEntry[]): string[] {
  const out = ['## Withheld items', ''];
  const rows = entries.filter((e) => e.state === 'withheld' || e.state === 'failed' || e.state === 'skipped');
  if (rows.length === 0) return [...out, 'None.', ''];
  for (const e of rows) {
    const step = e.withheld?.step ?? e.failure?.step;
    out.push(`- ${e.issueKey} (${e.rule}, \`${e.file}\`): ${e.state}, ${reasonOf(e)}${step ? ` at ${step}` : ''}`);
  }
  return [...out, ''];
}

export function timings(events: readonly ReportEvent[]): Map<string, { count: number; ms: number }> {
  const totals = new Map<string, { count: number; ms: number }>();
  for (const ev of events) {
    if (ev.type !== 'step.finished' || typeof ev.step !== 'string') continue;
    const t = totals.get(ev.step) ?? { count: 0, ms: 0 };
    t.count += 1;
    t.ms += typeof ev.ms === 'number' ? ev.ms : 0;
    totals.set(ev.step, t);
  }
  return totals;
}

function spend(input: ReportInput): string[] {
  const out = ['## Spend and timings', ''];
  out.push(`- Spent: $${input.run.spentUsd.toFixed(2)} of $${input.run.budgetUsd.toFixed(2)}`);
  out.push(`- Pull requests opened: ${input.run.prsOpened} of ${input.run.maxPrs}`);
  const totals = timings(input.events);
  for (const step of [...totals.keys()].sort(compareStrings)) {
    const t = totals.get(step) as { count: number; ms: number };
    out.push(`- ${step}: ${(t.ms / 1000).toFixed(1)}s over ${t.count} run${t.count === 1 ? '' : 's'}`);
  }
  return [...out, ''];
}

const SUMMARY_PREFIX = 'Tonight in one line:';
const MAX_DETAIL_CHARS = 160;

/** The three counts behind the one-line summary. */
export function tally(entries: readonly LedgerEntry[]): { examined: number; verified: number; lost: number } {
  const verified = entries.filter((e) => e.state === 'verified' || e.state === 'pr_opened').length;
  const lost = entries.filter((e) => e.state === 'withheld' || e.state === 'failed' || e.state === 'skipped').length;
  return { examined: entries.length, verified, lost };
}

export function summary(entries: readonly LedgerEntry[], run: Readonly<RunCounters>): string {
  const t = tally(entries);
  const examined = `${t.examined} finding${t.examined === 1 ? '' : 's'} examined`;
  return `${SUMMARY_PREFIX} ${examined}, ${t.verified} verified, ${t.lost} withheld or failed, $${run.spentUsd.toFixed(2)} spent.`;
}

/** Plain-language names for the events that record a problem. */
const PROBLEM_LABELS: ReadonlyMap<string, string> = new Map([
  ['step.error', 'A step errored'],
  ['step.fatal', 'A step failed fatally'],
  ['sonar.check_error', 'A Sonar check errored'],
  ['guard.violation', 'Edits outside the allowed paths were reverted'],
  ['test.sanity_failed', 'A new test failed its sanity check'],
  ['pr.error', 'Opening a pull request failed'],
  ['report.error', 'Writing the report errored'],
  ['run.aborted', 'The run was aborted'],
  ['cap.reached', 'A run cap was reached'],
  ['cap.max_prs', 'The pull request cap was reached'],
  ['cap.budget', 'The budget cap was reached'],
]);

/** One line, at most 160 characters. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_DETAIL_CHARS);
}

/** The event's message or reason: the first of `message`, `reason`, `error`, `excerpt`, `kind`, `cap`, then the guarded `paths`. */
function detailOf(ev: ReportEvent): string {
  for (const field of ['message', 'reason', 'error', 'excerpt', 'kind', 'cap']) {
    const v = ev[field];
    if (typeof v === 'string' && oneLine(v) !== '') return oneLine(v);
  }
  if (Array.isArray(ev.paths)) return oneLine(ev.paths.filter((p) => typeof p === 'string').join(', '));
  return '';
}

export const NOTHING_WRONG = 'Nothing went wrong that the log recorded.';

/** One plain sentence per problem event, in log order; empty when the log recorded none. */
export function wentWrongItems(events: readonly ReportEvent[]): string[] {
  const items: string[] = [];
  for (const ev of events) {
    const label = typeof ev.type === 'string' ? PROBLEM_LABELS.get(ev.type) : undefined;
    if (label === undefined) continue;
    const step = typeof ev.step === 'string' && ev.step !== '' ? ` in ${ev.step}` : '';
    const key = typeof ev.issueKey === 'string' && ev.issueKey !== '' ? ` for ${ev.issueKey}` : '';
    const detail = detailOf(ev);
    items.push(`${label}${step}${key}${detail === '' ? '.' : `: ${detail}`}`);
  }
  return items;
}

function wentWrong(events: readonly ReportEvent[]): string[] {
  const items = wentWrongItems(events);
  return ['## What went wrong', '', ...(items.length > 0 ? items.map((i) => `- ${i}`) : [NOTHING_WRONG]), ''];
}

/** Steps that started after each `resume` event, i.e. work redone or continued after a restart. */
function retried(events: readonly ReportEvent[]): string[] {
  const out = ['## Steps retried after a restart', ''];
  let restarts = 0;
  const lines: string[] = [];
  for (const ev of events) {
    if (ev.type === 'resume') {
      restarts += 1;
      lines.push(`- Restart ${restarts}: resumed at ${String(ev.ts ?? 'unknown time')}`);
    } else if (restarts > 0 && ev.type === 'step.started' && typeof ev.step === 'string') {
      lines.push(`  - ${ev.step} (re-entered)`);
    }
  }
  return [...out, ...(lines.length > 0 ? lines : ['None.']), ''];
}

/** Pure: the same inputs always give the same markdown. */
export function renderReport(input: ReportInput): string {
  const entries = [...input.entries].sort((a, b) => compareStrings(a.issueKey, b.issueKey));
  return [
    `# Vigil morning report: ${input.runId}`,
    '',
    summary(entries, input.run),
    '',
    ...shipped(entries, input.receipts),
    ...withheld(entries),
    ...wentWrong(input.events),
    ...spend(input),
    ...retried(input.events),
  ].join('\n');
}

export function readEvents(file: string): ReportEvent[] {
  if (!existsSync(file)) return [];
  const out: ReportEvent[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      out.push(JSON.parse(line) as ReportEvent);
    } catch {
      // A line torn by a crash is skipped; the log itself is never rewritten.
    }
  }
  return out;
}

function readReceipts(cwd: string, runDir: string, entries: readonly LedgerEntry[]): Map<string, Receipt> {
  const map = new Map<string, Receipt>();
  for (const e of entries) {
    const candidates = [e.receiptPath ? join(cwd, e.receiptPath) : null, join(runDir, 'receipts', `${e.issueKey}.json`)];
    for (const file of candidates) {
      if (file === null || !existsSync(file)) continue;
      try {
        map.set(e.issueKey, JSON.parse(readFileSync(file, 'utf8')) as Receipt);
        break;
      } catch {
        // Unreadable receipt: the entry is reported without evidence.
      }
    }
  }
  return map;
}

export interface WriteReportOptions {
  runDir: string;
  cwd: string;
  runId: string;
  entries: readonly LedgerEntry[];
  run: Readonly<RunCounters>;
  secrets: readonly string[];
}

/** Render from the ledger, receipts and events, scan for secrets, and write `report.md` and `report.html` atomically. Returns the markdown path. */
export function writeReport(o: WriteReportOptions): string {
  const input: ReportInput = {
    runId: o.runId,
    entries: o.entries,
    run: o.run,
    receipts: readReceipts(o.cwd, o.runDir, o.entries),
    events: readEvents(join(o.runDir, 'events.jsonl')),
  };
  const text = renderReport(input);
  const html = renderReportHtml(input);
  assertNoSecrets(text, o.secrets);
  assertNoSecrets(html, o.secrets);
  mkdirSync(o.runDir, { recursive: true });
  const path = join(o.runDir, 'report.md');
  writeTextAtomic(path, text);
  writeTextAtomic(join(o.runDir, 'report.html'), html);
  return path;
}

/** Same temp-then-rename discipline as the ledger, for plain text. */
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
