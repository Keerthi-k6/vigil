# Run the pull-the-plug test yourself

Vigil checkpoints after every step, so you can kill it at any point and start it again. There are two ways to check this. The first needs no accounts and takes about two minutes. The second kills a real run and needs your own SonarQube Cloud project and a signed-in Tirion.

Recorded evidence from the author's runs is in `runs/demo-kill-restart.log` (the deliberate kill and resume) and `runs/rehearsal/rehearsal.log` (all ten crash points).

## Path A: no accounts, about two minutes

Needs Node 22.18 or newer and git.

```bash
git clone https://github.com/Keerthi-k6/vigil.git
cd vigil
npm install
node --test test/workflow.test.ts test/crash.test.ts test/procs.test.ts test/ledger.test.ts
```

These 49 tests pass in about a minute. They run the real workflow, ledger and recovery code against fake Sonar, Tirion and GitHub, with no network. The tests that matter for this check:

- `crash after any checkpoint, then resume: no step re-runs and nothing is duplicated` (`test/workflow.test.ts`)
- `a resume of a run with no checkpoint starts over without duplicating work`
- `recovery on resume: dead lock holder replaced, orphan group killed, git locks and torn temp files removed`
- `timeout kills the whole process group, grandchildren included` (`test/procs.test.ts`)
- `run state: pids, current entry, resume counter and status survive a reopen` (`test/ledger.test.ts`)

Because the externals are fakes, this proves the recovery logic, not a live Tirion call. Path B covers that.

## Path B: kill a real run

You need:

- Node 22.18 or newer, git, `gh` signed in.
- The Tirion CLI, signed in with a working `claude_code` provider profile (Vigil passes `--build-provider-profile claude_code` by default).
- A SonarQube Cloud organization on `sonarqube.us` and a token.
- A fork of a Python repo, with a Sonar project that has analyzed its `main` branch and shows at least one open finding for a rule in the target's `ruleAllowlist`.

Setup:

1. Create `~/.vigil.env` with `SONAR_TOKEN=<your token>` and `SONAR_ORG=<your org key>`. Never commit it.
2. Copy `targets/bottle-cand.json` to `targets/<yours>.json`. Change `name`, `cloneUrl` and `sonarProjectKey` to your fork and your Sonar project. Keep `"openPr": false`, so the run stops at `verified` and never touches your fork.
3. Set `ruleAllowlist` to a rule your Sonar project actually reports for open findings (the copied file uses `python:S930`).

Kill it yourself with a real `kill -9`:

```bash
# terminal 1
bin/vigil-run run --target <yours> --once --max-prs 1 --budget-usd 6

# terminal 2, while terminal 1 is inside the test step (after "tirion.started" in runs/<id>/events.jsonl)
kill -9 "$(pgrep -f 'src/cli.ts run' | head -1)"

# terminal 1 or 2, afterwards
bin/vigil-run resume
```

Or use the scripted version, which kills the process group at a named crash point and prints the checks:

```bash
tools/demo-kill-restart.sh <yours>
```

What a pass looks like:

- The first process dies (exit 137 for a `kill -9` seen by the shell, 75 for the scripted self-kill).
- After the scripted self-kill, the script prints `git lockfiles: 0` and `orphan tirion processes: 0` straight away, because it kills the whole process group.
- After a manual `kill -9` of the node process only, a Tirion child can outlive it, because children run in their own process groups. `resume` sweeps those orphans and stale git lockfiles first; check with `pgrep -fl 'tirion --prompt'` after it starts.
- `resume` finishes the same finding (same issue key as before the kill) with `outcome=verified`.
- `runs/<id>/events.jsonl` contains a `resume` event, and the report lists the steps re-entered under "Steps retried after a restart".
- With a target that has `openPr` on, the retry looks up the existing PR before creating one, so it never opens a duplicate.

Cost: about $1 per finding processed. `--budget-usd` caps a run (default $20).

## All ten crash points

`VIGIL_CRASH_AT=<point>` makes Vigil send itself `SIGKILL` at that point. The points are `scouted`, `worktree_created`, `tirion_test_started`, `test_committed`, `fix_committed`, `ledger_midwrite`, `suite_started`, `patch_pushed`, `pr_created` and `checkpoint_saved`.

```bash
tools/rehearse-recovery.sh <yours>            # all ten, each on its own finding (about $9)
tools/rehearse-recovery.sh <yours> scouted    # one point
```

It needs a target whose Sonar project still has enough eligible findings (one per point). After every restart it checks: no git lockfiles, no orphan Tirion or pytest processes, valid JSONL events with a `resume` event, the ledger caps respected, and no duplicate PRs.

One honest detail: a crash before the first durable write (for example the very first `scouted` checkpoint on a brand-new ledger) leaves nothing to resume. Vigil recovers by starting that finding fresh, and the rehearsal asserts exactly that (`run.started`, not `resume`).

## The watch supervisor

`watch` supervises targets through the night (see the README). It is checked the same way as a single run, with two files that a judge can inspect and one they can create:

- `runs/watch/heartbeat.json` is rewritten at every step with the time, round, status, spend and PRs opened. After a `kill -9` of the watch it stops changing. `bin/vigil-run status` prints its age and marks it `STALE` after three intervals (30 minutes when none is recorded).
- `runs/watch/night.log` and `night.jsonl` record every round, target and sleep. After a kill, start `bin/vigil-run watch` again: the first `watch.resumed` line shows that the interrupted run was resumed before anything new started, and the ledger shows no duplicate branch or PR.
- `runs/watch/STOP` is the plug you pull on purpose. Run `touch runs/watch/STOP` while a night is going: the watch finishes the target it is on, then ends with `stoppedBecause=stop_file`. Delete the file before the next night, or `watch` stops at once.

Tests for these, with a fake clock and no real waiting, are in `test/watch.test.ts` and `test/cli.test.ts` (the `main watch` tests). Neither needs the network or Tirion.

## Where Vigil fits the rubric

- **Omega and tools working together (roles).** The optional Reviewer is a read-only, veto-only second agent between verify and pr. It can block a finding (`reviewer_veto`) but never approves one, and a missing or malformed verdict is not approval. The deterministic verifier remains the only authority that allows a PR. See the README "Reviewer" section.
- **Morning report (bonus).** Besides `report.md` and `report.html`, `bin/vigil-run dashboard` writes a static HTML dashboard (`docs/index.html`) from the evidence under `runs/`: no JavaScript, strict CSP, a receipt-style tally and a case-file card per PR. It reports crash rehearsal honestly as 8 of 10 clean; two crash points need a re-run.
