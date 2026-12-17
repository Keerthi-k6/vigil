# Morning handover

## What happened overnight

- The pipeline reached milestone 1.
- One real Sonar bug was fixed end to end: python:S930 in `bottle.py:3548` of the Keerthi-k6/bottle fork. A `depr()` call was missing its fix argument, so it raised `TypeError`.
- The fix followed a failing-then-passing regression test and full deterministic verification:
  - The test fails on base as an assertion and passes on the patch.
  - No new suite failures.
  - Diff scope confined.
  - Sonar PR analysis tied to the patch sha shows the issue resolved with no new issues. The new-code coverage condition was waived and recorded.
- PRs merged into Keerthi-k6/bottle main: https://github.com/Keerthi-k6/bottle/pull/1 (FapwsServer, `bottle.py:3548`) and https://github.com/Keerthi-k6/bottle/pull/2 (DieselServer, `bottle.py:3617`), each keeping its separate test and fix commits.
- The fork's main was rescanned after the merge: 0 open python:S930 findings (sha d312b79).
- PR 3 (https://github.com/Keerthi-k6/bottle/pull/3) is closed as a duplicate of PR 2 — the rehearsal artifact on the duplicate cand-bottle Sonar project, reason on the PR.
- The bottle suite passes on merged main: 365 tests (363 upstream plus the 2 vigil regression tests).
- The `kill -9` rehearsal passed all 10 crash points (details in `PROGRESS.md`).
- Matrix findings are false positives. A live matrix round produced a speculative fix; its PR (Keerthi-k6/matrix#1) was closed with the reason, and matrix was dropped from the targets. The lesson is in `PROGRESS.md`.
- The qualifying run is LIVE right now: started 2026-12-17T05:00:38Z via `tools/qualifying-run.sh` (target libtmux), ending about 11:00Z. Its first two libtmux findings were withheld by the agent as false positives. See `PROGRESS.md`.
- Cost: about $1 per live finding, about $8 total for the debug runs.
- Evidence: `runs/2026-12-16T22-51-32Z/` and `runs/tirion/`.

## Decisions you should review

1. **Bottle Sonar gate.** Vigil waives the new-code coverage condition for target repos because no coverage report is uploaded. The receipt records the waiver.
2. **Public-domain licence statement.** bottle's `AGENTS.md` asks AI contributors to add one. This was deliberately left for you to decide, since it is a licensing declaration in your name.
3. **libtmux default branch.** The fork Keerthi-k6/libtmux had its default branch renamed `master` → `main` (API rename) so Sonar PR analyses could use base `main`.
4. **Sonar clutter.** The scratch project `keerthi-k6_cand-bottle` and other `cand-*` projects from earlier candidate scanning exist in your Sonar org: `cand-numeral-js`, `cand-validator-js`, `cand-mustache-js`, `cand-underscore`, `cand-async`, `cand-docopt`. They were left untouched because of the no-deletes rule. Delete them yourself if unwanted.

## Security and credentials

- The overnight session transcript accidentally printed a live Autodesk Artifactory npm token, the Sonar token once, and part of a gateway key header. None were written to any file or pushed. Rotate them if possible, and redact them before sharing the transcript.
- Tirion runs through the Claude Code sign-in on the Autodesk Enterprise plan. This is disclosed in the README and was explicitly approved overnight.
- The OpenRouter key in `~/.vigil.env` works but has no credits. The free model works but is very slow.
- `~/.vigil.env` is mode 600 and holds personal keys only.

## Still to do before the deadline

1. Let the qualifying run finish untouched (live now, started 05:00:38Z, ends about 11:00Z). Do not edit `runs/` or `.work/` while it runs. Progress: `runs/qualifying-live.log`.
2. Record the deliberate kill-and-restart demo video. The mechanics are done: `tools/demo-kill-restart.sh <target>` walks a finding, SIGKILLs the pipeline mid-flight, shows the clean post-kill state, and resumes to `verified` with no duplicated PR. A transcript already exists (`runs/demo-kill-restart.log`); recording the terminal while you run it gives you the video. Run it while the qualifying run holds or after it ends — it uses `bottle-cand`, which is configured `openPr: false`, so it never touches the fork. The full rehearsal script is `tools/rehearse-recovery.sh`.
3. Submit the entry: demo video, feedback form, and X and LinkedIn posts. These need your accounts.

## Where things are

- Repo: `~/oss/vigil`. `main` is pushed. CI was last checked green after the milestone commit.
- Progress log: `PROGRESS.md`
- Architecture: `docs/ARCHITECTURE.md`
- Evidence: `runs/`
- Tirion session logs: `runs/tirion/`
- `caffeinate` kept the Mac awake. Keep the lid open or the Mac on charger during long runs.
