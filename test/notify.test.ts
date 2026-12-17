import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildNotification, sendNotification } from '../src/notify.ts';
import type { FetchFn, FetchInit } from '../src/notify.ts';
import type { RunCounters } from '../src/ledger.ts';
import type { RunSummary } from '../src/workflow.ts';

const URL_SECRET = 'https://hooks.example.com/services/T000/B000/s3cr3tToken';
const run: RunCounters = { id: 'r1', budgetUsd: 20, spentUsd: 1.5, prsOpened: 1, maxPrs: 3 };

const summary = (outcome: RunSummary['outcome']): RunSummary => ({ runId: 'r1', outcome, spentUsd: 0, prsOpened: 0 });

interface Call {
  url: string;
  init: FetchInit;
}

function recorder(result: { ok: boolean; status: number } = { ok: true, status: 200 }): { fetchFn: FetchFn; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({ url, init });
    return result;
  };
  return { fetchFn, calls };
}

// ---------------------------------------------------------------------------------------------
// buildNotification
// ---------------------------------------------------------------------------------------------

test('buildNotification counts outcomes, PRs, spend and the report path', () => {
  const summaries = [summary('pr_opened'), summary('verified'), summary('withheld'), summary('withheld'), summary('failed'), summary('skipped')];
  const { text } = buildNotification(summaries, run, { reportPath: 'runs/r1/report.md' });
  assert.match(text, /^Vigil run finished: 2 verified, 2 withheld, 1 failed\.$/m);
  assert.match(text, /PRs opened: 1\. Spend: \$1\.50 of \$20\.00\./);
  assert.match(text, /Report: runs\/r1\/report\.md$/);
  assert.doesNotMatch(text, /halted/);
});

test('buildNotification marks a night run and counts halted runs', () => {
  const { text } = buildNotification([summary('halted')], run, { night: true });
  assert.match(text, /^Vigil night run finished: 0 verified, 0 withheld, 0 failed, 1 halted\./);
  assert.doesNotMatch(text, /Report:/);
});

test('buildNotification flattens control characters in the report path and ignores a blank one', () => {
  const { text } = buildNotification([], run, { reportPath: 'runs/a\nInjected: line\u0007\u007f.md' });
  assert.equal(text.split('\n').length, 3);
  assert.match(text, /Report: runs\/a Injected: line {2}\.md$/);
  assert.doesNotMatch(buildNotification([], run, { reportPath: ' \n ' }).text, /Report:/);
});

test('buildNotification survives non-finite spend', () => {
  const { text } = buildNotification([], { ...run, spentUsd: Number.NaN }, {});
  assert.match(text, /Spend: \$0\.00 of \$20\.00/);
});

// ---------------------------------------------------------------------------------------------
// sendNotification
// ---------------------------------------------------------------------------------------------

test('sendNotification is skipped without a url and never calls fetch', async () => {
  const { fetchFn, calls } = recorder();
  for (const url of [undefined, '', '   ']) {
    assert.deepEqual(await sendNotification(url, { text: 'hi' }, fetchFn), { ok: true, skipped: true });
  }
  assert.equal(calls.length, 0);
});

test('sendNotification refuses anything that is not https', async () => {
  const { fetchFn, calls } = recorder();
  for (const url of ['http://hooks.example.com/x', 'ftp://hooks.example.com/x', 'file:///etc/passwd', 'javascript:alert(1)']) {
    const res = await sendNotification(url, { text: 'hi' }, fetchFn);
    assert.equal(res.ok, false);
    assert.equal(res.error, 'webhook url must use https');
  }
  const bad = await sendNotification('not a url secret-ish', { text: 'hi' }, fetchFn);
  assert.deepEqual(bad, { ok: false, error: 'webhook url is not a valid url' });
  assert.equal(calls.length, 0);
});

test('sendNotification posts JSON with both text and content', async () => {
  const { fetchFn, calls } = recorder();
  const res = await sendNotification(`  ${URL_SECRET}  `, { text: 'hello\nworld' }, fetchFn);
  assert.deepEqual(res, { ok: true });
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, URL_SECRET);
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['content-type'], 'application/json');
  assert.equal(init.redirect, 'error');
  assert.equal(init.signal.aborted, false);
  assert.deepEqual(JSON.parse(init.body), { text: 'hello\nworld', content: 'hello\nworld' });
});

test('sendNotification redacts the url, extra secrets and credential shapes from the text', async () => {
  const { fetchFn, calls } = recorder();
  const text = `url ${URL_SECRET} key hunter2-key Bearer abc.def-123 token ghp_abcdef123456`;
  await sendNotification(URL_SECRET, { text }, fetchFn, { secrets: ['hunter2-key'] });
  const body = JSON.parse(calls[0].init.body) as { text: string; content: string };
  assert.equal(body.text, body.content);
  for (const leaked of ['s3cr3tToken', 'hooks.example.com', 'hunter2-key', 'abc.def-123', 'ghp_abcdef123456']) {
    assert.ok(!calls[0].init.body.includes(leaked), `leaked ${leaked}`);
  }
  assert.match(body.text, /\[REDACTED\]/);
});

test('sendNotification truncates very long text', async () => {
  const { fetchFn, calls } = recorder();
  await sendNotification(URL_SECRET, { text: 'x'.repeat(5000) }, fetchFn);
  assert.equal((JSON.parse(calls[0].init.body) as { text: string }).text.length, 1800);
});

test('sendNotification reports an HTTP error status without the url', async () => {
  const res = await sendNotification(URL_SECRET, { text: 'hi' }, recorder({ ok: false, status: 404 }).fetchFn);
  assert.deepEqual(res, { ok: false, error: 'webhook responded with HTTP 404' });
  const odd = await sendNotification(URL_SECRET, { text: 'hi' }, recorder({ ok: false, status: Number.NaN }).fetchFn);
  assert.deepEqual(odd, { ok: false, error: 'webhook responded with HTTP error' });
});

test('sendNotification turns network failures into a result that never leaks the url', async () => {
  const cause = Object.assign(new Error(`connect ECONNREFUSED ${URL_SECRET}`), { code: 'ECONNREFUSED' });
  const failures: unknown[] = [
    new TypeError(`fetch failed for ${URL_SECRET}`, { cause }),
    new Error(`getaddrinfo ENOTFOUND ${URL_SECRET}`),
    Object.assign(new Error(URL_SECRET), { name: `Weird ${URL_SECRET}` }),
    URL_SECRET,
    null,
    undefined,
  ];
  const expected = ['network error: ECONNREFUSED', 'network error: Error', 'network error: unknown', 'network error: unknown', 'network error: unknown', 'network error: unknown'];
  for (const [i, failure] of failures.entries()) {
    const fetchFn: FetchFn = () => Promise.reject(failure);
    const res = await sendNotification(URL_SECRET, { text: 'hi' }, fetchFn);
    assert.equal(res.ok, false);
    assert.equal(res.error, expected[i]);
    assert.ok(!JSON.stringify(res).includes('s3cr3tToken'));
    assert.ok(!JSON.stringify(res).includes('hooks.example.com'));
  }
});

test('sendNotification catches a fetch that throws synchronously or returns nothing', async () => {
  const sync: FetchFn = () => {
    throw new Error(`boom ${URL_SECRET}`);
  };
  assert.deepEqual(await sendNotification(URL_SECRET, { text: 'hi' }, sync), { ok: false, error: 'network error: Error' });
  const nothing = (() => Promise.resolve(undefined)) as unknown as FetchFn;
  const res = await sendNotification(URL_SECRET, { text: 'hi' }, nothing);
  assert.deepEqual(res, { ok: false, error: 'network error: TypeError' });
});

test('sendNotification times out, aborts the request and never leaks the url', async () => {
  let signal: AbortSignal | undefined;
  const hang: FetchFn = (_url, init) => {
    signal = init.signal;
    return new Promise(() => {}); // ignores the signal: the race must still end
  };
  const res = await sendNotification(URL_SECRET, { text: 'hi' }, hang, { timeoutMs: 15 });
  assert.deepEqual(res, { ok: false, error: 'timed out after 15 ms' });
  assert.equal(signal?.aborted, true);
});

test('sendNotification times out even when a late rejection follows', async () => {
  const late: FetchFn = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error(`aborted ${URL_SECRET}`)));
    });
  const res = await sendNotification(URL_SECRET, { text: 'hi' }, late, { timeoutMs: 10 });
  assert.deepEqual(res, { ok: false, error: 'timed out after 10 ms' });
});

test('sendNotification never throws, even for a payload that cannot be read', async () => {
  const bad = { text: { toString: () => { throw new Error(`nope ${URL_SECRET}`); } } } as unknown as { text: string };
  const res = await sendNotification(URL_SECRET, bad, recorder().fetchFn);
  assert.deepEqual(res, { ok: false, error: 'network error: Error' });
});
