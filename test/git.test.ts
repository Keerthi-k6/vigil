import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import {
  GitError,
  anyGitProcessAlive,
  branchExists,
  cleanupLocks,
  commitAs,
  diffNameStatus,
  diffNames,
  parseNameStatus,
  parseWorktreeList,
  resetAndClean,
  resolveGitDir,
  revParse,
  withTrailers,
  worktreeAdd,
  worktreeList,
  worktreePrune,
  worktreeRemove,
} from '../src/git.ts';
import { runProcess } from '../src/procs.ts';
import type { ProcResult } from '../src/procs.ts';

const author = { name: 'Vigil Test', email: 'vigil@example.invalid' };
mkdirSync(resolve('.work'), { recursive: true });
const root = mkdtempSync(resolve('.work', 'test-git-'));
const repo = join(root, 'repo');

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await runProcess({
    command: ['git', '-c', 'commit.gpgsign=false', '-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`, ...args],
    cwd,
    timeoutMs: 30_000,
  });
  assert.equal(r.exitCode, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function write(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

let baseSha = '';

before(async () => {
  mkdirSync(repo, { recursive: true });
  await git(repo, 'init', '-q', '-b', 'main');
  write(join(repo, 'a.txt'), 'one\n');
  write(join(repo, 'old.txt'), 'rename me\nwith several lines\nso similarity is high\n');
  write(join(repo, 'gone.txt'), 'delete me\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', 'base');
  baseSha = await git(repo, 'rev-parse', 'HEAD');
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

function fakeRun(result: Partial<ProcResult>): (o: unknown) => Promise<ProcResult> {
  return async () => ({ exitCode: 0, signal: null, timedOut: false, stdout: '', stderr: '', truncated: false, ...result });
}

test('revParse and branchExists', async () => {
  assert.equal(await revParse(repo, 'main'), baseSha);
  assert.equal(await branchExists(repo, 'main'), true);
  assert.equal(await branchExists(repo, 'nope'), false);
});

test('a failing git command raises GitError with context', async () => {
  await assert.rejects(revParse(repo, 'does-not-exist'), (e: unknown) => {
    assert.ok(e instanceof GitError);
    assert.equal(e.result.exitCode, 128);
    assert.ok(e.args.includes('rev-parse'));
    assert.match(e.message, /failed \(exit 128\)/);
    return true;
  });
});

test('worktree add, list, reset and clean, remove, prune', async () => {
  const wt = join(root, 'wt-one');
  await worktreeAdd(repo, wt, 'vigil/t/one', baseSha);
  assert.ok(existsSync(join(wt, 'a.txt')));
  const listed = await worktreeList(repo);
  const mine = listed.find((w) => w.path.endsWith('wt-one'));
  assert.ok(mine);
  assert.equal(mine.branch, 'vigil/t/one');
  assert.equal(mine.head, baseSha);

  write(join(wt, 'a.txt'), 'dirty\n');
  write(join(wt, 'untracked/new.txt'), 'x\n');
  await resetAndClean(wt, baseSha);
  assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(existsSync(join(wt, 'untracked')), false);

  await worktreeRemove(repo, wt);
  assert.equal(existsSync(wt), false);

  // A worktree directory deleted behind git's back is only forgotten by prune.
  const wt2 = join(root, 'wt-two');
  await worktreeAdd(repo, wt2, 'vigil/t/two', baseSha);
  rmSync(wt2, { recursive: true, force: true });
  assert.ok((await worktreeList(repo)).some((w) => w.path.endsWith('wt-two')));
  await worktreePrune(repo);
  assert.ok(!(await worktreeList(repo)).some((w) => w.path.endsWith('wt-two')));
});

test('worktreeAdd resets an existing branch to the base sha', async () => {
  const wt = join(root, 'wt-reset');
  await worktreeAdd(repo, wt, 'vigil/t/reset', baseSha);
  write(join(wt, 'extra.txt'), 'x\n');
  await commitAs(wt, 'extra', author);
  await worktreeRemove(repo, wt);
  await worktreeAdd(repo, wt, 'vigil/t/reset', baseSha);
  assert.equal(await revParse(wt, 'HEAD'), baseSha);
  await worktreeRemove(repo, wt);
});

test('commitAs authors the commit, skips excluded paths and appends trailers', async () => {
  const wt = join(root, 'wt-commit');
  await worktreeAdd(repo, wt, 'vigil/t/commit', baseSha);
  write(join(wt, 'a.txt'), 'changed\n');
  write(join(wt, 'AGENTS.md'), 'local only\n');
  const sha = await commitAs(wt, 'fix: thing', author, undefined, ['AGENTS.md'], ['ai-generated-with: Tirion']);
  assert.equal(await git(wt, 'log', '-1', '--format=%an <%ae>'), `${author.name} <${author.email}>`);
  assert.equal(await git(wt, 'log', '-1', '--format=%cn'), author.name);
  assert.equal(await git(wt, 'show', '--name-only', '--format=', sha), 'a.txt');
  assert.match(await git(wt, 'log', '-1', '--format=%B'), /fix: thing\n\nai-generated-with: Tirion/);
  assert.equal(await revParse(wt, 'HEAD'), sha);
  await worktreeRemove(repo, wt);
});

test('withTrailers', () => {
  assert.equal(withTrailers('msg\n', []), 'msg\n');
  assert.equal(withTrailers('msg\n', ['a: b', 'c: d']), 'msg\n\na: b\nc: d');
});

test('diffNameStatus and diffNames report adds, modifies, deletes and renames', async () => {
  const wt = join(root, 'wt-diff');
  await worktreeAdd(repo, wt, 'vigil/t/diff', baseSha);
  write(join(wt, 'a.txt'), 'two\n');
  write(join(wt, 'new.txt'), 'n\n');
  rmSync(join(wt, 'gone.txt'));
  await git(wt, 'mv', 'old.txt', 'renamed.txt');
  const sha = await commitAs(wt, 'many', author);

  const entries = await diffNameStatus(wt, baseSha, sha);
  const byPath = Object.fromEntries(entries.map((e) => [e.path, e]));
  assert.equal(byPath['a.txt'].status, 'M');
  assert.equal(byPath['new.txt'].status, 'A');
  assert.equal(byPath['gone.txt'].status, 'D');
  assert.equal(byPath['renamed.txt'].status, 'R');
  assert.equal(byPath['renamed.txt'].oldPath, 'old.txt');

  assert.deepEqual(await diffNames(wt, baseSha, sha), ['a.txt', 'gone.txt', 'new.txt', 'old.txt', 'renamed.txt']);
  await worktreeRemove(repo, wt);
});

test('parseNameStatus and parseWorktreeList on canned text', () => {
  assert.deepEqual(parseNameStatus('M\ta\nR100\told\tnew\nC75\tsrc\tcopy\nD\tgone\n\n'), [
    { status: 'M', path: 'a' },
    { status: 'R', path: 'new', oldPath: 'old' },
    { status: 'C', path: 'copy', oldPath: 'src' },
    { status: 'D', path: 'gone' },
  ]);
  assert.deepEqual(parseNameStatus('X\n'), [], 'a status with no path is ignored');
  const text = 'worktree /r\nHEAD abc\nbranch refs/heads/main\n\nworktree /w\nHEAD def\ndetached\n\n';
  assert.deepEqual(parseWorktreeList(text), [
    { path: '/r', head: 'abc', branch: 'main' },
    { path: '/w', head: 'def', branch: null },
  ]);
  assert.deepEqual(parseWorktreeList(''), []);
});

test('resolveGitDir handles plain repos, linked worktrees and junk', async () => {
  assert.equal(resolveGitDir(repo), join(repo, '.git'));
  const wt = join(root, 'wt-gitdir');
  await worktreeAdd(repo, wt, 'vigil/t/gitdir', baseSha);
  const dir = resolveGitDir(wt);
  assert.ok(dir.includes(join('.git', 'worktrees')));
  await worktreeRemove(repo, wt);

  const bogus = join(root, 'bogus');
  write(join(bogus, '.git'), 'not a gitdir pointer\n');
  assert.throws(() => resolveGitDir(bogus), /unrecognised \.git file/);

  const relative = join(root, 'relative');
  write(join(relative, '.git'), 'gitdir: ../elsewhere\n');
  assert.equal(resolveGitDir(relative), join(root, 'elsewhere'));

  const pointer = (name: string, body: string): string => {
    const dir = join(root, name);
    write(join(dir, '.git'), body);
    return dir;
  };
  // whitespace handling of the `gitdir:` pointer
  assert.equal(resolveGitDir(pointer('gd-nospace', 'gitdir:../a')), join(root, 'a'));
  assert.equal(resolveGitDir(pointer('gd-tabs', 'gitdir:\t \t../b  \n')), join(root, 'b'));
  assert.equal(resolveGitDir(pointer('gd-nextline', 'gitdir:\n  ../c\n')), join(root, 'c'));
  assert.equal(resolveGitDir(pointer('gd-second-line', 'x\ngitdir: ../d\ny\n')), join(root, 'd'));
  assert.equal(resolveGitDir(pointer('gd-spaces-in-path', 'gitdir: ../e f/g\n')), join(root, 'e f', 'g'));
  assert.equal(resolveGitDir(pointer('gd-abs', `gitdir: ${join(root, 'abs')}\n`)), join(root, 'abs'));
  const blank = pointer('gd-blank', 'gitdir:   ');
  assert.equal(resolveGitDir(blank), blank);
  assert.throws(() => resolveGitDir(pointer('gd-empty', 'gitdir:')), /unrecognised \.git file/);
  assert.throws(() => resolveGitDir(pointer('gd-prefix', ' gitdir: ../f')), /unrecognised \.git file/);
  // a long whitespace run must not cause super-linear backtracking
  const started = Date.now();
  const longBlank = pointer('gd-long', `gitdir:${' '.repeat(200_000)}`);
  assert.equal(resolveGitDir(longBlank), longBlank);
  assert.equal(resolveGitDir(pointer('gd-long2', `gitdir:${' '.repeat(200_000)}../g`)), join(root, 'g'));
  assert.ok(Date.now() - started < 5000);
});

test('anyGitProcessAlive follows pgrep exit status', async () => {
  assert.equal(await anyGitProcessAlive(fakeRun({ exitCode: 0 })), true);
  assert.equal(await anyGitProcessAlive(fakeRun({ exitCode: 1 })), false);
});

test('cleanupLocks removes stale locks only when no git process is alive', async () => {
  const wt = join(root, 'wt-locks');
  await worktreeAdd(repo, wt, 'vigil/t/locks', baseSha);
  const wtGitDir = resolveGitDir(wt);
  const locks = [join(wtGitDir, 'index.lock'), join(wtGitDir, 'HEAD.lock'), join(repo, '.git', 'shallow.lock')];
  for (const l of locks) write(l, '');
  const keep = join(repo, '.git', 'objects', 'keep.lock');
  write(keep, '');

  const skipped = await cleanupLocks([wt], async () => true);
  assert.equal(skipped.skippedBecauseGitIsRunning, true);
  assert.deepEqual(skipped.removed, []);
  assert.ok(locks.every((l) => existsSync(l)));

  const cleaned = await cleanupLocks([wt, repo], async () => false);
  assert.equal(cleaned.skippedBecauseGitIsRunning, false);
  assert.deepEqual([...cleaned.removed].sort(), [...locks].sort());
  assert.ok(locks.every((l) => !existsSync(l)));
  assert.ok(existsSync(keep), 'the objects directory is never scanned');

  await worktreeRemove(repo, wt);
});

test('cleanupLocks default owner check does not throw', async () => {
  const r = await cleanupLocks([repo]);
  assert.equal(typeof r.skippedBecauseGitIsRunning, 'boolean');
});
