You are extending Vigil (TypeScript on Node 22, which runs .ts files directly: use erasable syntax only, explicit .ts import extensions, no enums, namespaces or parameter properties). Read docs/ARCHITECTURE.md, src/workflow.ts, src/ledger.ts and src/config.ts first, and follow the style of the existing modules.

Rules for this session:
- Touch only the files named in the task. Do not edit src/cli.ts, README.md or docs/ (a later session wires and documents everything).
- New modules are pure and dependency-injected (clock, sleep, process runner, fetch, filesystem where practical) so every test runs with no network, no Tirion and no real waiting.
- Write tests with node:test in test/. Run `node --test --test-timeout=60000` and `npm run coverage`; keep src/ line coverage at 95% or more.
- Never weaken the Sonar gate and add no suppressions (no // NOSONAR, no exclusions). Escape or validate every untrusted string. Route anything logged or written through the existing redaction helpers.
- No network, no package installs, no commits. Use apply_patch/write_file for edits (no python/sed heredocs, no rm -rf, no git reset/clean).
- Finish with a short summary of what you built, the public API, and the test results.

TASK: a visual morning report. Create src/report-html.ts and test/report-html.test.ts, and make a small additive edit to src/report.ts so `writeReport` also writes `report.html` next to `report.md` (same atomic temp-then-rename discipline, and the same assertNoSecrets check on the final HTML). Touch nothing else. src/report.ts was just extended with a one-line summary and a "What went wrong" section; read it first and reuse its helpers instead of duplicating logic.

Export `renderReportHtml(input: ReportInput): string`, pure and deterministic (same input, same output). It returns ONE self-contained HTML file: inline CSS, no external assets, no fonts or scripts from the network, no JavaScript needed to read it. Dark theme that also reads well printed. Content, in this order:
1. Header with the run id and the "Tonight in one line" summary as large counters (examined, verified, withheld or failed, spent of budget, PRs opened).
2. "Bugs you would have shipped": per finding a card with the rule, file and line, the one-line diff, the receipt checks as pass/fail badges (testFailsOnBase, testPassesOnPatch, suiteNoNewFailures, diffScope, sonar), the expected-versus-actual line, and the failing and passing outputs in collapsible <details> blocks.
3. "Withheld items" with the reason chips.
4. "What went wrong" exactly as in the markdown report.
5. "The night, step by step": a timeline built from the events (step.started and step.finished with durations as proportional horizontal bars, `resume` events as restart markers), so a restart is visible at a glance.
6. Spend and per-step timings.

Security: ALL dynamic text (issue messages, file paths, event messages, test output) must be HTML-escaped. Add tests proving that `<script>`, `"` and `&` in an issue message, a file name, a failing output and an event message are escaped, and that the output contains no `<script`, no `http://` or `https://` resource loads (links to PRs are fine as plain <a href> only when the URL starts with https://github.com/). Also test: empty run, one verified finding, many withheld, a run with restarts, long output truncated, determinism, and that secrets cause writeReport to throw as before.

ONE MORE SMALL CHANGE in src/report.ts (with a test): the "What went wrong" detail currently reads the first of message, reason, error, excerpt, cap. Real `test.sanity_failed` events carry their detail in a `kind` field (for example "collection-error"), so add `kind` to that list, after `excerpt`. Add a test with such an event.
