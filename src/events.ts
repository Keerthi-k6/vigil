import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { assertNoSecrets, redact } from './config.ts';
import { compareStrings } from './util.ts';

const SECRET_NAME = /TOKEN|KEY|SECRET/i;
const MIN_ENV_SECRET_LENGTH = 8;
/** Always treated as secrets, whatever their length (config.redact still ignores values under 4 characters). */
const NAMED_SECRETS = ['SONAR_TOKEN', 'OPENROUTER_API_KEY', 'GITHUB_TOKEN'];
const REDACTED = '[REDACTED]';

/** Shapes of credentials that may show up in command output even when they never passed through env. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer[ \t]+[\w.~+/=-]+/gi,
  /gk1\.[\w.-]+/g,
  /gh[po]_\w+/g,
];

/** Values of env vars that must never be written: the named ones plus any *TOKEN*|*KEY*|*SECRET* with length >= 8. */
export function collectSecrets(env: Record<string, string | undefined>): string[] {
  const found = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    if (NAMED_SECRETS.includes(name) || (SECRET_NAME.test(name) && value.length >= MIN_ENV_SECRET_LENGTH)) {
      found.add(value);
    }
  }
  // Longest first, so a secret that contains another is replaced whole.
  return [...found].sort((a, b) => b.length - a.length || compareStrings(a, b));
}

export function redactString(text: string, secrets: readonly string[]): string {
  let out = redact(text, secrets);
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED);
  return out;
}

/** Redact every string (values and keys) inside a JSON-compatible value. */
export function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return redactString(value, secrets);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, secrets));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[redactString(k, secrets)] = redactValue(v, secrets);
    return out;
  }
  return value;
}

export interface EventLog {
  readonly file: string;
  /** Append one JSON line. Never rewrites or filters earlier lines. */
  append(type: string, data?: Record<string, unknown>): void;
}

export interface EventLogOptions {
  file: string;
  secrets: readonly string[];
  now?: () => number;
  appendLine?: (file: string, line: string) => void;
}

export function createEventLog(opts: EventLogOptions): EventLog {
  const now = opts.now ?? Date.now;
  const appendLine = opts.appendLine ?? ((file, line) => appendFileSync(file, line, { flag: 'a' }));
  mkdirSync(dirname(opts.file), { recursive: true });
  return {
    file: opts.file,
    append(type, data = {}) {
      const event = redactValue({ ...data, ts: new Date(now()).toISOString(), type }, opts.secrets);
      const line = JSON.stringify(event);
      assertNoSecrets(line, opts.secrets);
      appendLine(opts.file, `${line}\n`);
    },
  };
}
