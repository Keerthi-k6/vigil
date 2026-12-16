export const SONAR_HOST = 'https://sonarqube.us';

export type FetchFn = (url: string, init?: { headers?: Record<string, string> }) => Promise<FetchResponse>;

export interface FetchResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export interface SonarIssue {
  key: string;
  rule: string;
  severity: string;
  type: string;
  status: string;
  /** Path relative to the project, with the `<projectKey>:` prefix removed. */
  file: string;
  line: number | null;
  message: string;
}

export interface QualityGate {
  status: string;
  failedConditions: string[];
}

export interface CeTask {
  id: string;
  status: string;
  analysisId: string | null;
  errorMessage: string | null;
}

export interface SonarClientOptions {
  token: string;
  organization: string;
  host?: string;
  fetch?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  retries?: number;
  backoffMs?: number;
}

export interface WaitOptions {
  deadlineMs: number;
  intervalMs?: number;
}

export class SonarAuthError extends Error {
  status: number;
  constructor(status: number) {
    super(`Sonar rejected the credentials (HTTP ${status})`);
    this.name = 'SonarAuthError';
    this.status = status;
  }
}

export class SonarUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SonarUnavailableError';
  }
}

export class SonarTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SonarTimeoutError';
  }
}

const MAX_PAGES = 40;
const PAGE_SIZE = 500;
const TERMINAL_FAILURES = new Set(['FAILED', 'CANCELED']);

type Json = Record<string, unknown>;

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

/** Strip the `<projectKey>:` prefix Sonar puts on component keys. */
export function componentToFile(component: string, projectKey: string): string {
  const prefix = `${projectKey}:`;
  return component.startsWith(prefix) ? component.slice(prefix.length) : component;
}

export function normalizeIssue(raw: Json, projectKey: string): SonarIssue {
  return {
    key: str(raw.key),
    rule: str(raw.rule),
    severity: str(raw.severity),
    type: str(raw.type),
    status: str(raw.status),
    file: componentToFile(str(raw.component), projectKey),
    line: typeof raw.line === 'number' ? raw.line : null,
    message: str(raw.message),
  };
}

/** Parse `.scannerwork/report-task.txt` (key=value lines) into a map. */
export function parseReportTask(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const idx = line.indexOf('=');
    if (idx > 0) out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

export interface ScannerParams {
  projectKey: string;
  organization: string;
  hostUrl?: string;
  patchSha: string;
  baseBranch: string;
  /** Key of the synthetic pull request (any stable string, e.g. the issue key). */
  pullRequestKey: string;
  /** Name of the branch holding the patch. */
  pullRequestBranch: string;
  sources?: string;
  exclusions?: string[];
}

/**
 * Scanner arguments for a push-free pull request analysis. The free plan analyses only the main
 * branch and pull requests, so the patch is presented as a PR via sonar.pullrequest.*. The token is
 * never an argument: the scanner reads SONAR_TOKEN from its environment.
 */
export function buildScannerArgs(p: ScannerParams): string[] {
  const args = [
    `-Dsonar.host.url=${p.hostUrl ?? SONAR_HOST}`,
    `-Dsonar.organization=${p.organization}`,
    `-Dsonar.projectKey=${p.projectKey}`,
    `-Dsonar.sources=${p.sources ?? '.'}`,
    `-Dsonar.pullrequest.key=${p.pullRequestKey}`,
    `-Dsonar.pullrequest.branch=${p.pullRequestBranch}`,
    `-Dsonar.pullrequest.base=${p.baseBranch}`,
    // sonar.scm.revision is the property the scanner honours; the architecture doc names
    // sonar.analysis.revision, so both are set to the exact patch sha.
    `-Dsonar.scm.revision=${p.patchSha}`,
    `-Dsonar.analysis.revision=${p.patchSha}`,
    '-Dsonar.working.directory=.scannerwork',
  ];
  if (p.exclusions && p.exclusions.length > 0) args.push(`-Dsonar.exclusions=${p.exclusions.join(',')}`);
  return args;
}

function stripTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === '/') end--;
  return s.slice(0, end);
}

export function createSonarClient(opts: SonarClientOptions) {
  const host = stripTrailingSlashes(opts.host ?? SONAR_HOST);
  const doFetch: FetchFn = opts.fetch ?? ((url, init) => fetch(url, init) as Promise<FetchResponse>);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const retries = opts.retries ?? 3;
  const backoffMs = opts.backoffMs ?? 1000;

  async function getJson(path: string, params: Record<string, string | number | undefined>): Promise<Json> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, String(v));
    const url = `${host}${path}?${qs.toString()}`;
    let lastError = 'no attempt made';
    for (let attempt = 0; attempt < retries; attempt++) {
      if (attempt > 0) await sleep(backoffMs * 2 ** (attempt - 1));
      let res: FetchResponse;
      try {
        res = await doFetch(url, { headers: { Authorization: `Bearer ${opts.token}`, Accept: 'application/json' } });
      } catch (e) {
        lastError = `network error: ${(e as Error).message}`;
        continue;
      }
      if (res.status === 401 || res.status === 403) throw new SonarAuthError(res.status);
      if (res.status >= 500) {
        lastError = `HTTP ${res.status}`;
        continue;
      }
      if (!res.ok) throw new Error(`Sonar request ${path} failed with HTTP ${res.status}`);
      return JSON.parse(await res.text()) as Json;
    }
    throw new SonarUnavailableError(`Sonar unavailable for ${path} after ${retries} tries: ${lastError}`);
  }

  async function searchIssues(projectKey: string, pullRequest?: string): Promise<SonarIssue[]> {
    const issues: SonarIssue[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const body = await getJson('/api/issues/search', {
        componentKeys: projectKey,
        organization: opts.organization,
        types: 'BUG,VULNERABILITY',
        statuses: 'OPEN,CONFIRMED',
        ps: PAGE_SIZE,
        p: page,
        pullRequest,
      });
      const batch = Array.isArray(body.issues) ? (body.issues as Json[]) : [];
      for (const raw of batch) issues.push(normalizeIssue(raw, projectKey));
      const paging = (body.paging ?? {}) as Json;
      const total = typeof paging.total === 'number' ? paging.total : issues.length;
      if (batch.length === 0 || page * PAGE_SIZE >= total) return issues;
    }
    throw new Error(`Sonar issue search exceeded ${MAX_PAGES} pages`);
  }

  async function getQualityGate(projectKey: string, pullRequest?: string): Promise<QualityGate> {
    const body = await getJson('/api/qualitygates/project_status', { projectKey, pullRequest });
    const ps = (body.projectStatus ?? {}) as Json;
    const conditions = Array.isArray(ps.conditions) ? (ps.conditions as Json[]) : [];
    return {
      status: str(ps.status, 'NONE'),
      failedConditions: conditions.filter((c) => c.status === 'ERROR').map((c) => str(c.metricKey)),
    };
  }

  /** Value of `new_violations` for the pull request, or null when Sonar has no value. */
  async function getNewViolations(projectKey: string, pullRequest: string): Promise<number | null> {
    const body = await getJson('/api/measures/component', {
      component: projectKey,
      metricKeys: 'new_violations',
      pullRequest,
    });
    const component = (body.component ?? {}) as Json;
    const measures = Array.isArray(component.measures) ? (component.measures as Json[]) : [];
    const m = measures.find((x) => x.metric === 'new_violations');
    if (!m) return null;
    const periods = Array.isArray(m.periods) ? (m.periods as Json[]) : [];
    const periodValue = (periods[0] ?? (m.period ?? {}) as Json).value;
    const value = m.value ?? periodValue;
    const n = typeof value === 'string' ? Number(value) : Number.NaN;
    return Number.isFinite(n) ? n : null;
  }

  async function getTask(taskId: string): Promise<CeTask> {
    const body = await getJson('/api/ce/task', { id: taskId });
    const t = (body.task ?? {}) as Json;
    return {
      id: str(t.id, taskId),
      status: str(t.status),
      analysisId: typeof t.analysisId === 'string' ? t.analysisId : null,
      errorMessage: typeof t.errorMessage === 'string' ? t.errorMessage : null,
    };
  }

  /** Poll the compute engine task until it succeeds. Never assumes success on timeout. */
  async function waitForTask(taskId: string, wait: WaitOptions): Promise<CeTask> {
    const interval = wait.intervalMs ?? 5000;
    const deadline = now() + wait.deadlineMs;
    for (;;) {
      const task = await getTask(taskId);
      if (task.status === 'SUCCESS') return task;
      if (TERMINAL_FAILURES.has(task.status)) {
        throw new Error(`Sonar compute engine task ${taskId} ended as ${task.status}: ${task.errorMessage ?? 'no message'}`);
      }
      if (now() + interval > deadline) {
        throw new SonarTimeoutError(`Sonar task ${taskId} still ${task.status || 'unknown'} at the deadline`);
      }
      await sleep(interval);
    }
  }

  /** Revision recorded on an analysis, or null when the analysis is not listed. */
  /**
   * Revision of the latest analysis of a pull request. `project_analyses/search` only lists branch
   * analyses, so the pull request list (which carries the analysed commit) is the source.
   */
  async function getAnalysisRevision(projectKey: string, _analysisId: string, pullRequest: string): Promise<string | null> {
    const body = await getJson('/api/project_pull_requests/list', { project: projectKey });
    const prs = Array.isArray(body.pullRequests) ? (body.pullRequests as Json[]) : [];
    const pr = prs.find((x) => x.key === pullRequest);
    const sha = ((pr?.commit ?? {}) as Json).sha;
    return typeof sha === 'string' ? sha : null;
  }

  return { searchIssues, getQualityGate, getNewViolations, getTask, waitForTask, getAnalysisRevision };
}

export type SonarClient = ReturnType<typeof createSonarClient>;
