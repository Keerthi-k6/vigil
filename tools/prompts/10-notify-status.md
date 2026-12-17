You are extending Vigil (TypeScript on Node 22, which runs .ts files directly: use erasable syntax only, explicit .ts import extensions, no enums, namespaces or parameter properties). Read docs/ARCHITECTURE.md, src/workflow.ts, src/ledger.ts and src/config.ts first, and follow the style of the existing modules.

Rules for this session:
- Touch only the files named in the task. Do not edit src/cli.ts, README.md or docs/ (a later session wires and documents everything).
- New modules are pure and dependency-injected (clock, sleep, process runner, fetch, filesystem where practical) so every test runs with no network, no Tirion and no real waiting.
- Write tests with node:test in test/. Run `node --test --test-timeout=60000` and `npm run coverage`; keep src/ line coverage at 95% or more.
- Never weaken the Sonar gate and add no suppressions (no // NOSONAR, no exclusions). Escape or validate every untrusted string. Route anything logged or written through the existing redaction helpers.
- No network, no package installs, no commits. Use apply_patch/write_file for edits (no python/sed heredocs, no rm -rf, no git reset/clean).
- Finish with a short summary of what you built, the public API, and the test results.

TASK: two small operator tools. Create src/notify.ts, src/status.ts, test/notify.test.ts and test/status.test.ts only.

1. src/notify.ts. `buildNotification(summaries: RunSummary[], run: RunCounters, opts?: {reportPath?: string; night?: boolean}): {text: string}` produces a short plain-text message: how many findings were verified, withheld or failed, PRs opened, spend, and the report path. `sendNotification(url: string | undefined, payload: {text: string}, fetchFn): Promise<{ok: boolean; skipped?: boolean; error?: string}>`: does nothing and returns skipped when url is empty; refuses any URL that is not https; POSTs JSON `{text, content}` (so Slack-style and Discord-style incoming webhooks both work) with a 10 second timeout; NEVER throws (every failure becomes {ok:false, error}); the error text must never contain the URL, because webhook URLs are secrets; redact the payload text through the existing helpers before sending.

2. src/status.ts. `collectStatus(cwd, deps?)` reads runs/ledger.json (via the existing Ledger or readJsonWithBackup, read-only: never take the lock), the run state, and, if present, runs/watch/heartbeat.json and the last 10 lines of runs/watch/night.jsonl. `formatStatus(s)` prints a compact, readable block: ledger counts per state, current run id and status, spend against budget, last heartbeat age (flag it stale if older than 3 times the interval it records, or 30 minutes by default), and the last events. It must work when any of those files is missing or torn, and must never modify anything.

Tests: https-only enforcement, skipped when unset, timeout and network failure handling, the error never leaking the URL, redaction, both webhook field names present, status with missing files, a torn JSONL tail, a stale heartbeat, and read-only behavior (the ledger lock is never taken and no file changes).
