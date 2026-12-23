# Vigil architecture

Tagline: the wildest-dream crew whose fixes prove themselves. Karma is a failing test that finally passes.

One overnight Omega workflow: scout → test → fix → verify → review → pr, checkpointed after every step. The review step is optional and off by default (see "7. Review" below). Omega is the only authority for progress. Tirion writes code inside a worktree; it never decides what is done.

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

- No LLM-based verification, scoring or PR approval. The optional Reviewer can only veto; it never approves.
- No merging by default (an opt-in `autoMerge` target setting enables `merge`, see "Supervisor, follow-through and opt-in merge"), no PRs to upstream, no pushes by Tirion.
- No fixes for code smells, style or coverage findings. Only BUG/VULNERABILITY correctness findings.
- No multi-host scheduling or concurrency across findings in v1 (sequential, one worktree at a time).
- No live UI and no JavaScript. The only UI beyond the markdown report is the static morning dashboard (`src/dashboard.ts`), one HTML page generated offline from files under `runs/`.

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
  report-html.ts  The same report as one self-contained HTML page (written next to report.md)
  reviewer.ts   Optional read-only, veto-only second Tirion pass on the verified patch (verdict parsing and policy)
  dashboard.ts  Morning dashboard: one static HTML page built offline from evidence files under runs/
  watch.ts      Overnight supervisor: rounds over targets, caps, STOP file, heartbeat, night log
  babysit.ts    Follow-through on open PRs: observe checks and Sonar, up to 2 verified repair rounds
  merge.ts      Opt-in merge-when-green (target `autoMerge: true`), pinned to the verified head
  notify.ts     Webhook message builder and sender (VIGIL_NOTIFY_URL); never throws
  status.ts     Read-only status of ledger, run, spend, heartbeat and last events
  cli.ts        Commands (run, resume, watch, babysit, merge, status), exit codes, wiring of the above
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
- **reviewer**: builds the review prompt from the diff, the regression test and the receipt checks, and parses the reply into `concerns`, `no_concerns` or no verdict. It can only veto (see "7. Review").
- **dashboard**: pure `buildDashboard(input)` over evidence files, plus `loadDashboardInput(root, fs?)` and `writeDashboard({root, outFile})`. It reads and renders; it never decides anything.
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

### 7. Review (`verified`, between verify and pr; optional)

A second, read-only Tirion pass looks at the verified patch: the diff, the regression test and the receipt checks. It is off by default. A target opts in with `reviewer: { enabled: true }` in `targets/<name>.json` (validated in `src/config.ts`). The step is `reviewStep` in `src/steps.ts`, wired in `src/workflow.ts` after verify and before pr.

- **It can only veto.** A `concerns` verdict withholds the finding with reason `reviewer_veto` and records the reasons.
- **`no_concerns` means "no objection", never approval.** Malformed output or a crashed reviewer is "no verdict": the run proceeds, with no veto and no approval.
- **The deterministic verifier stays the only authority that allows a PR.** The PR step still refuses without a passing receipt, whatever the reviewer says.
- When disabled, the step returns immediately with `reviewer_disabled`.

### Morning dashboard

`src/dashboard.ts` renders one static HTML page from evidence files under `runs/` (ledger snapshots, receipts, events, rehearsal logs, watch logs, Tirion result JSONs and `pr-outcomes.json`). It has no JavaScript, a strict CSP and system fonts only. The look is a light "dawn" palette with a thermal-receipt hero that prints the night's tally, PR cards styled as case files with MERGED, CLOSED or WITHHELD stamps, amber only for withheld items, and one receipt-print animation that is off under `prefers-reduced-motion`. It reports crash rehearsal as "8 of 10 clean": 8 crash points verified clean, and 2 (`patch_pushed`, `pr_created`) show FAIL from an early log and need a re-run.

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

## Deviations from the plan

Written after the build, from the shipped code. Everything above is the original plan and is left as written; where the two disagree, this section wins. Format: plan, then shipped, then why.

### Sonar verification

- **Revision check source.** Plan: read the revision from `project_analyses/search`. Shipped: `getAnalysisRevision` reads `api/project_pull_requests/list` and takes `commit.sha` of the matching PR key (`src/sonar.ts`). Why: PR analyses do not appear in `project_analyses/search`, so the revision came back empty.
- **Pull request analysis, not a temporary branch analysis.** Plan: scan the patch as a temporary branch analysis. Shipped: `buildScannerArgs` passes `sonar.pullrequest.key/branch/base`, with the issue key as the PR key, and no real GitHub PR has to exist first (`src/sonar.ts`, `src/steps.ts collectSonarEvidence`). Why: the free plan analyzes only the main branch and pull requests. The scanner also gets `sonar.scm.revision` next to `sonar.analysis.revision`, because the scanner honors the former.
- **Issue resolved is matched by rule and file.** Plan: confirm the original issue is `CLOSED` or absent. Shipped: `isIssueResolved` passes when no open PR-analysis issue shares the original's rule and file (`src/verifier.ts`). Why: the PR analysis carries its own issue set, so the original issue key is not a usable handle there.
- **New-code coverage condition is waived.** Plan: `qualityGate` must be `OK`. Shipped: `effectiveGateStatus` treats a gate in `ERROR` as `OK` only when every failed condition is a `new_*coverage*` or related metric, and the receipt records them as `sonar.waivedGateConditions` (`src/steps.ts`, `src/verifier.ts`). Why: target scans upload no coverage report, so that condition always fails and a fix cannot change it. Any other failed condition still fails the gate.

### Scout and scope

- **Taken-check uses commits, not branch existence.** Plan: skip findings that already have a branch. Shipped: a local branch counts as taken only when `branchHasCommits` finds commits beyond `origin/<baseBranch>` (`src/git.ts`, `src/steps.ts scoutStep`). Why: a leftover branch at the base commit is not work, and the worktree step reuses it.
- **Fork PR lookup is not part of the scout.** Plan: scout also skips findings that already have a PR. Shipped: the scout checks the ledger and the local branch; the optional `isTaken` hook is not wired by the CLI. The remote-branch check and `gh pr list` lookup happen only in the PR step (`src/pr.ts`). Why: the PR step lookup is the idempotency guarantee, so a second check in the scout was not needed.
- **Rule allowlist lives in code, with a per-target override.** Plan: an allowlist file. Shipped: `DEFAULT_RULE_ALLOWLIST` in `src/rules.ts`, replaceable by `ruleAllowlist` in the target file (`src/config.ts`, `src/scout.ts`). Why: libtmux needed its own list (`python:S5443`, `python:S1763`) and bottle only `python:S930`.
- **Target config grew.** Plan: the fields in the example above. Shipped: also `contribution` (`titlePrefix`, `commitTrailers`), `classification` (assertion and collection-error patterns), `ruleAllowlist` and `openPr` (`src/config.ts`). Why: bottle's contribution rules require an `[AI]` title prefix and a disclosure trailer, and non-pytest targets need their own failure patterns.
- **Several targets, not one.** Plan: libtmux as the hard-coded first target. Shipped: `targets/` holds libtmux, bottle, bottle-cand and matrix, and the pilot finding shipped on the bottle fork (see `PROGRESS.md`). Why: no single repo had enough real BUG findings on the Sonar free plan.
- **`openPr: false` stops at `verified`.** Plan: every run ends in a PR. Shipped: a target with `openPr: false` (bottle-cand, a rehearsal target) gets no PR opener, and a clone URL that is not a GitHub fork behaves the same (`src/workflow.ts`, `src/steps.ts prStep` returns `pr_not_configured`). Why: rehearsal and demo runs must not open PRs on the fork. It also means the `patch_pushed` and `pr_created` crash points cannot fire on such a target.

### Tirion

- **Instructions file instead of `AGENTS.md`.** Plan: Omega writes a per-worktree `AGENTS.md`. Shipped: `writeInstructions` writes `.work/instructions/<target>-<key>-<mode>.md` and passes `--instructions-file`; nothing is written into the worktree (`src/tirion.ts`). Why: some targets already ship their own `AGENTS.md`, and a file inside the worktree would show up in the diff and path guard. The command also passes `--result-file` and the provider and model flags (`--build-provider-profile`, `--build-base-model`).
- **Test mode demands an assertion failure and forbids manufactured inputs.** Plan: the test must fail on base. Shipped: `generateInstructions` requires an assertion-style failure (an uncaught `TypeError` is classified as a crash and rejected), forbids monkeypatching and exotic input types, and tells Tirion to write no test if the finding looks like a false positive (`src/tirion.ts`). Why: a live matrix round produced a speculative fix for a false positive with fully green evidence. The receipt proves the chain, not that the bug is real.
- **Tirion may withhold a finding itself.** Plan: no mention. Shipped: when Tirion writes no test, the test step retries once (`MAX_TEST_ATTEMPTS = 2`) and then withholds with `no_failing_test` (`src/steps.ts testStep`). Why: this is how a declared false positive reaches the report.
- **Resume applies to the test step too.** Plan: `--resume` only in the fix step. Shipped: `callTirion` passes the stored session id whenever one exists, including the second test attempt (`src/steps.ts`). Why: it keeps one session per finding.

### Recovery rehearsal

- **Self-kill hooks, with a different point set.** Plan: `VIGIL_CRASH_AT` markers at seven points. Shipped: ten points (`scouted`, `worktree_created`, `tirion_test_started`, `test_committed`, `fix_committed`, `ledger_midwrite`, `suite_started`, `patch_pushed`, `pr_created`, `checkpoint_saved`). `selfKill` SIGKILLs the whole process group so no child survives, and exits 75 if even that fails (`src/crash.ts`). Why: a hook fires at an exact point, which an external killer cannot. A point fires once per process so the resumed run can pass through it.
- **A crash before the first durable write recovers by fresh run, not resume.** Plan: `ledger_midwrite` loads the previous ledger state. Shipped: `tools/rehearse-recovery.sh` moves the ledger aside before each point, so the crash hits the very first write; `resume` then reports `nothing_to_resume`, and the script proves a fresh run rebuilds state and checks invariants against a `run.started` event instead of `resume`. Why: with no ledger and no checkpoint there is nothing to resume. The previous-state case is covered by unit tests, not by the live script.
- **One finding per crash point.** Plan: a single walk. Shipped: the script resets ledger and worktrees between points so each crash lands on an unfinished finding. Why: a finished finding leaves nothing to crash on.

### Caps, budget and exit codes

- **Caps are per run, not fork-wide.** Plan: a hard cap of 3 PRs on the fork. Shipped: `prsOpened` and `spentUsd` live in `run` in `runs/ledger.json`, and `Ledger.open` replaces them with fresh counters whenever the run id changes (`src/ledger.ts`). A resume keeps its run id, so its counters persist. `--max-prs` and `--budget-usd` default to 3 and 20. Nothing counts open PRs on the fork, so the fork-wide limit of 3 was held by hand and by choosing targets, not by code. Why: the ledger is the only state Vigil trusts, and it had no fork query.
- **Cap stops are narrower than planned.** Plan: stop at the cap and mark remaining entries `skipped(cap)`. Shipped: the budget is checked only before each Tirion call (`budgetStop`), `skipPending` skips only `candidate`, `scouted` and `worktree_ready` entries, and a verified entry that meets `max_prs` stays `verified` for a later run (`src/steps.ts`, `src/ledger.ts`).
- **Budget uses an estimated cost when result-json has none.** Shipped: the fallback is `estimatedTirionCostUsd`, default 0.5 (`src/workflow.ts`). The plan said "estimated cost" without a value.
- **Exit codes.** Plan: not specified. Shipped: 0 when every processed finding is fine, 1 when any finding was withheld or failed (or on an unexpected error), 2 for usage or configuration errors (`src/cli.ts exitCodeFor`). Why: a withheld finding is a correct outcome that still exits 1, so a supervisor must read the summary line, not just the code. `tools/qualifying-run.sh` does this by resuming only runs left in `running` state.
- **A run keeps going after a withheld finding.** Plan: sequential findings in v1. Shipped: `drive` continues after `pr_opened` or `withheld` and stops on anything else (`src/workflow.ts CONTINUE_AFTER`); `--once` processes one finding.

### Module layout and workflow shape

- **Steps live in `src/steps.ts`.** Plan: `workflow.ts` sequences and implements the steps. Shipped: `workflow.ts` builds the Omega graph and sessions, and `steps.ts` holds scout, worktree, test, fix, verify and pr. Also new: `cli.ts` (commands and exit codes), `crash.ts`, `rules.ts`, `util.ts`, and `bin/vigil-run`, `bin/vigil-env`.
- **Six Omega nodes, not five.** Plan: scout, test, fix, verify, pr, with the worktree inside test. Shipped: `worktree` is its own node and step (`STEP_NAMES` in `src/workflow.ts`). Any step that returns a status other than `ok` takes a fallback edge to the output.
- **Ledger entry and receipt gained fields.** Entries also carry `testSha`, `testFile`, `failure` and `skipReason`. The sonar check also carries `reason`, `error` and `waivedGateConditions`. Verifier checks run in order and stop at the first failure, with the rest recorded as not ok (`src/ledger.ts`, `src/verifier.ts`).
- **Resumable runs.** `resume` takes no flags and continues the newest run whose `state.json` says `running`. A fatal error (for example Sonar 401 or 403) closes the run as `halted`, which `resume` does not pick up (`src/workflow.ts findResumableRun`, `guardedSession`).

## Supervisor, follow-through and opt-in merge

Added after the first version. The modules are pure and dependency-injected (clock, sleep, process runner, fetch, filesystem); `src/cli.ts` is the only place that builds the real ones.

### Commands and wiring (`src/cli.ts`)

- `watch` builds `runTarget` (`runAll` for that target with the caps that are left) and `resumeInterrupted` (`resume` of the newest `running` run) and calls `watch()`. `runAll` returns the running totals of its run in every summary, so the CLI turns them into per-summary increments before `watch()` adds them up. Every target must load before the first round.
- `babysit` and `merge` read `runs/ledger.json` without a lock to find the targets that have `pr_opened` entries, then open the ledger. `babysit` starts its own run, `runs/<timestamp>-babysit/`, with its own counters, so `--budget-usd` caps its Tirion spend. `merge` spends nothing, so it reopens the run the ledger already holds and leaves the counters alone. Neither writes anything when there is no open pull request.
- `status` is read-only: no lock, no file created, no credentials needed.
- Every command accepts only its own flags. Output goes through the redaction helper. `VIGIL_NOTIFY_URL` is a secret: it is redacted from output and removed from the environment given to the work.
- At the end of `run`, `resume`, `watch` and `babysit`, `notify.ts` posts a message if the variable is set. A failure prints one line and never changes the exit code.

### Watch files

Under `runs/watch/`: `night.log` (human lines), `night.jsonl` (events, redacted), `heartbeat.json` (temp file and rename at every step) and `STOP`. Creating `STOP` ends the night; it is checked before each target and after each sleep. `status` reads the heartbeat and marks it stale after three intervals (30 minutes when it records none).

### New ledger fields

Both are optional data on an entry. The state machine did not change, and entries without them stay valid. A merged entry is still `pr_opened`.

```json
"babysit": { "rounds": 1, "lastObservedSha": "<head>", "status": "green | pending | repaired | gave_up", "reason": "...", "updatedAt": "..." },
"merge":   { "sha": "<merge commit>", "mergedAt": "..." }
```

- `babysit.rounds` counts repair rounds across nights; the cap is 2 (`MAX_REPAIR_ROUNDS`). A repair commit is pushed only after the deterministic verifier passes it, as a plain fast-forward. Receipts are `receipts/<key>-babysit-<round>.json`.
- `merge` is written only after `gh pr merge <url> --merge --match-head-commit <sha>` and a second look show the pull request merged. The merge is refused unless the target has `autoMerge: true`, a passing receipt vouches for the current head, the pull request is open and mergeable, every check is green, and Sonar analyzed that head with the gate OK and no new issues. The refusal reasons are in `REFUSAL_REASONS` (`src/merge.ts`).

### Report

`writeReport` writes `report.md` and `report.html` in the same run directory, each atomically, after scanning both for secrets. The summary line of `run` and `resume` ends with `report=runs/<id>/report.html`.
