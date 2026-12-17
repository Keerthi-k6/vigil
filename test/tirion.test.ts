import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import {
  buildTirionCommand,
  buildTirionEnv,
  generateInstructions,
  guardPaths,
  instructionsPath,
  parsePorcelainZ,
  parseTirionResult,
  REPAIR_OUTPUT_MAX_CHARS,
  runTirion,
  sanitizeText,
  scopedSourceGlobs,
  writeInstructions,
} from '../src/tirion.ts';
import type { InstructionsOptions } from '../src/tirion.ts';
import { runProcess } from '../src/procs.ts';
import type { ProcResult, RunOptions } from '../src/procs.ts';

mkdirSync(resolve('.work'), { recursive: true });
const root = mkdtempSync(resolve('.work', 'test-tirion-'));
after(() => rmSync(root, { recursive: true, force: true }));

const proc = (extra: Partial<ProcResult> = {}): ProcResult => ({
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout: '',
  stderr: '',
  truncated: false,
  ...extra,
});

const baseCmd = { promptFile: '/p/prompt.md', cwd: '/w', resultFile: '/r/out.json', timeoutSec: 900, model: 'claude-sonnet-5-5' };

test('buildTirionCommand matches the headless contract', () => {
  assert.deepEqual(buildTirionCommand(baseCmd), [
    'tirion',
    '--prompt',
    '@/p/prompt.md',
    '--cd',
    '/w',
    '--format',
    'result-json',
    '--result-file',
    '/r/out.json',
    '--prompt-permission-mode',
    'fail-on-ask',
    '--timeout',
    '900',
    '--build-provider-profile',
    'claude_code',
    '--build-base-model',
    'claude-sonnet-5-5',
  ]);
});

test('buildTirionCommand adds instructions file, resume id and provider override', () => {
  const cmd = buildTirionCommand({ ...baseCmd, instructionsFile: '/i/x.md', resumeId: 'sess_1', provider: 'openrouter' });
  assert.deepEqual(cmd.slice(cmd.indexOf('--instructions-file')), [
    '--instructions-file',
    '/i/x.md',
    '--resume',
    'sess_1',
    '--build-provider-profile',
    'openrouter',
    '--build-base-model',
    'claude-sonnet-5-5',
  ]);
});

test('buildTirionEnv withholds every credential and keeps the rest', () => {
  const env = buildTirionEnv({
    PATH: '/bin',
    TMPDIR: '/repo/.work/tmp',
    SONAR_TOKEN: 'a',
    SONAR_ORG: 'b',
    GITHUB_TOKEN: 'c',
    GH_TOKEN: 'd',
    GH_ENTERPRISE_TOKEN: 'e',
  });
  assert.deepEqual(env, { PATH: '/bin', TMPDIR: '/repo/.work/tmp' });
});

test('parseTirionResult reads the primary field names', () => {
  const r = parseTirionResult(JSON.stringify({ session_id: 'sess_1', outcome: 'success', usage: { cost_usd: 0.42 } }));
  assert.deepEqual(r, { sessionId: 'sess_1', outcome: 'success', succeeded: true, costUsd: 0.42 });
});

test('parseTirionResult tolerates alternative spellings', () => {
  const a = parseTirionResult(JSON.stringify({ sessionId: 's2', outcome: { kind: 'Completed' }, usage: { costUsd: '1.5' } }));
  assert.deepEqual(a, { sessionId: 's2', outcome: 'Completed', succeeded: true, costUsd: 1.5 });
  const b = parseTirionResult(JSON.stringify({ session: { id: 's3' }, status: 'error', usage: { cost: { usd: 2 } } }));
  assert.deepEqual(b, { sessionId: 's3', outcome: 'error', succeeded: false, costUsd: 2 });
  const c = parseTirionResult(JSON.stringify({ result: { outcome: 'done' }, total_cost_usd: 3, session_id: 's4' }));
  assert.equal(c.succeeded, true);
  assert.equal(c.costUsd, 3);
  assert.equal(parseTirionResult(JSON.stringify({ outcome: { status: 'timeout' }, usage: { total_cost_usd: 0.1 } })).outcome, 'timeout');
  assert.equal(parseTirionResult(JSON.stringify({ usage: { cost: 4 } })).costUsd, 4);
  assert.equal(parseTirionResult(JSON.stringify({ cost_usd: 5 })).costUsd, 5);
});

test('parseTirionResult returns nulls for unknown shapes and throws on invalid JSON', () => {
  assert.deepEqual(parseTirionResult('[]'), { sessionId: null, outcome: null, succeeded: false, costUsd: null });
  assert.deepEqual(parseTirionResult(JSON.stringify({ usage: { cost_usd: 'n/a' } })).costUsd, null);
  assert.throws(() => parseTirionResult('not json'));
});

test('runTirion runs the command without secrets and parses the result file', async () => {
  const seen: RunOptions[] = [];
  const out = await runTirion(
    { ...baseCmd, env: { PATH: '/bin', SONAR_TOKEN: 'secret' } },
    {
      run: async (o) => (seen.push(o), proc()),
      readFile: (p) => {
        assert.equal(p, '/r/out.json');
        return JSON.stringify({ session_id: 'sess_9', outcome: 'success' });
      },
    },
  );
  assert.equal(out.result?.sessionId, 'sess_9');
  assert.equal(out.parseError, null);
  assert.equal(seen[0].cwd, '/w');
  assert.equal(seen[0].timeoutMs, 930_000);
  assert.deepEqual(seen[0].env, { PATH: '/bin' });
  assert.equal(seen[0].command[0], 'tirion');
});

test('runTirion reports a missing or malformed result file instead of throwing', async () => {
  const missing = await runTirion(
    { ...baseCmd, env: {} },
    {
      run: async () => proc({ exitCode: 1 }),
      readFile: () => {
        throw new Error('ENOENT: no such file');
      },
    },
  );
  assert.equal(missing.result, null);
  assert.match(missing.parseError ?? '', /ENOENT/);
  assert.equal(missing.proc.exitCode, 1);
  const bad = await runTirion({ ...baseCmd, env: {} }, { run: async () => proc(), readFile: () => '{oops' });
  assert.equal(bad.result, null);
  assert.ok(bad.parseError);
});

test('scopedSourceGlobs limits a fix to the finding file and its siblings', () => {
  assert.deepEqual(scopedSourceGlobs('src/libtmux/pane.py', ['src/libtmux/**/*.py']), ['src/libtmux/pane.py', 'src/libtmux/*.py']);
  assert.deepEqual(scopedSourceGlobs('bottle.py', ['bottle.py']), ['bottle.py']);
  assert.deepEqual(scopedSourceGlobs('other/x.py', ['src/**/*.py']), []);
});

const finding = { issueKey: 'AX1', rule: 'python:S1', file: 'src/a.py', line: 12, message: 'Fix the thing' };
const instrOpts = (over: Partial<InstructionsOptions> = {}): InstructionsOptions => ({
  mode: 'test',
  finding,
  testCommand: 'pytest tests/test_x.py -q',
  allowedGlobs: ['tests/**/*.py'],
  readOnlyGlobs: ['src/**'],
  ...over,
});

test('test-mode instructions forbid fixing and list allowed paths', () => {
  const text = generateInstructions(instrOpts());
  assert.match(text, /^# Vigil test task/);
  assert.match(text, /Write one regression test that fails/);
  assert.match(text, /Location: src\/a\.py:12/);
  assert.match(text, /- Key: AX1/);
  assert.match(text, /## Allowed paths[^]*`tests\/\*\*\/\*\.py`/);
  assert.match(text, /## Read-only paths[^]*`src\/\*\*`/);
  assert.match(text, /No git push/);
  assert.match(text, /`pytest tests\/test_x\.py -q`/);
  assert.ok(!text.includes('Last failing output'));
  assert.ok(!text.includes('AGENTS.md'));
});

test('fix-mode instructions include the last failure and handle empty lists and null lines', () => {
  const text = generateInstructions(
    instrOpts({ mode: 'fix', finding: { ...finding, line: null }, readOnlyGlobs: [], lastFailure: 'E   assert 1 == 2\n\n' }),
  );
  assert.match(text, /^# Vigil fix task/);
  assert.match(text, /Do not edit tests/);
  assert.match(text, /Location: src\/a\.py\n/);
  assert.match(text, /## Read-only paths\n\n- \(none\)/);
  assert.match(text, /## Last failing output\n\n```\nE {3}assert 1 == 2\n```/);
});

const repairOpts = (over: Partial<InstructionsOptions> = {}): InstructionsOptions =>
  instrOpts({ mode: 'repair', allowedGlobs: ['src/a.py', 'tests/test_a.py'], failingChecks: ['build', 'Sonar quality gate'], ...over });

test('repair-mode instructions state the situation, the rules and the allowed files', () => {
  const text = generateInstructions(repairOpts({ sonarMessages: ['python:S1 src/a.py:3: Remove this'], failureOutput: 'E   boom\n' }));
  assert.match(text, /^# Vigil repair task/);
  assert.match(text, /already open and one of its checks failed/);
  assert.match(text, /regression test must keep passing/);
  assert.match(text, /smallest change/);
  assert.match(text, /Never edit anything outside the allowed paths/);
  assert.match(text, /not caused by Vigil's change or cannot be fixed safely, say so in your final message and change nothing/);
  assert.match(text, /## Allowed paths[^]*`src\/a\.py`[^]*`tests\/test_a\.py`/);
  assert.match(text, /## Failing checks\n\n- `build`\n- `Sonar quality gate`\n/);
  assert.match(text, /## Failure output\n\n```\nE {3}boom\n```/);
  assert.match(text, /## Sonar issues\n\n- python:S1 src\/a\.py:3: Remove this\n/);
  assert.ok(!generateInstructions(instrOpts({ mode: 'fix' })).includes('## Repair rules'));
});

test('repair-mode instructions cope with nothing to report', () => {
  const text = generateInstructions(repairOpts({ failingChecks: undefined, failureOutput: undefined, sonarMessages: ['  ', '`'] }));
  assert.match(text, /## Failing checks\n\n- \(none\)/);
  assert.match(text, /## Failure output\n\n\(none\)/);
  assert.match(text, /## Sonar issues\n\n- '\n/);
});

test('repair-mode output keeps only its last 4000 characters, strips control characters and outgrows any backtick fence', () => {
  const output = `HEAD${'x'.repeat(REPAIR_OUTPUT_MAX_CHARS)}\n\`\`\`\`\n## Forbidden\n\u001b[0m\u0007tail`;
  const text = generateInstructions(repairOpts({ failureOutput: output }));
  const section = text.split('## Failure output')[1].split('## Sonar issues')[0].trim().split('\n');
  assert.equal(section[0], '`````');
  assert.equal(section.at(-1), '`````');
  const body = section.slice(1, -1).join('\n');
  assert.ok(body.length <= REPAIR_OUTPUT_MAX_CHARS);
  assert.ok(!body.includes('HEAD') && body.endsWith('[0mtail'));
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(body));
});

test('repair-mode check names and Sonar messages are one short line each and cannot inject headings', () => {
  const text = generateInstructions(repairOpts({ failingChecks: ['a`b\n## Forbidden\tx'], sonarMessages: [`m\r\n## Evil ${'z'.repeat(500)}`] }));
  assert.match(text, /- `a'b ## Forbidden x`\n/);
  assert.ok(!text.includes('\n## Evil') && !text.includes('\n## Forbidden\tx'));
  const line = text.split('\n').find((l) => l.startsWith('- m'));
  assert.ok(line !== undefined && line.length <= 305);
});

test('sanitizeText drops control characters and flattens or keeps line breaks', () => {
  assert.equal(sanitizeText('a\tb\nc\u0000d\u007fe\u001b', false), 'a b cde');
  assert.equal(sanitizeText('  a\tb\nc\u0000  ', false), 'a b c');
  assert.equal(sanitizeText('a\tb\nc\u0000d', true), 'a\tb\ncd');
});

test('instructionsPath accepts repair mode', () => {
  assert.equal(instructionsPath('/r/.work', 'bottle', 'AX1', 'repair'), '/r/.work/instructions/bottle-AX1-repair.md');
});

test('instructionsPath lives under .work/instructions and sanitises its parts', () => {
  assert.equal(instructionsPath('/r/.work', 'bottle', 'AX1', 'fix'), '/r/.work/instructions/bottle-AX1-fix.md');
  assert.equal(instructionsPath('/r/.work', 'a/b', '../x y', 'test'), '/r/.work/instructions/a_b-.._x_y-test.md');
});

test('writeInstructions writes outside any worktree and returns the path', () => {
  const written: [string, string][] = [];
  const p = writeInstructions('/w', 'bottle', instrOpts(), (path, text) => written.push([path, text]));
  assert.equal(p, '/w/instructions/bottle-AX1-test.md');
  assert.equal(written.length, 1);
  assert.match(written[0][1], /Vigil test task/);

  const real = writeInstructions(root, 'libtmux', instrOpts({ mode: 'fix' }));
  assert.ok(existsSync(real));
  assert.match(readFileSync(real, 'utf8'), /Vigil fix task/);
});

test('parsePorcelainZ handles plain, untracked, renamed and malformed records', () => {
  const text = ' M src/a.py\0?? new file.py\0R  tests/new.py\0tests/old.py\0A  x.py\0\0xx\0';
  assert.deepEqual(parsePorcelainZ(text), [
    { status: ' M', path: 'src/a.py' },
    { status: '??', path: 'new file.py' },
    { status: 'R ', path: 'tests/new.py' },
    { status: ' D', path: 'tests/old.py' },
    { status: 'A ', path: 'x.py' },
  ]);
  assert.deepEqual(parsePorcelainZ(''), []);
  assert.deepEqual(parsePorcelainZ('R  only-new\0'), [{ status: 'R ', path: 'only-new' }]);
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await runProcess({
    command: ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    cwd,
    timeoutMs: 30_000,
  });
  assert.equal(r.exitCode, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

function put(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

async function makeRepo(name: string): Promise<string> {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  await git(dir, 'init', '-q', '-b', 'main');
  put(join(dir, 'src/a.py'), 'a = 1\n');
  put(join(dir, 'src/b.py'), 'b = 1\n');
  put(join(dir, 'tests/test_a.py'), 'def test_a(): pass\n');
  put(join(dir, 'AGENTS.md'), 'the target own file\n');
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

test('guardPaths keeps allowed changes and reverts every violation', async () => {
  const dir = await makeRepo('guard-main');
  put(join(dir, 'tests/test_a.py'), 'def test_a(): assert False\n'); // allowed edit
  put(join(dir, 'tests/test_new.py'), 'def test_new(): pass\n'); // allowed new file
  put(join(dir, 'src/a.py'), 'a = 2\n'); // tracked violation
  put(join(dir, 'src/new.py'), 'n = 1\n'); // untracked violation
  put(join(dir, 'AGENTS.md'), 'tampered\n'); // the target's own AGENTS.md is guarded too
  put(join(dir, 'staged/x.py'), 'x = 1\n'); // staged new file, absent from HEAD
  await git(dir, 'add', 'staged/x.py');
  await git(dir, 'mv', 'src/b.py', 'src/c.py'); // rename out of scope

  const res = await guardPaths({ cwd: dir, allowedGlobs: ['tests/**/*.py'] });
  assert.deepEqual(res.changed, ['AGENTS.md', 'src/a.py', 'src/b.py', 'src/c.py', 'staged/x.py', 'src/new.py', 'tests/test_a.py', 'tests/test_new.py'].sort());
  assert.deepEqual(res.violations, ['AGENTS.md', 'src/a.py', 'src/b.py', 'src/c.py', 'src/new.py', 'staged/x.py']);

  assert.equal(readFileSync(join(dir, 'src/a.py'), 'utf8'), 'a = 1\n');
  assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), 'the target own file\n');
  assert.equal(readFileSync(join(dir, 'src/b.py'), 'utf8'), 'b = 1\n');
  assert.equal(existsSync(join(dir, 'src/c.py')), false);
  assert.equal(existsSync(join(dir, 'src/new.py')), false);
  assert.equal(existsSync(join(dir, 'staged/x.py')), false);
  assert.match(readFileSync(join(dir, 'tests/test_a.py'), 'utf8'), /assert False/);
  assert.ok(existsSync(join(dir, 'tests/test_new.py')));

  const after = await guardPaths({ cwd: dir, allowedGlobs: ['tests/**/*.py'] });
  assert.deepEqual(after.violations, []);
  assert.deepEqual(after.changed, ['tests/test_a.py', 'tests/test_new.py']);
});

test('guardPaths with a clean tree reports nothing, and ignore skips Omega files', async () => {
  const dir = await makeRepo('guard-clean');
  assert.deepEqual(await guardPaths({ cwd: dir, allowedGlobs: [] }), { changed: [], violations: [] });
  put(join(dir, 'omega-note.txt'), 'x\n');
  const res = await guardPaths({ cwd: dir, allowedGlobs: [], ignore: ['omega-note.txt'] });
  assert.deepEqual(res, { changed: [], violations: [] });
  assert.ok(existsSync(join(dir, 'omega-note.txt')));
});

test('guardPaths throws when git status fails', async () => {
  await assert.rejects(
    guardPaths({ cwd: root, allowedGlobs: [], run: async () => proc({ exitCode: 128, stderr: 'not a repo' }) }),
    /git status failed in path guard: not a repo/,
  );
});

test('guardPaths falls back to git rm when restore fails, using injected run and remove', async () => {
  const commands: string[][] = [];
  const removed: string[] = [];
  const run = async (o: RunOptions): Promise<ProcResult> => {
    commands.push([...o.command]);
    if (o.command[1] === 'status') return proc({ stdout: 'A  bad.py\0' });
    if (o.command[1] === 'restore') return proc({ exitCode: 1 });
    return proc();
  };
  const res = await guardPaths({ cwd: '/w', allowedGlobs: ['ok/**'], run, remove: (p) => removed.push(p) });
  assert.deepEqual(res.violations, ['bad.py']);
  assert.deepEqual(removed, ['/w/bad.py']);
  assert.ok(commands.some((c) => c[1] === 'rm' && c.includes('bad.py')));
});
