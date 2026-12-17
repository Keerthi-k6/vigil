# Morning handover

## What happened overnight

- The pipeline reached milestone 1.
- One real Sonar bug was fixed end to end: python:S930 in `bottle.py:3548` of the Keerthi-k6/bottle fork. A `depr()` call was missing its fix argument, so it raised `TypeError`.
- The fix followed a failing-then-passing regression test and full deterministic verification:
  - The test fails on base as an assertion and passes on the patch.
  - No new suite failures.
  - Diff scope confined.
  - Sonar PR analysis tied to the patch sha shows the issue resolved with no new issues. The new-code coverage condition was waived and recorded.
- PR: https://github.com/Keerthi-k6/bottle/pull/1
- PR 2 covers the second S930 at line 3617.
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

1. Rehearse and record the `kill -9` crash recovery. The script `tools/rehearse-recovery.sh` exists.
2. Run the untouched qualifying run of at least 6 hours, only after a clean rehearsal.
3. Record the deliberate kill-and-restart demo separately.
4. Submit the entry: demo video, feedback form, and X and LinkedIn posts. These need your accounts.

## Where things are

- Repo: `~/oss/vigil`. `main` is pushed. CI was last checked green after the milestone commit.
- Progress log: `PROGRESS.md`
- Architecture: `docs/ARCHITECTURE.md`
- Evidence: `runs/`
- Tirion session logs: `runs/tirion/`
- `caffeinate` kept the Mac awake. Keep the lid open or the Mac on charger during long runs.
