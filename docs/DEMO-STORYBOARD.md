# Demo storyboard

Target length: 4 to 5 minutes. Seven shots. Every command and file below exists in the repo.

## Before you record

- The qualifying run ends about 2026-12-17T11:00Z. Do not run shot 5 until it has finished. `tools/demo-kill-restart.sh` moves `runs/ledger.json` aside and calls `resume`, which would disturb the untouched run.
- Shot 5 costs about $1 and takes about 110 seconds (the last transcript ran 05:25:47Z to 05:27:37Z). Rehearse once off camera, then record.
- Use a large terminal font and a dark theme. Open the files in an editor or a browser tab ahead of time.

## 1. Hook (about 15 seconds)

- Show: the README title and first paragraph on https://github.com/Keerthi-k6/vigil.
- Viewer sees: "The wildest-dream crew whose fixes prove themselves. Karma is a failing test that finally passes."
- Say: "Vigil reads real Sonar bugs overnight, writes a test that fails, fixes the code, and only opens a PR if deterministic checks prove it."

## 2. The morning report (about 35 seconds)

- Show: open `runs/2026-12-16T22-51-32Z/report.md`.
- Viewer sees: the heading "Bugs you would have shipped", python:S930 at `bottle.py:3548`, the failing test with `AssertionError: expected FapwsServer.run() to emit a DeprecationWarning, got TypeError: depr() missing 1 required positional argument: 'fix'`, then `1 passed` on the patch.
- Note: the report's one-line diff is flattened and truncated. Scroll past it, and show the real diff on the PR in shot 4.
- Say: "This code raised a TypeError the moment anyone used that server. The test fails on the base commit and passes on the fix."

## 3. The receipt (about 35 seconds)

- Show: open `runs/2026-12-16T22-51-32Z/receipts/AaKArURfvAlXqgBRLgUn.json`.
- Viewer sees: `verdict: pass` and five checks (`testFailsOnBase`, `testPassesOnPatch`, `suiteNoNewFailures`, `diffScope`, `sonar`). Point at `analysisRevision` equal to `patchSha` (`bd267ee`), `issueResolved: true`, `newIssues: 0`, and `waivedGateConditions: ["new_coverage"]`.
- Say: "No model judges this. Code checks it, and the Sonar analysis is tied to the exact patch sha. The one waived condition is coverage, and the receipt says so."

## 4. The PR on the fork, merged (about 30 seconds)

- Show: https://github.com/Keerthi-k6/bottle/pull/1 (state: Merged), the Commits tab, then Files changed; then https://github.com/Keerthi-k6/bottle/pull/2 (also Merged).
- Viewer sees: title "[AI] Fix python:S930 in bottle.py", two commits (a `test:` commit, then a `fix:` commit), an evidence body with five checks and an `ai-generated-with` trailer; both PRs merged into main with those commits preserved.
- Say: "Both real fixes are merged on the fork, each keeping its test commit and fix commit. After the merge the fork's main was rescanned: zero open S930 findings. The Sonar issues Vigil found are the issues Vigil fixed."
- Note: PR 3 (closed) is the rehearsal artifact — mention only if asked; the reason is on the PR.

## 5. Crash recovery, live (about 80 seconds on screen)

- Show: `tools/demo-kill-restart.sh bottle-cand`. Real output is in `runs/demo-kill-restart.log`.
- Phase 1 (fresh ledger): the old ledger is moved aside. Nothing slow here.
- Phase 2 (kill): Vigil runs with `VIGIL_CRASH_AT=tirion_test_started` and kills its own process group during the Tirion test step. Expect `pipeline killed, exit code 75`.
- Phase 3 (state after the kill): the worktree is left on disk, then `git lockfiles: 0` and `orphan tirion processes: 0`.
- Phase 4 (resume): `bin/vigil-run resume` finishes in about 90 seconds. Expect `outcome=verified ... reason=pr_not_configured spentUsd=1.00 prsOpened=0`. Speed this up or cut the wait.
- Say: "I killed it in the middle of a Tirion call. Resume swept the orphans and the locks, picked up the same finding, and finished it with the same evidence."
- Be exact: `bottle-cand` has `openPr: false`, so this run stops at `verified` and never touches the fork. The no-duplicate-PR check (lookup before create) was exercised in the rehearsal, described in `PROGRESS.md`. Do not claim the demo shows it.

## 6. The qualifying run (about 45 seconds)

- Show: `runs/qualifying-live.log` and `runs/qualifying/rounds.log`, then `runs/2026-12-17T05-00-39Z/report.md`, then `runs/2026-12-17T05-00-39Z/tirion/AaKAoQlReYfQzW3YsBZ1-test-2.json` (the `final_text` field).
- Viewer sees: a run started at 05:00:38Z on libtmux, `held: N minutes` lines every 5 minutes in `runs/qualifying/hold.log`, and two withheld findings with `no_failing_test`.
- Tirion's own words (S5443): "the constant mirrors tmux's own fallback ... it never creates, opens, writes or trusts anything in `/tmp`." For S1763 (`AaKAoQm8eYfQzW3YsBZ2-test-2.json`): "Deleting the dead lines ... changes no behavior. So no test can fail on the current code and pass after the fix."
- Say: "Six hours, no hands. Both libtmux findings were false positives, and the agent itself declined to invent a test, with a written reason."
- Before you record, confirm the final `=== qualifying run finished ===` line is in `runs/qualifying/rounds.log`. Say "six hours" only if the log shows it.

## 7. Honest close (about 30 seconds)

- Show: the "The matrix lesson" section of `PROGRESS.md`, then closed PR https://github.com/Keerthi-k6/matrix/pull/1.
- Say: "Most Sonar findings are false positives, so most nights produce few PRs. A matrix round once produced a fix that passed every check but was speculative, so I closed it and made the agent allowed to say no. Evidence proves the chain, and the chain is what Vigil sells."

## Timing and what to pre-record

- Pre-record: shots 1 to 4 and 6 to 7 are static files and pages. Record them as screen captures and add voice-over afterward.
- Live: shot 5 only. Record it in one take and cut the waiting in phase 4.
- Total: 15 + 35 + 35 + 25 + 80 + 45 + 30 seconds, about 4 minutes 25 seconds.
- Fallback: if the live run fails or the budget cap trips, play back `runs/demo-kill-restart.log` in the terminal with `cat` and say it is the recorded transcript.
