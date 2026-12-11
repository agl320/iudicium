// #/status: is polling running on time, and is each job board still
// answering? Boards change over time (a company moves ATS, an API changes),
// so this shows, per board: the last 24 hours run by run, 30-day success, and
// how many postings it returns compared with its usual.

import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import {
  type BoardStatus,
  type Daily,
  GITHUB_REPO,
  type Latest,
  loadHealth,
  loadWorkflowRuns,
  NoHealthData,
  type RecentRun,
  WORKFLOW_FILE,
  type WorkflowRun,
} from "../api/status";
import { Card, Legend, Stat } from "../components/Dashboard";
import { SiteFooter, SiteHeader } from "../components/SiteHeader";
import { BRAND_FILL, SlidingTabs, type SlidingTabOption } from "../components/SlidingTabs";
import { useWidth } from "../trends/chartUtils";
import { Bars } from "../trends/charts";

// Matches POLL_INTERVAL_MINUTES in the workflow (default 30).
const INTERVAL_MIN = 30;
const PER_DAY = (24 * 60) / INTERVAL_MIN;
const SLOTS = PER_DAY; // last 24 h, one cell per expected run

const COLORS: Record<BoardStatus | "none", string> = { ok: "#10b981", empty: "#f59e0b", error: "#ef4444", none: "#e5e7eb" };
const RANK: Record<BoardStatus, number> = { error: 2, empty: 1, ok: 0 };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const short = (iso: string) => `${MONTHS[+iso.slice(5, 7) - 1]} ${+iso.slice(8, 10)}`;

type Filter = "all" | "problems";
const FILTERS: SlidingTabOption<Filter>[] = [
  { key: "all", label: "All boards", fill: BRAND_FILL },
  { key: "problems", label: "Problems", fill: BRAND_FILL },
];

function ago(iso: string | null | undefined): string {
  if (!iso) return "never";
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "—");

function Dot({ status }: { status: BoardStatus | "none" }) {
  return <span className="inline-block size-2 shrink-0 rounded-full" style={{ background: COLORS[status] }} />;
}

function Badge({ tone, children }: { tone: BoardStatus | "drop"; children: ReactNode }) {
  const cls =
    tone === "error"
      ? "bg-red-50 text-red-700"
      : tone === "empty" || tone === "drop"
        ? "bg-amber-50 text-amber-700"
        : "bg-emerald-50 text-emerald-700";
  return <span className={`tag !h-5 !px-1.5 !text-[11px] ${cls}`}>{children}</span>;
}

/** One cell per expected run in the last 24 h: green ok, amber empty, red error, grey no run. */
function Strip({ cells }: { cells: (BoardStatus | null)[] }) {
  const w = 3;
  const gap = 1;
  return (
    <svg width={cells.length * (w + gap)} height={14} className="block" aria-hidden="true">
      {cells.map((c, i) => (
        <rect key={i} x={i * (w + gap)} y={0} width={w} height={14} rx={1} fill={COLORS[c ?? "none"]} />
      ))}
    </svg>
  );
}

/** Postings returned per day (30 days). A fall to zero or a sharp drop usually means the board changed. */
function Spark({ values }: { values: number[] }) {
  const w = 84;
  const h = 18;
  const mx = Math.max(1, ...values);
  if (values.length < 2) return <span className="text-xs text-neutral-300">—</span>;
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * w},${h - 1 - (v / mx) * (h - 2)}`).join(" ");
  return (
    <svg width={w} height={h} className="block" aria-hidden="true">
      <polyline points={pts} fill="none" stroke="#94a3b8" strokeWidth={1.25} strokeLinejoin="round" />
    </svg>
  );
}

type Board = {
  company: string;
  provider: string;
  latest: Latest;
  cells: (BoardStatus | null)[];
  runs30: number;
  ok30: number;
  fetchedByDay: number[];
  usual: number; // median postings per run over 30 days
  dropped: boolean;
  avgSeconds: number;
};

export default function StatusPage() {
  const [latest, setLatest] = useState<Latest[]>([]);
  const [daily, setDaily] = useState<Daily[]>([]);
  const [recent, setRecent] = useState<RecentRun[]>([]);
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [noData, setNoData] = useState(false);
  const [error, setError] = useState("");
  const [runsError, setRunsError] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadedAt, setLoadedAt] = useState<string | null>(null);
  // "Now" as of the last load, so renders stay pure.
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [tip, setTip] = useState<{ x: number; y: number; body: ReactNode } | null>(null);
  const [runsRef, runsW] = useWidth<HTMLDivElement>();

  const load = useCallback((force: boolean) => {
    const health = loadHealth()
      .then((h) => {
        setLatest(h.latest);
        setDaily(h.daily);
        setRecent(h.recent);
        setNoData(h.latest.length === 0);
      })
      .catch((e) => {
        if (e instanceof NoHealthData) setNoData(true);
        else setError(e instanceof Error ? e.message : String(e));
      });
    const gh = loadWorkflowRuns(3, force)
      .then(setRuns)
      .catch((e) => setRunsError(e instanceof Error ? e.message : String(e)));
    Promise.all([health, gh]).finally(() => {
      setLoading(false);
      setNowMs(Date.now());
      setLoadedAt(new Date().toISOString());
    });
  }, []);
  // `loading` starts true, so the first load needs no state reset.
  useEffect(() => load(false), [load]);
  const refresh = () => {
    setLoading(true);
    setError("");
    setRunsError("");
    load(true);
  };

  // ---- Per-board rows ---------------------------------------------------------
  const boards: Board[] = useMemo(() => {
    const start = nowMs - 24 * 3600_000;
    const slotMs = (24 * 3600_000) / SLOTS;
    const cells = new Map<string, (BoardStatus | null)[]>();
    for (const r of recent) {
      const i = Math.floor((new Date(r.started_at).getTime() - start) / slotMs);
      if (i < 0 || i >= SLOTS) continue;
      const row = cells.get(r.company) ?? Array<BoardStatus | null>(SLOTS).fill(null);
      if (row[i] == null || RANK[r.status] > RANK[row[i]!]) row[i] = r.status;
      cells.set(r.company, row);
    }
    const days = [...new Set(daily.map((d) => d.day))].sort();
    const byCompany = new Map<string, Daily[]>();
    for (const d of daily) byCompany.set(d.company, [...(byCompany.get(d.company) ?? []), d]);
    return latest.map((l) => {
      const ds = byCompany.get(l.company) ?? [];
      const runs30 = ds.reduce((a, d) => a + d.runs, 0);
      const ok30 = ds.reduce((a, d) => a + d.ok, 0);
      const perDay = new Map(ds.map((d) => [d.day, Number(d.avg_fetched)]));
      const fetchedByDay = days.map((d) => perDay.get(d) ?? 0);
      const sorted = ds.map((d) => Number(d.avg_fetched)).filter((v) => v > 0).sort((a, b) => a - b);
      const usual = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
      const week = ds.slice(-7);
      const wRuns = week.reduce((a, d) => a + d.runs, 0);
      return {
        company: l.company,
        provider: l.provider,
        latest: l,
        cells: cells.get(l.company) ?? Array(SLOTS).fill(null),
        runs30,
        ok30,
        fetchedByDay,
        usual,
        // Answering, but with far fewer postings than usual: often a changed API.
        dropped: l.status === "ok" && usual >= 10 && l.fetched < usual * 0.4,
        avgSeconds: wRuns ? week.reduce((a, d) => a + Number(d.avg_seconds) * d.runs, 0) / wRuns : l.seconds,
      };
    });
  }, [latest, daily, recent, nowMs]);

  const problems = boards
    .filter((b) => b.latest.status !== "ok" || b.dropped)
    .sort((a, b) => RANK[b.latest.status] - RANK[a.latest.status] || a.company.localeCompare(b.company));
  const isProblem = (b: Board) => b.latest.status !== "ok" || b.dropped;

  const connectors = useMemo(() => {
    const m = new Map<string, Board[]>();
    for (const b of boards) m.set(b.provider, [...(m.get(b.provider) ?? []), b]);
    return [...m.entries()]
      .map(([provider, list]) => ({
        provider,
        list: list.sort((a, b) => RANK[b.latest.status] - RANK[a.latest.status] || a.company.localeCompare(b.company)),
        bad: list.filter(isProblem).length,
        ok30: list.reduce((a, b) => a + b.ok30, 0),
        runs30: list.reduce((a, b) => a + b.runs30, 0),
      }))
      .sort((a, b) => b.bad - a.bad || b.list.length - a.list.length);
  }, [boards]);

  // ---- Workflow runs (GitHub) ---------------------------------------------------
  const runDays = useMemo(() => {
    const days: string[] = [];
    for (let i = 29; i >= 0; i--) days.push(new Date(nowMs - i * 86400_000).toISOString().slice(0, 10));
    const idx = new Map(days.map((d, i) => [d, i]));
    const success = days.map(() => 0);
    const failed = days.map(() => 0);
    const other = days.map(() => 0);
    for (const r of runs) {
      const i = idx.get((r.run_started_at || r.created_at).slice(0, 10));
      if (i == null) continue;
      if (r.conclusion === "success") success[i]++;
      else if (r.conclusion === "failure" || r.conclusion === "timed_out") failed[i]++;
      else other[i]++;
    }
    return { days, success, failed, other };
  }, [runs, nowMs]);

  const lastRun = runs.find((r) => r.status === "completed" || r.status === "in_progress");
  const lastBoardRun = latest.reduce<string | null>((a, l) => (!a || l.last_run_at > a ? l.last_run_at : a), null);
  const lastAt = [lastRun?.run_started_at, lastBoardRun].filter(Boolean).sort().pop() ?? null;
  const lateMin = lastAt ? (nowMs - new Date(lastAt).getTime()) / 60000 : Infinity;
  const day = nowMs - 24 * 3600_000;
  const runs24 = runs.filter((r) => new Date(r.run_started_at || r.created_at).getTime() >= day && r.conclusion !== "cancelled").length;
  const ok = boards.filter((b) => b.latest.status === "ok").length;
  const failing = boards.filter((b) => b.latest.status === "error").length;
  const empty = boards.filter((b) => b.latest.status === "empty").length;
  const ok30 = boards.reduce((a, b) => a + b.ok30, 0);
  const runs30 = boards.reduce((a, b) => a + b.runs30, 0);

  const match = (b: Board) => (filter === "all" || isProblem(b)) && `${b.company} ${b.provider}`.toLowerCase().includes(q.toLowerCase());
  const toggle = (p: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(p)) n.delete(p);
      else n.add(p);
      return n;
    });
  const showTip = (e: React.MouseEvent | undefined, body: ReactNode) => (e ? setTip({ x: e.clientX, y: e.clientY, body }) : setTip(null));

  function statusLabel(b: Board) {
    const l = b.latest;
    if (l.status === "error") return <Badge tone="error">{l.error_kind?.replace("http_", "HTTP ") ?? "Error"}</Badge>;
    if (l.status === "empty") return <Badge tone="empty">No postings</Badge>;
    if (b.dropped) return <Badge tone="drop">Fewer than usual</Badge>;
    return <Badge tone="ok">OK</Badge>;
  }

  return (
    <div className="flex min-h-screen flex-col">
      <SiteHeader />
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 pb-10">
        <div className="flex flex-wrap items-end justify-between gap-3 pt-6 pb-4">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Connector status</h1>
            <p className="mt-1 text-sm text-neutral-500">Whether polling runs on time, and whether each job board still answers.</p>
          </div>
          <div className="flex items-center gap-2 text-xs text-neutral-500">
            <span className="hidden sm:inline">{loading ? "Loading…" : loadedAt ? `Updated ${ago(loadedAt)}` : ""}</span>
            <a
              className="btn btn-sm btn-ghost"
              href={`https://github.com/${GITHUB_REPO}/actions/workflows/${WORKFLOW_FILE}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              GitHub runs ↗
            </a>
            <button type="button" className="btn btn-sm" disabled={loading} onClick={refresh}>
              Refresh
            </button>
          </div>
        </div>

        {error ? <p className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p> : null}

        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat
            label="Last run"
            value={lastAt ? ago(lastAt) : "—"}
            sub={lateMin > INTERVAL_MIN * 2.5 ? `late: expected every ${INTERVAL_MIN} min` : `expected every ${INTERVAL_MIN} min`}
            tone={lateMin > INTERVAL_MIN * 2.5 ? "down" : undefined}
          />
          <Stat
            label="Runs, last 24 h"
            value={runs.length ? `${runs24} / ${PER_DAY}` : "—"}
            sub={runs.length ? `${pct(runs24, PER_DAY)} of scheduled runs started` : runsError || "loading"}
            tone={runs.length ? (runs24 >= PER_DAY * 0.9 ? "up" : "down") : undefined}
          />
          <Stat
            label="Boards answering"
            value={boards.length ? `${ok} / ${boards.length}` : "—"}
            sub={boards.length ? `${failing} failing · ${empty} empty` : "no health data yet"}
            tone={boards.length ? (failing ? "down" : undefined) : undefined}
          />
          <Stat label="30-day success" value={pct(ok30, runs30)} sub={runs30 ? `${runs30.toLocaleString()} board polls` : "no health data yet"} />
        </div>

        <div className="mt-4 space-y-4">
          {noData ? (
            <Card title="No board health recorded yet" sub="Per-board results are recorded by the updated poller.">
              <p className="text-sm text-neutral-600">
                This fills in after the first run of the new workflow. Until then only the GitHub run history below is available.
              </p>
            </Card>
          ) : null}

          {boards.length ? (
            <Card
              title="Needs attention"
              sub="Boards that failed or returned nothing on their last poll, or far fewer postings than usual. These usually mean the company moved to another job board or its API changed."
            >
              {problems.length ? (
                <ul className="divide-y divide-line">
                  {problems.map((b) => (
                    <li key={b.company} className="grid gap-x-4 gap-y-1 py-2.5 text-sm sm:grid-cols-[12rem_7rem_minmax(0,1fr)_9rem]">
                      <span className="flex items-center gap-2 font-medium">
                        <Dot status={b.latest.status === "ok" ? "empty" : b.latest.status} />
                        {b.company}
                      </span>
                      <span className="text-neutral-500">{b.provider}</span>
                      <span className="min-w-0 truncate text-neutral-600" title={b.latest.error ?? undefined}>
                        {b.latest.status === "error"
                          ? b.latest.error
                          : b.latest.status === "empty"
                            ? "Board answered but listed no jobs."
                            : `${b.latest.fetched} postings, usually ~${Math.round(b.usual)}.`}
                      </span>
                      <span className="text-xs text-neutral-500 sm:text-right">
                        {b.latest.status === "ok"
                          ? `since ${ago(b.latest.last_run_at)}`
                          : b.latest.last_ok_at
                            ? `last OK ${ago(b.latest.last_ok_at)}`
                            : `never OK, since ${ago(b.latest.failing_since)}`}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="py-2 text-sm text-emerald-700">Every board answered with postings on its last poll.</p>
              )}
            </Card>
          ) : null}

          <Card
            title="Polling runs"
            sub={`Runs of the GitHub workflow per day over the last 30 days, against the ${PER_DAY} a day it should start.`}
          >
            <div className="mb-3">
              <Legend
                items={[
                  { color: "#10b981", label: "Succeeded" },
                  { color: "#ef4444", label: "Failed" },
                  { color: "#cbd5e1", label: "Cancelled / other" },
                  { color: "#0f172a", label: `Expected (${PER_DAY}/day)`, kind: "line" },
                ]}
              />
            </div>
            <div ref={runsRef}>
              {runsError && !runs.length ? (
                <p className="py-10 text-center text-sm text-neutral-400">{runsError}</p>
              ) : (
                <Bars
                  ax={runDays.days}
                  label={short}
                  series={[
                    { key: "ok", name: "Succeeded", color: "#10b981", v: runDays.success },
                    { key: "fail", name: "Failed", color: "#ef4444", v: runDays.failed },
                    { key: "other", name: "Cancelled / other", color: "#cbd5e1", v: runDays.other },
                  ]}
                  line={runDays.days.map(() => PER_DAY)}
                  width={runsW}
                  height={220}
                  onHover={(i, e) =>
                    i == null
                      ? setTip(null)
                      : showTip(
                          e,
                          <>
                            <b>{short(runDays.days[i])}</b> · {runDays.success[i] + runDays.failed[i] + runDays.other[i]} of {PER_DAY} runs
                            <div className="text-neutral-500">
                              {runDays.success[i]} succeeded · {runDays.failed[i]} failed · {runDays.other[i]} other
                            </div>
                          </>,
                        )
                  }
                />
              )}
            </div>
          </Card>

          {boards.length ? (
            <Card
              title="Boards by connector"
              sub="Last 24 h: one cell per scheduled run (green answered, amber empty, red failed, grey no run). Postings: per day over 30 days."
              action={
                <div className="flex items-center gap-2">
                  <input className="field !h-9 !w-44 !text-sm" placeholder="Filter boards" value={q} onChange={(e) => setQ(e.target.value)} />
                  <SlidingTabs label="Show" options={FILTERS} value={filter} onChange={setFilter} />
                </div>
              }
            >
              <div className="overflow-x-auto">
                <table className="w-full min-w-[760px] text-sm">
                  <thead>
                    <tr className="border-b border-line text-left text-xs text-neutral-500">
                      <th className="py-2 pr-3 font-medium">Board</th>
                      <th className="py-2 pr-3 font-medium">Status</th>
                      <th className="py-2 pr-3 font-medium">Last 24 h</th>
                      <th className="py-2 pr-3 text-right font-medium">30-day</th>
                      <th className="py-2 pr-3 font-medium">Postings</th>
                      <th className="py-2 pr-3 text-right font-medium">Avg time</th>
                      <th className="py-2 text-right font-medium">Last OK</th>
                    </tr>
                  </thead>
                  {connectors.map((c) => {
                    const rows = c.list.filter(match);
                    if (!rows.length) return null;
                    const expanded = open.has(c.provider) || filter === "problems" || q.length > 0 || c.bad > 0;
                    return (
                      <tbody key={c.provider}>
                        <tr className="cursor-pointer border-b border-line bg-wash/60 hover:bg-wash" onClick={() => toggle(c.provider)}>
                          <td colSpan={7} className="px-2 py-2">
                            <span className="mr-2 inline-block w-3 text-neutral-400">{expanded ? "▾" : "▸"}</span>
                            <span className="font-medium">{c.provider}</span>
                            <span className="ml-2 text-xs text-neutral-500">
                              {c.list.length} {c.list.length === 1 ? "board" : "boards"} · {pct(c.ok30, c.runs30)} success over 30 days
                            </span>
                            {c.bad ? <span className="ml-2 text-xs text-red-600">{c.bad} need attention</span> : null}
                          </td>
                        </tr>
                        {expanded
                          ? rows.map((b) => (
                              <tr key={b.company} className="border-b border-line/70 last:border-0">
                                <td className="py-2 pr-3 pl-7">
                                  <span className="flex items-center gap-2">
                                    <Dot status={b.dropped ? "empty" : b.latest.status} />
                                    {b.company}
                                  </span>
                                </td>
                                <td className="py-2 pr-3" title={b.latest.error ?? undefined}>
                                  {statusLabel(b)}
                                </td>
                                <td className="py-2 pr-3">
                                  <Strip cells={b.cells} />
                                </td>
                                <td className="py-2 pr-3 text-right tabular-nums">{pct(b.ok30, b.runs30)}</td>
                                <td className="py-2 pr-3">
                                  <span className="flex items-center gap-2">
                                    <Spark values={b.fetchedByDay} />
                                    <span className="text-xs tabular-nums text-neutral-500">{b.latest.fetched.toLocaleString()}</span>
                                  </span>
                                </td>
                                <td className="py-2 pr-3 text-right text-xs tabular-nums text-neutral-500">{b.avgSeconds.toFixed(1)}s</td>
                                <td className="py-2 text-right text-xs text-neutral-500">{ago(b.latest.last_ok_at)}</td>
                              </tr>
                            ))
                          : null}
                      </tbody>
                    );
                  })}
                </table>
              </div>
            </Card>
          ) : null}
        </div>
      </main>
      {tip ? (
        <div
          className="pointer-events-none fixed z-50 max-w-72 rounded-lg border border-line bg-paper/95 px-3 py-2 text-xs shadow-soft backdrop-blur"
          style={{ left: Math.min(tip.x + 14, window.innerWidth - 290), top: tip.y + 14 }}
        >
          {tip.body}
        </div>
      ) : null}
      <SiteFooter />
    </div>
  );
}
