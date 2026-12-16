# Vigil architecture

Tagline: the night crew whose fixes prove themselves.

One overnight Omega workflow: scout → test → fix → verify → pr, checkpointed after every step. Omega is the only authority for progress. Tirion writes code inside a worktree; it never decides what is done.

## Two Sonar gates (never conflate)

| Gate | Project | Purpose | Rule |
| --- | --- | --- | --- |
| (a) Vigil main | `keerthi-k6_vigil` | Hackathon event eligibility. CI: `.github/workflows/sonar.yml` | Already green. Never weaken the gate, exclusions or workflow. |
| (b) Target fork | `targets/<name>.json` → `sonarProjectKey` | Select work and verify fixes | Used only by `src/sonar.ts` and the verifier. |

Code and docs refer to them as `vigilGate` and `targetAnalysis`. No module reads both.

## Goals

- One end-to-end finding that ships as a PR with a machine-checked evidence receipt.
- Survive `kill -9` at any point and resume without duplicate branches, PRs, or spend.
- Deterministic verification; the LLM never judges its own work.
- A morning report that leads with bugs the user would have shipped.
- Hard caps: budget and max 3 PRs on the fork.

## Non-goals

- No LLM-based verification, scoring or PR approval.
- No merging, no PRs to upstream, no pushes by Tirion.
- No fixes for code smells, style or coverage findings. Only BUG/VULNERABILITY correctness findings.
- No multi-host scheduling or concurrency across findings in v1 (sequential, one worktree at a time).
- No dashboard or UI beyond the markdown report.

## Runtime constraints

- Node >=22.18, ESM TypeScript, `@future-agi/omega-core` and `-sdk`. Tests: `node --test`.
- Worktrees under repo-local `.work/<target>/<findingKey>/`. Never `/tmp` or `$TMPDIR` (set `TMPDIR` for children to `.work/tmp`).
- Secrets only via env (`SONAR_TOKEN`, `SONAR_ORG`, `GITHUB_TOKEN`/`gh` auth). Never in logs, ledger, receipts, or git. A redaction pass runs on every event before write.
- Sonar host: `https://sonarqube.us` (US).
- Long-run log: `runs/<timestamp>/events.jsonl`, append-only, unmodified after write (no rewriting, no filtering).

## Module layout

```
src/
  workflow.ts   Omega workflow definition, step wiring, caps (budget, max PRs), resume entry
  scout.ts      Select one candidate finding from Sonar + ledger
  sonar.ts      Sonar REST client: issues search, analysis trigger/wait, issue status
  ledger.ts     File-backed ledger, atomic checkpoint, state transitions, reconcile hooks
  git.ts        Clone, worktree add/remove, lockfile cleanup, diff paths, branch/push
  tirion.ts     Headless Tirion runner, AGENTS.md generation, session ids, path guard
  verifier.ts   Deterministic checks and evidence receipt (no network, no LLM)
  pr.ts         Look-up-then-create PR on fork via gh/REST; PR cap enforcement
  report.ts     Morning report markdown from ledger + receipts + events
  events.ts     Append-only events.jsonl writer with redaction
  procs.ts      Child process spawn with process groups, timeout, orphan sweep
  config.ts     Load and validate targets/<name>.json and env
targets/<name>.json
test/
  verifier.test.ts   ledger.test.ts   (node:test unit tests)
  fixtures/          tiny repos and canned Sonar/Tirion outputs
docs/ARCHITECTURE.md
```

Responsibilities in brief:

- **workflow**: the only place that sequences steps and enforces caps. Every step is `run(entry) → entry'` and idempotent.
- **ledger**: single source of truth. Writes via temp file in the same directory + `fsync` + `rename`. One writer (lockfile with pid check).
- **tirion**: spawns `tirion --prompt <p> --cd <worktree> --format result-json --prompt-permission-mode fail-on-ask --timeout N`; the fix step adds `--resume <session_id>`. Parses result-json for session id, cost, status. After each run, the path guard diffs the worktree against the allowed globs; a violation reverts the offending files and fails the round.
- **verifier**: pure functions over command results and diffs, plus a thin runner. Same inputs produce the same receipt (timestamps excluded from the verdict).
- **pr**: only module that pushes. Refuses unless `receipt.verdict === "pass"`.

## Target config (`targets/<name>.json`)

```json
{
  "name": "libtmux",
  "cloneUrl": "https://github.com/<user>/libtmux.git",
  "baseBranch": "master",
  "testCommand": ["uv", "run", "pytest", "-x", "--tb=short"],
  "singleTestCommand": ["uv", "run", "pytest", "{testFile}", "-q"],
  "baselineFailures": ["tests/test_server.py::test_x"],
  "sonarProjectKey": "keerthi-k6_libtmux",
  "sourceGlobs": ["src/libtmux/**/*.py"],
  "testGlobs": ["tests/**/*.py"],
  "limits": { "testTimeoutSec": 300, "tirionTimeoutSec": 900, "maxFixRounds": 3 }
}
```

`baselineFailures` is recorded once by running the suite on the clean base and committed to the file. Test and fix rounds only ever see the globs for their own step.

## Data model

### Ledger

File `runs/ledger.json` (shared across runs so "already attempted" survives), plus `runs/<timestamp>/state.json` for the current run. Both are written atomically.

```json
{
  "version": 1,
  "run": { "id": "2026-12-17T22-00-00Z", "budgetUsd": 20, "spentUsd": 3.4, "prsOpened": 1, "maxPrs": 3 },
  "entries": {
    "<issueKey>": {
      "issueKey": "AX...", "target": "libtmux", "rule": "python:S...", "file": "src/...", "line": 120,
      "state": "fix_ok",
      "branch": "vigil/libtmux/<issueKey>",
      "worktree": ".work/libtmux/<issueKey>",
      "baseSha": "...", "patchSha": "...",
      "tirion": { "sessionId": "...", "rounds": 2, "costUsd": 1.2 },
      "receiptPath": "runs/<ts>/receipts/<issueKey>.json",
      "pr": { "number": 12, "url": "..." },
      "withheld": { "reason": "...", "step": "verify" },
      "attempts": 1, "history": [{ "state": "...", "at": "...", "note": "..." }]
    }
  }
}
```

### Entry states

```
candidate → scouted → worktree_ready → test_written → fix_ok → verified → pr_opened
                 \________________ any step ________________/
                                    ↓
                    withheld(reason)  |  failed(reason)  |  skipped(reason)
```

- `scouted`: chosen and recorded before any work starts.
- `test_written`: Tirion produced a test change that is within `testGlobs` and (pre-verifier sanity run) fails on base.
- `fix_ok`: Tirion's fix passes the new test locally; patch committed on the branch (locally).
- `verified`: receipt verdict `pass`.
- `withheld`: evidence missing or a check failed. Terminal; reason is always stored. Counts as "attempted".
- `failed`: infrastructure error after retries. Retried on next run only if `attempts < 2`.
- `skipped`: never started (cap reached, ineligible).

Transitions are monotone forward; the ledger rejects any other move. Each transition is a single atomic checkpoint.

### Evidence receipt

`runs/<timestamp>/receipts/<issueKey>.json`

```json
{
  "schema": "vigil.receipt/1",
  "issueKey": "AX...", "target": "libtmux",
  "baseSha": "...", "patchSha": "...",
  "verdict": "pass",
  "checks": {
    "testFailsOnBase":   { "ok": true, "exitCode": 1, "kind": "assertion", "excerpt": "expected X, got Y" },
    "testPassesOnPatch": { "ok": true, "exitCode": 0 },
    "suiteNoNewFailures":{ "ok": true, "baseline": 9, "patched": 9, "newFailures": [] },
    "diffScope":         { "ok": true, "files": ["src/...", "tests/..."], "violations": [] },
    "sonar":             { "ok": true, "analysisRevision": "<patchSha>", "issueResolved": true, "newIssues": 0, "qualityGate": "OK" }
  },
  "oneLineDiff": "- if a > b:  + if a >= b:",
  "failingOutput": "...", "passingOutput": "...",
  "timings": { "totalSec": 412 }, "costUsd": 1.2,
  "createdAt": "..."
}
```

Verdict is `pass` only when every `checks.*.ok` is true. A missing check is `ok: false`, never absent.

## Flow and idempotency rules

Every step starts with **reconcile** (compare ledger to external state), then acts, then checkpoints. A resumed run re-enters at the entry's current state.

### 0. Startup (every run and every resume)

- Acquire the ledger lock; if the pid in the lockfile is dead, take over.
- Sweep orphans: kill process groups recorded in `state.json` (`pids`) that are still alive; remove stale `.git/index.lock`, `shallow.lock`, `HEAD.lock` and `*.lock` under each `.work/**` worktree and its gitdir, but only when no live git process owns them.
- Create `runs/<timestamp>/` (or reuse the current one on resume) and open `events.jsonl` in append mode.
- Check caps: `spentUsd < budgetUsd`, `prsOpened < maxPrs`. If either is hit, remaining entries become `skipped(cap)`.

### 1. Scout (`candidate → scouted`)

- Query `GET /api/issues/search` with `types=BUG,VULNERABILITY`, `statuses=OPEN,CONFIRMED`, `componentKeys=<sonarProjectKey>`, `organization=$SONAR_ORG`, bearer `SONAR_TOKEN`, paged.
- Filter: file matches `sourceGlobs`, not in the ledger in any terminal state, not already having a branch or PR (see PR step lookup), rule is a correctness rule (allowlist file, not smells).
- Rank deterministically (severity, then issue key) and pick one. Record `scouted` with the issue snapshot.
- Idempotent: if an entry is already `scouted` or later, reuse it; never re-pick.

### 2. Test (`scouted → worktree_ready → test_written`)

- Reconcile: if `.work/<target>/<key>` exists and `git worktree list` knows it, reuse and `git reset --hard <baseSha>` plus `clean -fd`; if the directory exists without registration, `git worktree prune`, remove it, recreate. Branch `vigil/<target>/<key>` is created or reset to `baseSha` if it has no commits beyond base.
- Omega writes the per-worktree `AGENTS.md`: the finding, allowed paths (test only), forbidden actions (no push, no network, no edits outside the worktree), and the test command.
- Run Tirion (test prompt). The path guard rejects any change outside `testGlobs`.
- Sanity run on base: the new test must fail. This is a fast pre-check only; the verifier repeats it authoritatively. Retry the prompt once if it passes or crashes, then `withheld(no_failing_test)`.
- Checkpoint stores `tirion.sessionId`.

### 3. Fix (`test_written → fix_ok`)

- Rewrite `AGENTS.md` for fix mode (allowed: `sourceGlobs` restricted to the finding's file and its directory; tests read-only).
- Up to `maxFixRounds` (3) Tirion calls with `--resume <sessionId>`. Each round's prompt includes the last failing output. After each round: path guard, run the new test.
- On pass, commit test and fix as two commits on the branch (Omega authors the commits). Record `patchSha`. State `fix_ok`.
- After three failed rounds: `withheld(fix_failed)`.
- Idempotent: if the branch already has the fix commit and the test passes, skip to `fix_ok`. Round count is checkpointed per round, so a resume does not exceed three.

### 4. Verify (`fix_ok → verified`)

Verifier runs in fresh checkouts of `baseSha` (with only the test file applied) and `patchSha`. No LLM, no network except the Sonar call.

1. **testFailsOnBase**: single-test command on base+test. Must exit non-zero and match the target's assertion signature (for example pytest `AssertionError`, exit 1, not exit 2 to 5, not a timeout, not `ImportError`/`SyntaxError`/collection error).
2. **testPassesOnPatch**: same command, exit 0.
3. **suiteNoNewFailures**: full suite on patch; failing set minus `baselineFailures` must be empty. A suite that does not complete (timeout, collection error) is a fail.
4. **diffScope**: `git diff --name-only base..patch` must be subset of `testGlobs ∪ scopedSourceGlobs`; no deletions of existing tests, no config/CI/lockfile edits.
5. **sonar**: push-free analysis of the exact revision (scanner run against the patch checkout with `sonar.analysis.revision=<patchSha>`, in a temporary branch analysis on the target project). Wait for the compute engine task, then confirm the original issue is `CLOSED`/absent and `new_violations` is 0. Mismatched revision means fail.
6. Write the receipt atomically, then checkpoint `verified` or `withheld(<failed check>)`.

Idempotent: the receipt is keyed by `issueKey` and `patchSha`; an existing receipt with the same `patchSha` is reused.

### 5. PR (`verified → pr_opened`)

- Refuse unless receipt verdict is `pass`, `prsOpened < maxPrs`, and the receipt's `patchSha` equals the branch head.
- Look up first: `gh pr list --repo <fork> --head vigil/<target>/<key> --state all`. If found, record it and finish (no create).
- Else check whether the remote branch exists (`git ls-remote`); push only if absent or behind (`--force-with-lease` never needed; refuse on divergence and withhold).
- Create the PR with the receipt summary as body, then checkpoint `pr_opened` and increment `prsOpened` in the same write.
- A crash between create and checkpoint is healed by the lookup on the next resume.
- Tirion is never given credentials; the push uses Omega's env only.

### 6. Report

`report.ts` renders `runs/<timestamp>/report.md` from ledger, receipts and events: (1) "Bugs you would have shipped" with one-line diff, failing output with expected/actual, and passing output; (2) withheld items and reasons; (3) spend, per-step timings; (4) steps retried after a restart (from `resume` events). Report generation is pure and re-runnable.

## Failure modes

| Failure | Handling |
| --- | --- |
| `kill -9` of Omega or any child | Next start: lock takeover, orphan sweep, lockfile cleanup, reconcile, resume at the entry's state. Atomic rename means the ledger is the old or new state, never torn. |
| Torn temp file left over | Delete `*.tmp` next to ledger at startup. |
| Sonar 401/403 or 5xx | Retry with backoff (3 tries); then `failed(sonar_unavailable)`. 401/403 aborts the run (config error). |
| Sonar analysis not finished | Poll with a deadline; timeout means `withheld(sonar_timeout)`, never assume pass. |
| Tirion timeout or crash | Kill the process group; counts as a round; budget charged from result-json if available, else estimated cost. |
| Tirion asks for permission | `fail-on-ask` makes it fail; round fails; no escalation. |
| Tirion touches forbidden paths | Path guard reverts files, round fails, event logged. |
| Test passes on base or crashes | Not a valid regression test. `withheld(no_failing_test)`. |
| Flaky test | Verifier runs the base-failure check twice; disagreement means `withheld(flaky)`. |
| Suite has new failures | `withheld(regression)`. |
| Budget exhausted mid-step | Finish checkpoint, stop before the next Tirion call, mark remaining `skipped(budget)`. |
| Push or PR API error | Retry; lookup-before-create keeps it safe. After retries, entry stays `verified` and is retried on the next run. |
| Worktree corruption | Remove and recreate from `baseSha` (the ledger and branch hold the real progress). |
| Secret appears in output | Redaction on event write; scan receipts and report for `SONAR_TOKEN` value before writing, abort the write on a hit. |
| Ledger corrupted | Keep `ledger.json.bak` (previous generation, written before each rename); load it if the main file fails to parse. |

## Test plan

### Unit tests (`node --test`, no network, no Tirion)

- `test/verifier.test.ts`: classify exit codes and outputs (assertion vs crash vs timeout vs collection error); baseline diff with extra and missing failures; diff scope with allowed, forbidden, deleted and renamed paths; receipt verdict is `fail` when any check is missing; deterministic receipt for the same inputs; Sonar result parsing (resolved, still open, new issues, wrong revision).
- `test/ledger.test.ts`: legal and illegal transitions; atomic write leaves a valid file after a simulated failure between temp write and rename; stale lock takeover; reconcile with fake external state (PR exists, branch exists, worktree missing); caps (max PRs, budget); "already attempted" filtering.
- Fixtures: tiny git repos created in `.work/test-*` (never `/tmp`), canned Sonar JSON, canned Tirion result-json.

### Integration rehearsal (manual, uses a scratch fork)

1. Dry run with fake Tirion (a script that writes a known test and fix) to prove the pipeline without spend.
2. Real run on one finding with `maxPrs=1`.

### kill -9 recovery rehearsal

For each marker point, set `VIGIL_CRASH_AT=<point>` (the workflow sends itself `SIGKILL` there), then restart and check the invariants.

| Crash point | Expected after restart |
| --- | --- |
| after `scouted` checkpoint | Same issue reused, no re-pick |
| mid worktree creation | Worktree pruned and recreated |
| during Tirion test run | Child group killed, round re-run, one session id kept |
| between temp write and rename | Previous ledger state loaded, `.tmp` removed |
| during full suite | Suite re-run, no stale processes |
| after `git push`, before PR create | Existing branch detected, PR created once |
| after PR create, before checkpoint | Lookup finds PR, ledger updated, `prsOpened` not double-counted |

Invariants checked by a script after every restart: no duplicate branches or PRs on the fork (`gh pr list`), `prsOpened <= maxPrs`, no `*.lock` files, no orphan `tirion` or test processes (`pgrep`), `events.jsonl` still valid JSONL with a `resume` event, report shows the retried step.

## Build plan

Small milestones, each ending with green `npm test` and a commit.

1. **One finding end to end** (hard-coded target): `config`, `sonar` (issues only), `git`, `tirion`, minimal `verifier`, no PR (stop at receipt). Manual run on libtmux.
2. **Ledger and checkpoints**: `ledger` with atomic writes, states, lock; workflow persists after each step; `ledger.test.ts`.
3. **Verifier hardening**: assertion-vs-crash classification, baseline, diff scope, flaky check; `verifier.test.ts`; Sonar revision analysis check.
4. **Recovery**: `procs` (process groups, orphan sweep), lockfile cleanup, reconcile for worktree and branch; `VIGIL_CRASH_AT` hooks; first kill -9 rehearsal.
5. **PR step**: `pr` with lookup-before-create, cap of 3, push from Omega only; rehearsal with a post-push crash.
6. **Caps and scout rules**: budget accounting from result-json, rule allowlist, ledger-based skip, multiple findings in sequence.
7. **Report**: `report` markdown, withheld section, timings, restart notes.
8. **Full overnight rehearsal**: run, kill -9 at random points, confirm invariants; freeze, then confirm the vigil main gate (a) is still green.
