# Vigil

The night crew whose fixes prove themselves.

Vigil is an overnight agent pipeline built for the WeMakeDevs Night Shift hackathon. It reads real SonarQube Cloud issues on a fork of an open-source repo. The Tirion coding agent writes a regression test that fails on the current code, then fixes the code so the test passes. Vigil checks everything with deterministic code (never an LLM judge) and only then opens a PR on the fork. If any evidence is missing, the PR is withheld and the report says why.

Omega orchestrates the run and is the only authority for progress. Tirion writes code inside a worktree. It never decides what is done.

## How it works

Five steps, checkpointed after every one: scout → test → fix → verify → pr.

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

Each run writes `runs/<timestamp>/report.md`. It leads with **bugs you would have shipped**. For each verified finding it shows:

- the one-line diff
- the failing test, with expected and actual output
- the same test passing on the fix

After that come the withheld findings with their reasons, spend and per-step timings, and any steps that were retried after a restart.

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
- Vigil never merges. Merging is the operator's call (the two verified PRs on the bottle fork were merged by hand).
- A per-run budget cap: `--budget-usd` (default $20) stops new Tirion calls once the run's recorded spend reaches it. A new run starts its count from zero.

Tests: `npm test` (`node --test`, no network, no Tirion).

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
- `report.md`: the morning report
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
