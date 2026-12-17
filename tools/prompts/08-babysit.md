You are extending Vigil (TypeScript on Node 22, which runs .ts files directly: use erasable syntax only, explicit .ts import extensions, no enums, namespaces or parameter properties). Read docs/ARCHITECTURE.md, src/workflow.ts, src/ledger.ts and src/config.ts first, and follow the style of the existing modules.

Rules for this session:
- Touch only the files named in the task. Do not edit src/cli.ts, README.md or docs/ (a later session wires and documents everything).
- New modules are pure and dependency-injected (clock, sleep, process runner, fetch, filesystem where practical) so every test runs with no network, no Tirion and no real waiting.
- Write tests with node:test in test/. Run `node --test --test-timeout=60000` and `npm run coverage`; keep src/ line coverage at 95% or more.
- Never weaken the Sonar gate and add no suppressions (no // NOSONAR, no exclusions). Escape or validate every untrusted string. Route anything logged or written through the existing redaction helpers.
- No network, no package installs, no commits. Use apply_patch/write_file for edits (no python/sed heredocs, no rm -rf, no git reset/clean).
- Finish with a short summary of what you built, the public API, and the test results.

TASK: build the PR babysitter, `babysit`: Vigil follows its own pull requests after opening them. If a check fails, Tirion repairs it, Vigil re-verifies deterministically, and only then pushes again. Create src/babysit.ts and test/babysit.test.ts, and extend src/tirion.ts (a `repair` mode in generateInstructions, plus tests in test/tirion.test.ts) and src/ledger.ts (one optional field). Touch nothing else.

Read src/pr.ts, src/sonar.ts, src/verifier.ts, src/git.ts, src/steps.ts and src/tirion.ts first. Reuse existing functions (Sonar PR analysis revision, quality gate with the coverage waiver in effectiveGateStatus, new violations, verifier checks, worktree helpers, path guard, Tirion runner and cost accounting). Do not duplicate them.

Export `babysit(o: BabysitOptions): Promise<BabysitSummary>`, fully dependency-injected like the rest of the code (ledger, gh/process runner, sonar client, tirion runner, verifier, git, events, clock).

Behavior, for each ledger entry in state `pr_opened` (at most `maxPrs` per call, oldest first):
1. Observe. Use the injected runner to read the PR with `gh pr view <url> --json state,headRefOid,mergeable,statusCheckRollup`. Ignore PRs that are not OPEN. If any check is still running or queued, or the Sonar PR analysis for the head sha is not available yet, the status is `pending`: leave it alone. Failing signals are: a check whose conclusion is FAILURE, TIMED_OUT, CANCELLED or ACTION_REQUIRED, or the Sonar PR quality gate not OK after effectiveGateStatus, or new issues above zero.
2. All green: record the observation and do nothing else.
3. Failing and the PR has used fewer than 2 repair rounds (the limit is across nights): create a worktree on the PR branch at the head sha, run Tirion in the new `repair` mode, then re-run the verifier on the result (the regression test still fails on base and passes on the patch, no new suite failures against the baseline, diffScope, Sonar PR analysis for the NEW sha showing the issue resolved and the gate OK). The repair prompt lists the failing check names, at most 4000 characters of failure output in total, and the Sonar issue messages. Tirion may edit only the files the original fix touched plus the regression test (use the existing path guard).
4. Push only if the verifier passes. Commit with the target's contribution trailers and a message like `fix: address <failing check> (babysit round 2)`. Plain push to the PR branch; refuse a non-fast-forward push; never force-push, never merge, never close a PR, never delete a branch.
5. If the verifier fails or Tirion declares it cannot fix it, give up on that PR: record why, leave the PR untouched.
6. Record progress on the ledger entry in a new OPTIONAL field `babysit: { rounds: number; lastObservedSha: string; status: 'green' | 'pending' | 'repaired' | 'gave_up'; reason?: string; updatedAt: string }`. This is data on the entry, NOT a new state, and the forward-only state machine is unchanged. Ledgers without the field must keep loading and validating.
7. Idempotent and crash-safe: look up before acting (if the PR head sha already equals the repaired sha, skip; if a repair worktree already exists, reuse it). Append events: babysit.observed, babysit.repair_started, babysit.repair_pushed, babysit.gave_up, babysit.error. Spend counts toward the caller's budget; return the total.
8. Return BabysitSummary {observed, green, pending, repaired, gaveUp, spentUsd}.

In src/tirion.ts add mode `repair` to generateInstructions: it states that the PR is already open and a check failed; the regression test must keep passing; make the smallest change that fixes the failing signal; never edit anything outside the allowed files; if the failure is not caused by Vigil's change or cannot be fixed safely, say so in the final message and change nothing (the run will give up with that reason).

Tests with fakes: green PR, no action; failing CI then repair then verify pass then push; failing but verifier fails so gave_up; Sonar gate failure only; coverage-only gate failure is waived and counts as green; pending checks; PR closed or merged is ignored; max 2 rounds across calls; non-fast-forward push refused; the ledger field round-trips and an old ledger without it loads; crash in the middle (worktree exists) is reused; secrets in gh output are redacted before logging.
