import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createPrOpener } from '../src/pr.ts';
import { SonarAuthError, SonarUnavailableError } from '../src/sonar.ts';
import { FatalError } from '../src/steps.ts';
import type { LedgerData } from '../src/ledger.ts';
import { STEP_NAMES, WORKFLOW_ID, buildWorkflow, findResumableRun, resume, runAll, runOnce } from '../src/workflow.ts';
import type { WorkflowOptions } from '../src/workflow.ts';
import { ISSUE, createFixture, fakeGh, readEvents, sh, workflowOptions } from './fixtures/pipeline.ts';
import type { Fixture, GhFake } from './fixtures/pipeline.ts';

const fixtures: Fixture[] = [];
after(() => {
  for (const f of fixtures) rmSync(f.root, { recursive: true, force: true });
});

interface Setup {
  fx: Fixture;
  gh: GhFake;
  /** Fresh options each call (so a changed `fx.tirion` or `fx.sonar` is picked up). */
  o: (extra?: Partial<WorkflowOptions>) => WorkflowOptions;
}

function setup(rawTarget: Record<string, unknown> = {}, env: Record<string, string | undefined> = { PATH: process.env.PATH }): Setup {
  const fx = createFixture('test-wf-', rawTarget);
  fixtures.push(fx);
  const gh = fakeGh(fx);
  const openPr = createPrOpener({ target: fx.target, cwd: fx.cwd, run: gh.run, fork: 'o/demo' });
  return { fx, gh, o: (extra = {}) => workflowOptions(fx, { run: gh.run, openPr, env, ...extra }) };
}

const runsDir = (fx: Fixture): string => join(fx.cwd, 'runs');
const runIds = (fx: Fixture): string[] => readdirSync(runsDir(fx)).filter((n) => existsSync(join(runsDir(fx), n, 'state.json'))).sort();
const eventsOf = (fx: Fixture, id: string) => readEvents(join(runsDir(fx), id, 'events.jsonl'));
const ledgerOf = (fx: Fixture): LedgerData => JSON.parse(readFileSync(join(runsDir(fx), 'ledger.json'), 'utf8'));
const creates = (gh: GhFake): number => gh.calls.filter((c) => c[2] === 'create').length;
const branches = (dir: string): string[] => sh(dir, ['branch', '--list', 'vigil/*', '--format=%(refname:short)']).trim().split('\n').filter(Boolean);

test('the workflow is an Omega graph with one tool node per step and a fallback edge to the output', () => {
  const wf = buildWorkflow();
  assert.equal(wf.id, WORKFLOW_ID);
  assert.deepEqual(wf.nodes.map((n) => n.id), ['in', ...STEP_NAMES, 'out']);
  assert.ok(wf.nodes.filter((n) => n.kind === 'tool').every((n) => String(n.config?.tool).startsWith('vigil_')));
  assert.equal(wf.edges.filter((e) => e.kind === 'fallback').length, STEP_NAMES.length - 1);
  assert.equal(wf.edges.filter((e) => e.source === 'pr').length, 1);
});

test('a full run: PR opened, a checkpoint persisted after every step, events and report written', async () => {
  const { fx, gh, o } = setup();
  const seen: { id: string; onDisk: string | undefined; phase: string }[] = [];
  const summary = await runOnce(
    o({
      afterCheckpoint: (cp) => {
        const [id] = runIds(fx);
        const saved = JSON.parse(readFileSync(join(runsDir(fx), id, 'checkpoint.json'), 'utf8'));
        seen.push({ id: cp.id, onDisk: saved.checkpoint.id, phase: cp.phase });
      },
    }),
  );
  assert.equal(summary.outcome, 'pr_opened');
  assert.equal(summary.issueKey, 'AXKEY1');
  assert.equal(summary.prsOpened, 1);
  assert.equal(summary.spentUsd, 0.5);
  assert.ok(seen.length >= STEP_NAMES.length + 1, `checkpoints: ${seen.length}`);
  assert.ok(seen.every((s) => s.id === s.onDisk), 'the file already held each checkpoint when the hook ran');
  assert.equal(seen.at(-1)?.phase, 'finished');
  assert.equal(creates(gh), 1);

  const [id] = runIds(fx);
  assert.equal(existsSync(join(runsDir(fx), id, 'checkpoint.json.bak')), true, 'previous generation kept');
  const ev = eventsOf(fx, id);
  assert.deepEqual(ev.filter((e) => e.type === 'step.started').map((e) => e.step), [...STEP_NAMES]);
  assert.ok(ev.some((e) => e.type === 'omega' && e.kind === 'workflow.checkpointed'));
  assert.ok(ev.some((e) => e.type === 'run.started'));
  assert.equal(ev.at(-1)?.type, 'run.finished');
  const report = readFileSync(join(runsDir(fx), id, 'report.md'), 'utf8');
  assert.match(report, /^# Vigil morning report/);
  assert.match(report, /Bugs you would have shipped[\s\S]*python:S930/);
  assert.equal(JSON.parse(readFileSync(join(runsDir(fx), id, 'state.json'), 'utf8')).status, 'done');
  assert.equal(existsSync(join(runsDir(fx), 'ledger.lock')), false);
  assert.equal(findResumableRun(fx.cwd), null);
});

test('crash after any checkpoint, then resume: no step re-runs and nothing is duplicated', async () => {
  let completedWithoutCrash = false;
  for (let k = 1; k <= 12 && !completedWithoutCrash; k++) {
    const { fx, gh, o } = setup();
    let n = 0;
    let crashed = false;
    try {
      await runOnce(
        o({
          afterCheckpoint: () => {
            if (++n === k) throw new Error('simulated crash');
          },
        }),
      );
    } catch (e) {
      crashed = true;
      assert.match((e as Error).message, /simulated crash/);
    }
    if (!crashed) {
      completedWithoutCrash = true;
      assert.ok(k > 1);
      continue;
    }
    assert.notEqual(findResumableRun(fx.cwd), null, `k=${k}: the crashed run is resumable`);
    assert.equal(existsSync(join(runsDir(fx), 'ledger.lock')), false, 'lock released');

    const [summary] = await resume(o());
    assert.equal(summary.outcome, 'pr_opened', `k=${k}`);
    assert.equal(fx.tirionCalls.length, 2, `k=${k}: Tirion ran once for the test and once for the fix`);
    assert.equal(fx.scannerRuns.length, 1, `k=${k}: one Sonar analysis`);
    assert.equal(creates(gh), 1, `k=${k}: one PR`);
    assert.equal(ledgerOf(fx).run.prsOpened, 1);
    assert.equal(ledgerOf(fx).entries.AXKEY1.state, 'pr_opened');
    assert.deepEqual(branches(join(fx.cwd, '.work', 'demo', '_repo')), ['vigil/demo/AXKEY1']);
    assert.deepEqual(branches(fx.origin), ['vigil/demo/AXKEY1']);

    const ids = runIds(fx);
    assert.equal(ids.length, 1, 'the resume reuses the run directory');
    const ev = eventsOf(fx, ids[0]);
    assert.equal(ev.filter((e) => e.type === 'resume').length, 1);
    assert.deepEqual(ev.filter((e) => e.type === 'step.started').map((e) => e.step), [...STEP_NAMES].slice(0, STEP_NAMES.length), `k=${k}: each step started exactly once`);
    assert.equal(findResumableRun(fx.cwd), null);
  }
  assert.equal(completedWithoutCrash, true, 'the loop covered every checkpoint');
});

test('a resume of a run with no checkpoint starts over without duplicating work', async () => {
  const { fx, gh, o } = setup();
  await assert.rejects(
    () =>
      runOnce(
        o({
          afterCheckpoint: () => {
            throw new Error('crash');
          },
        }),
      ),
    /crash/,
  );
  const [id] = runIds(fx);
  rmSync(join(runsDir(fx), id, 'checkpoint.json'));
  rmSync(join(runsDir(fx), id, 'checkpoint.json.bak'), { force: true });
  const [summary] = await resume(o());
  assert.equal(summary.outcome, 'pr_opened');
  assert.equal(creates(gh), 1);
  assert.equal(fx.tirionCalls.length, 2);
});

test('a PR created but not checkpointed is found by the lookup; the PR is counted once', async () => {
  const { fx, gh, o } = setup();
  const real = createPrOpener({ target: fx.target, cwd: fx.cwd, run: gh.run, fork: 'o/demo' });
  let died = false;
  const flaky: WorkflowOptions['openPr'] = async (e, r) => {
    const pr = await real(e, r);
    if (!died) {
      died = true;
      throw new Error('died after create');
    }
    return pr;
  };
  const first = await runOnce(o({ openPr: flaky }));
  assert.equal(first.outcome, 'verified');
  assert.equal(first.reason, 'pr_failed');
  assert.equal(creates(gh), 1);
  assert.equal(ledgerOf(fx).run.prsOpened, 0);

  const second = await runOnce(o({ openPr: flaky }));
  assert.equal(second.outcome, 'pr_opened');
  assert.equal(creates(gh), 1, 'no second PR');
  assert.equal(ledgerOf(fx).run.prsOpened, 1);
  assert.equal(ledgerOf(fx).entries.AXKEY1.pr?.number, 9);
  assert.equal(fx.tirionCalls.length, 2);
});

test('recovery on resume: dead lock holder replaced, orphan group killed, git locks and torn temp files removed', async () => {
  const { fx, o } = setup();
  let n = 0;
  await assert.rejects(
    () =>
      runOnce(
        o({
          afterCheckpoint: () => {
            if (++n === 4) throw new Error('kill -9');
          },
        }),
      ),
    /kill -9/,
  );
  const [id] = runIds(fx);
  const statePath = join(runsDir(fx), id, 'state.json');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  writeFileSync(statePath, JSON.stringify({ ...state, pids: [5150] }));
  writeFileSync(join(runsDir(fx), 'ledger.lock'), JSON.stringify({ pid: 4242424 }));
  writeFileSync(join(runsDir(fx), 'ledger.json.999.tmp'), '{"torn');
  const gitLock = join(fx.cwd, '.work', 'demo', '_repo', '.git', 'index.lock');
  writeFileSync(gitLock, '');

  const killed: number[] = [];
  const [summary] = await resume(
    o({
      isAlive: (pid) => pid === 5150 && killed.length === 0,
      killGroup: (pid) => {
        killed.push(pid);
        return true;
      },
    }),
  );
  assert.equal(summary.outcome, 'pr_opened');
  assert.deepEqual(killed, [5150], 'the group died after SIGTERM, so no SIGKILL followed');
  assert.equal(existsSync(gitLock), false);
  assert.equal(existsSync(join(runsDir(fx), 'ledger.json.999.tmp')), false);
  const resumeEvent = eventsOf(fx, id).find((e) => e.type === 'resume');
  assert.deepEqual(resumeEvent?.sweptPids, [5150]);
  assert.ok((resumeEvent?.removedLocks as string[]).some((p) => p.endsWith('index.lock')));
  assert.deepEqual(resumeEvent?.removedTemps, ['ledger.json.999.tmp']);
  assert.equal(resumeEvent?.ledgerSource, 'main');
});

test('resume with nothing interrupted, or for another target, does nothing harmful', async () => {
  const { fx, o } = setup();
  assert.deepEqual(await resume(o()), [{ runId: '', outcome: 'nothing_to_resume', spentUsd: 0, prsOpened: 0 }]);
  let n = 0;
  await assert.rejects(
    () =>
      runOnce(
        o({
          afterCheckpoint: () => {
            if (++n === 2) throw new Error('crash');
          },
        }),
      ),
    /crash/,
  );
  await assert.rejects(() => resume({ ...o(), target: { ...fx.target, name: 'other' } }), /belongs to target demo/);
  assert.notEqual(findResumableRun(fx.cwd), null, 'the refused resume left the run resumable');
});

test('findResumableRun ignores finished runs and directories without state', async () => {
  const { fx, o } = setup();
  assert.equal(findResumableRun(fx.cwd), null);
  await runOnce(o());
  assert.equal(findResumableRun(fx.cwd), null);
});

// ---------------------------------------------------------------------------------------------
// Caps
// ---------------------------------------------------------------------------------------------

test('the PR cap stops the loop after the allowed number of PRs; the next finding is left untouched', async () => {
  const { fx, gh, o } = setup();
  fx.issues = [ISSUE, { ...ISSUE, key: 'AXKEY2' }];
  const summaries = await runAll(o({ maxPrs: 1 }));
  assert.deepEqual(summaries.map((s) => s.outcome), ['pr_opened', 'cap_reached']);
  assert.equal(summaries[1].reason, 'max_prs');
  assert.equal(creates(gh), 1);
  assert.equal(ledgerOf(fx).entries.AXKEY2, undefined);
  assert.equal(fx.tirionCalls.length, 2);
});

test('several findings run in sequence when the caps allow', async () => {
  const { fx, o } = setup();
  fx.issues = [ISSUE, { ...ISSUE, key: 'AXKEY2' }];
  const summaries = await runAll(o({ maxPrs: 5 }));
  assert.deepEqual(summaries.map((s) => s.outcome), ['pr_opened', 'pr_opened', 'no_candidate']);
  assert.deepEqual(summaries.map((s) => s.issueKey), ['AXKEY1', 'AXKEY2', undefined]);
  assert.equal(ledgerOf(fx).run.prsOpened, 2);
  assert.equal(fx.tirionCalls.length, 4);
});

test('the budget cap skips the entry before the next Tirion call', async () => {
  const { fx, gh, o } = setup();
  const summary = await runOnce(o({ budgetUsd: 0.2 }));
  assert.equal(summary.outcome, 'skipped');
  assert.equal(summary.reason, 'budget');
  assert.equal(fx.tirionCalls.length, 1, 'only the test round ran');
  assert.equal(creates(gh), 0);
  assert.equal(ledgerOf(fx).entries.AXKEY1.state, 'skipped');
  const [id] = runIds(fx);
  assert.ok(eventsOf(fx, id).some((e) => e.type === 'cap.budget'));
});

test('a run that starts already over budget skips pending entries and reports the cap', async () => {
  const { fx, o } = setup();
  await runOnce(o({ budgetUsd: 0.2 }));
  const again = await runOnce(o({ budgetUsd: 0 }));
  assert.equal(again.outcome, 'cap_reached');
  assert.equal(again.reason, 'budget');
  assert.equal(fx.tirionCalls.length, 1);
});

// ---------------------------------------------------------------------------------------------
// Withheld, failed, fatal
// ---------------------------------------------------------------------------------------------

test('missing evidence withholds: a test that does not fail, and Sonar still reporting the issue', async () => {
  const a = setup();
  a.fx.script.test = ['passing'];
  const first = await runOnce(a.o());
  assert.equal(first.outcome, 'withheld');
  assert.equal(first.reason, 'no_failing_test');
  assert.equal(creates(a.gh), 0);

  const b = setup();
  b.fx.prIssues = [ISSUE];
  const second = await runOnce(b.o());
  assert.equal(second.outcome, 'withheld');
  assert.equal(second.reason, 'sonar_check_failed');
  assert.equal(creates(b.gh), 0);
  const [id] = runIds(b.fx);
  const report = readFileSync(join(runsDir(b.fx), id, 'report.md'), 'utf8');
  assert.match(report, /Bugs you would have shipped\n\nNone this run\./);
  assert.match(report, /AXKEY1 .*withheld, sonar_check_failed at verify/);
});

test('without a PR hook the pipeline stops at verified', async () => {
  const { fx, o } = setup();
  const summary = await runOnce(o({ openPr: undefined }));
  assert.equal(summary.outcome, 'verified');
  assert.equal(summary.reason, 'pr_not_configured');
  assert.equal(ledgerOf(fx).entries.AXKEY1.state, 'verified');
});

test('an infrastructure error fails the entry once, redacted; the next run retries and finishes', async () => {
  const token = 'tok-secret-123456';
  const { fx, gh, o } = setup({}, { PATH: process.env.PATH, SONAR_TOKEN: token });
  const real = fx.tirion;
  let broken = true;
  fx.tirion = async (t) => {
    if (broken) {
      broken = false;
      throw new Error(`tirion binary missing (token ${token})`);
    }
    return real(t);
  };
  const first = await runOnce(o());
  assert.equal(first.outcome, 'failed');
  assert.match(first.reason as string, /tirion binary missing/);
  const failed = ledgerOf(fx).entries.AXKEY1;
  assert.equal(failed.state, 'failed');
  assert.equal(failed.attempts, 1);
  assert.equal(failed.failure?.fromState, 'worktree_ready');

  const second = await runOnce(o());
  assert.equal(second.outcome, 'pr_opened');
  assert.equal(creates(gh), 1);
  assert.equal(ledgerOf(fx).entries.AXKEY1.attempts, 1);

  for (const id of runIds(fx)) {
    assert.equal(readFileSync(join(runsDir(fx), id, 'events.jsonl'), 'utf8').includes(token), false);
  }
  assert.equal(readFileSync(join(runsDir(fx), 'ledger.json'), 'utf8').includes(token), false);
  assert.ok(eventsOf(fx, runIds(fx)[0]).some((e) => e.type === 'step.error'));
});

test('two failures use up the retries and the finding is not picked again', async () => {
  const { fx, o } = setup();
  fx.tirion = async () => {
    throw new Error('always broken');
  };
  assert.equal((await runOnce(o())).outcome, 'failed');
  assert.equal((await runOnce(o())).outcome, 'failed');
  assert.equal(ledgerOf(fx).entries.AXKEY1.attempts, 2);
  assert.equal((await runOnce(o())).outcome, 'no_candidate');
});

test('Sonar being unavailable while scouting is an infrastructure halt with no ledger entry', async () => {
  const { fx, o } = setup();
  fx.sonar.searchIssues = async () => {
    throw new SonarUnavailableError('503');
  };
  const summary = await runOnce(o());
  assert.equal(summary.outcome, 'halted');
  assert.equal(summary.reason, 'infrastructure_error');
  assert.deepEqual(Object.keys(ledgerOf(fx).entries), []);
  const [id] = runIds(fx);
  assert.equal(eventsOf(fx, id).find((e) => e.type === 'step.error')?.error, 'sonar_unavailable');
});

test('no candidate is reported as such', async () => {
  const { fx, o } = setup();
  fx.issues = [];
  assert.equal((await runOnce(o())).outcome, 'no_candidate');
});

test('rejected Sonar credentials abort the run for good: the error propagates and nothing is resumable', async () => {
  const { fx, o } = setup();
  fx.sonar.waitForTask = async () => {
    throw new SonarAuthError(401);
  };
  await assert.rejects(() => runOnce(o()), FatalError);
  const [id] = runIds(fx);
  assert.equal(JSON.parse(readFileSync(join(runsDir(fx), id, 'state.json'), 'utf8')).status, 'halted');
  assert.equal(ledgerOf(fx).entries.AXKEY1.state, 'fix_ok');
  assert.equal(existsSync(join(runsDir(fx), 'ledger.lock')), false);
  assert.equal(findResumableRun(fx.cwd), null);
  assert.ok(eventsOf(fx, id).some((e) => e.type === 'step.fatal'));
});
