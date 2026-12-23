# Submission checklist

Deadline: December 23, 2026, 23:59 IST. These steps need your own accounts.

## Verified on 2026-12-17

- [x] https://github.com/Keerthi-k6/vigil is public, licensed MIT, default branch `main`, with a full README (how it works, receipt, quick start, crash recovery, caveats, disclosure).
- [x] Evidence is pushed: `runs/2026-12-16T22-51-32Z/` (report, receipt, events, Tirion logs), `runs/2026-12-17T05-00-39Z/`, `runs/demo-kill-restart.log`, `runs/qualifying/rounds.log`.
- [x] PR 1 and PR 2 on Keerthi-k6/bottle are open, with the [AI] title prefix. The matrix PR is closed with its reason.
- [ ] Not pushed yet: `runs/qualifying-live.log`, `runs/qualifying/hold.log` and the final qualifying-run report. Push them after the run finishes (about 11:00Z), along with the two docs in `docs/`.

## Before you submit

- [ ] Wait for the qualifying run to finish. Check that `runs/qualifying/rounds.log` ends with `=== qualifying run finished ===`.
- [x] Demo video made: `~/Desktop/vigil-demo.mp4`, 2:53 (the rules cap it at 3:00), with burned-in captions and a .srt. It shows all four qualifying items: built with Tirion, SonarQube connected with the gate passing on main, the 6 h run log, and the pull-the-plug test, plus watch, status and the HTML report. Built by `tools/make-video.py` from the recorded evidence; the voice is synthesized.
- [ ] Watch it once with sound, then upload it.
- [ ] Upload the video and put its link on the repo README or the submission form.
- [ ] Rotate the tokens listed in `docs/MORNING.md` (the Artifactory npm token, the Sonar token and the gateway key header) before sharing any session transcript.
- [ ] Decide on bottle's public-domain licence statement (see `docs/MORNING.md`, decision 2). Only you can make it.
- [ ] Submit the feedback form (link from the hackathon organizers).
- [ ] Fill in the hackathon submission form. Check its field list, which is not in this repo. Expect repo link, video link, description and team details.
- [ ] Post on X with the repo link and the video.
- [ ] Post on LinkedIn with the repo link and the video.
- [ ] Re-open the repo in a private window and confirm it loads without signing in.

## Have ready

- Repo: https://github.com/Keerthi-k6/vigil
- PR 1 (merged): https://github.com/Keerthi-k6/bottle/pull/1 (`bottle.py:3548`, python:S930)
- PR 2 (merged): https://github.com/Keerthi-k6/bottle/pull/2 (`bottle.py:3617`, python:S930)
- After the merges, the fork's main was rescanned: 0 open python:S930 findings. The bottle suite passes on merged main (365 tests, including the 2 vigil regression tests).
- Report: https://github.com/Keerthi-k6/vigil/blob/main/runs/2026-12-16T22-51-32Z/report.md
- Receipt: https://github.com/Keerthi-k6/vigil/blob/main/runs/2026-12-16T22-51-32Z/receipts/AaKArURfvAlXqgBRLgUn.json
- PR 3 is a rehearsal duplicate of PR 2. Call it that if asked.

### Elevator description (30 seconds)

Vigil is an overnight agent pipeline that works through real SonarQube Cloud bugs on a fork of an open-source repo.
For each finding, the Tirion coding agent writes a test that fails, then a fix that passes, and code (not an LLM) checks it and opens a PR with the evidence.
If the evidence is missing, or the finding is a false positive, Vigil withholds the PR and writes down why. It survives `kill -9` and resumes without duplicating work.

### Cost summary

- About $1 per finding processed, from real Tirion session costs ($0.2 to $3 per build session).
- About $20 in total overnight, including the 10-point crash rehearsal (about $9) and the debug runs.
- Per-run budget cap: `--budget-usd`, default $20.

### Disclosure line

"Tirion, Vigil's coding agent, ran through the Claude Code CLI signed in to the author's Autodesk Enterprise Claude plan. No other model provider was used."

### Honest numbers to quote

- Verified PRs on the bottle fork: 2, plus 1 rehearsal duplicate.
- Withheld by the agent in the qualifying run: 2 libtmux false positives, each with a written reason.
- Documented false positives: 8 matrix S3403 findings. One speculative fix was closed.
- Most Sonar findings are false positives, so few findings end as PRs.

### Scorecard mapping (judging step 02)

- Good: built with Tirion and runs on Omega. Tirion wrote the Vigil codebase across 7 build sessions (logs and costs in `runs/tirion/`, disclosed in the README). The pipeline is an Omega workflow (`@future-agi/omega-core` `AgentWorkflowRunner`, checkpointed step graph: scout, test, fix, verify, pr).
- Better: Omega agents read SonarQube results and act on them. Scout queries open issues each round; the verifier reads the Sonar pull-request analysis (`issueResolved`, `newIssues`, gate conditions) and withholds the PR when a check fails.
- Best: every code change goes through Tirion, and nothing advances until Sonar passes. Omega hands each worktree to Tirion for the test and the fix; Tirion never holds credentials. Vigil's gate sits upstream of the merge: no PR is opened at all until the Sonar analysis tied to the exact patch sha passes (one waived condition, new-code coverage, recorded in the receipt). Merging stays a human decision, disclosed in the README.
- Sonar/Tirion score story: the test-first discipline plus the false-positive refusals in Tirion's own written words (`runs/2026-12-17T05-00-39Z/tirion/`).
- Future AGI/Omega score story: the 10-point kill -9 rehearsal and the 6 h 2 m untouched qualifying run (`runs/qualifying/`) are Omega's checkpointing and recovery doing the work.
