import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

export interface ProcResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  /** True when the head of stdout or stderr was dropped to honour the output cap. */
  truncated: boolean;
}

export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  detached: boolean;
  stdio: ['ignore', 'pipe', 'pipe'];
}

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;
export type KillGroupFn = (pid: number, signal: NodeJS.Signals) => boolean;

export interface RunOptions {
  command: readonly string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  /** Per-stream cap in characters. The tail is kept because test summaries come last. */
  maxOutputChars?: number;
  /** Delay between SIGTERM and SIGKILL after a timeout. */
  killGraceMs?: number;
  spawn?: SpawnFn;
  killGroup?: KillGroupFn;
  /** Called once with the group leader pid so callers can record it for the orphan sweep. */
  onSpawn?: (pid: number) => void;
}

export type Run = (opts: RunOptions) => Promise<ProcResult>;

export const DEFAULT_TIMEOUT_MS = 300_000;
export const DEFAULT_MAX_OUTPUT_CHARS = 1_000_000;
export const DEFAULT_KILL_GRACE_MS = 2_000;

/** Signal the whole process group of `pid`. Returns false when the group no longer exists. */
export function killProcessGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Environment for children: TMPDIR is pinned (never /tmp) and the extras win. */
export function buildChildEnv(
  base: Record<string, string | undefined>,
  tmpDir: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return { ...base, TMPDIR: tmpDir, ...extra };
}

class CappedBuffer {
  private text = '';
  truncated = false;
  private readonly cap: number;

  constructor(cap: number) {
    this.cap = cap;
  }

  push(chunk: Buffer | string): void {
    this.text += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (this.text.length > this.cap) {
      this.text = this.text.slice(this.text.length - this.cap);
      this.truncated = true;
    }
  }

  toString(): string {
    return this.text;
  }
}

/**
 * Run a command in its own process group. On timeout the whole group gets SIGTERM, then SIGKILL
 * after a grace period. Always resolves; spawn failures come back as exitCode null with the
 * message in stderr.
 */
export function runProcess(opts: RunOptions): Promise<ProcResult> {
  const spawnFn: SpawnFn = opts.spawn ?? (spawn as unknown as SpawnFn);
  const killGroup = opts.killGroup ?? killProcessGroup;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const graceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const cap = opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const [cmd, ...args] = opts.command;

  return new Promise<ProcResult>((resolve) => {
    const out = new CappedBuffer(cap);
    const err = new CappedBuffer(cap);
    let timedOut = false;
    let settled = false;
    let termTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;

    const finish = (exitCode: number | null, signal: string | null, extraStderr = ''): void => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      clearTimeout(forceTimer);
      if (extraStderr) err.push(extraStderr);
      resolve({
        exitCode,
        signal,
        timedOut,
        stdout: out.toString(),
        stderr: err.toString(),
        truncated: out.truncated || err.truncated,
      });
    };

    if (!cmd) {
      finish(null, null, 'empty command');
      return;
    }

    let child: ChildProcess;
    try {
      child = spawnFn(cmd, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      finish(null, null, `spawn failed: ${(e as Error).message}`);
      return;
    }

    const pid = child.pid;
    if (pid !== undefined) opts.onSpawn?.(pid);

    child.stdout?.on('data', (d: Buffer | string) => out.push(d));
    child.stderr?.on('data', (d: Buffer | string) => err.push(d));
    child.on('error', (e: Error) => finish(null, null, `spawn failed: ${e.message}`));
    child.on('close', (code: number | null, signal: string | null) => {
      // Best effort: nothing from this group may outlive the command.
      if (pid !== undefined) killGroup(pid, 'SIGKILL');
      finish(code, signal);
    });

    termTimer = setTimeout(() => {
      timedOut = true;
      if (pid !== undefined) killGroup(pid, 'SIGTERM');
      killTimer = setTimeout(() => {
        if (pid !== undefined) killGroup(pid, 'SIGKILL');
        // A grandchild may still hold the pipes open; do not wait for them forever.
        forceTimer = setTimeout(() => finish(null, 'SIGKILL'), graceMs);
      }, graceMs);
    }, timeoutMs);
  });
}
