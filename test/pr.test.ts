import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { PrRefusedError, createPrOpener, forkRepoFromUrl, prBody, prTitle } from '../src/pr.ts';
import type { Run } from '../src/procs.ts';
import { fixStep, scoutStep, testStep, verifyStep, worktreeStep } from '../src/steps.ts';
import type { Receipt } from '../src/verifier.ts';
import { createFixture, fakeGh, makeHarness, sh } from './fixtures/pipeline.ts';
import type { Fixture, Harness } from './fixtures/pipeline.ts';

const fixtures: Fixture[] = [];
after(() => {
  for (const f of fixtures) rmSync(f.root, { recursive: true, force: true });
});

/** A verified entry in a real local clone; `origin` plays the fork. */
async function verified(raw: Record<string, unknown> = {}) {
  const fx = createFixture('test-pr-', raw);
  fixtures.push(fx);
  const h: Harness = makeHarness(fx);
  const d = h.deps;
  const key = ((await scoutStep(d)) as { key: string }).key;
  await worktreeStep(h.ledger.require(key), d);
  await testStep(h.ledger.require(key), d);
  await fixStep(h.ledger.require(key), d);
  await verifyStep(h.ledger.require(key), d);
  const entry = h.ledger.require(key);
  assert.equal(entry.state, 'verified');
  const receipt = JSON.parse((await import('node:fs')).readFileSync(join(fx.cwd, entry.receiptPath as string), 'utf8')) as Receipt;
  return { fx, h, entry, receipt };
}

test('forkRepoFromUrl handles https, ssh and non-GitHub URLs', () => {
  assert.equal(forkRepoFromUrl('https://github.com/keerthi-k6/libtmux.git'), 'keerthi-k6/libtmux');
  assert.equal(forkRepoFromUrl('git@github.com:keerthi-k6/bottle.git'), 'keerthi-k6/bottle');
  assert.equal(forkRepoFromUrl('https://github.com/a/b/'), 'a/b');
  assert.equal(forkRepoFromUrl('/local/path/repo'), null);
  assert.equal(forkRepoFromUrl('https://github.com.evil/a/b'), null);
  assert.equal(forkRepoFromUrl('https://github.com/a/b/c'), null);
  assert.equal(forkRepoFromUrl('https://github.com/a'), null);
});

test('title carries the contribution prefix and the body carries the trailers and the evidence', async () => {
  const { fx, entry, receipt } = await verified({ contribution: { titlePrefix: '[AI] ', commitTrailers: ['ai-generated-with: Tirion'] } });
  assert.equal(prTitle(fx.target, entry), '[AI] Fix python:S930 in src/lib/calc.py');
  const body = prBody(fx.target, entry, receipt);
  assert.match(body, /✅ testFailsOnBase/);
  assert.match(body, /ai-generated-with: Tirion\n$/);
  assert.match(body, new RegExp(`patch \`${entry.patchSha}\``));
  assert.equal(prBody({ ...fx.target, contribution: { titlePrefix: '', commitTrailers: [] } }, { ...entry, line: null }, receipt).includes('ai-generated'), false);
});

test('opens one PR: lookup first, push, create; a second call finds it and neither pushes nor creates', async () => {
  const { fx, entry, receipt } = await verified({ contribution: { titlePrefix: '[AI] ', commitTrailers: ['t: v'] } });
  const gh = fakeGh(fx);
  const open = createPrOpener({ target: fx.target, cwd: fx.cwd, run: gh.run, fork: 'o/demo', env: { PATH: process.env.PATH } });
  const pr = await open(entry, receipt);
  assert.deepEqual(pr, { number: 9, url: 'https://github.com/o/demo/pull/9' });
  assert.deepEqual(gh.calls.map((c) => c[2]), ['list', 'create']);
  const create = gh.calls[1];
  assert.equal(create[create.indexOf('--title') + 1], '[AI] Fix python:S930 in src/lib/calc.py');
  assert.equal(create[create.indexOf('--base') + 1], 'master');
  assert.equal(sh(fx.origin, ['rev-parse', entry.branch]).trim(), entry.patchSha);

  // Lookup-before-create: a crash between create and checkpoint is healed here.
  assert.deepEqual(await open(entry, receipt), pr);
  assert.deepEqual(gh.calls.map((c) => c[2]), ['list', 'create', 'list']);
});

test('a branch already pushed (crash after push) is not pushed again and the PR is created once', async () => {
  const { fx, entry, receipt } = await verified();
  const repo = join(fx.cwd, '.work', 'demo', '_repo');
  sh(repo, ['push', '-q', 'origin', `${entry.branch}:refs/heads/${entry.branch}`]);
  const gh = fakeGh(fx);
  let pushes = 0;
  const run: Run = async (o) => {
    if (o.command[1] === 'push') pushes += 1;
    return gh.run(o);
  };
  await createPrOpener({ target: fx.target, cwd: fx.cwd, run, fork: 'o/demo' })(entry, receipt);
  assert.equal(pushes, 0);
  assert.equal(gh.prs.length, 1);
});

test('a remote branch that is behind is advanced; a diverged one is refused', async () => {
  const { fx, entry, receipt } = await verified();
  const repo = join(fx.cwd, '.work', 'demo', '_repo');
  const gh = fakeGh(fx);
  // Behind: the remote has only the base commit.
  sh(repo, ['push', '-q', 'origin', `${entry.baseSha}:refs/heads/${entry.branch}`]);
  await createPrOpener({ target: fx.target, cwd: fx.cwd, run: gh.run, fork: 'o/demo' })(entry, receipt);
  assert.equal(sh(fx.origin, ['rev-parse', entry.branch]).trim(), entry.patchSha);

  // Diverged: the remote moves to an unrelated commit.
  sh(fx.origin, ['update-ref', `refs/heads/${entry.branch}`, sh(fx.origin, ['commit-tree', '-m', 'other', `${entry.baseSha}^{tree}`]).trim()]);
  gh.prs.length = 0;
  await assert.rejects(
    () => createPrOpener({ target: fx.target, cwd: fx.cwd, run: gh.run, fork: 'o/demo' })(entry, receipt),
    /diverged/,
  );
});

test('refuses without a passing receipt, with a moved head, or without a GitHub fork', async () => {
  const { fx, entry, receipt } = await verified();
  const gh = fakeGh(fx);
  const open = createPrOpener({ target: fx.target, cwd: fx.cwd, run: gh.run, fork: 'o/demo' });
  await assert.rejects(() => open(entry, { ...receipt, verdict: 'fail' }), PrRefusedError);
  await assert.rejects(() => open(entry, { ...receipt, patchSha: 'abc' }), /branch head/);
  await assert.rejects(() => open({ ...entry, patchSha: 'abc' }, receipt), /branch head/);
  await assert.rejects(() => createPrOpener({ target: fx.target, cwd: fx.cwd, run: gh.run })(entry, receipt), /no GitHub fork/);
  assert.equal(gh.calls.length, 0, 'nothing reached gh');
});

test('an unreadable create URL falls back to the lookup; with no PR at all it is an error', async () => {
  const { fx, entry, receipt } = await verified();
  const gh = fakeGh(fx, 'created, see browser\n');
  const open = createPrOpener({ target: fx.target, cwd: fx.cwd, run: gh.run, fork: 'o/demo' });
  await assert.rejects(() => open(entry, receipt), /no pull request URL/);

  const gh2 = fakeGh(fx, 'https://github.com/o/demo/pull/9\n');
  const o2 = createPrOpener({ target: fx.target, cwd: fx.cwd, run: gh2.run, fork: 'o/demo' });
  assert.equal((await o2(entry, receipt)).number, 9);

  const bad = fakeGh(fx, 'https://github.com/o/demo/pull/\n');
  bad.prs.push({ number: 4, url: 'https://github.com/o/demo/pull/4' });
  // Found by the first lookup already, so create is never reached.
  assert.equal((await createPrOpener({ target: fx.target, cwd: fx.cwd, run: bad.run, fork: 'o/demo' })(entry, receipt)).number, 4);
});

test('a failing gh or git command surfaces as an error with its stderr tail', async () => {
  const { fx, entry, receipt } = await verified();
  const run: Run = async (o) =>
    o.command[0] === 'gh'
      ? { exitCode: 1, signal: null, timedOut: false, stdout: '', stderr: 'rate limited\nsecond line', truncated: false }
      : fx.run(o);
  await assert.rejects(() => createPrOpener({ target: fx.target, cwd: fx.cwd, run, fork: 'o/demo' })(entry, receipt), /gh pr list failed \(exit 1\): rate limited \| second line/);
  const gone: Run = async (o) => (o.command[0] === 'gh' ? { exitCode: null, signal: null, timedOut: true, stdout: '', stderr: '', truncated: false } : fx.run(o));
  await assert.rejects(() => createPrOpener({ target: fx.target, cwd: fx.cwd, run: gone, fork: 'o/demo' })(entry, receipt), /exit null/);
});
