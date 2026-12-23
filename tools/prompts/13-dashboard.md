You are extending Vigil (TypeScript on Node 22, which runs .ts files directly: use erasable syntax only, explicit .ts import extensions, no enums, namespaces or parameter properties). Read docs/ARCHITECTURE.md, src/workflow.ts, src/ledger.ts and src/config.ts first, and follow the style of the existing modules.

Rules for this session:
- Touch only the files named in the task. Do not edit src/cli.ts, README.md or docs/ (a later session wires and documents everything).
- New modules are pure and dependency-injected (clock, sleep, process runner, fetch, filesystem where practical) so every test runs with no network, no Tirion and no real waiting.
- Write tests with node:test in test/. Run `node --test --test-timeout=60000` and `npm run coverage`; keep src/ line coverage at 95% or more.
- Never weaken the Sonar gate and add no suppressions (no // NOSONAR, no exclusions). Escape or validate every untrusted string. Route anything logged or written through the existing redaction helpers.
- No network, no package installs, no commits. Use apply_patch/write_file for edits (no python/sed heredocs, no rm -rf, no git reset/clean).
- Finish with a short summary of what you built, the public API, and the test results.

Task: build the Vigil morning dashboard, a single static HTML page that tells the whole story of the project from its own evidence files, like a team lead's "what happened while I slept" board. It is generated offline from files under runs/ and is deterministic (same input, same bytes).

Files you may touch: new src/dashboard.ts, new test/dashboard.test.ts, and src/report-html.ts only to `export` its existing CSS constant and the `esc` helper so you can reuse the neon theme (do not change what renderReportHtml outputs). Do not edit src/cli.ts, README.md or docs/. A later session wires the command.

API: `buildDashboard(input: DashboardInput): string` (pure) and `loadDashboardInput(root: string, fs?): DashboardInput` (reads the evidence). Both take injected fs/clock so tests need no real repo. Also `writeDashboard({ root, outFile })` that writes atomically and refuses to write if the HTML matches a secret pattern (reuse the existing redaction helpers).

Evidence to read (all optional; a missing or unreadable file is skipped and listed under "Evidence not found", never a crash):
- runs/ledger.*.json ledger snapshots (`{version, run, entries}`, where `entries` is an object keyed by issue key). Each entry has issueKey, rule, file, line, message, state, pr {url, number}, receiptPath, and the withhold or failure reason fields (read src/ledger.ts for the real names).
- runs/*/receipts/*.json receipts (schema `vigil.receipt/1`, see src/receipt.ts or wherever it lives) and runs/*/events.jsonl.
- runs/qualifying/hold.log and rounds.log (the real 6 h supervised run: one `held:` line per tick), runs/rehearsal/rehearsal.log (crash-point rehearsal), runs/demo-kill-restart.log (the kill -9 demo transcript), runs/watch/night.log and night.jsonl (the watch supervisor).
- runs/tirion/*.result.json (Tirion build sessions: session id, outcome, usage and cost fields; list them as the "Built by Tirion" evidence).
Do not invent data: every number on the page must come from one of these files, and each section says which files it came from.

Sections, in this order (headings in sentence case; the theme may uppercase them with CSS):
1. Header and headline: one sentence derived from the data, e.g. "2 proven fixes, 2 false positives withheld, 1 crash survived." Show a "Merge is off by default" stamp. The page states that Vigil opens pull requests only on the operator's own fork.
2. Night at a glance: counters (findings examined, verified, pull requests opened, withheld, longest unattended run in hours and minutes, crash points rehearsed, total recorded spend). Counters must be computed, not typed.
3. Pull requests: one card per ledger entry that has a PR: repo, number (link only if it matches https://github.com/<owner>/<repo>/pull/<n>), rule and file, the five receipt checks as pass/fail chips, the one-line diff, and a "Merged by hand" or "Closed" note ONLY if the ledger or events record it (otherwise omit).
4. Needs a human: one card per withheld or failed entry with the recorded reason in plain language (reuse PROBLEM_LABELS or similar from src/report.ts), the quoted agent explanation if a Tirion result JSON for that entry has one (cap at 400 characters, escape it), and a "What a person can do" line.
5. The six-hour run: a CSS-only tick strip (one small block per `held:` line) plus the start and end times and the count; a note when the hold loop is supervision only.
6. Pull the plug: the kill points rehearsed (name, killed, resumed, outcome from the rehearsal log and the rehearsal ledgers), and the demo-kill-restart timeline (start, kill, resume, verified).
7. Watch log: first and last lines of runs/watch/night.log, rounds, stop reason, spend.
8. Built by Tirion: a table of the session files (name, outcome, cost) with the total.
9. Evidence: links as relative paths to the raw files (runs/..., docs/JUDGES.md), plus the Sonar project and gate as plain text from sonar-project.properties (read the key only; no tokens).

Look and feel: reuse the neon theme from src/report-html.ts (near-black navy, pink and cyan glow, yellow `//` accents, mono labels). Make it look like a control room, not a table dump: a sticky top bar with section anchors, glowing counters, an animated CSS rain background and a pulsing "live" dot, bars that grow in with CSS keyframes, and a tick strip. All motion must stop under `@media (prefers-reduced-motion: reduce)`. No JavaScript, no external requests, no web fonts (system font stacks only), keep the existing strict CSP meta (`default-src 'none'; style-src 'unsafe-inline'`). Responsive down to 390 px wide, readable in print. Escape every dynamic string.

Tests: cover each section with fixtures, missing files, a hostile string (`<script>`, quotes, ampersands) in every text field, determinism, the PR-link allowlist, a secret-looking string refusing to write, and no `<script`/`http://`/external `src=` in the output. Run `node --test --test-timeout=60000` and `npm run coverage`; keep src/ line coverage at 95% or more.
