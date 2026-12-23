import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, tool } from '@future-agi/omega-core';
import type { AgentWorkflow, AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { crashAt as fireCrashAt, crashPointFromEnv } from './crash.ts';
import { ConfigError } from './config.ts';
import type { Target } from './config.ts';
import { collectSecrets, createEventLog, redactString } from './events.ts';
import type { EventLog } from './events.ts';
import { cleanupLocks } from './git.ts';
import type { Author } from './git.ts';
import { atomicWriteJson, defaultIsAlive, isTerminal, Ledger, LedgerLockError, readJsonWithBackup, RunState } from './ledger.ts';
import type { AtomicOps, LedgerEntry } from './ledger.ts';
import { killProcessGroup, runProcess } from './procs.ts';
import type { KillGroupFn, Run } from './procs.ts';
import { createPrOpener, forkRepoFromUrl } from './pr.ts';
import { writeReport } from './report.ts';
import { SonarAuthError, SonarUnavailableError } from './sonar.ts';
import { FatalError, fixStep, prStep, reviewStep, scoutStep, testStep, verifyStep, worktreeStep } from './steps.ts';
import type { PrResult, SonarLike, StepDeps, StepOutcome, TirionRunner } from './steps.ts';
import { runTirion } from './tirion.ts';
import { compareStrings } from './util.ts';
import type { Receipt } from './verifier.ts';

export const STEP_NAMES = ['scout', 'worktree', 'test', 'fix', 'verify', 'review', 'pr'] as const;
export type StepName = (typeof STEP_NAMES)[number];

export const WORKFLOW_ID = 'vigil.pipeline';
const DEFAULT_AUTHOR: Author = { name: 'Vigil', email: 'vigil@users.noreply.github.com' };

export interface WorkflowOptions {
  /** Repository root; `runs/` and `.work/` live here. */
  cwd: string;
  target: Target;
  env: Record<string, string | undefined>;
  budgetUsd: number;
  maxPrs: number;
  sonar: SonarLike;
  sonarOrg: string;
  /** Defaults to the real headless Tirion runner. */
  tirion?: TirionRunner;
  model?: string;
  run?: Run;
  now?: () => number;
  author?: Author;
  estimatedTirionCostUsd?: number;
  sonarDeadlineMs?: number;
  openPr?: (entry: LedgerEntry, receipt: Receipt) => Promise<PrResult>;
  isTaken?: (branch: string) => Promise<boolean>;
  // Recovery seams (real implementations by default).
  isAlive?: (pid: number) => boolean;
  killGroup?: KillGroupFn;
  isGitAlive?: () => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  ops?: AtomicOps;
  /** Called after each Omega checkpoint is durably saved; tests throw here to simulate a crash. */
  afterCheckpoint?: (checkpoint: AgentWorkflowCheckpoint) => void | Promise<void>;
}

export type Outcome =
  | 'pr_opened'
  | 'verified'
  | 'withheld'
  | 'failed'
  | 'skipped'
  | 'no_candidate'
  | 'cap_reached'
  | 'halted'
  | 'nothing_to_resume';

export interface RunSummary {
  runId: string;
  outcome: Outcome;
  issueKey?: string;
  reason?: string;
  spentUsd: number;
  prsOpened: number;
}

export interface Recovery {
  resumed: boolean;
  sweptPids: number[];
  removedLocks: string[];
  removedTemps: string[];
  ledgerSource: 'new' | 'main' | 'backup';
}

export interface Session {
  runId: string;
  runDir: string;
  deps: StepDeps;
  ledger: Ledger;
  runState: RunState;
  events: EventLog;
  recovery: Recovery;
  checkpointFile: string;
  /** Last step outcome seen in this process. */
  last: StepOutcome | null;
  fatal: Error | null;
}

// ---------------------------------------------------------------------------------------------
// The Omega graph
// ---------------------------------------------------------------------------------------------

const toolName = (s: StepName): string => `vigil_${s}`;

/**
 * input -> scout -> worktree -> test -> fix -> verify -> pr -> output. Each step is a tool node
 * that returns `{ status }`; any status other than "ok" takes the fallback edge to the output. The
 * data lives in the ledger, so the nodes take no arguments.
 */
export function buildWorkflow(): AgentWorkflow {
  const nodes: AgentWorkflow['nodes'][number][] = [{ id: 'in', kind: 'input' }];
  const edges: AgentWorkflow['edges'][number][] = [{ id: 'e_in', source: 'in', target: 'scout' }];
  STEP_NAMES.forEach((name, i) => {
    nodes.push({ id: name, kind: 'tool', label: name, config: { tool: toolName(name), arguments: {} } });
    const next = STEP_NAMES[i + 1];
    if (next) {
      edges.push({
        id: `e_${name}_${next}`,
        source: name,
        target: next,
        condition: { path: 'output.content.status', equals: 'ok' },
      });
      edges.push({ id: `e_${name}_halt`, source: name, target: 'out', kind: 'fallback' });
    } else {
      edges.push({ id: `e_${name}_out`, source: name, target: 'out' });
    }
  });
  nodes.push({ id: 'out', kind: 'output' });
  return { id: WORKFLOW_ID, name: 'Vigil pipeline', version: '1', entryNodeIds: ['in'], outputNodeId: 'out', nodes, edges };
}

function isFatal(err: unknown): boolean {
  return err instanceof SonarAuthError || err instanceof ConfigError || err instanceof FatalError || err instanceof LedgerLockError;
}

function describeError(err: unknown, secrets: readonly string[]): string {
  if (err instanceof SonarUnavailableError) return 'sonar_unavailable';
  const e = err as Error;
  return redactString(`${e.name}: ${e.message}`, secrets).slice(0, 200);
}

const STEP_FNS: Record<Exclude<StepName, 'scout'>, (e: LedgerEntry, d: StepDeps) => Promise<StepOutcome>> = {
  worktree: worktreeStep,
  test: testStep,
  fix: fixStep,
  verify: verifyStep,
  review: reviewStep,
  pr: prStep,
};

/** Run one step: log it, convert infrastructure errors into `failed` (with a retry budget) and never throw, except for fatal errors. */
async function guarded(s: Session, name: StepName, secrets: readonly string[]): Promise<StepOutcome> {
  const started = s.deps.now();
  s.events.append('step.started', { step: name });
  const key = s.runState.snapshot.current;
  try {
    let out: StepOutcome;
    if (name === 'scout') {
      out = await scoutStep(s.deps);
    } else {
      if (key === null) throw new Error(`step ${name} has no current entry`);
      out = await STEP_FNS[name](s.ledger.require(key), s.deps);
    }
    s.events.append('step.finished', { step: name, status: out.status, reason: out.reason, ms: s.deps.now() - started });
    s.last = out;
    return out;
  } catch (err) {
    if (isFatal(err)) {
      s.fatal = err as Error;
      s.events.append('step.fatal', { step: name, error: describeError(err, secrets) });
      s.last = { status: 'halted', reason: 'fatal' };
      return s.last;
    }
    const reason = describeError(err, secrets);
    const entry = key === null ? undefined : s.ledger.get(key);
    if (entry && !isTerminal(entry.state) && entry.state !== 'pr_opened') s.ledger.fail(entry.issueKey, reason, name);
    s.events.append('step.error', { step: name, issueKey: key, error: reason });
    s.last = { status: 'halted', reason: 'infrastructure_error', ...(key ? { key } : {}) };
    return s.last;
  }
}

function buildRuntime(s: Session, secrets: readonly string[]): OmegaRuntime {
  const tools = new ToolRegistry({ validateInput: false });
  for (const name of STEP_NAMES) {
    tools.register(
      tool({
        name: toolName(name),
        description: `Vigil pipeline step: ${name}. State lives in the ledger.`,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: async () => {
          const out = await guarded(s, name, secrets);
          return { status: out.status, ...(out.reason ? { reason: out.reason } : {}), ...(out.key ? { key: out.key } : {}) };
        },
      }),
    );
  }
  return new OmegaRuntime({ tools });
}

// ---------------------------------------------------------------------------------------------
// Sessions: startup, recovery, shutdown
// ---------------------------------------------------------------------------------------------

function recordingRun(base: Run, state: RunState): Run {
  return async (o) => {
    let pid: number | undefined;
    try {
      return await base({
        ...o,
        onSpawn: (p) => {
          pid = p;
          o.onSpawn?.(p);
          state.addPid(p);
        },
      });
    } finally {
      if (pid !== undefined) state.removePid(pid);
    }
  };
}

function formatRunId(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace(/:/g, '-')}Z`;
}

/** Kill process groups a dead run left behind (recorded in state.json). Returns the pids that were still alive. */
async function sweepOrphans(pids: readonly number[], o: WorkflowOptions): Promise<number[]> {
  const isAlive = o.isAlive ?? defaultIsAlive;
  const killGroup = o.killGroup ?? killProcessGroup;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const alive = pids.filter((p) => isAlive(p));
  for (const pid of alive) killGroup(pid, 'SIGTERM');
  if (alive.length > 0) await sleep(500);
  for (const pid of alive) if (isAlive(pid)) killGroup(pid, 'SIGKILL');
  return alive;
}

export async function openSession(o: WorkflowOptions, runId: string, once = false): Promise<Session> {
  const runsDir = join(o.cwd, 'runs');
  const runDir = join(runsDir, runId);
  const now = o.now ?? Date.now;
  const secrets = collectSecrets(o.env);

  const crashRequested = crashPointFromEnv(o.env);
  const ledger = Ledger.open({
    dir: runsDir,
    runId,
    budgetUsd: o.budgetUsd,
    maxPrs: o.maxPrs,
    now,
    isAlive: o.isAlive,
    ops: o.ops,
    onMidWrite: crashRequested === 'ledger_midwrite' ? () => fireCrashAt('ledger_midwrite', crashRequested) : undefined,
  });
  try {
    const { state, resumed } = RunState.openOrCreate(
      join(runDir, 'state.json'),
      { runId, target: o.target.name, startedAt: new Date(now()).toISOString(), once },
      o.ops,
    );
    const sweptPids = await sweepOrphans(state.snapshot.pids, o);
    state.clearPids();

    const checkouts = [join(o.cwd, '.work', o.target.name, '_repo'), ...ledger.entries().map((e) => join(o.cwd, e.worktree))].filter((p) =>
      existsSync(join(p, '.git')),
    );
    const locks = checkouts.length > 0 ? await cleanupLocks(checkouts, o.isGitAlive) : { removed: [], skippedBecauseGitIsRunning: false };

    const events = createEventLog({ file: join(runDir, 'events.jsonl'), secrets, now });
    const recovery: Recovery = {
      resumed,
      sweptPids,
      removedLocks: locks.removed,
      removedTemps: ledger.removedTemps,
      ledgerSource: ledger.loadedFrom,
    };
    events.append(resumed ? 'resume' : 'run.started', {
      runId,
      target: o.target.name,
      resumes: state.snapshot.resumes,
      current: state.snapshot.current,
      sweptPids,
      removedLocks: locks.removed,
      gitLocksSkipped: locks.skippedBecauseGitIsRunning,
      removedTemps: ledger.removedTemps,
      ledgerSource: ledger.loadedFrom,
    });

    const baseRun = recordingRun(o.run ?? runProcess, state);
    const deps: StepDeps = {
      target: o.target,
      cwd: o.cwd,
      runDir,
      ledger,
      runState: state,
      events,
      env: o.env,
      run: baseRun,
      tirion: o.tirion ?? ((t) => runTirion(t, { run: baseRun })),
      crash: crashRequested ? { crashAt: (point) => fireCrashAt(point, crashRequested) } : undefined,
      sonar: o.sonar,
      sonarOrg: o.sonarOrg,
      now,
      author: o.author ?? DEFAULT_AUTHOR,
      model: o.model ?? 'claude-sonnet-5-5',
      estimatedTirionCostUsd: o.estimatedTirionCostUsd ?? 0.5,
      sonarDeadlineMs: o.sonarDeadlineMs ?? 600_000,
      isTaken: o.isTaken,
      // Without an explicit hook, a GitHub fork gets the real opener; any other clone URL stops at
      // `verified`, as does a target configured with "openPr": false (rehearsal and demo targets).
      openPr:
        o.openPr ??
        (o.target.openPr === false || !forkRepoFromUrl(o.target.cloneUrl)
          ? undefined
          : createPrOpener({ target: o.target, cwd: o.cwd, run: baseRun, env: o.env })),
    };

    const cap = ledger.capsReached();
    if (cap) {
      const skipped = ledger.skipPending(o.target.name, cap);
      events.append('cap.reached', { cap, skipped });
    }
    return {
      runId,
      runDir,
      deps,
      ledger,
      runState: state,
      events,
      recovery,
      checkpointFile: join(runDir, 'checkpoint.json'),
      last: null,
      fatal: null,
    };
  } catch (err) {
    ledger.release();
    throw err;
  }
}

export function closeSession(s: Session, status: 'done' | 'halted'): void {
  s.runState.setStatus(status);
  s.events.append('run.finished', { status, spentUsd: s.ledger.run.spentUsd, prsOpened: s.ledger.run.prsOpened });
  try {
    writeReport({ runDir: s.runDir, cwd: s.deps.cwd, runId: s.runId, entries: s.ledger.entries(), run: s.ledger.run, secrets: collectSecrets(s.deps.env) });
  } catch (err) {
    // The report is derived data and can be regenerated; it must never hide the run's outcome.
    s.events.append('report.error', { error: describeError(err, collectSecrets(s.deps.env)) });
  }
  s.ledger.release();
}

export function abortSession(s: Session, err: unknown): void {
  s.events.append('run.aborted', { error: describeError(err, collectSecrets(s.deps.env)) });
  s.ledger.release();
}

// ---------------------------------------------------------------------------------------------
// Running and resuming
// ---------------------------------------------------------------------------------------------

interface SavedCheckpoint {
  version: 1;
  workflowId: string;
  runId: string;
  savedAt: string;
  checkpoint: AgentWorkflowCheckpoint;
}

const ENTRY_OUTCOMES = new Set(['pr_opened', 'verified', 'withheld', 'failed', 'skipped']);
/** After these outcomes the loop moves on to the next finding. */
const CONTINUE_AFTER = new Set<Outcome>(['pr_opened', 'withheld']);
const FINISHED_ENTRY = new Set(['pr_opened', 'withheld', 'failed', 'skipped']);

function summarize(s: Session): RunSummary {
  const key = s.runState.snapshot.current;
  const entry = key === null ? undefined : s.ledger.get(key);
  const base = { runId: s.runId, spentUsd: s.ledger.run.spentUsd, prsOpened: s.ledger.run.prsOpened };
  if (entry) {
    const outcome = ENTRY_OUTCOMES.has(entry.state) ? (entry.state as Outcome) : 'halted';
    const reason = entry.withheld?.reason ?? entry.failure?.reason ?? entry.skipReason ?? s.last?.reason;
    return { ...base, outcome, issueKey: entry.issueKey, ...(reason ? { reason } : {}) };
  }
  const reason = s.last?.reason;
  if (reason === 'budget' || reason === 'max_prs') return { ...base, outcome: 'cap_reached', reason };
  if (reason === 'no_candidate') return { ...base, outcome: 'no_candidate', reason };
  return { ...base, outcome: 'halted', ...(reason ? { reason } : {}) };
}

/** One pass of the Omega workflow: from the start, or continuing from a saved checkpoint. */
async function executePipeline(s: Session, o: WorkflowOptions, resumeFrom?: AgentWorkflowCheckpoint): Promise<RunSummary> {
  const secrets = collectSecrets(o.env);
  s.last = null;
  s.fatal = null;
  const runner = new AgentWorkflowRunner({
    runtime: buildRuntime(s, secrets),
    journal: false,
    durability: 'sync',
    onCheckpoint: async (checkpoint) => {
      const saved: SavedCheckpoint = {
        version: 1,
        workflowId: WORKFLOW_ID,
        runId: s.runId,
        savedAt: new Date(s.deps.now()).toISOString(),
        checkpoint,
      };
      atomicWriteJson(s.checkpointFile, saved, o.ops);
      fireCrashAt('checkpoint_saved', crashPointFromEnv(o.env));
      await o.afterCheckpoint?.(checkpoint);
    },
    onEvent: (ev) => {
      s.events.append('omega', { kind: ev.kind, nodeId: ev.nodeId, superstep: ev.superstep, attempt: ev.attempt, error: ev.error });
    },
  });
  const workflow = buildWorkflow();
  const input = { input: { target: o.target.name, runId: s.runId } };
  const out = resumeFrom ? await runner.resume(workflow, input, { checkpoint: resumeFrom }) : await runner.run(workflow, input);
  if (s.fatal) throw s.fatal;
  if (out.status !== 'succeeded') {
    const failed = out.steps.find((st) => st.error !== undefined);
    throw new Error(`Omega workflow ended ${out.status}${failed ? ` at ${failed.nodeId}: ${redactString(String(failed.error), secrets)}` : ''}`);
  }
  const summary = summarize(s);
  if (summary.issueKey && FINISHED_ENTRY.has(summary.outcome)) s.runState.setCurrent(null);
  return summary;
}

async function drive(s: Session, o: WorkflowOptions, once: boolean, resumeFrom?: AgentWorkflowCheckpoint): Promise<RunSummary[]> {
  const summaries: RunSummary[] = [];
  let checkpoint = resumeFrom;
  for (;;) {
    const summary = await executePipeline(s, o, checkpoint);
    checkpoint = undefined;
    summaries.push(summary);
    if (once || !CONTINUE_AFTER.has(summary.outcome)) return summaries;
  }
}

async function guardedSession<T>(s: Session, body: () => Promise<T>): Promise<T> {
  try {
    const result = await body();
    closeSession(s, 'done');
    return result;
  } catch (err) {
    // A fatal error halts the run for good; any other throw looks like a crash and stays resumable.
    if (s.fatal) closeSession(s, 'halted');
    else abortSession(s, err);
    throw err;
  }
}

/** Start a new run and process one finding (new, or one a previous run left unfinished). */
export async function runOnce(o: WorkflowOptions): Promise<RunSummary> {
  return (await startRun(o, true))[0];
}

/** Start a new run and keep going finding by finding until a cap, an empty queue or a stop. */
export async function runAll(o: WorkflowOptions): Promise<RunSummary[]> {
  return startRun(o, false);
}

async function startRun(o: WorkflowOptions, once: boolean): Promise<RunSummary[]> {
  const base = formatRunId((o.now ?? Date.now)());
  let runId = base;
  for (let n = 1; existsSync(join(o.cwd, 'runs', runId)); n++) runId = `${base}-${n}`;
  const s = await openSession(o, runId, once);
  return guardedSession(s, () => drive(s, o, once));
}

export interface ResumableRun {
  runId: string;
  target: string;
}

/** The newest run whose state.json still says `running` (it was killed or crashed mid-way). */
export function findResumableRun(cwd: string): ResumableRun | null {
  const runsDir = join(cwd, 'runs');
  if (!existsSync(runsDir)) return null;
  const names = readdirSync(runsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort((a, b) => compareStrings(b, a));
  for (const name of names) {
    const file = join(runsDir, name, 'state.json');
    if (!existsSync(file)) continue;
    const st = RunState.peek(file);
    if (st?.status === 'running') return { runId: st.runId, target: st.target };
  }
  return null;
}

/** Continue the newest interrupted run from its last Omega checkpoint. */
export async function resume(o: WorkflowOptions): Promise<RunSummary[]> {
  const found = findResumableRun(o.cwd);
  if (!found) return [{ runId: '', outcome: 'nothing_to_resume', spentUsd: 0, prsOpened: 0 }];
  if (found.target !== o.target.name) throw new Error(`run ${found.runId} belongs to target ${found.target}, not ${o.target.name}`);
  const s = await openSession(o, found.runId, false);
  return guardedSession(s, async () => {
    const saved = readJsonWithBackup<SavedCheckpoint>(s.checkpointFile)?.data;
    const unfinished = saved !== undefined && saved.workflowId === WORKFLOW_ID && saved.checkpoint.phase !== 'finished';
    // No checkpoint at all means nothing completed: start the pipeline again (every step is idempotent).
    const interrupted = unfinished || saved === undefined;
    const once = s.runState.snapshot.once === true;
    if (!interrupted && once) return [summarize(s)];
    return drive(s, o, once, unfinished ? saved.checkpoint : undefined);
  });
}
