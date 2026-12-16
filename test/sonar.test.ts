import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SONAR_HOST,
  SonarAuthError,
  SonarTimeoutError,
  SonarUnavailableError,
  buildScannerArgs,
  componentToFile,
  createSonarClient,
  normalizeIssue,
  parseReportTask,
} from '../src/sonar.ts';
import type { FetchFn, FetchResponse } from '../src/sonar.ts';

const TOKEN = 'tok-very-secret';

function reply(status: number, body: unknown): FetchResponse {
  return { ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
}

interface Call {
  url: URL;
  headers: Record<string, string>;
}

function makeClient(handler: (call: Call, n: number) => FetchResponse | Promise<FetchResponse>, extra: { now?: () => number } = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const fetch: FetchFn = async (url, init) => {
    const call = { url: new URL(url), headers: init?.headers ?? {} };
    calls.push(call);
    return handler(call, calls.length);
  };
  const client = createSonarClient({
    token: TOKEN,
    organization: 'my-org',
    fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: extra.now,
    backoffMs: 10,
  });
  return { client, calls, sleeps };
}

const rawIssue = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  rule: 'python:S1',
  severity: 'MAJOR',
  type: 'BUG',
  status: 'OPEN',
  component: 'proj:src/a.py',
  line: 7,
  message: 'boom',
  ...extra,
});

test('normalizeIssue strips the project prefix and tolerates missing fields', () => {
  assert.deepEqual(normalizeIssue(rawIssue('K1'), 'proj'), {
    key: 'K1',
    rule: 'python:S1',
    severity: 'MAJOR',
    type: 'BUG',
    status: 'OPEN',
    file: 'src/a.py',
    line: 7,
    message: 'boom',
  });
  const empty = normalizeIssue({}, 'proj');
  assert.equal(empty.key, '');
  assert.equal(empty.line, null);
  assert.equal(componentToFile('other:src/x.py', 'proj'), 'other:src/x.py');
});

test('searchIssues sends the documented query, bearer token and pages through results', async () => {
  const { client, calls } = makeClient((call) => {
    const page = Number(call.url.searchParams.get('p'));
    return reply(200, {
      paging: { total: 600 },
      issues: page === 1 ? Array.from({ length: 500 }, (_, i) => rawIssue(`A${i}`)) : [rawIssue('B1')],
    });
  });
  const issues = await client.searchIssues('proj');
  assert.equal(issues.length, 501);
  assert.equal(calls.length, 2);
  const q = calls[0].url;
  assert.equal(`${q.origin}${q.pathname}`, `${SONAR_HOST}/api/issues/search`);
  assert.equal(q.searchParams.get('types'), 'BUG,VULNERABILITY');
  assert.equal(q.searchParams.get('statuses'), 'OPEN,CONFIRMED');
  assert.equal(q.searchParams.get('componentKeys'), 'proj');
  assert.equal(q.searchParams.get('organization'), 'my-org');
  assert.equal(q.searchParams.has('pullRequest'), false);
  assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[1].url.searchParams.get('p'), '2');
});

test('searchIssues passes pullRequest and stops on an empty page', async () => {
  const { client, calls } = makeClient(() => reply(200, { issues: [] }));
  assert.deepEqual(await client.searchIssues('proj', 'PR-1'), []);
  assert.equal(calls[0].url.searchParams.get('pullRequest'), 'PR-1');
  assert.equal(calls.length, 1);
});

test('searchIssues gives up after too many pages', async () => {
  const { client } = makeClient(() => reply(200, { paging: { total: 10_000_000 }, issues: [rawIssue('X')] }));
  await assert.rejects(client.searchIssues('proj'), /exceeded \d+ pages/);
});

test('401 and 403 are auth errors and are not retried', async () => {
  for (const status of [401, 403]) {
    const { client, calls } = makeClient(() => reply(status, {}));
    await assert.rejects(client.searchIssues('proj'), (e: unknown) => e instanceof SonarAuthError && e.status === status);
    assert.equal(calls.length, 1);
  }
});

test('5xx and network errors are retried with backoff, then reported as unavailable', async () => {
  const { client, calls, sleeps } = makeClient((_c, n) => {
    if (n === 1) throw new Error('ECONNRESET');
    return reply(503, {});
  });
  await assert.rejects(client.searchIssues('proj'), (e: unknown) => e instanceof SonarUnavailableError && /HTTP 503/.test(e.message));
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [10, 20]);
});

test('a transient failure followed by success returns the data', async () => {
  const { client } = makeClient((_c, n) => (n === 1 ? reply(500, {}) : reply(200, { issues: [rawIssue('K')] })));
  assert.equal((await client.searchIssues('proj')).length, 1);
});

test('other 4xx responses fail immediately without leaking the token', async () => {
  const { client, calls } = makeClient(() => reply(404, {}));
  await assert.rejects(client.getQualityGate('proj'), (e: Error) => /HTTP 404/.test(e.message) && !e.message.includes(TOKEN));
  assert.equal(calls.length, 1);
});

test('getQualityGate reports status and failed conditions, defaulting to NONE', async () => {
  const { client, calls } = makeClient(() =>
    reply(200, {
      projectStatus: {
        status: 'ERROR',
        conditions: [
          { status: 'OK', metricKey: 'new_coverage' },
          { status: 'ERROR', metricKey: 'new_reliability_rating' },
        ],
      },
    }),
  );
  assert.deepEqual(await client.getQualityGate('proj', 'PR-9'), { status: 'ERROR', failedConditions: ['new_reliability_rating'] });
  assert.equal(calls[0].url.searchParams.get('pullRequest'), 'PR-9');
  assert.equal(calls[0].url.searchParams.get('projectKey'), 'proj');

  const none = makeClient(() => reply(200, {}));
  assert.deepEqual(await none.client.getQualityGate('proj'), { status: 'NONE', failedConditions: [] });
});

test('getNewViolations reads value, period value or null', async () => {
  const cases: [unknown, number | null][] = [
    [{ component: { measures: [{ metric: 'new_violations', value: '3' }] } }, 3],
    [{ component: { measures: [{ metric: 'new_violations', period: { value: '0' } }] } }, 0],
    [{ component: { measures: [] } }, null],
    [{ component: { measures: [{ metric: 'new_violations', value: 'abc' }] } }, null],
    [{}, null],
  ];
  for (const [body, expected] of cases) {
    const { client } = makeClient(() => reply(200, body));
    assert.equal(await client.getNewViolations('proj', 'PR-1'), expected);
  }
});

test('getTask normalises the compute engine task', async () => {
  const { client, calls } = makeClient(() => reply(200, { task: { id: 'T', status: 'SUCCESS', analysisId: 'AN1' } }));
  assert.deepEqual(await client.getTask('T'), { id: 'T', status: 'SUCCESS', analysisId: 'AN1', errorMessage: null });
  assert.equal(calls[0].url.searchParams.get('id'), 'T');
  const bare = makeClient(() => reply(200, {}));
  assert.deepEqual(await bare.client.getTask('Z'), { id: 'Z', status: '', analysisId: null, errorMessage: null });
});

test('waitForTask polls until SUCCESS', async () => {
  const statuses = ['PENDING', 'IN_PROGRESS', 'SUCCESS'];
  const { client, sleeps } = makeClient((_c, n) => reply(200, { task: { id: 'T', status: statuses[n - 1], analysisId: 'AN' } }));
  const task = await client.waitForTask('T', { deadlineMs: 1_000_000, intervalMs: 50 });
  assert.equal(task.status, 'SUCCESS');
  assert.deepEqual(sleeps, [50, 50]);
});

test('waitForTask times out at the deadline and never assumes success', async () => {
  let t = 0;
  const { client } = makeClient(() => reply(200, { task: { id: 'T', status: 'IN_PROGRESS' } }), { now: () => (t += 40) });
  await assert.rejects(client.waitForTask('T', { deadlineMs: 100, intervalMs: 30 }), SonarTimeoutError);
});

test('waitForTask surfaces failed and cancelled tasks', async () => {
  for (const status of ['FAILED', 'CANCELED']) {
    const { client } = makeClient(() => reply(200, { task: { id: 'T', status, errorMessage: 'bad project' } }));
    await assert.rejects(client.waitForTask('T', { deadlineMs: 1000 }), new RegExp(`ended as ${status}: bad project`));
  }
  const noMsg = makeClient(() => reply(200, { task: { id: 'T', status: 'FAILED' } }));
  await assert.rejects(noMsg.client.waitForTask('T', { deadlineMs: 1000 }), /no message/);
});

test('getAnalysisRevision reads the analysed commit of the pull request', async () => {
  const body = { pullRequests: [{ key: 'PR-0', commit: { sha: 'old' } }, { key: 'PR-1', commit: { sha: 'abc123' } }, { key: 'PR-2' }] };
  const { client, calls } = makeClient(() => reply(200, body));
  assert.equal(await client.getAnalysisRevision('proj', 'AN1', 'PR-1'), 'abc123');
  assert.equal(await client.getAnalysisRevision('proj', 'AN2', 'PR-2'), null);
  assert.equal(await client.getAnalysisRevision('proj', 'AN9', 'PR-9'), null);
  assert.equal(calls[0].url.searchParams.get('project'), 'proj');
  const none = makeClient(() => reply(200, {}));
  assert.equal(await none.client.getAnalysisRevision('proj', 'AN1', 'PR-1'), null);
});

test('getNewViolations reads the periods array used by pull request measures', async () => {
  const { client } = makeClient(() => reply(200, { component: { measures: [{ metric: 'new_violations', periods: [{ index: 1, value: '0' }] }] } }));
  assert.equal(await client.getNewViolations('proj', 'PR-1'), 0);
});

test('a custom host has trailing slashes removed', async () => {
  const urls: string[] = [];
  const client = createSonarClient({
    token: TOKEN,
    organization: 'o',
    host: 'https://sonar.example.invalid//',
    fetch: async (u) => (urls.push(u), reply(200, { issues: [] })),
  });
  await client.searchIssues('p');
  assert.ok(urls[0].startsWith('https://sonar.example.invalid/api/issues/search?'));
});

test('a custom host with only slashes, none, or a very long run of them is normalised', async () => {
  const hostOf = async (host: string): Promise<string> => {
    const urls: string[] = [];
    const client = createSonarClient({
      token: TOKEN,
      organization: 'o',
      host,
      fetch: async (u) => (urls.push(u), reply(200, { issues: [] })),
    });
    await client.searchIssues('p');
    return urls[0].split('/api/issues/search')[0];
  };
  assert.equal(await hostOf('https://h.invalid'), 'https://h.invalid');
  assert.equal(await hostOf('https://h.invalid/base/'), 'https://h.invalid/base');
  assert.equal(await hostOf(`https://h.invalid${'/'.repeat(100_000)}`), 'https://h.invalid');
  assert.equal(await hostOf(`https://h.invalid${'/'.repeat(100_000)}x/`), `https://h.invalid${'/'.repeat(100_000)}x`);
  assert.equal(await hostOf('/'), '');
});

test('buildScannerArgs presents the patch as a pull request and never carries the token', () => {
  const args = buildScannerArgs({
    projectKey: 'proj',
    organization: 'my-org',
    patchSha: 'deadbeef',
    baseBranch: 'master',
    pullRequestKey: 'vigil-K1',
    pullRequestBranch: 'vigil/libtmux/K1',
  });
  assert.ok(args.includes(`-Dsonar.host.url=${SONAR_HOST}`));
  assert.ok(args.includes('-Dsonar.pullrequest.key=vigil-K1'));
  assert.ok(args.includes('-Dsonar.pullrequest.branch=vigil/libtmux/K1'));
  assert.ok(args.includes('-Dsonar.pullrequest.base=master'));
  assert.ok(args.includes('-Dsonar.scm.revision=deadbeef'));
  assert.ok(args.includes('-Dsonar.analysis.revision=deadbeef'));
  assert.ok(args.includes('-Dsonar.sources=.'));
  assert.ok(!args.some((a) => /token|login|password/i.test(a)));
  assert.ok(!args.some((a) => a.startsWith('-Dsonar.exclusions')));
});

test('buildScannerArgs honours host, sources and exclusions overrides', () => {
  const args = buildScannerArgs({
    projectKey: 'p',
    organization: 'o',
    hostUrl: 'https://sonar.example.invalid',
    patchSha: 's',
    baseBranch: 'main',
    pullRequestKey: 'k',
    pullRequestBranch: 'b',
    sources: 'src',
    exclusions: ['a/**', 'b/**'],
  });
  assert.ok(args.includes('-Dsonar.host.url=https://sonar.example.invalid'));
  assert.ok(args.includes('-Dsonar.sources=src'));
  assert.ok(args.includes('-Dsonar.exclusions=a/**,b/**'));
});

test('parseReportTask reads key=value lines, including values containing =', () => {
  const text = 'projectKey=proj\nceTaskId=AX1\nceTaskUrl=https://h/api/ce/task?id=AX1\nbad line\n=x\n';
  assert.deepEqual(parseReportTask(text), { projectKey: 'proj', ceTaskId: 'AX1', ceTaskUrl: 'https://h/api/ce/task?id=AX1' });
});
