import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, loadEnv, loadTarget, resolveTargetPath } from './config.ts';
import type { Target } from './config.ts';
import { collectSecrets, redactString } from './events.ts';
import { createSonarClient } from './sonar.ts';
import { findResumableRun, resume, runAll, runOnce } from './workflow.ts';
import type { RunSummary, WorkflowOptions } from './workflow.ts';

export const DEFAULT_BUDGET_USD = 20;
export const DEFAULT_MAX_PRS = 3;

export const USAGE = `usage:
  node src/cli.ts run --target <name> [--max-prs N] [--budget-usd N] [--once]
  node src/cli.ts resume
environment: SONAR_ORG, SONAR_TOKEN (required); VIGIL_MAX_PRS, VIGIL_BUDGET_USD, VIGIL_MODEL (optional)`;

export type CliCommand =
  | { kind: 'run'; target: string; maxPrs: number; budgetUsd: number; once: boolean }
  | { kind: 'resume' };

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

function positive(raw: string | undefined, fallback: number, name: string, integer: boolean): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || (integer && !Number.isInteger(n))) {
    throw new UsageError(`${name} must be a positive ${integer ? 'integer' : 'number'}`);
  }
  return n;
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
        'max-prs': { type: 'string' },
        'budget-usd': { type: 'string' },
        once: { type: 'boolean' },
      },
    });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const [command, ...extra] = parsed.positionals;
  const v = parsed.values;
  if (extra.length > 0) throw new UsageError(`unexpected argument: ${extra[0]}`);
  if (command === 'resume') {
    if (Object.keys(v).length > 0) throw new UsageError('resume takes no flags');
    return { kind: 'resume' };
  }
  if (command !== 'run') throw new UsageError(command === undefined ? 'missing command' : `unknown command: ${command}`);
  if (!v.target) throw new UsageError('--target is required');
  if (!/^[A-Za-z0-9._-]+$/.test(v.target)) throw new UsageError('--target may only contain letters, digits, dot, underscore and dash');
  return {
    kind: 'run',
    target: v.target,
    maxPrs: positive(v['max-prs'] ?? env.VIGIL_MAX_PRS, DEFAULT_MAX_PRS, 'max-prs', true),
    budgetUsd: positive(v['budget-usd'] ?? env.VIGIL_BUDGET_USD, DEFAULT_BUDGET_USD, 'budget-usd', false),
    once: v.once === true,
  };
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
}

export function formatSummary(s: RunSummary): string {
  const parts = [`run=${s.runId || '-'}`, `outcome=${s.outcome}`];
  if (s.issueKey) parts.push(`issue=${s.issueKey}`);
  if (s.reason) parts.push(`reason=${s.reason}`);
  parts.push(`spentUsd=${s.spentUsd.toFixed(2)}`, `prsOpened=${s.prsOpened}`);
  return parts.join(' ');
}

/** 0 when every processed finding is fine, 1 when any was withheld or failed. */
export function exitCodeFor(summaries: readonly RunSummary[]): 0 | 1 {
  return summaries.some((s) => s.outcome === 'withheld' || s.outcome === 'failed') ? 1 : 0;
}

/** Entry point; returns the process exit code: 0 ok, 1 withheld or failed, 2 usage or configuration error. */
export async function main(argv: readonly string[], env: Record<string, string | undefined>, io: CliIo, deps: CliDeps): Promise<number> {
  // Every line the CLI prints goes through here, so no credential can reach stdout or stderr.
  const secrets = collectSecrets(env);
  const emit = (write: (line: string) => void, line: string): void => write(redactString(line, secrets));
  try {
    const cmd = parseCli(argv, env);
    const read = deps.loadTarget ?? ((p: string) => loadTarget(p));
    const creds = loadEnv(env);
    let targetName: string;
    if (cmd.kind === 'run') {
      targetName = cmd.target;
    } else {
      const found = findResumableRun(deps.cwd);
      if (!found) {
        emit(io.out, formatSummary({ runId: '', outcome: 'nothing_to_resume', spentUsd: 0, prsOpened: 0 }));
        return 0;
      }
      targetName = found.target;
    }
    const target = read(resolveTargetPath(join(deps.cwd, 'targets'), targetName));
    const options: WorkflowOptions = {
      cwd: deps.cwd,
      target,
      env,
      // A resumed run has no flags: caps come from the environment, as for a fresh run without flags.
      budgetUsd: cmd.kind === 'run' ? cmd.budgetUsd : positive(env.VIGIL_BUDGET_USD, DEFAULT_BUDGET_USD, 'VIGIL_BUDGET_USD', false),
      maxPrs: cmd.kind === 'run' ? cmd.maxPrs : positive(env.VIGIL_MAX_PRS, DEFAULT_MAX_PRS, 'VIGIL_MAX_PRS', true),
      sonar: createSonarClient({ token: creds.sonarToken, organization: creds.sonarOrg }),
      sonarOrg: creds.sonarOrg,
      model: env.VIGIL_MODEL || undefined,
      ...deps.overrides,
    };
    const summaries = cmd.kind === 'resume' ? await resume(options) : cmd.once ? [await runOnce(options)] : await runAll(options);
    for (const s of summaries) emit(io.out, formatSummary(s));
    return exitCodeFor(summaries);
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
