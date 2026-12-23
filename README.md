# Vigil

The wildest-dream crew whose fixes prove themselves. Karma is a failing test that finally passes.

Vigil is an overnight agent pipeline built for the WeMakeDevs Night Shift hackathon. It reads real SonarQube Cloud issues on a fork of an open-source repo. The Tirion coding agent writes a regression test that fails on the current code, then fixes the code so the test passes. Vigil checks everything with deterministic code (never an LLM judge) and only then opens a PR on the fork. If any evidence is missing, the PR is withheld and the report says why.

Omega orchestrates the run and is the only authority for progress. Tirion writes code inside a worktree. It never decides what is done.

## How it works

Five steps, checkpointed after every one: scout → test → fix → verify → pr. An optional Reviewer pass sits between verify and pr (see [Reviewer](#reviewer)).

- **Scout.** Queries SonarQube Cloud for open BUG and VULNERABILITY issues on the target fork. It keeps only files in the target's `sourceGlobs` and rules in its `ruleAllowlist`, skips anything already attempted, and picks one finding deterministically.
- **Test.** Creates a worktree and has Tirion write a regression test for the finding. The test must fail on the current code, and it must fail as an assertion. A test that crashes or passes is rejected.
- **Fix.** Tirion changes the finding's source file until the new test passes (up to 3 rounds). Omega commits the test and the fix as separate commits.
- **Verify.** A deterministic verifier re-runs everything in fresh checkouts and writes an evidence receipt. No LLM is involved.
- **PR.** Only if the receipt verdict is `pass`, Omega pushes the branch and opens a PR on the fork. Otherwise the finding is withheld with a stored reason.

## Who does what

Vigil has five roles. Only Tirion is a model agent. Omega runs every other role as a deterministic step. Roles never talk to each other directly: each one reads the ledger and the git branch left by the one before, and writes its result as one atomic checkpoint.

| Role | Done by | Takes | Hands on |
| --- | --- | --- | --- |
| Scout | Omega step (code) | Open Sonar issues and the ledger | One `scouted` finding, recorded before any work starts |
| Tester | Tirion, test mode | The finding and a fresh worktree | A committed test that fails as an assertion (`test_written`) |
| Fixer | Tirion, fix mode, resumed from the test session | The failing test | A committed fix that passes it (`fix_ok`) |
| Verifier | Omega step (code, no LLM) | Base sha and patch sha | An evidence receipt: `verified`, or `withheld` with a reason |
| Opener | Omega step (`gh`) | A receipt whose verdict is `pass` | A pull request on the fork (`pr_opened`) |

The hand-offs are enforced, not just conventional. The ledger rejects any state move except forward. The opener refuses to run without a passing receipt. Tirion has no credentials and no network, and a path guard reverts any file it touches outside the allowed globs. SonarQube is read twice: by the scout to find work, and by the verifier to confirm the fix on the exact patch sha.

## The morning report

Each run writes `runs/<timestamp>/report.md` and a `report.html` with the same content. It leads with **bugs you would have shipped**. For each verified finding it shows:

- the one-line diff
- the failing test, with expected and actual output
- the same test passing on the fix

After that come the withheld findings with their reasons, spend and per-step timings, and any steps that were retried after a restart.

The morning dashboard is one static HTML page (no JavaScript) built offline from the evidence files under `runs/`. `bin/vigil-run dashboard` writes it to `docs/index.html`. It reports crash rehearsal as 8 of 10 clean; two crash points need a re-run. It is published at <https://keerthi-k6.github.io/vigil/>.

## Reviewer

Optional and off by default. A target opts in with `reviewer: { enabled: true }` in `targets/<name>.json`. A second, read-only Tirion pass then reviews the verified patch: the diff, the regression test and the receipt checks. It can only veto. A `concerns` verdict withholds the finding with reason `reviewer_veto` and records the reasons. `no_concerns` means "no objection" and never approves anything, and malformed output or a crashed reviewer counts as no verdict, so the run proceeds. The deterministic verifier remains the only authority that allows a PR.

## The verification receipt

Each finding that reaches verification gets a receipt at `runs/<timestamp>/receipts/<issueKey>.json`. The verdict is `pass` only if every check is true. A missing check counts as failed. Findings withheld before verification (for example a false positive the agent declared, or a test that never failed) carry their reason in the run's report and ledger instead.

1. The new test fails on the base commit, as an assertion (not an import error, crash or timeout).
2. The same test passes on the patch.
3. The full suite shows no new failures compared with the recorded baseline.
4. The diff touches only the finding's file and new tests.
5. A SonarQube Cloud pull-request analysis tied to the exact patch sha shows the issue resolved and no new issues.

One quality gate condition is waived: new-code coverage. Vigil does not upload a coverage report for target repos, so that condition cannot be met. The receipt records the waiver.

## Tools used

- **Omega** (`@future-agi/omega-core`): orchestration, step sequencing, checkpoints and recovery. It owns the ledger and all caps.
- **Tirion 0.5**: the builder agent. It writes the test and the fix inside a worktree, with no credentials and no network.
- **SonarQube Cloud** (`sonarqube.us`, free plan): the source of findings and the per-PR analysis that confirms each fix.
- **gh and git**: push and PR creation. Only the orchestrator uses them, never Tirion.

## Model costs and disclosure

Tirion runs through its `claude_code` provider. That means the Claude Code CLI, signed in to the author's Autodesk Enterprise plan. Real per-session costs were about $0.2–$3 per build session and about $1 per live finding processed.

## Quick start

Requirements: Node >= 22.18, git, `gh` (signed in), the Tirion CLI, and a SonarQube Cloud organization on `sonarqube.us`.

```sh
git clone https://github.com/Keerthi-k6/vigil.git
cd vigil
npm install
```

Create `~/.vigil.env` with your own values (never commit it):

```sh
SONAR_TOKEN=<your SonarQube Cloud token>
SONAR_ORG=<your SonarQube Cloud organization key>
```

Only `SONAR_TOKEN` and `SONAR_ORG` are read. Vigil does not accept `SONARQUBE_TOKEN`.

Two wrappers exist because corporate shell variables must not leak into the run:

- `bin/vigil-env` runs any command in a clean environment that holds only the keys from `~/.vigil.env`. It forces public package registries and refuses to start if `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS` or `ANTHROPIC_AUTH_TOKEN` is set.
- `bin/vigil-run` is the launcher. It loads `~/.vigil.env`, forces public registries, puts the target's virtualenv on `PATH`, and starts the CLI. It keeps the normal environment because Tirion needs the Claude Code sign-in.

Run one finding on the bottle fork, then resume if a run was interrupted:

```sh
bin/vigil-run run --target bottle --once --max-prs 1 --budget-usd 8
bin/vigil-run resume
```

Other options: `VIGIL_MAX_PRS`, `VIGIL_BUDGET_USD` and `VIGIL_MODEL` can be set in the environment. Flags override them. Exit code 0 means all processed findings were fine, 1 means one was withheld or failed (or an unexpected error occurred), 2 means a usage or configuration error.

Safety caps:

- A per-run PR cap: `--max-prs` (default 3) stops Vigil opening more PRs in that run. It counts PRs opened by the run, not PRs already open on the fork. The operator keeps the fork to at most 3 open PRs by hand.
- No PRs to upstream.
- Vigil does not merge unless a target sets `"autoMerge": true` and you run `merge` (see [Opt-in merge](#opt-in-merge)). The two verified PRs on the bottle fork were merged by hand.
- A per-run budget cap: `--budget-usd` (default $20) stops new Tirion calls once the run's recorded spend reaches it. A new run starts its count from zero.

Tests: `npm test` (`node --test`, no network, no Tirion).

## Commands

Run them with `bin/vigil-run <command>` (or `node src/cli.ts <command>`).

| Command | What it does |
| --- | --- |
| `run --target <name> [--max-prs N] [--budget-usd N] [--once]` | Process findings of one target, one after another, until a cap, an empty queue or a stop. `--once` processes one finding. |
| `resume` | Finish the newest run that a crash or `kill -9` left in the `running` state. |
| `watch --targets <a,b> [--interval-min N] [--max-hours N] [--budget-usd N] [--max-prs N] [--max-rounds N]` | Supervise several targets through the night. See [Overnight supervisor](#overnight-supervisor). |
| `babysit [--max-prs N] [--budget-usd N]` | Follow the pull requests Vigil opened. See [Follow-through on pull requests](#follow-through-on-pull-requests). |
| `merge` | Merge verified, green pull requests of targets that opted in. Off by default. See [Opt-in merge](#opt-in-merge). |
| `dashboard` | Build the static morning dashboard from the evidence under `runs/` and write it to `docs/index.html`. |
| `status` | Print the ledger counts, the run, spend, the watch heartbeat and the last events. Read-only; it needs no Sonar credentials and always exits 0. |

Exit codes: `run`, `resume`, `watch`, `babysit` and `merge` exit 2 for a usage or configuration error and 1 for an unexpected error. `run` and `resume` also exit 1 when a finding was withheld or failed. `watch`, `babysit` and `merge` exit 0 otherwise, because a withheld finding or a refused merge is a normal result there; read their output lines.

Every line the CLI prints goes through the redaction helper, so no token reaches the terminal.

The summary line of `run` and `resume` ends with `report=runs/<id>/report.html`, next to the `report.md` of the same run.

### Overnight supervisor

`watch` runs the targets in `--targets` round-robin. Each target gets a `run` with the caps that are left. Before the first round it resumes an interrupted run, if there is one.

- Defaults: a round every 20 minutes (`--interval-min`), 8 hours in total (`--max-hours`), $20 and 3 PRs for the whole night (`--budget-usd`, `--max-prs`, also settable with `VIGIL_BUDGET_USD` and `VIGIL_MAX_PRS`). `--max-rounds` is optional and mainly for rehearsals.
- A round in which every run found nothing to do doubles the wait, up to four times the interval. A round in which some run did something else resets it.
- A target that fails three times in a row is skipped for the rest of the night. A failure of one target never stops the others.
- The night ends on the first of: the STOP file, the time limit, the budget, the PR cap, `--max-rounds`, or no active targets left. The last line says which (`stoppedBecause=`).
- Files under `runs/watch/`: `night.log` (one human-readable line per step), `night.jsonl` (the same as events, redacted), `heartbeat.json` (rewritten at every step) and the `STOP` file you create to end the night. To stop it, run `touch runs/watch/STOP`. Vigil looks for it before each target and after each sleep, so a run that is in progress finishes first.
- Every target file must load before the night starts. A typo is a configuration error (exit 2), not a night of failures.
- `bin/vigil-run` puts one target virtualenv on `PATH` (`VIGIL_TARGET_VENV`, default `bottle`). A night over targets that need different virtualenvs needs a `PATH` that works for all of them.

### Follow-through on pull requests

`babysit` looks at the open pull requests Vigil opened (ledger state `pr_opened`, oldest first, at most `--max-prs` per target). It reads the checks and the Sonar analysis of the pull request's head.

- Green: it records that and leaves the pull request alone.
- Still running or not yet analyzed: it records that and tries again the next time.
- A failing check or quality gate: it starts up to 2 Tirion repair rounds, counted across nights. Each repair commit goes through the same deterministic verifier as the original fix, and is pushed (plain fast-forward) only if the receipt passes. After that it gives up and says why.
- It never merges, closes or force-pushes a pull request.
- Progress is kept in the optional `babysit` field of the ledger entry. The state stays `pr_opened`.

Each call starts its own run, `runs/<timestamp>-babysit/`, with its own spend counter and the `--budget-usd` cap (default $20). It prints one line: `babysit observed=N green=N pending=N repaired=N gaveUp=N spentUsd=X`. With no open pull request in the ledger it prints zeros and changes nothing.

### Opt-in merge

**Merging is off.** `merge` merges nothing unless the target file sets `"autoMerge": true`. Without it, every pull request of that target is refused with `auto_merge_disabled`, and that is all `merge` does.

For a target that has opted in, a pull request is merged only when all of these hold, checked in this order. The first one that fails is recorded as the refusal:

1. A passing receipt exists for the entry, and it vouches for the pull request's current head.
2. The pull request is open in the fork and `mergeable`.
3. Every check has finished and is green.
4. Sonar analyzed exactly that head, the quality gate is OK (the coverage waiver applies) and there are no new issues.

The merge is `gh pr merge <url> --merge --match-head-commit <sha>`: a merge commit, pinned to the verified head. There is no squash, no rebase, no `--admin` and no auto-merge. The result is stored in the optional `merge` field of the ledger entry, and the state stays `pr_opened`. `merge` prints one line per target: `merge target=<name> checked=N merged=N refused=<reason>:<count>,...`. It works inside the run the ledger already holds and does not change its counters.

### Notifications

When `VIGIL_NOTIFY_URL` is set to an `https` incoming-webhook URL (Slack or Discord style), Vigil posts a short plain-text message at the end of `run`, `resume`, `watch` and `babysit`: findings verified, withheld and failed, PRs opened, spend and the report path. Nothing is sent when there was nothing to do (nothing to resume, no pull request to follow). The `babysit` message carries no findings, so its first line shows zeros. It is there for the spend.

A failed delivery never changes the exit code. It prints one line, `vigil: notification not sent: <reason>`, with the failure class only. The URL is a secret: it is redacted from everything Vigil prints and it is not passed to child processes.

## Crash recovery

The pipeline checkpoints after every step. The ledger is written atomically (temp file, `fsync`, rename), so after a `kill -9` it is either the old state or the new one, never a torn file.

`bin/vigil-run resume` reconciles the ledger with external state before it acts:

- It looks up an existing PR for the branch before creating one.
- It sweeps orphaned child processes recorded in the run state.
- It removes stale git lockfiles in the worktrees.
- It takes over a stale ledger lock whose process is dead.

To rehearse this, set `VIGIL_CRASH_AT=<point>` and Vigil sends itself `SIGKILL` at that point. The points are `scouted`, `worktree_created`, `tirion_test_started`, `test_committed`, `fix_committed`, `ledger_midwrite`, `suite_started`, `patch_pushed`, `pr_created` and `checkpoint_saved`.

`tools/rehearse-recovery.sh <target> [crash-point ...]` runs each point against its own finding, restarts with `resume`, and checks the invariants. These are no git lockfiles, no orphan Tirion or pytest processes, valid JSONL events with a `resume` event, and the PR cap respected. The rehearsal needs a target whose Sonar project still has several eligible findings.

To run the pull-the-plug test yourself, with or without accounts, see [docs/JUDGES.md](docs/JUDGES.md).

## Evidence

Everything a run produces is kept under `runs/`:

- `events.jsonl`: the append-only event log for each run, with secrets redacted before write
- `receipts/`: one verification receipt per finding
- `report.md` and `report.html`: the morning report, as Markdown and as a single HTML page
- `watch/`: the night log, event log, heartbeat and STOP file of `watch`
- `ledger.json`: which findings were attempted, and their state
- `runs/tirion/`: genuine Tirion session logs and costs (`*.result.json`, `*.stdout.txt`, `*.stderr.txt`) from the sessions that built Vigil itself

The first fully verified run is described in `PROGRESS.md`. It fixed `python:S930` in `bottle.py` (a `depr()` call with a missing argument raised `TypeError` in `FapwsServer.run`). The PR is at https://github.com/Keerthi-k6/bottle/pull/1.

## Caveats

- Most SonarQube findings are false positives. Vigil withholds those and records the reason. Few findings end as PRs.
- The free SonarQube Cloud plan analyzes only the main branch and pull requests. Vigil therefore analyzes each patch as a pull request, tied to the exact patch sha.
- Each target needs its own virtualenv and dependencies, and its own `targets/<name>.json`. That file holds the clone URL, test commands, baseline failures, Sonar project key, source and test globs, and rule allowlist. Targets today are `bottle`, `libtmux`, `bottle-cand` (a duplicate Sonar project on the bottle fork, kept for crash rehearsals) and `matrix` (its findings were false positives, so it is not used for qualifying runs).
- Some upstream projects have contribution rules for AI-generated code. Bottle asks for an `[AI]` title prefix and a disclosure trailer. Vigil adds both through the target's `contribution` setting.
- Vigil fixes correctness findings only. It does not touch code smells, style or coverage issues.

## License

MIT
