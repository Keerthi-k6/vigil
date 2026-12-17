import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { runProcess } from './procs.ts';
import type { ProcResult, Run } from './procs.ts';

export type { Run };

export interface Author {
  name: string;
  email: string;
}

export interface WorktreeInfo {
  path: string;
  head: string;
  branch: string | null;
}

export interface NameStatus {
  status: string;
  path: string;
  oldPath?: string;
}

export class GitError extends Error {
  args: string[];
  result: ProcResult;
  constructor(args: string[], result: ProcResult) {
    const detail = (result.stderr || result.stdout).trim().split('\n').slice(-3).join(' | ');
    super(`git ${args.join(' ')} failed (exit ${result.exitCode}): ${detail}`);
    this.name = 'GitError';
    this.args = args;
    this.result = result;
  }
}

const GIT_TIMEOUT_MS = 120_000;

function gitEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...extra };
}

async function git(
  cwd: string,
  args: string[],
  run: Run,
  env: Record<string, string | undefined> = {},
): Promise<string> {
  const result = await run({ command: ['git', ...args], cwd, env: gitEnv(env), timeoutMs: GIT_TIMEOUT_MS });
  if (result.exitCode !== 0) throw new GitError(args, result);
  return result.stdout;
}

export async function revParse(cwd: string, ref: string, run: Run = runProcess): Promise<string> {
  return (await git(cwd, ['rev-parse', '--verify', `${ref}^{commit}`], run)).trim();
}

/** True when `branch` exists and points anywhere other than `base` (a leftover at base is not work). */
export async function branchHasCommits(cwd: string, branch: string, base: string, run: Run = runProcess): Promise<boolean> {
  if (!(await branchExists(cwd, branch, run))) return false;
  // The base ref must resolve. A shallow or single-branch clone without it would otherwise mark
  // every leftover branch "taken" and silently skip its findings.
  const baseOk = await run({
    command: ['git', 'rev-parse', '--verify', '--quiet', base],
    cwd,
    env: gitEnv(),
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (baseOk.exitCode !== 0) return false; // cannot tell: fail open, the worktree step reports divergence visibly
  const result = await run({
    command: ['git', 'rev-list', '--count', `${base}..${branch}`],
    cwd,
    env: gitEnv(),
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) return true; // base resolves but the count failed: assume taken
  return Number(result.stdout.trim()) > 0;
}

export async function branchExists(cwd: string, branch: string, run: Run = runProcess): Promise<boolean> {
  const result = await run({
    command: ['git', 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
    cwd,
    env: gitEnv(),
    timeoutMs: GIT_TIMEOUT_MS,
  });
  return result.exitCode === 0;
}

/** Create (or reset) `branch` at `baseSha` and check it out in a new worktree at `path`. */
export async function worktreeAdd(
  repo: string,
  path: string,
  branch: string,
  baseSha: string,
  run: Run = runProcess,
): Promise<void> {
  await git(repo, ['worktree', 'add', '--force', '-B', branch, path, baseSha], run);
}

export async function worktreeRemove(repo: string, path: string, run: Run = runProcess): Promise<void> {
  await git(repo, ['worktree', 'remove', '--force', path], run);
}

export async function worktreePrune(repo: string, run: Run = runProcess): Promise<void> {
  await git(repo, ['worktree', 'prune'], run);
}

/** Parse `git worktree list --porcelain` output. */
export function parseWorktreeList(text: string): WorktreeInfo[] {
  const out: WorktreeInfo[] = [];
  for (const block of text.split(/\n\s*\n/)) {
    const info: WorktreeInfo = { path: '', head: '', branch: null };
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) info.path = line.slice('worktree '.length);
      else if (line.startsWith('HEAD ')) info.head = line.slice('HEAD '.length);
      else if (line.startsWith('branch ')) info.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
    }
    if (info.path) out.push(info);
  }
  return out;
}

export async function worktreeList(repo: string, run: Run = runProcess): Promise<WorktreeInfo[]> {
  return parseWorktreeList(await git(repo, ['worktree', 'list', '--porcelain'], run));
}

/** Discard all tracked changes and untracked files so the tree equals `sha`. */
export async function resetAndClean(cwd: string, sha: string, run: Run = runProcess): Promise<void> {
  await git(cwd, ['reset', '--hard', sha], run);
  await git(cwd, ['clean', '-fd'], run);
}

/** Parse `git diff --name-status -M` output into structured entries. */
export function parseNameStatus(text: string): NameStatus[] {
  const out: NameStatus[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const [status, first, second] = line.split('\t');
    const code = status[0];
    if ((code === 'R' || code === 'C') && second !== undefined) {
      out.push({ status: code, path: second, oldPath: first });
    } else if (first !== undefined) {
      out.push({ status: code, path: first });
    }
  }
  return out;
}

export async function diffNameStatus(cwd: string, from: string, to: string, run: Run = runProcess): Promise<NameStatus[]> {
  return parseNameStatus(await git(cwd, ['diff', '--name-status', '-M', '--no-color', from, to], run));
}

export async function diffNames(cwd: string, from: string, to: string, run: Run = runProcess): Promise<string[]> {
  const out = await git(cwd, ['diff', '--name-only', '--no-renames', from, to], run);
  return out.split('\n').filter((l) => l.trim() !== '');
}

export function withTrailers(message: string, trailers: readonly string[]): string {
  return trailers.length === 0 ? message : `${message.trimEnd()}\n\n${trailers.join('\n')}`;
}

/**
 * Stage everything except the optional `exclude` pathspecs and commit as `author`, adding
 * `trailers` (e.g. `key: value`) to the message. Returns the new commit sha.
 */
export async function commitAs(
  cwd: string,
  message: string,
  author: Author,
  run: Run = runProcess,
  exclude: string[] = [],
  trailers: string[] = [],
): Promise<string> {
  const env = {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: author.name,
    GIT_COMMITTER_EMAIL: author.email,
  };
  await git(cwd, ['add', '-A'], run, env);
  if (exclude.length > 0) await git(cwd, ['reset', '-q', '--', ...exclude], run, env);
  await git(cwd, ['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', withTrailers(message, trailers)], run, env);
  return revParse(cwd, 'HEAD', run);
}

/** Resolve the real git dir of a checkout (`.git` is a file inside linked worktrees). */
export function resolveGitDir(checkout: string): string {
  const dotGit = join(checkout, '.git');
  if (statSync(dotGit).isDirectory()) return dotGit;
  // `\s*(\S.*)` never overlaps; the second branch keeps whitespace-only pointers matching as before.
  const m = /^gitdir:(?:\s*(\S.*)|(.+))$/m.exec(readFileSync(dotGit, 'utf8'));
  if (!m) throw new Error(`unrecognised .git file in ${checkout}`);
  const target = (m[1] ?? m[2]).trim();
  return isAbsolute(target) ? target : resolve(checkout, target);
}

function collectLocks(dir: string, found: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'objects') collectLocks(full, found);
    } else if (entry.name.endsWith('.lock')) {
      found.push(full);
    }
  }
}

/** True when any git process is running (conservative owner check used before deleting locks). */
export async function anyGitProcessAlive(run: Run = runProcess): Promise<boolean> {
  const result = await run({ command: ['pgrep', '-x', 'git'], timeoutMs: 10_000 });
  return result.exitCode === 0;
}

export interface LockCleanup {
  removed: string[];
  skippedBecauseGitIsRunning: boolean;
}

/**
 * Remove stale `*.lock` files (index.lock, shallow.lock, HEAD.lock, ref locks) from the git dirs of
 * the given checkouts and, for linked worktrees, the shared common dir. Nothing is touched while a
 * git process is alive, because it might own the lock.
 */
export async function cleanupLocks(
  checkouts: string[],
  isGitAlive: () => Promise<boolean> = () => anyGitProcessAlive(),
): Promise<LockCleanup> {
  if (await isGitAlive()) return { removed: [], skippedBecauseGitIsRunning: true };
  const dirs = new Set<string>();
  for (const checkout of checkouts) {
    const gitDir = resolveGitDir(checkout);
    dirs.add(gitDir);
    if (!statSync(join(checkout, '.git')).isDirectory()) dirs.add(dirname(dirname(gitDir)));
  }
  const all: string[] = [];
  for (const d of dirs) collectLocks(d, all);
  const found = [...new Set(all)].sort((a, b) => a.localeCompare(b));
  for (const f of found) rmSync(f, { force: true });
  return { removed: found, skippedBecauseGitIsRunning: false };
}
