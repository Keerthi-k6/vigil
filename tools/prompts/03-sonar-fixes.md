Vigil's own SonarQube quality gate is failing on main. Fix every open issue below, with minimal, behavior-preserving changes. Only touch src/, test/ and .github/workflows/sonar.yml.

Issues (rule, file:line):
- typescript:S2871 (BUG) src/tirion.ts:276, src/verifier.ts:110, :126, :127, :165: `.sort()` without a compare function. Replace with an explicit, locale-independent code-unit comparison via ONE shared helper (e.g. `compareStrings(a, b)` returning -1/0/1 using < and >, exported from a small src/util.ts) so receipts stay deterministic across machines. Do not use localeCompare. Add a test for the helper.
- githubactions:S6505 (VULNERABILITY) .github/workflows/sonar.yml:19: `npm ci` -> `npm ci --ignore-scripts`. Do not change anything else in the workflow, do not change action SHAs, and never weaken the gate or exclusions.
- typescript:S8786 src/git.ts:169 and src/sonar.ts:152: simplify the flagged regular expressions so there is no super-linear backtracking, keeping identical matching behavior (keep/extend the existing tests to prove it).
- typescript:S7773 src/sonar.ts:228: use Number.NaN instead of NaN.

Rules: run `node --test --test-timeout=60000` and `npm run coverage` until green; keep line coverage of src/ >= 95%. Do not use the network, do not install packages, do not commit. Finish with a short list of what you changed per issue.
