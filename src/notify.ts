import { redactString } from './events.ts';
import type { RunCounters } from './ledger.ts';
import type { RunSummary } from './workflow.ts';

export const NOTIFY_TIMEOUT_MS = 10_000;
/** Discord rejects messages over 2000 characters; stay well below it. */
const MAX_TEXT_LENGTH = 1800;

export interface Notification {
  text: string;
}

export interface NotificationOptions {
  reportPath?: string;
  /** The message comes from an unattended `watch` night rather than a single run. */
  night?: boolean;
}

export interface NotifyResult {
  ok: boolean;
  skipped?: boolean;
  error?: string;
}

export interface FetchInit {
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  redirect: 'error';
}

/** The slice of `fetch` this module needs; the global `fetch` satisfies it. */
export type FetchFn = (url: string, init: FetchInit) => Promise<{ ok: boolean; status: number }>;

export interface SendOptions {
  timeoutMs?: number;
  /** Extra values to redact from the text (the webhook URL itself is always redacted). */
  secrets?: readonly string[];
}

/** Replace control characters (newlines included) by spaces so untrusted text stays on one line. */
function singleLine(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f ? ' ' : ch;
  }
  return out;
}

function usd(n: number): string {
  return `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`;
}

function count(summaries: readonly RunSummary[], ...outcomes: RunSummary['outcome'][]): number {
  return summaries.filter((s) => outcomes.includes(s.outcome)).length;
}

/** A short plain-text message: findings verified, withheld and failed, PRs opened, spend and the report path. */
export function buildNotification(summaries: readonly RunSummary[], run: RunCounters, opts: NotificationOptions = {}): Notification {
  // A finding that reached a PR was verified first.
  const verified = count(summaries, 'verified', 'pr_opened');
  const withheld = count(summaries, 'withheld');
  const failed = count(summaries, 'failed');
  const halted = count(summaries, 'halted');
  const lines = [
    `${opts.night ? 'Vigil night run' : 'Vigil run'} finished: ${verified} verified, ${withheld} withheld, ${failed} failed${halted > 0 ? `, ${halted} halted` : ''}.`,
    `PRs opened: ${run.prsOpened}. Spend: ${usd(run.spentUsd)} of ${usd(run.budgetUsd)}.`,
  ];
  const report = opts.reportPath === undefined ? '' : singleLine(opts.reportPath).trim();
  if (report !== '') lines.push(`Report: ${report}`);
  return { text: lines.join('\n') };
}

class NotifyTimeoutError extends Error {
  constructor(ms: number) {
    super(`timed out after ${ms} ms`);
    this.name = 'NotifyTimeoutError';
  }
}

const SAFE_TOKEN = /^[A-Za-z0-9_.]{1,40}$/;

function safeToken(v: unknown): string | undefined {
  return typeof v === 'string' && SAFE_TOKEN.test(v) ? v : undefined;
}

/** Describe a failure from its class and error code only: messages of network errors can embed the URL. */
function describeFailure(err: unknown): string {
  if (err instanceof NotifyTimeoutError) return err.message;
  const obj = typeof err === 'object' && err !== null ? (err as { name?: unknown; cause?: unknown }) : {};
  const cause = typeof obj.cause === 'object' && obj.cause !== null ? (obj.cause as { code?: unknown }) : {};
  return `network error: ${safeToken(cause.code) ?? safeToken(obj.name) ?? 'unknown'}`;
}

async function post(url: string, body: string, fetchFn: FetchFn, timeoutMs: number): Promise<NotifyResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Reject first: aborting can make the request itself reject synchronously, and that must not win.
      reject(new NotifyTimeoutError(timeoutMs));
      controller.abort();
    }, timeoutMs);
  });
  try {
    const res = await Promise.race([
      fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: controller.signal,
        redirect: 'error',
      }),
      timeout,
    ]);
    if (res.ok) return { ok: true };
    return { ok: false, error: `webhook responded with HTTP ${Number.isInteger(res.status) ? res.status : 'error'}` };
  } catch (err) {
    return { ok: false, error: describeFailure(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST the notification to an incoming webhook. Never throws and never puts the URL (a secret) in
 * its result. The body carries the text as both `text` (Slack style) and `content` (Discord style).
 */
export async function sendNotification(
  url: string | undefined,
  payload: Notification,
  fetchFn: FetchFn,
  opts: SendOptions = {},
): Promise<NotifyResult> {
  try {
    const target = (url ?? '').trim();
    if (target === '') return { ok: true, skipped: true };
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      return { ok: false, error: 'webhook url is not a valid url' };
    }
    if (parsed.protocol !== 'https:') return { ok: false, error: 'webhook url must use https' };
    const text = redactString(String(payload.text), [target, parsed.href, ...(opts.secrets ?? [])]).slice(0, MAX_TEXT_LENGTH);
    return await post(target, JSON.stringify({ text, content: text }), fetchFn, opts.timeoutMs ?? NOTIFY_TIMEOUT_MS);
  } catch (err) {
    return { ok: false, error: describeFailure(err) };
  }
}
