# Progress log (overnight)
- Repo, license, README, clean-env wrapper (public registries forced): done
- Sonar US org keerthi-k6; vigil main gate: OK (Sonar way). CI = .github/workflows/sonar.yml (SHA-pinned)
- Target research: matrix (8 false-positive S3403), libtmux (2 findings), 7 other candidates scanned. No single repo has ~20 real BUG findings on Sonar Free.
  Decision: multi-target pool. Pilot = bottlepy/bottle fork (Keerthi-k6/bottle, Sonar keerthi-k6_bottle, 363 tests in 0.7s).
- Milestone-1 finding: bottle.py:3548 + :3617, python:S930 BLOCKER: depr(0, 13, "...") missing `fix` arg -> TypeError in FapwsServer.run / DieselServer.run
- Tirion builds: 01-plan (docs/ARCHITECTURE.md, $0.21), 02-milestone1 (src/*, tests) in progress. Logs in runs/tirion/
- Bottle AGENTS.md demands [AI] title prefix + AI-disclosure commit line + public-domain licence line: implement prefix+trailer; public-domain line is the USER's decision
- TODO: use tirion --instructions-file (do not write AGENTS.md into target worktree); CI coverage (lcov) for vigil gate; Omega workflow wiring; kill -9 rehearsal; 6h run
