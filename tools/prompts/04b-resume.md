Your previous run stopped when a shell step (a python3 heredoc rewriting test/fixtures/pipeline.ts) was denied under fail-on-ask. From now on edit files ONLY with your apply_patch/write_file tools, never with python/sed heredocs, and never run rm -rf, git clean, git reset --hard or similar yourself (use test helpers that use node:fs inside .work/test-*).
State: 168 tests, 165 pass, 3 fail:
 - scout does not re-pick a finding the ledger already attempted, and revives a retriable failure
 - worktree: a registered worktree is reused and reset to the base
 - pr: the PR cap, a missing receipt and a moved branch head all refuse to open a PR
Do in order:
1. Diagnose and fix those 3 (decide for each whether the test or the code is wrong; the architecture doc is the spec). Run single files with `node --test --test-timeout=60000 <file>`.
2. Write test/workflow.test.ts and test/cli.test.ts: the Omega workflow end to end with fakes (scout->test->fix->verify->pr with a fake Tirion and fake Sonar and a tiny local git repo as the 'fork'), a simulated crash after a checkpoint (throw/abort) followed by resume proving no completed step re-runs and no duplicate branch/PR is created (PR lookup-before-create with a fake gh), caps enforcement (budget, max PRs), withheld outcomes when evidence is missing, and CLI arg parsing/exit codes.
3. Make sure src/pr.ts (look-up-then-create PR, push only from Omega, refuse unless receipt verdict is pass and patchSha equals branch head, title prefix + commit trailers from target.contribution) and src/report.ts (morning report: "Bugs you would have shipped" first with one-line diff, failing output expected/actual and passing output; then withheld items with reasons; spend/timings; steps retried after restart) exist and are wired into the workflow; if missing, write them with tests.
4. `node --test --test-timeout=60000` fully green, `npm run coverage`, report per-file coverage (>=90% lines for src/).
Do not use the network, do not install packages, do not commit. Only touch src/, test/, targets/, docs/ARCHITECTURE.md, package.json.
