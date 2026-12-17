You are extending Vigil (TypeScript on Node 22, which runs .ts files directly: use erasable syntax only, explicit .ts import extensions, no enums, namespaces or parameter properties). Read docs/ARCHITECTURE.md, src/workflow.ts, src/ledger.ts and src/config.ts first, and follow the style of the existing modules.

Rules for this session:
- Touch only the files named in the task. This is the integration session: you MAY edit src/cli.ts, src/config.ts, bin/vigil-run only if needed, README.md and the docs./
- New modules are pure and dependency-injected (clock, sleep, process runner, fetch, filesystem where practical) so every test runs with no network, no Tirion and no real waiting.
- Write tests with node:test in test/. Run `node --test --test-timeout=60000` and `npm run coverage`; keep src/ line coverage at 95% or more.
- Never weaken the Sonar gate and add no suppressions (no // NOSONAR, no exclusions). Escape or validate every untrusted string. Route anything logged or written through the existing redaction helpers.
- No network, no package installs, no commits. Use apply_patch/write_file for edits (no python/sed heredocs, no rm -rf, no git reset/clean).
- Finish with a short summary of what you built, the public API, and the test results.

TASK: integrate the new modules (src/watch.ts, src/babysit.ts, src/merge.ts, src/notify.ts, src/status.ts, src/report-html.ts) into the CLI and document them. Read each module and its tests first; do not change their behavior.

1. src/cli.ts: add commands, keeping every existing behavior, flag and exit code:
   - `watch --targets a,b [--interval-min N] [--max-hours N] [--budget-usd N] [--max-prs N] [--max-rounds N]`: builds the real `runTarget` (runAll for that target with the remaining caps) and `resumeInterrupted` (resume) from src/workflow.ts and calls watch(). Exit 0 unless the watch itself errors.
   - `babysit [--max-prs N] [--budget-usd N]`: runs babysit() for the target found in the ledger.
   - `merge`: runs mergeWhenGreen() (it refuses by itself unless the target has autoMerge true).
   - `status`: prints formatStatus(collectStatus(cwd)); read-only; exit 0.
   Update USAGE and parseCli (with tests), keep all output through the existing `emit` redaction helper.
2. Notifications: when VIGIL_NOTIFY_URL is set, send buildNotification(...) at the end of `run`, `resume`, `watch` and `babysit` (never fail the command because of it; the URL must never be printed).
3. Report: make sure `report.html` is written next to `report.md` and mentioned in the run summary line of `run`.
4. Docs: update README.md (Commands section with the new commands, a short "Overnight supervisor", "Follow-through on pull requests" and "Opt-in merge" description; keep the plain, factual tone, no marketing, and state clearly that merging is off unless a target sets autoMerge true), docs/ARCHITECTURE.md (module layout and the new ledger fields `babysit` and `merge`), docs/JUDGES.md (add the watch supervisor's STOP file and heartbeat to the section on checking the pull-the-plug test). Use sentence case in headings and US spelling.
5. Tests for the CLI wiring using the existing fake-injection pattern in test/cli.test.ts. Run the full suite and coverage.
