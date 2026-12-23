import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { babysit } from './babysit.ts';
import type { BabysitSummary } from './babysit.ts';
import { ConfigError, loadEnv, loadTarget, resolveTargetPath } from './config.ts';
import { writeDashboard } from './dashboard.ts';
import type { Target } from './config.ts';
import { collectSecrets, createEventLog, redactString } from './events.ts';
import type { Author } from './git.ts';
import { Ledger, readJsonWithBackup } from './ledger.ts';
import type { LedgerData, RunCounters } from './ledger.ts';
import { mergeWhenGreen } from './merge.ts';
import { buildNotification, sendNotification } from './notify.ts';
import type { FetchFn, NotificationOptions } from './notify.ts';
import { runProcess } from './procs.ts';
import { createSonarClient } from './sonar.ts';
import { collectStatus, formatStatus } from './status.ts';
import { runTirion } from './tirion.ts';
import { compareStrings } from './util.ts';
import { watch, WATCH_DEFAULTS } from './watch.ts';
import { findResumableRun, resume, runAll, runOnce } from './workflow.ts';
import type { RunSummary, WorkflowOptions } from './workflow.ts';

export const DEFAULT_BUDGET_USD = 20;
export const DEFAULT_MAX_PRS = 3;

const DEFAULT_AUTHOR: Author = { name: 'Vigil', email: 'vigil@users.noreply.github.com' };
const DEFAULT_MODEL = 'claude-sonnet-5-5';
const DEFAULT_TIRION_COST_USD = 0.5;
const DEFAULT_SONAR_DEADLINE_MS = 600_000;
const TARGET_NAME = /^[A-Za-z0-9._-]+$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const USAGE = `usage:
  node src/cli.ts run --target <name> [--max-prs N] [--budget-usd N] [--once]
  node src/cli.ts resume
  node src/cli.ts watch --targets <a,b> [--interval-min N] [--max-hours N] [--budget-usd N] [--max-prs N] [--max-rounds N]
  node src/cli.ts babysit [--max-prs N] [--budget-usd N]
  node src/cli.ts merge
  node src/cli.ts status
  node src/cli.ts dashboard [--out <file>]
environment: SONAR_ORG, SONAR_TOKEN (required, except for status); VIGIL_MAX_PRS, VIGIL_BUDGET_USD, VIGIL_MODEL, VIGIL_NOTIFY_URL (optional)`;

export type CliCommand =
  | { kind: 'run'; target: string; maxPrs: number; budgetUsd: number; once: boolean }
  | { kind: 'resume' }
  | {
      kind: 'watch';
      targets: string[];
      intervalMinutes: number;
      maxHours: number;
      budgetUsd: number;
      maxPrs: number;
      maxRounds?: number;
    }
  | { kind: 'babysit'; maxPrs: number; budgetUsd: number }
  | { kind: 'merge' }
  | { kind: 'status' }
  | { kind: 'dashboard'; out: string };

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/** The flags each command accepts; anything else is a usage error. */
const COMMAND_FLAGS: Readonly<Record<string, readonly string[]>> = {
  run: ['target', 'max-prs', 'budget-usd', 'once'],
  resume: [],
  watch: ['targets', 'interval-min', 'max-hours', 'budget-usd', 'max-prs', 'max-rounds'],
  babysit: ['max-prs', 'budget-usd'],
  merge: [],
  status: [],
  dashboard: ['out'],
};

function positive(raw: string | undefined, fallback: number, name: string, integer: boolean): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || (integer && !Number.isInteger(n))) {
    throw new UsageError(`${name} must be a positive ${integer ? 'integer' : 'number'}`);
  }
  return n;
}

function targetName(raw: string, flag: string): string {
  if (!TARGET_NAME.test(raw)) throw new UsageError(`--${flag} may only contain letters, digits, dot, underscore and dash`);
  return raw;
}

/** Parse argv (without node and script). Flags beat environment variables, which beat defaults. */
export function parseCli(argv: readonly string[], env: Record<string, string | undefined> = {}): CliCommand {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        target: { type: 'string' },
        targets: { type: 'string' },
        'max-prs': { type: 'string' },
        'budget-usd': { type: 'string' },
        'interval-min': { type: 'string' },
        'max-hours': { type: 'string' },
        'max-rounds': { type: 'string' },
        out: { type: 'string' },
        once: { type: 'boolean' },
      },
    });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const [command, ...extra] = parsed.positionals;
  const v = parsed.values;
  if (extra.length > 0) throw new UsageError(`unexpected argument: ${extra[0]}`);
  if (command === undefined) throw new UsageError('missing command');
  if (!Object.hasOwn(COMMAND_FLAGS, command)) throw new UsageError(`unknown command: ${command}`);
  const allowed = COMMAND_FLAGS[command];
  const stray = Object.keys(v).find((flag) => !allowed.includes(flag));
  if (stray !== undefined) throw new UsageError(allowed.length === 0 ? `${command} takes no flags` : `--${stray} is not valid for ${command}`);

  const maxPrs = (): number => positive(v['max-prs'] ?? env.VIGIL_MAX_PRS, DEFAULT_MAX_PRS, 'max-prs', true);
  const budgetUsd = (): number => positive(v['budget-usd'] ?? env.VIGIL_BUDGET_USD, DEFAULT_BUDGET_USD, 'budget-usd', false);
  switch (command) {
    case 'resume':
    case 'merge':
    case 'status':
      return { kind: command };
    case 'dashboard':
      return { kind: 'dashboard', out: v.out ?? 'docs/index.html' };
    case 'babysit':
      return { kind: 'babysit', maxPrs: maxPrs(), budgetUsd: budgetUsd() };
    case 'watch': {
      if (!v.targets) throw new UsageError('--targets is required');
      const targets = [...new Set(v.targets.split(',').map((t) => targetName(t.trim(), 'targets')))];
      const rounds = v['max-rounds'];
      return {
        kind: 'watch',
        targets,
        intervalMinutes: positive(v['interval-min'], WATCH_DEFAULTS.intervalMinutes, 'interval-min', false),
        maxHours: positive(v['max-hours'], WATCH_DEFAULTS.maxHours, 'max-hours', false),
        budgetUsd: budgetUsd(),
        maxPrs: maxPrs(),
        ...(rounds === undefined || rounds === '' ? {} : { maxRounds: positive(rounds, 0, 'max-rounds', true) }),
      };
    }
    default: {
      if (!v.target) throw new UsageError('--target is required');
      return { kind: 'run', target: targetName(v.target, 'target'), maxPrs: maxPrs(), budgetUsd: budgetUsd(), once: v.once === true };
    }
  }
}

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface CliDeps {
  cwd: string;
  /** Replace the Sonar client, Tirion runner and friends (tests); real ones are built otherwise. */
  overrides?: Partial<WorkflowOptions>;
  loadTarget?: (path: string) => Target;
  /** Replace `fetch` for the notification webhook (tests). */
  fetch?: FetchFn;
}

/** Resolve after `ms` milliseconds; the default sleep of `watch`. */
export function sleepMs(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export function formatSummary(s: RunSummary, report?: string): string {
  const parts = [`run=${s.runId || '-'}`, `outcome=${s.outcome}`];
  if (s.issueKey) parts.push(`issue=${s.issueKey}`);
  if (s.reason) parts.push(`reason=${s.reason}`);
  parts.push(`spentUsd=${s.spentUsd.toFixed(2)}`, `prsOpened=${s.prsOpened}`);
  if (report) parts.push(`report=${report}`);
  return parts.join(' ');
}

/** 0 when every processed finding is fine, 1 when any was withheld or failed. */
export function exitCodeFor(summaries: readonly RunSummary[]): 0 | 1 {
  return summaries.some((s) => s.outcome === 'withheld' || s.outcome === 'failed') ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------
// Shared wiring
// ---------------------------------------------------------------------------------------------

interface Ctx {
  cwd: string;
  /** Environment handed to the work: everything except the webhook URL, which children never need. */
  env: Record<string, string | undefined>;
  io: CliIo;
  overrides: Partial<WorkflowOptions>;
  secrets: string[];
  emit: (write: (line: string) => void, line: string) => void;
  load: (name: string) => Target;
  options: (target: Target, budgetUsd: number, maxPrs: number) => WorkflowOptions;
  /** Send the end-of-command notification when VIGIL_NOTIFY_URL is set. Never throws, never prints the URL. */
  notify: (summaries: readonly RunSummary[], run: RunCounters, opts?: NotificationOptions) => Promise<void>;
}

/** `runs/<id>/report.html` when the run wrote one; the path is relative to the checkout. */
function reportHtmlOf(cwd: string, s: RunSummary): string | undefined {
  return s.runId && existsSync(join(cwd, 'runs', s.runId, 'report.html')) ? `runs/${s.runId}/report.html` : undefined;
}

/** The counters of the run behind a list of summaries (every summary of one run carries its running totals). */
function countersOf(summaries: readonly RunSummary[], budgetUsd: number, maxPrs: number): RunCounters {
  const last = summaries[summaries.length - 1];
  return { id: last.runId, budgetUsd, spentUsd: last.spentUsd, prsOpened: last.prsOpened, maxPrs };
}

/**
 * `watch` adds up the spend and PRs of every summary it gets, but the summaries of one run carry that run's
 * running totals. Turn them into what each one added, so a run is counted once.
 */
function increments(summaries: readonly RunSummary[]): RunSummary[] {
  let spent = 0;
  let prs = 0;
  return summaries.map((s) => {
    const added = { ...s, spentUsd: Math.round((s.spentUsd - spent) * 1e6) / 1e6, prsOpened: s.prsOpened - prs };
    spent = s.spentUsd;
    prs = s.prsOpened;
    return added;
  });
}

function freshRunId(cwd: string, nowMs: number, suffix: string): string {
  const base = `${new Date(nowMs).toISOString().slice(0, 19).replace(/:/g, '-')}Z-${suffix}`;
  let id = base;
  for (let n = 1; existsSync(join(cwd, 'runs', id)); n++) id = `${base}-${n}`;
  return id;
}

interface PullRequestPeek {
  run: RunCounters;
  /** Targets that have at least one `pr_opened` entry, in name order. */
  targets: string[];
}

/** A read-only look at the ledger; null when there is none. Takes no lock and writes nothing. */
function peekPullRequests(cwd: string): PullRequestPeek | null {
  const loaded = readJsonWithBackup<LedgerData>(join(cwd, 'runs', 'ledger.json'));
  if (loaded === null) return null;
  const names = Object.values(loaded.data.entries)
    .filter((e) => e.state === 'pr_opened')
    .map((e) => e.target);
  return { run: loaded.data.run, targets: [...new Set(names)].sort(compareStrings) };
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

async function runOrResume(c: Ctx, cmd: Extract<CliCommand, { kind: 'run' | 'resume' }>): Promise<number> {
  let name: string;
  if (cmd.kind === 'run') {
    name = cmd.target;
  } else {
    const found = findResumableRun(c.cwd);
    if (!found) {
      c.emit(c.io.out, formatSummary({ runId: '', outcome: 'nothing_to_resume', spentUsd: 0, prsOpened: 0 }));
      return 0;
    }
    name = found.target;
  }
  // A resumed run has no flags: caps come from the environment, as for a fresh run without flags.
  const budgetUsd = cmd.kind === 'run' ? cmd.budgetUsd : positive(c.env.VIGIL_BUDGET_USD, DEFAULT_BUDGET_USD, 'VIGIL_BUDGET_USD', false);
  const maxPrs = cmd.kind === 'run' ? cmd.maxPrs : positive(c.env.VIGIL_MAX_PRS, DEFAULT_MAX_PRS, 'VIGIL_MAX_PRS', true);
  const options = c.options(c.load(name), budgetUsd, maxPrs);
  const summaries = cmd.kind === 'resume' ? await resume(options) : cmd.once ? [await runOnce(options)] : await runAll(options);
  for (const s of summaries) c.emit(c.io.out, formatSummary(s, reportHtmlOf(c.cwd, s)));
  const counters = countersOf(summaries, budgetUsd, maxPrs);
  await c.notify(summaries, counters, { reportPath: `runs/${counters.id}/report.md` });
  return exitCodeFor(summaries);
}

async function watchCommand(c: Ctx, cmd: Extract<CliCommand, { kind: 'watch' }>, env: Record<string, string | undefined>): Promise<number> {
  // Every target must load before the night starts: a typo is a configuration error, not a night of failures.
  const loaded = new Map(cmd.targets.map((name) => [name, c.load(name)] as const));
  const collected: RunSummary[] = [];
  const keep = (summaries: RunSummary[]): RunSummary[] => {
    const added = increments(summaries);
    collected.push(...added);
    return added;
  };
  const night = await watch({
    cwd: c.cwd,
    targets: cmd.targets,
    intervalMinutes: cmd.intervalMinutes,
    maxHours: cmd.maxHours,
    budgetUsd: cmd.budgetUsd,
    maxPrs: cmd.maxPrs,
    maxRounds: cmd.maxRounds,
    now: c.overrides.now ?? Date.now,
    sleep: c.overrides.sleep ?? sleepMs,
    env,
    ops: c.overrides.ops,
    runTarget: async (name, caps) => keep(await runAll(c.options(loaded.get(name) as Target, caps.budgetUsd, caps.maxPrs))),
    resumeInterrupted: async () => {
      const found = findResumableRun(c.cwd);
      if (!found) return [];
      return keep(await resume(c.options(loaded.get(found.target) ?? c.load(found.target), cmd.budgetUsd, cmd.maxPrs)));
    },
  });
  c.emit(c.io.out, `watch stoppedBecause=${night.stoppedBecause} rounds=${night.rounds} spentUsd=${night.spentUsd.toFixed(2)} prsOpened=${night.prsOpened}`);
  for (const [name, stats] of Object.entries(night.perTarget)) {
    c.emit(c.io.out, `target=${name} runs=${stats.runs} failures=${stats.failures} skipped=${stats.skipped}`);
  }
  const counters: RunCounters = { id: 'watch', budgetUsd: cmd.budgetUsd, spentUsd: night.spentUsd, prsOpened: night.prsOpened, maxPrs: cmd.maxPrs };
  await c.notify(collected, counters, { night: true, reportPath: 'runs/watch/night.log' });
  return 0;
}

function babysitLine(s: BabysitSummary): string {
  return `babysit observed=${s.observed} green=${s.green} pending=${s.pending} repaired=${s.repaired} gaveUp=${s.gaveUp} spentUsd=${s.spentUsd.toFixed(2)}`;
}

async function babysitCommand(c: Ctx, cmd: Extract<CliCommand, { kind: 'babysit' }>): Promise<number> {
  const total: BabysitSummary = { observed: 0, green: 0, pending: 0, repaired: 0, gaveUp: 0, spentUsd: 0 };
  const names = peekPullRequests(c.cwd)?.targets ?? [];
  if (names.length === 0) {
    c.emit(c.io.out, babysitLine(total));
    return 0;
  }
  const targets = names.map((name) => c.load(name));
  const now = c.overrides.now ?? Date.now;
  const runId = freshRunId(c.cwd, now(), 'babysit');
  const runsDir = join(c.cwd, 'runs');
  const ledger = Ledger.open({ dir: runsDir, runId, budgetUsd: cmd.budgetUsd, maxPrs: cmd.maxPrs, now, isAlive: c.overrides.isAlive, ops: c.overrides.ops });
  try {
    const events = createEventLog({ file: join(runsDir, runId, 'events.jsonl'), secrets: c.secrets, now });
    const base = c.options(targets[0], cmd.budgetUsd, cmd.maxPrs);
    const run = base.run ?? runProcess;
    for (const target of targets) {
      const s = await babysit({
        cwd: c.cwd,
        runDir: join(runsDir, runId),
        target,
        env: c.env,
        ledger,
        events,
        run,
        sonar: base.sonar,
        sonarOrg: base.sonarOrg,
        tirion: base.tirion ?? ((t) => runTirion(t, { run })),
        now,
        author: base.author ?? DEFAULT_AUTHOR,
        model: base.model ?? DEFAULT_MODEL,
        maxPrs: cmd.maxPrs,
        estimatedTirionCostUsd: base.estimatedTirionCostUsd ?? DEFAULT_TIRION_COST_USD,
        sonarDeadlineMs: base.sonarDeadlineMs ?? DEFAULT_SONAR_DEADLINE_MS,
      });
      for (const key of Object.keys(total) as (keyof BabysitSummary)[]) total[key] += s[key];
    }
  } finally {
    ledger.release();
  }
  c.emit(c.io.out, babysitLine(total));
  await c.notify([], { id: runId, budgetUsd: cmd.budgetUsd, spentUsd: total.spentUsd, prsOpened: 0, maxPrs: cmd.maxPrs });
  return 0;
}

async function mergeCommand(c: Ctx): Promise<number> {
  const peek = peekPullRequests(c.cwd);
  if (peek === null || peek.targets.length === 0) {
    c.emit(c.io.out, 'merge checked=0 merged=0');
    return 0;
  }
  const targets = peek.targets.map((name) => c.load(name));
  // Merging spends nothing, so it works inside the run the ledger already holds and leaves its counters alone.
  const { id: runId, budgetUsd, maxPrs } = peek.run;
  if (!RUN_ID.test(runId)) throw new Error('the ledger run id is not a plain name');
  const runsDir = join(c.cwd, 'runs');
  const now = c.overrides.now ?? Date.now;
  const ledger = Ledger.open({ dir: runsDir, runId, budgetUsd, maxPrs, now, isAlive: c.overrides.isAlive, ops: c.overrides.ops });
  try {
    const events = createEventLog({ file: join(runsDir, runId, 'events.jsonl'), secrets: c.secrets, now });
    const base = c.options(targets[0], budgetUsd, maxPrs);
    for (const target of targets) {
      const s = await mergeWhenGreen({
        cwd: c.cwd,
        runDir: join(runsDir, runId),
        target,
        env: c.env,
        ledger,
        events,
        run: base.run ?? runProcess,
        sonar: base.sonar,
        now,
      });
      const refused = Object.entries(s.refused)
        .sort(([a], [b]) => compareStrings(a, b))
        .map(([reason, n]) => `${reason}:${n}`)
        .join(',');
      c.emit(c.io.out, `merge target=${target.name} checked=${s.checked} merged=${s.merged}${refused ? ` refused=${refused}` : ''}`);
    }
  } finally {
    ledger.release();
  }
  return 0;
}

/** Entry point; returns the process exit code: 0 ok, 1 withheld or failed, 2 usage or configuration error. */
export async function main(argv: readonly string[], env: Record<string, string | undefined>, io: CliIo, deps: CliDeps): Promise<number> {
  // Every line the CLI prints goes through here, so no credential can reach stdout or stderr.
  // The webhook URL is a credential too; it is listed first so it is replaced whole.
  const { VIGIL_NOTIFY_URL: rawUrl, ...workEnv } = env;
  const notifyUrl = rawUrl?.trim() ?? '';
  const secrets = [...(notifyUrl ? [notifyUrl] : []), ...collectSecrets(env)];
  const emit = (write: (line: string) => void, line: string): void => write(redactString(line, secrets));
  try {
    const cmd = parseCli(argv, env);
    if (cmd.kind === 'status') {
      // Read-only, and it needs no credentials.
      emit(io.out, formatStatus(collectStatus(deps.cwd, { env })));
      return 0;
    }
    if (cmd.kind === 'dashboard') {
      // Offline: reads only files under runs/, writes one HTML page, no credentials.
      const out = resolve(deps.cwd, cmd.out);
      writeDashboard({ root: deps.cwd, outFile: out, env });
      emit(io.out, `vigil: dashboard written to ${relative(deps.cwd, out)}`);
      return 0;
    }
    const read = deps.loadTarget ?? ((p: string) => loadTarget(p));
    const creds = loadEnv(env);
    const sonar = createSonarClient({ token: creds.sonarToken, organization: creds.sonarOrg });
    const overrides = deps.overrides ?? {};
    const ctx: Ctx = {
      cwd: deps.cwd,
      env: workEnv,
      io,
      overrides,
      secrets,
      emit,
      load: (name) => read(resolveTargetPath(join(deps.cwd, 'targets'), name)),
      options: (target, budgetUsd, maxPrs) => ({
        cwd: deps.cwd,
        target,
        env: workEnv,
        budgetUsd,
        maxPrs,
        sonar,
        sonarOrg: creds.sonarOrg,
        model: env.VIGIL_MODEL || undefined,
        ...overrides,
      }),
      notify: async (summaries, run, opts) => {
        if (notifyUrl === '') return;
        const result = await sendNotification(notifyUrl, buildNotification(summaries, run, opts), deps.fetch ?? (fetch as FetchFn), { secrets });
        if (!result.ok) emit(io.err, `vigil: notification not sent: ${result.error}`);
      },
    };
    switch (cmd.kind) {
      case 'watch':
        return await watchCommand(ctx, cmd, env);
      case 'babysit':
        return await babysitCommand(ctx, cmd);
      case 'merge':
        return await mergeCommand(ctx);
      default:
        return await runOrResume(ctx, cmd);
    }
  } catch (err) {
    if (err instanceof UsageError || err instanceof ConfigError) {
      emit(io.err, `${err.message}\n${USAGE}`);
      return 2;
    }
    emit(io.err, `vigil: ${(err as Error).name}: ${(err as Error).message}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), process.env, { out: console.log, err: console.error }, { cwd: process.cwd() });
}
