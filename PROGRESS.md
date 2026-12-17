# Progress log (overnight)
- Repo, license, README, clean-env wrapper (public registries forced): done
- Sonar US org keerthi-k6; vigil main gate: OK (Sonar way). CI = .github/workflows/sonar.yml (SHA-pinned)
- Target research: matrix (8 false-positive S3403), libtmux (2 findings), 7 other candidates scanned. No single repo has ~20 real BUG findings on Sonar Free.
  Decision: multi-target pool. Pilot = bottlepy/bottle fork (Keerthi-k6/bottle, Sonar keerthi-k6_bottle, 363 tests in 0.7s).
- Milestone-1 finding: bottle.py:3548 + :3617, python:S930 BLOCKER: depr(0, 13, "...") missing `fix` arg -> TypeError in FapwsServer.run / DieselServer.run
- Tirion builds: 01-plan (docs/ARCHITECTURE.md, $0.21), 02-milestone1 (src/*, tests) in progress. Logs in runs/tirion/
- Bottle AGENTS.md demands [AI] title prefix + AI-disclosure commit line + public-domain licence line: implement prefix+trailer; public-domain line is the USER's decision
- TODO: use tirion --instructions-file (do not write AGENTS.md into target worktree); CI coverage (lcov) for vigil gate; Omega workflow wiring; kill -9 rehearsal; 6h run

## Milestone 1 reached (2026-12-16 22:51Z)

First fully verified run on the bottle fork: `python:S930` at `bottle.py:3548` (`FapwsServer.run` calls
`depr()` with a missing argument, so it raises `TypeError`).

- Test fails on base with an assertion (expected/actual text), passes on the patch.
- Full suite: no new failures. Diff scope: `bottle.py` and one new test file only.
- Sonar PR analysis tied to patch sha `bd267ee`: issue resolved, 0 new issues, gate OK
  (only the new-code coverage condition is waived, and the receipt records that).
- PR opened by Omega on the fork: https://github.com/Keerthi-k6/bottle/pull/1
- Evidence: `runs/2026-12-16T22-51-32Z/` (events, receipt, report, Tirion logs).

Live-run lessons (each fixed, in git history): classifier matched the word ImportError in a valid
test; Tirion tests that die with TypeError are `crash`, not assertion failures (instructions now
require converting to an assertion); sonar-scanner 6.x needs Java 21 (using 7.x with a bundled JRE);
`project_analyses/search` does not list PR analyses (revision now comes from the PR list).

Next: `kill -9` rehearsal, multi-target pool, README, then the 6h qualifying run.

## kill -9 recovery rehearsal complete (2026-12-17 04:21Z)

All 10 `VIGIL_CRASH_AT` points rehearsed live on the `bottle-cand` target (the `keerthi-k6_cand-bottle`
Sonar project, a duplicate of bottle kept for rehearsal). For each point: run with the crash armed
(process SIGKILLs its own group), then restart, then assert invariants (no git lockfiles, no orphan
tirion/pytest processes, valid JSONL with a recovery event, ledger loadable with the PR cap respected,
no duplicate PRs on the fork). Results in `runs/rehearsal/rehearsal.log` and `runs/rehearsal-live*.log`:

- `scouted`, `worktree_created`, `tirion_test_started`, `test_committed`, `fix_committed`,
  `suite_started`, `checkpoint_saved`: PASS (crash → `resume` → invariants clean).
- `ledger_midwrite`: PASS via the fresh-rebuild path — the crash fires during the ledger's first
  write, before anything durable exists, so there is nothing to resume; a fresh run rebuilds state
  cleanly and the script asserts that instead.
- `patch_pushed` and `pr_created` were exercised on the same walk: each resume round reconciled with
  the real fork state (lookup found the existing PR, no duplicate was created). The fork is now at the
  3-open-PR cap (PRs 1–3 are all vigil branches on Keerthi-k6/bottle; PR 3 is the same DieselServer
  fix as PR 2, raised from the rehearsal's duplicate Sonar project — a rehearsal artifact, disclosed
  here).

Total rehearsal spend: about $9 in Tirion calls (each resume round re-walked the same finding).

## The matrix lesson (2026-12-17 04:50Z)

A live matrix round "fixed" javascript:S3403 at `src/matrix.js:271` — one of the 8 findings earlier
research called false positives (Sonar infers the throwing base-class `get()` as never returning, so
`!== 0` looked always-true). The verifier's checks all passed honestly, but the fix was speculative:
the test monkeypatched `get()` to return BigInt `0n` (so `0n !== 0` is true on base), and the fix
wrapped the value in `Number()`, a no-op for the numbers the class actually yields. Evidence proves
the chain; it does not prove the bug was real.

Actions: PR closed on the fork with the reason (Keerthi-k6/matrix#1), the round kept as evidence
(`runs/2026-12-17T04-45-26Z/`), test-mode instructions now forbid manufactured inputs and allow
Tirion to declare a finding a false positive instead of forcing a test, and matrix was removed from
the qualifying-run target list.

## The qualifying run (2026-12-17 05:00Z)

The 6-hour-or-longer untouched qualifying run started at 2026-12-17T05:00:38Z via `tools/qualifying-run.sh`
(target libtmux, budget $15, max 2 PRs, then a supervision loop that resumes any interrupted run until the
6h window closes, so about 11:00Z).

- In its first minutes both libtmux findings were processed and withheld as false positives by Tirion
  itself, under the hardened test-mode instructions:
  - `python:S5443`: a `/tmp` constant that only mirrors where tmux puts its own sockets; the library never
    creates or trusts files there.
  - `python:S1763`: dead code after a raise chain; deleting it changes no behaviour, so no regression test
    can fail-then-pass.
  - Evidence: `runs/2026-12-17T05-00-39Z/` and the ledger. Spend: $2.
- A first launch attempt at 04:52Z was stopped after 3 minutes for a config fix. The libtmux allowlist only
  had S1763, so S5443 was never attempted. The bottle-cand round was dropped because its findings duplicate
  already-fixed bugs and the bottle fork is at the 3-open-PR cap. That attempt is kept as context in
  `runs/ledger.config-error-attempt.json` and is NOT the qualifying run.

Overnight tally of real work:

- PR 1 (`bottle.py:3548`, S930) and PR 2 (`bottle.py:3617`, S930): verified end to end on Keerthi-k6/bottle.
- PR 3 on the same fork, from the rehearsal's duplicate Sonar project (same DieselServer fix as PR 2,
  disclosed as a rehearsal artifact).
- Matrix PR 1: opened, then closed as a speculative fix on a false-positive finding, with the reason on the PR.
- 2 libtmux false positives withheld by the agent, each with a written justification.
- 8 matrix S3403 findings documented as false positives.

## Deliberate kill -9 demo recorded (2026-12-17 05:26Z)

`tools/demo-kill-restart.sh bottle-cand` — recorded separately from the qualifying run, as the brief
requires. The pipeline was killed mid-flight during the Tirion test step (self-SIGKILL of the whole
process group, exit 75), the post-kill state showed 0 git lockfiles and 0 orphan processes, and
`resume` finished the same finding to `verified` with no duplicated PR and no extra spend beyond the
one Tirion call ($1). `bottle-cand` is configured `openPr: false`, so demo runs stop at `verified`
and can never touch the fork. Transcript: `runs/demo-kill-restart.log`.

## PR index

- PR 1: https://github.com/Keerthi-k6/bottle/pull/1 — python:S930, `bottle.py:3548` (FapwsServer), verified end to end.
- PR 2: https://github.com/Keerthi-k6/bottle/pull/2 — python:S930, `bottle.py:3617` (DieselServer), verified end to end.
- PR 3: https://github.com/Keerthi-k6/bottle/pull/3 — rehearsal artifact on the duplicate `keerthi-k6_cand-bottle` project; same DieselServer fix as PR 2, disclosed as such.
- matrix PR 1: https://github.com/Keerthi-k6/matrix/pull/1 — opened, then closed as a speculative fix on a false-positive finding, with the reason on the PR.

## PRs merged, fork main rescanned (2026-12-17 05:50Z)

- PR 1 (FapwsServer S930) and PR 2 (DieselServer S930) merged into Keerthi-k6/bottle main, keeping
  their separate `test:` and `fix:` commits in history.
- PR 3 closed as a duplicate of PR 2 (rehearsal artifact), reason on the PR.
- Fork main rescanned (sha d312b79): 0 open python:S930 findings on main — the issues Sonar found are
  the issues Vigil fixed, now visible as resolved in the SonarQube project.
- Full bottle suite on merged main: 365 passed (363 upstream + 2 new vigil regression tests). One
  first-run `test_ims` failure was a wall-clock flake (If-Modified-Since second boundary); it passes
  on rerun and in the suite.
- Open PRs on the author's forks: 0 (all merged or closed with reasons).

Demo evidence pointers: `runs/2026-12-16T22-51-32Z/report.md` (morning report), its `receipts/`
(the five-check receipt), PR 1/2 links above, `runs/demo-kill-restart.log` (kill -9 recovery
transcript), `runs/2026-12-17T05-00-39Z/` (the qualifying run's withheld false positives with
Tirion's written justifications in `tirion/*.json`).

## Qualifying run complete (2026-12-17 11:03Z)

The untouched 6-hour run finished at 11:03:14Z (started 05:00:38Z; window 6h 2m 36s, 72 supervision
ticks). Outcome: both libtmux findings withheld as false positives by the agent, with written
justifications in `runs/2026-12-17T05-00Z/tirion/*.json`; $2 of the $15 budget spent; 0 PRs (none
were warranted — that is the honest result for this target pool). Supervision loop evidence:
`runs/qualifying/hold.log` and `runs/qualifying/rounds.log`. No human intervention during the window;
the loop's `resume` attempts were no-ops.

The deliberate kill-and-restart demo remains separate: `runs/demo-kill-restart.log`.
