/**
 * Default allowlist of Sonar rules that flag a likely correctness bug (never smells or style). A
 * target may replace it with `ruleAllowlist` in `targets/<name>.json`.
 */
export const DEFAULT_RULE_ALLOWLIST: readonly string[] = [
  // Python
  'python:S930', // call with the wrong number of arguments
  'python:S905', // statement with no effect
  'python:S1763', // unreachable code after a jump
  'python:S2159', // comparison of unrelated types is always false
  'python:S5707', // exception constructed with wrong args
  'python:S3923', // conditional branches all identical
  'python:S1862', // duplicated condition in an if/elif chain
  // JavaScript and TypeScript
  'javascript:S3403', // strict equality between incompatible types
  'javascript:S2688', // comparison with NaN
  'javascript:S3981', // collection size compared with a negative value
  'typescript:S2871', // sort() without a comparator
  'typescript:S3403',
  'typescript:S2688',
];
