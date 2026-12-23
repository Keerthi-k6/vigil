import type { LedgerEntry } from './ledger.ts';
import { NOTHING_WRONG, reasonOf, shippedEntries, summary, tally, timings, wentWrongItems } from './report.ts';
import type { ReportEvent, ReportInput } from './report.ts';
import { compareStrings } from './util.ts';
import { CHECK_NAMES } from './verifier.ts';
import type { Receipt } from './verifier.ts';

/** Captured test output longer than this is cut, so one noisy run cannot bury the report. */
const MAX_OUTPUT_CHARS = 4000;
/** The timeline shows at most this many rows; the rest are counted. */
const MAX_TIMELINE_ROWS = 400;
/** Only plain github.com paths become links; everything else is shown as text. */
const GITHUB_URL = /^https:\/\/github\.com\/[\w.~/-]+$/;

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape text for element content and double- or single-quoted attributes. */
export function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c] as string);
}

export const CSS = `
:root{color-scheme:dark light;--bg:#05040d;--panel:#0b0a18;--line:#2b2447;--text:#f4f4f7;--muted:#9a97b5;--pass:#3dff8b;--fail:#ff5c7a;--warn:#ffd23f;--bar:#2ef2ff;--pink:#ff2fb9;--cyan:#2ef2ff;--yellow:#fff04d}
*{box-sizing:border-box}
body{margin:0;padding:2.5rem 2rem 4rem;color:var(--text);font:15px/1.55 Inter,system-ui,-apple-system,"Segoe UI",sans-serif;
background:radial-gradient(ellipse at 50% 120%,rgba(120,40,200,.45),transparent 55%),repeating-linear-gradient(105deg,rgba(150,160,255,.07) 0,rgba(150,160,255,.07) 1px,transparent 1px,transparent 46px),var(--bg);min-height:100vh}
main{max-width:66rem;margin:0 auto}
h1{margin:0 0 .5rem;font:700 2.6rem/1.05 "Chakra Petch","Avenir Next Condensed","Arial Narrow",Impact,sans-serif;letter-spacing:.04em;text-transform:uppercase;color:#ffe3f6;text-shadow:0 0 6px var(--pink),0 0 18px var(--pink),0 0 42px rgba(255,47,185,.7)}
h2{margin:2.5rem 0 .9rem;font:600 1rem/1.2 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.16em;text-transform:uppercase;color:var(--cyan);text-shadow:0 0 12px rgba(46,242,255,.6)}
h2::before{content:"// ";color:var(--yellow)}
h3{margin:0 0 .6rem;font-size:1.15rem}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.85rem}
pre{margin:.5rem 0 0;padding:.8rem;overflow:auto;white-space:pre-wrap;word-break:break-word;background:#04030a;border:1px solid var(--line);border-radius:4px}
a{color:var(--cyan)}
.muted{color:var(--muted)}
.counters{display:grid;grid-template-columns:repeat(auto-fit,minmax(9rem,1fr));gap:.9rem;margin:1.3rem 0}
.counter{background:var(--panel);border:1px solid var(--pink);box-shadow:0 0 0 1px rgba(255,47,185,.15),0 0 22px rgba(255,47,185,.28);border-radius:4px;padding:.8rem 1rem}
.counter:nth-child(even){border-color:var(--cyan);box-shadow:0 0 0 1px rgba(46,242,255,.15),0 0 22px rgba(46,242,255,.25)}
.counter b{display:block;font:700 2.3rem/1.1 "Chakra Petch","Avenir Next Condensed",Impact,sans-serif;color:#fff;text-shadow:0 0 14px rgba(46,242,255,.65)}
.counter span{color:var(--muted);font:.72rem/1.2 ui-monospace,Menlo,monospace;text-transform:uppercase;letter-spacing:.14em}
.card{background:var(--panel);border:1px solid var(--pink);box-shadow:0 0 28px rgba(255,47,185,.22);border-radius:4px;padding:1.2rem 1.3rem;margin:0 0 1.2rem}
.key{display:inline-block;margin-left:.5rem;padding:0 .5rem;border:1px solid var(--line);border-radius:3px;color:var(--muted);font:.72rem/1.6 ui-monospace,Menlo,monospace;letter-spacing:.04em}
.badges{display:flex;flex-wrap:wrap;gap:.45rem;margin:.7rem 0}
.badge,.chip{display:inline-block;padding:.12rem .65rem;border-radius:3px;border:1px solid var(--line);font:.78rem ui-monospace,Menlo,monospace}
.badge.pass{color:var(--pass);border-color:var(--pass);background:rgba(61,255,139,.07);text-shadow:0 0 8px rgba(61,255,139,.5)}
.badge.fail{color:var(--fail);border-color:var(--fail);background:rgba(255,92,122,.07)}
.chip{color:var(--warn);border-color:var(--warn)}
.chip.state{color:var(--muted);border-color:var(--line)}
details{margin-top:.5rem}
summary{cursor:pointer;color:var(--muted)}
ul.plain{padding-left:1.2rem}
ol.timeline{list-style:none;padding:0;margin:0}
.row{display:grid;grid-template-columns:minmax(8rem,16rem) 1fr 6rem;gap:.75rem;align-items:center;padding:.2rem 0;font-family:ui-monospace,Menlo,monospace;font-size:.85rem}
.row .label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row .dur{text-align:right;color:var(--muted);font-variant-numeric:tabular-nums}
.track{display:block;height:.6rem;background:#15122b;border-radius:2px;overflow:hidden}
.bar{display:block;height:100%;background:linear-gradient(90deg,var(--pink),var(--cyan));box-shadow:0 0 12px rgba(46,242,255,.6);border-radius:2px}
.bar.cut{background:repeating-linear-gradient(45deg,var(--fail),var(--fail) 4px,transparent 4px,transparent 8px);box-shadow:none}
.restart{margin:.6rem 0;padding:.4rem .8rem;border-left:3px solid var(--warn);background:var(--panel);color:var(--warn);font-family:ui-monospace,Menlo,monospace}
table{width:100%;border-collapse:collapse;margin-top:.75rem}
th,td{text-align:left;padding:.35rem .5rem;border-bottom:1px solid var(--line)}
th{color:var(--cyan);font:.72rem ui-monospace,Menlo,monospace;letter-spacing:.12em;text-transform:uppercase}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
@media print{
:root{--bg:#fff;--panel:#f6f8fa;--line:#d0d7de;--text:#1f2328;--muted:#57606a;--pass:#1a7f37;--fail:#cf222e;--warn:#9a6700;--bar:#0969da;--pink:#c2188f;--cyan:#0969da;--yellow:#9a6700}
body{padding:0;background:#fff}
h1,h2,.counter b{text-shadow:none;color:#1f2328}
.counter,.card,.bar{box-shadow:none}
pre{background:#fff}
.card,.row,.restart{break-inside:avoid}
}
`;

function counter(value: string, label: string): string {
  return `<div class="counter"><b>${esc(value)}</b><span>${esc(label)}</span></div>`;
}

function truncate(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n… truncated, ${text.length - MAX_OUTPUT_CHARS} more characters`;
}

function outputBlock(title: string, text: string): string {
  const body = text.trim() === '' ? '(no output)' : truncate(text.trimEnd());
  return `<details><summary>${esc(title)}</summary><pre>${esc(body)}</pre></details>`;
}

function prLink(e: LedgerEntry): string {
  if (!e.pr) return '';
  const label = `PR #${esc(String(e.pr.number))}`;
  const link = typeof e.pr.url === 'string' && GITHUB_URL.test(e.pr.url) ? `<a href="${esc(e.pr.url)}" rel="noopener noreferrer">${label}</a>` : label;
  return ` ${link}`;
}

function badges(r: Receipt): string {
  const items = CHECK_NAMES.map((name) => {
    const ok = r.checks[name]?.ok === true;
    return `<span class="badge ${ok ? 'pass' : 'fail'}">${ok ? '✓' : '✗'} ${esc(name)}: ${ok ? 'pass' : 'fail'}</span>`;
  });
  return `<div class="badges">${items.join('')}</div>`;
}

function card(e: LedgerEntry, r: Receipt): string {
  const excerpt = r.checks.testFailsOnBase.excerpt;
  const where = `${e.file}${e.line === null ? '' : `:${e.line}`}`;
  return [
    '<article class="card">',
    `<h3>${esc(e.rule)} in <code>${esc(where)}</code></h3>`,
    `<p>${esc(e.message)} <span class="key">issue ${esc(e.issueKey)}</span></p>`,
    `<p class="muted">State: ${esc(e.state)}${prLink(e)}</p>`,
    badges(r),
    `<p>One-line diff: <code>${esc(r.oneLineDiff)}</code></p>`,
    typeof excerpt === 'string' ? `<p>Expected/actual: ${esc(excerpt)}</p>` : '',
    outputBlock('Failing output on the base', r.failingOutput),
    outputBlock('Passing output on the patch', r.passingOutput),
    '</article>',
  ].join('\n');
}

function shippedSection(entries: readonly LedgerEntry[], receipts: ReadonlyMap<string, Receipt>): string {
  const good = shippedEntries(entries, receipts);
  const body = good.length === 0 ? '<p class="muted">None this run.</p>' : good.map((e) => card(e, receipts.get(e.issueKey) as Receipt)).join('\n');
  return `<section>\n<h2>Bugs you would have shipped</h2>\n${body}\n</section>`;
}

function withheldSection(entries: readonly LedgerEntry[]): string {
  const rows = entries.filter((e) => e.state === 'withheld' || e.state === 'failed' || e.state === 'skipped');
  const items = rows.map((e) => {
    const step = e.withheld?.step ?? e.failure?.step;
    const chips = [`<span class="chip state">${esc(e.state)}</span>`, `<span class="chip">${esc(reasonOf(e))}</span>`];
    if (step) chips.push(`<span class="chip">at ${esc(step)}</span>`);
    return `<li>${esc(e.issueKey)} (${esc(e.rule)}, <code>${esc(e.file)}</code>) ${chips.join(' ')}</li>`;
  });
  const body = rows.length === 0 ? '<p class="muted">None.</p>' : `<ul class="plain">\n${items.join('\n')}\n</ul>`;
  return `<section>\n<h2>Withheld items</h2>\n${body}\n</section>`;
}

function wentWrongSection(events: readonly ReportEvent[]): string {
  const items = wentWrongItems(events);
  const body = items.length === 0 ? `<p class="muted">${esc(NOTHING_WRONG)}</p>` : `<ul class="plain">\n${items.map((i) => `<li>${esc(i)}</li>`).join('\n')}\n</ul>`;
  return `<section>\n<h2>What went wrong</h2>\n${body}\n</section>`;
}

interface StepRow {
  kind: 'step';
  step: string;
  issueKey: string;
  /** Null when the step started and never finished (the run was cut off). */
  ms: number | null;
}
interface RestartRow {
  kind: 'restart';
  n: number;
  ts: string;
}

function validMs(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

function fmtSec(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Pair each `step.finished` with its `step.started`; a restart forgets steps that never finished. */
function timelineRows(events: readonly ReportEvent[]): (StepRow | RestartRow)[] {
  const rows: (StepRow | RestartRow)[] = [];
  const open = new Map<string, StepRow>();
  let restarts = 0;
  for (const ev of events) {
    if (ev.type === 'resume') {
      restarts += 1;
      open.clear();
      rows.push({ kind: 'restart', n: restarts, ts: typeof ev.ts === 'string' || typeof ev.ts === 'number' ? String(ev.ts) : 'unknown time' });
      continue;
    }
    if ((ev.type !== 'step.started' && ev.type !== 'step.finished') || typeof ev.step !== 'string') continue;
    const issueKey = typeof ev.issueKey === 'string' ? ev.issueKey : '';
    const key = `${ev.step}\n${issueKey}`;
    if (ev.type === 'step.started') {
      const row: StepRow = { kind: 'step', step: ev.step, issueKey, ms: null };
      open.set(key, row);
      rows.push(row);
      continue;
    }
    const row = open.get(key);
    if (row) {
      row.ms = validMs(ev.ms);
      open.delete(key);
    } else {
      rows.push({ kind: 'step', step: ev.step, issueKey, ms: validMs(ev.ms) });
    }
  }
  return rows;
}

function timelineSection(events: readonly ReportEvent[]): string {
  const all = timelineRows(events);
  const rows = all.slice(0, MAX_TIMELINE_ROWS);
  const longest = Math.max(1, ...rows.map((r) => (r.kind === 'step' ? (r.ms ?? 0) : 0)));
  const items = rows.map((r) => {
    if (r.kind === 'restart') return `<li class="restart">↻ Restart ${r.n}: resumed at ${esc(r.ts)}</li>`;
    const label = `${esc(r.step)}${r.issueKey === '' ? '' : ` <small class="muted">${esc(r.issueKey)}</small>`}`;
    if (r.ms === null) return `<li class="row"><span class="label">${label}</span><span class="track"><span class="bar cut" style="width:3%"></span></span><span class="dur">cut off</span></li>`;
    const width = Math.max(1, (r.ms / longest) * 100).toFixed(1);
    return `<li class="row"><span class="label">${label}</span><span class="track"><span class="bar" style="width:${width}%"></span></span><span class="dur">${fmtSec(r.ms)}</span></li>`;
  });
  const more = all.length > rows.length ? `\n<p class="muted">${all.length - rows.length} more rows not shown.</p>` : '';
  const body = items.length === 0 ? '<p class="muted">No steps were recorded.</p>' : `<ol class="timeline">\n${items.join('\n')}\n</ol>${more}`;
  return `<section>\n<h2>The night, step by step</h2>\n${body}\n</section>`;
}

function spendSection(input: ReportInput): string {
  const { spentUsd, budgetUsd, prsOpened, maxPrs } = input.run;
  const pct = budgetUsd > 0 ? Math.min(100, (spentUsd / budgetUsd) * 100) : 0;
  const totals = timings(input.events);
  const steps = [...totals.keys()].sort(compareStrings);
  const table =
    steps.length === 0
      ? '<p class="muted">No step timings recorded.</p>'
      : [
          '<table>',
          '<thead><tr><th>Step</th><th class="num">Runs</th><th class="num">Total</th><th class="num">Average</th></tr></thead>',
          '<tbody>',
          ...steps.map((s) => {
            const t = totals.get(s) as { count: number; ms: number };
            return `<tr><td>${esc(s)}</td><td class="num">${t.count}</td><td class="num">${fmtSec(t.ms)}</td><td class="num">${fmtSec(t.ms / t.count)}</td></tr>`;
          }),
          '</tbody>',
          '</table>',
        ].join('\n');
  return [
    '<section>',
    '<h2>Spend and timings</h2>',
    `<p>Spent $${spentUsd.toFixed(2)} of $${budgetUsd.toFixed(2)}. Pull requests opened: ${prsOpened} of ${maxPrs}.</p>`,
    `<span class="track"><span class="bar" style="width:${pct.toFixed(1)}%"></span></span>`,
    table,
    '</section>',
  ].join('\n');
}

/** Pure: the same inputs always give the same HTML. One self-contained page, no scripts and no external assets. */
export function renderReportHtml(input: ReportInput): string {
  const entries = [...input.entries].sort((a, b) => compareStrings(a.issueKey, b.issueKey));
  const t = tally(entries);
  const { spentUsd, budgetUsd, prsOpened, maxPrs } = input.run;
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">',
    `<title>${esc(`Vigil morning report: ${input.runId}`)}</title>`,
    `<style>${CSS}</style>`,
    '</head>',
    '<body>',
    '<main>',
    '<header>',
    `<h1>Vigil morning report: ${esc(input.runId)}</h1>`,
    `<p class="muted">${esc(summary(entries, input.run))}</p>`,
    '<div class="counters">',
    counter(String(t.examined), 'Findings examined'),
    counter(String(t.verified), 'Verified'),
    counter(String(t.lost), 'Withheld or failed'),
    counter(`$${spentUsd.toFixed(2)} of $${budgetUsd.toFixed(2)}`, 'Spent of budget'),
    counter(`${prsOpened} of ${maxPrs}`, 'PRs opened'),
    '</div>',
    '</header>',
    shippedSection(entries, input.receipts),
    withheldSection(entries),
    wentWrongSection(input.events),
    timelineSection(input.events),
    spendSection(input),
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
