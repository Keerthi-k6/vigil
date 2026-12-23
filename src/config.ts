import { readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

export interface Limits {
  testTimeoutSec: number;
  tirionTimeoutSec: number;
  maxFixRounds: number;
}

export interface Classification {
  assertionPatterns: string[];
  collectionErrorPatterns: string[];
  assertionExitCodes: number[];
  failureLinePattern: string;
}

export interface Contribution {
  titlePrefix: string;
  commitTrailers: string[];
}

export interface Target {
  name: string;
  cloneUrl: string;
  baseBranch: string;
  testCommand: string[];
  singleTestCommand: string[];
  baselineFailures: string[];
  sonarProjectKey: string;
  sourceGlobs: string[];
  testGlobs: string[];
  limits: Limits;
  contribution: Contribution;
  classification: Classification;
  /** Sonar rule keys worth fixing; when absent the default allowlist in `rules.ts` applies. */
  ruleAllowlist?: string[];
  /** False means the pipeline stops at `verified` (no push, no PR): rehearsal and demo targets. */
  openPr?: boolean;
  /** Opt-in: `src/merge.ts` may merge a green, verified pull request of this target. Absent or false means never. */
  autoMerge?: boolean;
  /** Opt-in: a read-only, veto-only reviewer pass on the verified patch before the PR step. Never approves anything. */
  reviewer?: { enabled: boolean };
}

export interface Env {
  sonarOrg: string;
  sonarToken: string;
}

export class ConfigError extends Error {
  problems: string[];
  constructor(problems: string[]) {
    super(`invalid configuration: ${problems.join('; ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/** Defaults tuned for pytest; a target may override any of them. */
export const DEFAULT_CLASSIFICATION: Classification = {
  assertionPatterns: ['AssertionError', '^E\\s+assert\\b', '^FAILED .* - '],
  // pytest always reports a collection failure with one of these lines. Bare exception names are NOT
  // used: a valid regression test may mention ImportError and still fail for the right reason.
  collectionErrorPatterns: [
    'ERROR collecting',
    'errors? during collection',
    'Interrupted: \\d+ errors?',
  ],
  assertionExitCodes: [1],
  failureLinePattern: '^(?:FAILED|ERROR) (\\S+)',
};

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '';
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function reqString(o: Obj, key: string, problems: string[]): string {
  const v = o[key];
  if (!isNonEmptyString(v)) {
    problems.push(`${key} must be a non-empty string`);
    return '';
  }
  return v;
}

function reqStringArray(o: Obj, key: string, problems: string[], nonEmpty: boolean): string[] {
  const v = o[key];
  if (!isStringArray(v) || (nonEmpty && v.length === 0)) {
    problems.push(`${key} must be ${nonEmpty ? 'a non-empty ' : 'an '}array of strings`);
    return [];
  }
  return v;
}

function parseLimits(raw: unknown, problems: string[]): Limits {
  const limits: Limits = { testTimeoutSec: 300, tirionTimeoutSec: 900, maxFixRounds: 3 };
  if (raw === undefined) return limits;
  if (!isObj(raw)) {
    problems.push('limits must be an object');
    return limits;
  }
  for (const key of Object.keys(limits) as (keyof Limits)[]) {
    if (raw[key] === undefined) continue;
    if (isPositiveInt(raw[key])) limits[key] = raw[key];
    else problems.push(`limits.${key} must be a positive integer`);
  }
  return limits;
}

function parseContribution(raw: unknown, problems: string[]): Contribution {
  const out: Contribution = { titlePrefix: '', commitTrailers: [] };
  if (raw === undefined) return out;
  if (!isObj(raw)) {
    problems.push('contribution must be an object');
    return out;
  }
  if (raw.titlePrefix !== undefined) {
    if (typeof raw.titlePrefix === 'string') out.titlePrefix = raw.titlePrefix;
    else problems.push('contribution.titlePrefix must be a string');
  }
  if (raw.commitTrailers !== undefined) {
    if (isStringArray(raw.commitTrailers) && raw.commitTrailers.every((t) => t.trim() !== '' && !/[\r\n]/.test(t))) {
      out.commitTrailers = raw.commitTrailers;
    } else {
      problems.push('contribution.commitTrailers must be an array of non-empty single-line strings');
    }
  }
  return out;
}

function regexProblem(source: string): string | null {
  try {
    new RegExp(source, 'm');
    return null;
  } catch {
    return `not a valid regular expression: ${source}`;
  }
}

function parseClassification(raw: unknown, problems: string[]): Classification {
  const out: Classification = { ...DEFAULT_CLASSIFICATION };
  if (raw === undefined) return out;
  if (!isObj(raw)) {
    problems.push('classification must be an object');
    return out;
  }
  for (const key of ['assertionPatterns', 'collectionErrorPatterns'] as const) {
    if (raw[key] === undefined) continue;
    if (!isStringArray(raw[key])) {
      problems.push(`classification.${key} must be an array of strings`);
      continue;
    }
    out[key] = raw[key];
  }
  if (raw.assertionExitCodes !== undefined) {
    const codes = raw.assertionExitCodes;
    if (Array.isArray(codes) && codes.every((c) => Number.isInteger(c) && c > 0)) {
      out.assertionExitCodes = codes as number[];
    } else {
      problems.push('classification.assertionExitCodes must be an array of positive integers');
    }
  }
  if (raw.failureLinePattern !== undefined) {
    if (isNonEmptyString(raw.failureLinePattern)) out.failureLinePattern = raw.failureLinePattern;
    else problems.push('classification.failureLinePattern must be a non-empty string');
  }
  const sources = [
    ...out.assertionPatterns,
    ...out.collectionErrorPatterns,
    out.failureLinePattern,
  ];
  for (const s of sources) {
    const p = regexProblem(s);
    if (p) problems.push(`classification: ${p}`);
  }
  return out;
}

/** Validate an already-parsed target document. Throws ConfigError listing every problem. */
export function validateTarget(raw: unknown): Target {
  if (!isObj(raw)) throw new ConfigError(['target must be a JSON object']);
  const problems: string[] = [];
  const target: Target = {
    name: reqString(raw, 'name', problems),
    cloneUrl: reqString(raw, 'cloneUrl', problems),
    baseBranch: reqString(raw, 'baseBranch', problems),
    testCommand: reqStringArray(raw, 'testCommand', problems, true),
    singleTestCommand: reqStringArray(raw, 'singleTestCommand', problems, true),
    baselineFailures: reqStringArray(raw, 'baselineFailures', problems, false),
    sonarProjectKey: reqString(raw, 'sonarProjectKey', problems),
    sourceGlobs: reqStringArray(raw, 'sourceGlobs', problems, true),
    testGlobs: reqStringArray(raw, 'testGlobs', problems, true),
    limits: parseLimits(raw.limits, problems),
    contribution: parseContribution(raw.contribution, problems),
    classification: parseClassification(raw.classification, problems),
  };
  if (raw.ruleAllowlist !== undefined) {
    if (isStringArray(raw.ruleAllowlist) && raw.ruleAllowlist.length > 0 && raw.ruleAllowlist.every((r) => r.trim() !== '')) {
      target.ruleAllowlist = raw.ruleAllowlist;
    } else {
      problems.push('ruleAllowlist must be a non-empty array of non-empty strings');
    }
  }
  if (raw.openPr !== undefined) {
    if (typeof raw.openPr === 'boolean') target.openPr = raw.openPr;
    else problems.push('openPr must be a boolean');
  }
  if (raw.autoMerge !== undefined) {
    if (typeof raw.autoMerge === 'boolean') target.autoMerge = raw.autoMerge;
    else problems.push('autoMerge must be a boolean');
  }
  if (raw.reviewer !== undefined) {
    const r = raw.reviewer as { enabled?: unknown };
    if (typeof r === 'object' && r !== null && typeof r.enabled === 'boolean') target.reviewer = { enabled: r.enabled };
    else problems.push('reviewer must be an object with a boolean "enabled"');
  }
  if (target.name && !/^[A-Za-z0-9._-]+$/.test(target.name)) {
    problems.push('name may only contain letters, digits, dot, underscore and dash');
  }
  if (target.singleTestCommand.length > 0 && !target.singleTestCommand.some((a) => a.includes('{testFile}'))) {
    problems.push('singleTestCommand must contain the {testFile} placeholder');
  }
  if (problems.length > 0) throw new ConfigError(problems);
  return target;
}

const TARGET_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/**
 * Map a target name (from the CLI or a run state) to `<targetsDir>/<name>.json`. The name is validated
 * before any path is built, and the resolved file must stay inside the resolved targets directory.
 */
export function resolveTargetPath(targetsDir: string, name: string): string {
  if (!TARGET_NAME.test(name) || name.includes('..')) {
    throw new ConfigError([`invalid target name: ${JSON.stringify(name)}`]);
  }
  const base = resolve(targetsDir);
  const file = resolve(base, `${name}.json`);
  const rel = relative(base, file);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new ConfigError([`target path escapes the targets directory: ${JSON.stringify(name)}`]);
  }
  return file;
}

/** Load and validate `targets/<name>.json` (or any explicit path). */
export function loadTarget(path: string, readFile: (p: string) => string = (p) => readFileSync(p, 'utf8')): Target {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFile(path));
  } catch (err) {
    throw new ConfigError([`cannot read ${path}: ${(err as Error).message}`]);
  }
  return validateTarget(parsed);
}

/** Check that the required secrets are present. Values are returned but never included in errors. */
export function loadEnv(env: Record<string, string | undefined>): Env {
  const problems: string[] = [];
  const sonarOrg = (env.SONAR_ORG ?? '').trim();
  const sonarToken = (env.SONAR_TOKEN ?? '').trim();
  if (!sonarOrg) problems.push('SONAR_ORG is not set');
  if (!sonarToken) problems.push('SONAR_TOKEN is not set');
  if (problems.length > 0) throw new ConfigError(problems);
  return { sonarOrg, sonarToken };
}

const MIN_SECRET_LENGTH = 4;
const REDACTED = '[REDACTED]';

/** Replace every occurrence of every secret value in `text`. */
export function redact(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= MIN_SECRET_LENGTH) out = out.split(s).join(REDACTED);
  }
  return out;
}

/** Deep-redact all strings inside a JSON-compatible value (used before events are written). */
export function redactDeep<T>(value: T, secrets: readonly (string | undefined)[]): T {
  if (typeof value === 'string') return redact(value, secrets) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, secrets)) as T;
  if (isObj(value)) {
    const out: Obj = {};
    for (const [k, v] of Object.entries(value)) out[redact(k, secrets)] = redactDeep(v, secrets);
    return out as T;
  }
  return value;
}

/** Abort a write when a secret value would be persisted. The error never contains the secret. */
export function assertNoSecrets(text: string, secrets: readonly (string | undefined)[]): void {
  for (const s of secrets) {
    if (s && s.length >= MIN_SECRET_LENGTH && text.includes(s)) {
      throw new Error('refusing to write: output contains a secret value');
    }
  }
}

const REGEX_SPECIALS = /[\\^$.*+?()[\]{}|]/;

/** Translate a glob (`**`, `*`, `?`) into an anchored RegExp. No brace or class support. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      const slashAfter = glob[i + 2] === '/';
      re += slashAfter ? '(?:.*/)?' : '.*';
      i += slashAfter ? 3 : 2;
    } else if (c === '*') {
      re += '[^/]*';
      i += 1;
    } else if (c === '?') {
      re += '[^/]';
      i += 1;
    } else {
      re += REGEX_SPECIALS.test(c) ? `\\${c}` : c;
      i += 1;
    }
  }
  return new RegExp(`^${re}$`);
}

export function matchesGlob(path: string, glob: string): boolean {
  return globToRegExp(glob).test(path);
}

export function matchesAnyGlob(path: string, globs: readonly string[]): boolean {
  return globs.some((g) => matchesGlob(path, g));
}
