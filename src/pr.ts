import { join } from 'node:path';
import { crashAt, crashPointFromEnv } from './crash.ts';
import type { Target } from './config.ts';
import { revParse } from './git.ts';
import type { LedgerEntry } from './ledger.ts';
import type { Run } from './procs.ts';
import type { PrResult } from './steps.ts';
import type { Receipt } from './verifier.ts';

export type { PrResult };

export interface PrDeps {
  target: Target;
  /** Repository root; the clone lives in `.work/<target>/_repo`. */
  cwd: string;
  run: Run;
  /** `owner/name` of the fork; derived from `target.cloneUrl` when absent. */
  fork?: string;
  /** Environment for gh and git. The push and PR credentials live here and never reach Tirion. */
  env?: Record<string, string | undefined>;
}

export class PrRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PrRefusedError';
  }
}

const NETWORK_TIMEOUT_MS = 120_000;

/** `owner/name` from a GitHub clone URL (https or ssh form), or null for anything else. */
export function forkRepoFromUrl(url: string): string | null {
  const host = url.indexOf('github.com');
  if (host === -1) return null;
  let rest = url.slice(host + 'github.com'.length);
  if (rest[0] !== '/' && rest[0] !== ':') return null;
  rest = rest.slice(1);
  while (rest.endsWith('/')) rest = rest.slice(0, -1);
  if (rest.endsWith('.git')) rest = rest.slice(0, -4);
  const parts = rest.split('/');
  return parts.length === 2 && parts[0] !== '' && parts[1] !== '' ? rest : null;
}

export function prTitle(target: Target, e: LedgerEntry): string {
  return `${target.contribution.titlePrefix}Fix ${e.rule} in ${e.file}`;
}

function failedChecks(r: Receipt): string {
  return Object.entries(r.checks)
    .map(([name, c]) => `- ${c.ok ? '✅' : '❌'} ${name}`)
    .join('\n');
}

/** PR body: what was found, the evidence in short, and the commit trailers. */
export function prBody(target: Target, e: LedgerEntry, r: Receipt): string {
  const lines = [
    `Sonar ${e.rule} at \`${e.file}${e.line === null ? '' : `:${e.line}`}\`: ${e.message}`,
    '',
    '## Evidence',
    '',
    failedChecks(r),
    '',
    `Base \`${r.baseSha}\`, patch \`${r.patchSha}\`.`,
    '',
    '```diff',
    r.oneLineDiff,
    '```',
  ];
  if (target.contribution.commitTrailers.length > 0) lines.push('', ...target.contribution.commitTrailers);
  return `${lines.join('\n')}\n`;
}

function numberFromUrl(url: string): number | null {
  const marker = '/pull/';
  const at = url.lastIndexOf(marker);
  if (at === -1) return null;
  const n = Number(url.slice(at + marker.length).split(/[^0-9]/, 1)[0]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * The only code that pushes. Refuses unless the receipt passes and its patch is the branch head;
 * looks the PR up before creating it; pushes only when the remote branch is absent or behind.
 */
export function createPrOpener(d: PrDeps): (entry: LedgerEntry, receipt: Receipt) => Promise<PrResult> {
  const crash = crashPointFromEnv(d.env); // once-per-process latch inside crashAt

  const fork = d.fork ?? forkRepoFromUrl(d.target.cloneUrl);
  const repo = join(d.cwd, '.work', d.target.name, '_repo');

  async function exec(cwd: string, command: string[], okCodes: readonly number[] = [0]): Promise<string> {
    const r = await d.run({ command, cwd, env: { ...(d.env ?? process.env), GIT_TERMINAL_PROMPT: '0' }, timeoutMs: NETWORK_TIMEOUT_MS });
    if (r.exitCode === null || !okCodes.includes(r.exitCode)) {
      throw new Error(`${command.slice(0, 3).join(' ')} failed (exit ${r.exitCode}): ${r.stderr.trim().split('\n').slice(-2).join(' | ')}`);
    }
    return r.stdout;
  }

  async function lookup(branch: string): Promise<PrResult | null> {
    const out = await exec(repo, ['gh', 'pr', 'list', '--repo', fork as string, '--head', branch, '--state', 'all', '--json', 'number,url']);
    const list = JSON.parse(out || '[]') as { number: number; url: string }[];
    return list.length > 0 ? { number: list[0].number, url: list[0].url } : null;
  }

  async function pushIfNeeded(branch: string, patchSha: string): Promise<boolean> {
    const remote = (await exec(repo, ['git', 'ls-remote', 'origin', `refs/heads/${branch}`])).trim().split(/\s+/)[0];
    if (remote === patchSha) return false;
    if (remote) {
      // Present but different: only a branch that is behind (an ancestor of the patch) may be advanced.
      const behind = await d.run({ command: ['git', 'merge-base', '--is-ancestor', remote, patchSha], cwd: repo, timeoutMs: NETWORK_TIMEOUT_MS });
      if (behind.exitCode !== 0) throw new PrRefusedError('remote branch diverged from the patch');
    }
    await exec(repo, ['git', 'push', 'origin', `${branch}:refs/heads/${branch}`]);
    return true;
  }

  return async (entry, receipt) => {
    if (fork === null) throw new PrRefusedError('no GitHub fork could be derived from cloneUrl');
    if (receipt.verdict !== 'pass') throw new PrRefusedError('receipt verdict is not pass');
    const head = await revParse(repo, entry.branch, d.run);
    if (receipt.patchSha !== head || entry.patchSha !== head) throw new PrRefusedError('receipt patchSha is not the branch head');

    const existing = await lookup(entry.branch);
    if (existing) return existing;
    await pushIfNeeded(entry.branch, head);
    crashAt('patch_pushed', crash);
    const out = await exec(repo, [
      'gh', 'pr', 'create',
      '--repo', fork,
      '--head', entry.branch,
      '--base', d.target.baseBranch,
      '--title', prTitle(d.target, entry),
      '--body', prBody(d.target, entry, receipt),
    ]);
    const url = out.trim().split('\n').pop() ?? '';
    const number = numberFromUrl(url);
    if (number === null) {
      // The PR may exist even though its URL was unreadable; the lookup is authoritative.
      const found = await lookup(entry.branch);
      if (found) return found;
      throw new Error('gh pr create returned no pull request URL');
    }
    return { number, url };
  };
}
