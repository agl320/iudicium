import { supabase } from "../lib/supabase";

// Poll health written by the poller (backend/services/health.py) plus the
// GitHub Actions run history of the polling workflow.

export type BoardStatus = "ok" | "empty" | "error";

export type Latest = {
  company: string;
  provider: string;
  last_run_at: string;
  status: BoardStatus;
  error_kind: string | null;
  error: string | null;
  fetched: number;
  seconds: number;
  last_ok_at: string | null;
  failing_since: string | null;
};

export type Daily = {
  company: string;
  provider: string;
  day: string;
  runs: number;
  ok: number;
  empty: number;
  errors: number;
  avg_fetched: number;
  avg_seconds: number;
};

export type RecentRun = { company: string; started_at: string; status: BoardStatus; run_id: string };

export type WorkflowRun = {
  id: number;
  event: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  run_started_at: string;
  html_url: string;
};

export const GITHUB_REPO = "agl320/iudicium";
export const WORKFLOW_FILE = "refresh.yml";
const PAGE = 1000;

/** True when the poll-health tables don't exist yet (poller not updated). */
export class NoHealthData extends Error {}

function check<T>(res: { data: unknown; error: { message: string; code?: string } | null }): T {
  if (res.error) {
    if (res.error.code === "42P01" || /does not exist|schema cache/i.test(res.error.message)) {
      throw new NoHealthData(res.error.message);
    }
    throw new Error(res.error.message);
  }
  return (res.data ?? []) as T;
}

type Query = ReturnType<ReturnType<typeof supabase.from>["select"]>;

/** Every row of a query, fetched in parallel pages of 1000. */
async function paged<T>(table: string, columns: string, filter: (q: Query) => Query): Promise<T[]> {
  const first = await filter(supabase.from(table).select(columns, { count: "exact" })).range(0, PAGE - 1);
  const rows = check<T[]>(first);
  const total = first.count ?? rows.length;
  if (total <= PAGE) return rows;
  const rest = await Promise.all(
    Array.from({ length: Math.ceil(total / PAGE) - 1 }, (_, i) =>
      filter(supabase.from(table).select(columns)).range((i + 1) * PAGE, (i + 2) * PAGE - 1),
    ),
  );
  return rows.concat(...rest.map((r) => check<T[]>(r)));
}

export async function loadHealth(days = 30, recentHours = 24) {
  const since = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
  const [latest, daily, recent] = await Promise.all([
    paged<Latest>("poll_latest", "*", (q) => q.order("company")),
    paged<Daily>("poll_daily", "*", (q) => q.gte("day", since(days * 24).slice(0, 10)).order("day")),
    paged<RecentRun>("poll_runs", "company,started_at,status,run_id", (q) =>
      q.gte("started_at", since(recentHours)).order("started_at").order("id"),
    ),
  ]);
  return { latest, daily, recent };
}

const RUNS_KEY = "iudicium.status.runs.v1";

/**
 * Recent runs of the polling workflow, from GitHub's public API (no token;
 * 60 requests/hour per IP, so cached for 5 minutes).
 */
export async function loadWorkflowRuns(pages = 3, force = false): Promise<WorkflowRun[]> {
  try {
    const cached = JSON.parse(localStorage.getItem(RUNS_KEY) ?? "null") as { at: number; runs: WorkflowRun[] } | null;
    if (!force && cached && Date.now() - cached.at < 5 * 60_000) return cached.runs;
  } catch {
    // ignore a bad cache entry
  }
  const url = (page: number) =>
    `https://api.github.com/repos/${GITHUB_REPO}/actions/workflows/${WORKFLOW_FILE}/runs?per_page=100&page=${page}`;
  const responses = await Promise.all(Array.from({ length: pages }, (_, i) => fetch(url(i + 1))));
  const bad = responses.find((r) => !r.ok);
  if (bad) throw new Error(bad.status === 403 ? "GitHub rate limit reached; try again in a few minutes." : `GitHub API: HTTP ${bad.status}`);
  const runs = (await Promise.all(responses.map((r) => r.json()))).flatMap((d: { workflow_runs: WorkflowRun[] }) =>
    d.workflow_runs.map(({ id, event, status, conclusion, created_at, run_started_at, html_url }) => ({
      id,
      event,
      status,
      conclusion,
      created_at,
      run_started_at,
      html_url,
    })),
  );
  try {
    localStorage.setItem(RUNS_KEY, JSON.stringify({ at: Date.now(), runs }));
  } catch {
    // storage full: fine, just not cached
  }
  return runs;
}
