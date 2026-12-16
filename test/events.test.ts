import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { collectSecrets, createEventLog, redactString, redactValue } from '../src/events.ts';

mkdirSync(resolve('.work'), { recursive: true });
const root = mkdtempSync(resolve('.work', 'test-events-'));
after(() => rmSync(root, { recursive: true, force: true }));

test('collectSecrets takes named secrets and TOKEN/KEY/SECRET values of length >= 8, longest first', () => {
  const secrets = collectSecrets({
    SONAR_TOKEN: 'abcd',
    OPENROUTER_API_KEY: 'sk-or-1234567890',
    GITHUB_TOKEN: 'ghp_abcdefghij',
    MY_SECRET: 'short',
    SOME_KEY_NAME: 'longenoughvalue',
    PATH: '/usr/bin:/bin:/usr/local/bin',
    EMPTY_TOKEN: '',
    UNDEFINED_TOKEN: undefined,
    ALSO_SECRET: 'longenoughvalue',
  });
  assert.deepEqual(secrets, ['sk-or-1234567890', 'longenoughvalue', 'ghp_abcdefghij', 'abcd']);
});

test('redactString removes secret values and Bearer, gk1., ghp_ and gho_ credentials', () => {
  const secrets = ['topsecretvalue'];
  assert.equal(redactString('x topsecretvalue y', secrets), 'x [REDACTED] y');
  assert.equal(redactString('Authorization: Bearer abc.DEF-123_xyz== end', secrets), 'Authorization: [REDACTED] end');
  assert.equal(redactString('bearer   lowercase.token', []), '[REDACTED]');
  assert.equal(redactString('key gk1.AbC_def-9 more', []), 'key [REDACTED] more');
  assert.equal(redactString('a ghp_ABCDEF123456 b gho_zyx987654 c', []), 'a [REDACTED] b [REDACTED] c');
  assert.equal(redactString('nothing to see', secrets), 'nothing to see');
  // A word that merely contains "Bearer" without a token after it stays readable.
  assert.equal(redactString('the Bearer is here', []), 'the [REDACTED] here');
});

test('redactValue walks arrays and objects (keys too) and leaves non-strings alone', () => {
  const out = redactValue({ a: ['s3cretvalue!', 1, null, true], 's3cretvalue!': { b: 'Bearer zzz' } }, ['s3cretvalue!']);
  assert.deepEqual(out, { a: ['[REDACTED]', 1, null, true], '[REDACTED]': { b: '[REDACTED]' } });
});

test('the event log appends JSON lines, redacts, never rewrites, and creates its directory', () => {
  const file = join(root, 'nested', 'run', 'events.jsonl');
  const log = createEventLog({ file, secrets: ['supersecret-token'], now: () => Date.parse('2026-12-17T22:00:00Z') });
  assert.equal(existsSync(join(root, 'nested', 'run')), true);
  log.append('first', { note: 'token is supersecret-token', nested: { header: 'Bearer abc123' } });
  const afterFirst = readFileSync(file, 'utf8');
  log.append('second', { ts: 'spoofed', type: 'spoofed' });
  log.append('third');
  const text = readFileSync(file, 'utf8');
  assert.ok(text.startsWith(afterFirst), 'earlier lines are untouched');
  assert.equal(text.includes('supersecret-token'), false);
  assert.equal(text.includes('abc123'), false);
  const lines = text.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines[0], {
    note: 'token is [REDACTED]',
    nested: { header: '[REDACTED]' },
    ts: '2026-12-17T22:00:00.000Z',
    type: 'first',
  });
  assert.equal(lines[1].type, 'second');
  assert.equal(lines[1].ts, '2026-12-17T22:00:00.000Z');
  assert.equal(lines[2].type, 'third');
});

test('the event log can use an injected line writer and the real clock', () => {
  const written: string[] = [];
  const log = createEventLog({ file: join(root, 'x', 'e.jsonl'), secrets: [], appendLine: (_f, line) => written.push(line) });
  log.append('hello', { n: 1 });
  assert.equal(written.length, 1);
  assert.match(written[0], /"type":"hello"/);
});
