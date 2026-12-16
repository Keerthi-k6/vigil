# Vigil

The night crew whose fixes prove themselves.

Vigil is an overnight workflow for the WeMakeDevs Night Shift hackathon. Omega reads real SonarQube issues on a fork of an open-source repo and picks one correctness finding. Tirion writes a regression test that fails on the current code, then fixes the bug so the test passes. A deterministic verifier (never an LLM judge) re-runs the test on the original and the patch, checks the Sonar analysis for that exact revision, and only then opens a PR on the fork. When evidence is missing, the PR is withheld and the report says why.

Status: work in progress.

## Tools used
- Tirion (builder and fix agent)
- Omega (orchestration, checkpoints, recovery)
- SonarQube Cloud (issues, quality gate)

## License
MIT
