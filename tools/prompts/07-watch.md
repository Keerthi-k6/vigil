You are extending Vigil (TypeScript on Node 22, which runs .ts files directly: use erasable syntax only, explicit .ts import extensions, no enums, namespaces or parameter properties). Read docs/ARCHITECTURE.md, src/workflow.ts, src/ledger.ts and src/config.ts first, and follow the style of the existing modules.

Rules for this session:
- Touch only the files named in the task. Do not edit src/cli.ts, README.md or docs/ (a later session wires and documents everything).
- New modules are pure and dependency-injected (clock, sleep, process runner, fetch, filesystem where practical) so every test runs with no network, no Tirion and no real waiting.
- Write tests with node:test in test/. Run `node --test --test-timeout=60000` and `npm run coverage`; keep src/ line coverage at 95% or more.
- Never weaken the Sonar gate and add no suppressions (no // NOSONAR, no exclusions). Escape or validate every untrusted string. Route anything logged or written through the existing redaction helpers.
- No network, no package installs, no commits. Use apply_patch/write_file for edits (no python/sed heredocs, no rm -rf, no git reset/clean).
- Finish with a short summary of what you built, the public API, and the test results.

TASK: build `watch`, a supervisor for unattended nights. Create src/watch.ts and test/watch.test.ts only.

Export `watch(o: WatchOptions): Promise<WatchSummary>`. The caller (a later session) supplies the real implementations; you design the interface and test it with fakes.

WatchOptions: cwd; targets: string[] (round-robin order); intervalMinutes (default 20); maxHours (default 8); budgetUsd (total across the whole night, default 20); maxPrs (total, default 3); maxRounds (optional); now(): number and sleep(ms): Promise<void> (injected); runTarget(target, caps: {budgetUsd, maxPrs}): Promise<RunSummary[]> (injected; RunSummary is in src/workflow.ts); resumeInterrupted(): Promise<RunSummary[]> (injected); fs helpers as needed.

Behavior:
1. At start, call resumeInterrupted() once, log it, and count its spend and PRs.
2. Loop in rounds. In a round, visit each target that is still active, call runTarget with the REMAINING caps (total minus spent so far), and add the summaries' spentUsd and prsOpened to the night totals.
3. Stop, and report `stoppedBecause`, for: `time` (maxHours elapsed), `budget` (remaining budget is zero or less), `pr_cap`, `rounds` (maxRounds reached), `stop_file` (the file runs/watch/STOP exists; check before every target and every sleep), or `no_targets` (every target was skipped). Never start a target call after a stop condition holds.
4. Between rounds sleep intervalMinutes. If every summary in a round was `no_candidate`, double the interval for the next sleep up to 4 times the base (idle backoff) and reset it as soon as any round does real work.
5. If runTarget throws, log it and count consecutive failures for that target. After 3 consecutive failures skip that target for the rest of the night and log why. A single success resets its counter.
6. Night log: append human-readable lines to runs/watch/night.log ("2026-12-17T22:10:03Z round 2: target bottle finished outcome=withheld reason=no_failing_test spentUsd=1.00") and machine-readable JSON lines to runs/watch/night.jsonl with the same events: watch.started, watch.resumed, round.started, target.started, target.finished, target.failed, target.skipped, sleeping, idle_backoff, watch.finished. Append-only. Create directories as needed. Redact through the existing helpers in src/config.ts or src/events.ts.
7. Heartbeat: atomically rewrite runs/watch/heartbeat.json (temp file, then rename) on every loop step with {ts, round, status, spentUsd, prsOpened} so an outside process can see liveness.
8. Return WatchSummary {rounds, spentUsd, prsOpened, stoppedBecause, perTarget: Record<string, {runs, failures, skipped}>}.

Tests (fake clock and sleep, temp directories): every stop reason; the caps math (remaining, not total, is passed); idle backoff doubling to the cap and resetting; failure counting and skipping; resume at start with spend counted; the STOP file checked before a target and before a sleep; the log line and JSONL formats; heartbeat written atomically; a torn last JSONL line from a previous night does not break appending.
