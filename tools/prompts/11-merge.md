You are extending Vigil (TypeScript on Node 22, which runs .ts files directly: use erasable syntax only, explicit .ts import extensions, no enums, namespaces or parameter properties). Read docs/ARCHITECTURE.md, src/workflow.ts, src/ledger.ts and src/config.ts first, and follow the style of the existing modules.

Rules for this session:
- Touch only the files named in the task. 
- New modules are pure and dependency-injected (clock, sleep, process runner, fetch, filesystem where practical) so every test runs with no network, no Tirion and no real waiting.
- Write tests with node:test in test/. Run `node --test --test-timeout=60000` and `npm run coverage`; keep src/ line coverage at 95% or more.
- Never weaken the Sonar gate and add no suppressions (no // NOSONAR, no exclusions). Escape or validate every untrusted string. Route anything logged or written through the existing redaction helpers.
- No network, no package installs, no commits. Use apply_patch/write_file for edits (no python/sed heredocs, no rm -rf, no git reset/clean).
- Finish with a short summary of what you built, the public API, and the test results.

TASK: opt-in merge-when-green. Create src/merge.ts and test/merge.test.ts, and add the optional boolean `autoMerge` to the Target type and validateTarget in src/config.ts (default false; reject non-boolean values; add tests in test/config.test.ts), plus one OPTIONAL ledger field `merge?: { sha: string; mergedAt: string }` in src/ledger.ts (data on the entry, NOT a new state; old ledgers must still load). Touch nothing else (not src/cli.ts, README.md or docs/).

Read src/babysit.ts first (the PR observation code lives there; reuse it, do not duplicate it), then src/pr.ts, src/sonar.ts, src/verifier.ts and src/ledger.ts.

Export `mergeWhenGreen(o: MergeOptions): Promise<MergeSummary>`, fully dependency-injected (ledger, gh/process runner, sonar client, events, clock). For each ledger entry in state `pr_opened`, merge ONLY when EVERY condition holds, and otherwise record the first failing condition as the refusal reason:
1. target.autoMerge === true (absent or false means: never merge, refuse with reason `auto_merge_disabled`).
2. A receipt exists for the entry with verdict `pass`, and its patchSha equals the PR's current head sha (so nothing changed after verification).
3. The PR is OPEN, in the fork repo (not upstream), and `mergeable` is MERGEABLE.
4. Every check in statusCheckRollup has finished and succeeded (SUCCESS or NEUTRAL or SKIPPED); none pending.
5. The Sonar PR analysis revision equals the head sha, and the quality gate is OK after effectiveGateStatus, and new issues are zero.
6. A `merge` has not already been recorded for the entry.
Merge with `gh pr merge <url> --merge --match-head-commit <sha>` (a merge commit, so the test commit and the fix commit are preserved; never squash, never rebase, never `--admin`, never `--auto`, never delete the branch). If the PR turns out to be already merged, record it as merged without calling merge again. Record `merge` on the entry and append events merge.checked, merge.done, merge.refused (with the reason), merge.error. Redact gh output before logging. The summary is {checked, merged, refused: Record<reason, number>}.

Tests with fakes: every refusal reason individually (including a head sha that moved after verification and a failing Sonar gate); the coverage-only waiver counts as green; the happy path calls gh pr merge with exactly those flags; already merged; autoMerge absent means gh is never called for merge; pending checks; fork-only enforcement; idempotent second call; target config validation; old ledgers load.
