import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { validateTarget } from '../../src/config.ts';
import type { Target } from '../../src/config.ts';
import { createEventLog } from '../../src/events.ts';
import { Ledger, RunState } from '../../src/ledger.ts';
import { runProcess } from '../../src/procs.ts';
import type { ProcResult, Run } from '../../src/procs.ts';
import type { SonarIssue } from '../../src/sonar.ts';
import type { SonarLike, StepDeps, TirionRunner } from '../../src/steps.ts';
import type { RunTirionOutcome } from '../../src/tirion.ts';
import type { WorkflowOptions } from '../../src/workflow.ts';

/** The test passes when the source says FIXED or the test file says ALWAYS_PASS; otherwise it is an assertion failure. */
const SINGLE_TEST = [
  'sh',
  '-c',
  'if grep -q FIXED src/lib/calc.py || grep -q ALWAYS_PASS "$0"; then exit 0; fi; echo "AssertionError: expected FIXED"; exit 1',
  '{testFile}',
];

export const ISSUE: SonarIssue = {
  key: 'AXKEY1',
  rule: 'python:S930',
  severity: 'MAJOR',
  type: 'BUG',
  status: 'OPEN',
  file: 'src/lib/calc.py',
  line: 2,
  message: 'Subtraction used where addition was meant',
};

export interface Script {
  /** Per-call behaviour of the fake Tirion; the last entry repeats. */
  test: string[];
  fix: string[];
  costUsd: number | null;
}

export interface Fixture {
  root: string;
  origin: string;
  cwd: string;
  target: Target;
  script: Script;
  tirionCalls: { mode: string; resumeId?: string }[];
  scannerRuns: string[][];
  issues: SonarIssue[];
  /** Issues Sonar still reports for the patch (empty = original issue resolved). */
  prIssues: SonarIssue[];
  newViolations: number;
  revisionOverride: string | null;
  run: Run;
  tirion: TirionRunner;
  sonar: SonarLike;
}

export function sh(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function put(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const OK_PROC: ProcResult = { exitCode: 0, signal: null, timedOut: false, stdout: '', stderr: '', truncated: false };

export function createFixture(prefix: string, rawTarget: Record<string, unknown> = {}): Fixture {
  mkdirSync(resolve('.work'), { recursive: true });
  const root = mkdtempSync(resolve('.work', prefix));
  const origin = join(root, 'origin');
  const cwd = join(root, 'ws');
  mkdirSync(origin, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  sh(origin, ['init', '-q', '-b', 'master']);
  put(join(origin, 'src/lib/calc.py'), 'def add(a, b):\n    return a - b\n');
  put(join(origin, 'README.md'), '# demo\n');
  sh(origin, ['add', '-A']);
  sh(origin, ['commit', '-q', '-m', 'initial']);

  const target = validateTarget({
    name: 'demo',
    cloneUrl: origin,
    baseBranch: 'master',
    testCommand: ['sh', '-c', 'echo suite ok'],
    singleTestCommand: SINGLE_TEST,
    baselineFailures: [],
    sonarProjectKey: 'org_demo',
    sourceGlobs: ['src/lib/*.py'],
    testGlobs: ['tests/**/*.py'],
    limits: { testTimeoutSec: 30, tirionTimeoutSec: 60, maxFixRounds: 3 },
    ...rawTarget,
  });

  const fx: Fixture = {
    root,
    origin,
    cwd,
    target,
    script: { test: ['ok'], fix: ['ok'], costUsd: 0.25 },
    tirionCalls: [],
    scannerRuns: [],
    issues: [ISSUE],
    prIssues: [],
    newViolations: 0,
    revisionOverride: null,
    run: undefined as unknown as Run,
    tirion: undefined as unknown as TirionRunner,
    sonar: undefined as unknown as SonarLike,
  };

  let lastRevision = '';
  const pick = (list: string[], n: number): string => list[Math.min(n, list.length - 1)];
  let testCalls = 0;
  let fixCalls = 0;

  fx.run = async (o) => {
    if (o.command[0] === 'sonar-scanner') {
      fx.scannerRuns.push([...o.command]);
      lastRevision = o.command.find((a) => a.startsWith('-Dsonar.scm.revision='))?.split('=')[1] ?? '';
      put(join(o.cwd as string, '.scannerwork', 'report-task.txt'), 'ceTaskId=TASK1\nprojectKey=org_demo\n');
      return OK_PROC;
    }
    return runProcess(o);
  };

  fx.tirion = async (o): Promise<RunTirionOutcome> => {
    const mode = readFileSync(o.instructionsFile as string, 'utf8').includes('# Vigil test task') ? 'test' : 'fix';
    fx.tirionCalls.push({ mode, resumeId: o.resumeId });
    const testFile = join(o.cwd, 'tests/test_calc.py');
    const source = join(o.cwd, 'src/lib/calc.py');
    if (mode === 'test') {
      const behaviour = pick(fx.script.test, testCalls++);
      if (behaviour === 'ok' || behaviour === 'outside') put(testFile, 'def test_add():\n    assert add(1, 2) == 3\n');
      if (behaviour === 'passing') put(testFile, '# ALWAYS_PASS\n');
      if (behaviour === 'outside') appendFileSync(source, '# sneaky\n');
    } else {
      const behaviour = pick(fx.script.fix, fixCalls++);
      if (behaviour === 'ok' || behaviour === 'touch_test') appendFileSync(source, '# FIXED\n');
      if (behaviour === 'touch_test') appendFileSync(testFile, '# tampered\n');
      if (behaviour === 'wrong') appendFileSync(source, '# not a fix\n');
    }
    const result =
      fx.script.costUsd === null
        ? { sessionId: 'sess-1', outcome: 'success', succeeded: true, costUsd: null }
        : { sessionId: 'sess-1', outcome: 'success', succeeded: true, costUsd: fx.script.costUsd };
    return { proc: OK_PROC, result, parseError: null };
  };

  fx.sonar = {
    searchIssues: async (_key, pullRequest) => (pullRequest === undefined ? fx.issues : fx.prIssues),
    waitForTask: async (id) => ({ id, status: 'SUCCESS', analysisId: 'ANALYSIS1', errorMessage: null }),
    getAnalysisRevision: async () => fx.revisionOverride ?? lastRevision,
    getQualityGate: async () => ({ status: 'OK', failedConditions: [] }),
    getNewViolations: async () => fx.newViolations,
  };
  return fx;
}

export interface Harness {
  deps: StepDeps;
  ledger: Ledger;
  runState: RunState;
  runDir: string;
  close: () => void;
}

/** Step dependencies over the fixture, with a real ledger and event log under the fixture's workspace. */
export function makeHarness(fx: Fixture, over: Partial<StepDeps> & { budgetUsd?: number; maxPrs?: number } = {}): Harness {
  const { budgetUsd, maxPrs, ...depsOver } = over;
  const runsDir = join(fx.cwd, 'runs');
  const runDir = join(runsDir, 'run-1');
  const ledger = Ledger.open({ dir: runsDir, runId: 'run-1', budgetUsd: budgetUsd ?? 20, maxPrs: maxPrs ?? 3 });
  const { state } = RunState.openOrCreate(join(runDir, 'state.json'), { runId: 'run-1', target: fx.target.name, startedAt: 'x' });
  const clock = 1_766_000_000_000;
  const deps: StepDeps = {
    target: fx.target,
    cwd: fx.cwd,
    runDir,
    ledger,
    runState: state,
    events: createEventLog({ file: join(runDir, 'events.jsonl'), secrets: [], now: () => clock }),
    env: { PATH: process.env.PATH },
    run: fx.run,
    tirion: fx.tirion,
    sonar: fx.sonar,
    sonarOrg: 'org',
    now: () => clock,
    author: { name: 'Vigil', email: 'vigil@example.invalid' },
    model: 'test-model',
    estimatedTirionCostUsd: 0.5,
    sonarDeadlineMs: 1000,
    ...depsOver,
  };
  return { deps, ledger, runState: state, runDir, close: () => ledger.release() };
}

export function workflowOptions(fx: Fixture, over: Partial<WorkflowOptions> = {}): WorkflowOptions {
  let t = Date.parse('2026-12-17T22:00:00Z');
  return {
    cwd: fx.cwd,
    target: fx.target,
    env: { PATH: process.env.PATH },
    budgetUsd: 20,
    maxPrs: 3,
    sonar: fx.sonar,
    sonarOrg: 'org',
    tirion: fx.tirion,
    run: fx.run,
    now: () => (t += 1000),
    sleep: async () => {},
    isGitAlive: async () => false,
    estimatedTirionCostUsd: 0.5,
    sonarDeadlineMs: 1000,
    ...over,
  };
}

export interface GhFake {
  run: Run;
  calls: string[][];
  prs: { number: number; url: string }[];
}

/** Real git, fake gh. `createOut` is what `gh pr create` prints. */
export function fakeGh(fx: Fixture, createOut = 'https://github.com/o/demo/pull/9\n'): GhFake {
  const g: GhFake = { calls: [], prs: [], run: undefined as unknown as Run };
  g.run = async (o) => {
    if (o.command[0] !== 'gh') return fx.run(o);
    g.calls.push([...o.command]);
    if (o.command[2] === 'list') return { ...OK_PROC, stdout: JSON.stringify(g.prs) };
    if (o.command[2] === 'create') {
      if (createOut.includes('pull')) g.prs.push({ number: 9, url: 'https://github.com/o/demo/pull/9' });
      return { ...OK_PROC, stdout: createOut };
    }
    return { ...OK_PROC, exitCode: 1, stderr: 'unknown' };
  };
  return g;
}

export function readEvents(file: string): Record<string, unknown>[] {
  return existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
    : [];
}
