import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { buildChildEnv, killProcessGroup, runProcess } from '../src/procs.ts';
import type { KillGroupFn, SpawnFn } from '../src/procs.ts';

const node = process.execPath;

interface FakeChild extends EventEmitter {
  pid: number | undefined;
  stdout: EventEmitter;
  stderr: EventEmitter;
}

function fakeChild(pid: number | null = 4242): FakeChild {
  const c = new EventEmitter() as FakeChild;
  c.pid = pid ?? undefined;
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  return c;
}

function spawnReturning(child: FakeChild): SpawnFn {
  return () => child as unknown as ReturnType<SpawnFn>;
}

test('captures stdout, stderr and exit code from a real process', async () => {
  const r = await runProcess({
    command: [node, '-e', 'console.log("out"); console.error("err"); process.exit(3)'],
    timeoutMs: 20_000,
  });
  assert.equal(r.exitCode, 3);
  assert.equal(r.signal, null);
  assert.equal(r.timedOut, false);
  assert.equal(r.stdout.trim(), 'out');
  assert.equal(r.stderr.trim(), 'err');
  assert.equal(r.truncated, false);
});

test('passes cwd and env to the child', async () => {
  const r = await runProcess({
    command: [node, '-e', 'console.log(process.env.VIGIL_X + ":" + process.cwd())'],
    cwd: process.cwd(),
    env: { VIGIL_X: 'yes', PATH: process.env.PATH },
  });
  assert.equal(r.stdout.trim(), `yes:${process.cwd()}`);
});

test('timeout kills the whole process group, grandchildren included', async () => {
  const script = [
    'const { spawn } = require("node:child_process");',
    'const g = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "inherit" });',
    'console.log("grandchild " + g.pid);',
    'setInterval(()=>{},1000);',
  ].join('');
  const started = Date.now();
  const r = await runProcess({ command: [node, '-e', script], timeoutMs: 600, killGraceMs: 300 });
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - started < 15_000);
  const pid = Number(/grandchild (\d+)/.exec(r.stdout)?.[1]);
  assert.ok(pid > 0, 'grandchild pid was printed');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'grandchild must be dead');
});

test('a missing executable resolves with the error message instead of throwing', async () => {
  const r = await runProcess({ command: ['definitely-not-a-real-binary-vigil'] });
  assert.equal(r.exitCode, null);
  assert.match(r.stderr, /spawn failed/);
});

test('an empty command resolves with an error', async () => {
  const r = await runProcess({ command: [] });
  assert.equal(r.exitCode, null);
  assert.match(r.stderr, /empty command/);
});

test('a throwing spawn function is reported', async () => {
  const r = await runProcess({
    command: ['x'],
    spawn: () => {
      throw new Error('EMFILE');
    },
  });
  assert.equal(r.exitCode, null);
  assert.match(r.stderr, /EMFILE/);
});

test('output is capped to the tail and flagged', async () => {
  const child = fakeChild();
  const killed: string[] = [];
  const p = runProcess({
    command: ['x'],
    spawn: spawnReturning(child),
    killGroup: (_pid, sig) => (killed.push(sig), true),
    maxOutputChars: 10,
  });
  child.stdout.emit('data', Buffer.from('0123456789'));
  child.stdout.emit('data', 'abcdef');
  child.stderr.emit('data', 'short');
  child.emit('close', 0, null);
  const r = await p;
  assert.equal(r.stdout, '6789abcdef');
  assert.equal(r.stderr, 'short');
  assert.equal(r.truncated, true);
  assert.deepEqual(killed, ['SIGKILL'], 'leftover group members are swept after close');
});

test('timeout sends SIGTERM then SIGKILL, and resolves even if close never arrives', async () => {
  const child = fakeChild();
  const signals: string[] = [];
  const spawned: number[] = [];
  const kill: KillGroupFn = (pid, sig) => (signals.push(`${pid}:${sig}`), true);
  const r = await runProcess({
    command: ['x'],
    spawn: spawnReturning(child),
    killGroup: kill,
    timeoutMs: 20,
    killGraceMs: 20,
    onSpawn: (pid) => spawned.push(pid),
  });
  assert.equal(r.timedOut, true);
  assert.equal(r.signal, 'SIGKILL');
  assert.deepEqual(signals, ['4242:SIGTERM', '4242:SIGKILL']);
  assert.deepEqual(spawned, [4242]);
});

test('a child without a pid is tolerated', async () => {
  const child = fakeChild(null);
  const p = runProcess({ command: ['x'], spawn: spawnReturning(child), killGroup: () => assert.fail('no pid') });
  child.emit('close', 0, null);
  assert.equal((await p).exitCode, 0);
});

test('the error event settles once', async () => {
  const child = fakeChild();
  const p = runProcess({ command: ['x'], spawn: spawnReturning(child), killGroup: () => true });
  child.emit('error', new Error('ENOENT'));
  child.emit('close', 1, null);
  const r = await p;
  assert.equal(r.exitCode, null);
  assert.match(r.stderr, /ENOENT/);
});

test('killProcessGroup returns false for a group that does not exist', () => {
  assert.equal(killProcessGroup(2 ** 22 + 12345, 'SIGTERM'), false);
});

test('buildChildEnv pins TMPDIR and lets extras win', () => {
  const env = buildChildEnv({ A: '1', TMPDIR: '/tmp' }, '/repo/.work/tmp', { A: '2' });
  assert.deepEqual(env, { A: '2', TMPDIR: '/repo/.work/tmp' });
});
