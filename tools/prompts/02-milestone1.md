Read docs/ARCHITECTURE.md fully, then implement BUILD PLAN milestone 1 plus the pure parts of milestone 3 that the verifier needs. You are the main builder.

SCOPE (create these files only; do not touch .github/, sonar-project.properties, LICENSE, README.md, PROGRESS.md, docs/, runs/, tools/):
- src/config.ts      load + validate targets/<name>.json and env (SONAR_ORG, SONAR_TOKEN presence checked, never printed)
- src/procs.ts       spawn a command in its own process group with timeout, capture stdout/stderr (capped), kill the whole group on timeout, return {exitCode, signal, timedOut, stdout, stderr}
- src/git.ts         thin wrappers: worktree add/remove/prune, reset/clean, diff --name-only between shas, rev-parse, commit as given author, lockfile cleanup (only when no live git process owns it)
- src/sonar.ts       Sonar REST client with injectable fetch: issues search (BUG,VULNERABILITY, statuses OPEN/CONFIRMED, paged), PR-level issues and quality gate (pullRequest param), CE task wait with deadline. Host https://sonarqube.us. Free plan only analyzes main and pull requests, so verification of a patch uses scanner params sonar.pullrequest.key/branch/base (no real GitHub PR needed); build the scanner argument list here as a pure function.
- src/tirion.ts      build the headless Tirion command (`tirion --prompt @file --cd <worktree> --format result-json --result-file <f> --prompt-permission-mode fail-on-ask --timeout N [--resume <id>] --build-provider-profile claude_code --build-base-model <model>`), parse result-json (session_id, outcome, usage cost), generate the per-worktree AGENTS.md (test mode and fix mode), and the path guard (diff against allowed globs, revert violations)
- src/verifier.ts    PURE functions + thin runner: classify a test run as assertion-failure | crash | timeout | collection-error | pass using per-target patterns; baseline diff; diff-scope check; sonar result evaluation; build the evidence receipt (schema vigil.receipt/1 from the doc); verdict pass only if every check ok and none missing; deterministic for equal inputs
- targets/libtmux.json  example target exactly as in the doc (baseBranch master, sonarProjectKey keerthi-k6_libtmux)
- test/*.test.ts     node:test unit tests with fakes (fake fetch, fake spawn, tiny git repos created under .work/test-*, never /tmp). No network, no Tirion.

HARD REQUIREMENTS
1. Node 22.24 runs .ts directly (type stripping). Use erasable TypeScript only: no enums, no namespaces, no constructor parameter properties. Use `import ... from './x.ts'` with explicit .ts extensions. No new dependencies; use only Node built-ins.
2. Add to package.json scripts: "test": "node --test", and "coverage": "node --test --experimental-test-coverage --test-reporter=lcov --test-reporter-destination=lcov.info --test-reporter=spec --test-reporter-destination=stdout". Keep `private`, `type: module`.
3. Vigil's own SonarQube gate (Sonar way) requires >=80% coverage on new code, no new bugs/vulnerabilities/smells of significance, <=3% duplication. Write honest, meaningful tests: aim for >=85% line coverage of src/. Design modules with dependency injection (pass spawn/fetch/clock in) so they are testable without network.
4. Never print or log secret values. Redact tokens in anything you write to events/logs.
5. Run `npm test` and `npm run coverage` yourself until green, and report the coverage numbers per file. Do not use the network. Do not install packages.
6. Do not commit; Omega/the orchestrator commits.
Finish with a short summary: files written, test count, coverage, known gaps.
