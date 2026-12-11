// Building blocks for the dashboard pages (#/trends, #/status): a titled
// card, a stat tile and a chart legend.

import type { ReactNode } from "react";

export function Card({ title, sub, action, children }: { title: string; sub?: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="min-w-0 border border-line bg-paper shadow-soft">
      <div className="flex flex-wrap items-start justify-between gap-3 px-5 pt-4">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold">{title}</h2>
          {sub ? <p className="mt-0.5 text-xs leading-relaxed text-neutral-500">{sub}</p> : null}
        </div>
        {action}
      </div>
      <div className="px-5 pt-3 pb-5">{children}</div>
    </section>
  );
}

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: "up" | "down" }) {
  return (
    <div className="border border-line bg-paper px-4 py-3 shadow-soft">
      <div className="label">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums tracking-tight">{value}</div>
      {sub ? (
        <div className={`mt-0.5 text-xs ${tone === "up" ? "text-emerald-600" : tone === "down" ? "text-red-600" : "text-neutral-500"}`}>{sub}</div>
      ) : null}
    </div>
  );
}

export function Legend({ items }: { items: { color: string; label: string; kind?: "bar" | "line" | "hatch" | "dot" }[] }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-neutral-500">
      {items.map((it) => (
        <span key={it.label} className="inline-flex items-center gap-1.5">
          {it.kind === "line" ? (
            <span className="inline-block h-0.5 w-4 rounded" style={{ background: it.color }} />
          ) : it.kind === "hatch" ? (
            <span className="inline-block size-3 rounded-sm border border-line" style={{ background: "repeating-linear-gradient(45deg,#e5e7eb 0 2px,transparent 2px 5px)" }} />
          ) : it.kind === "dot" ? (
            <span className="inline-block size-2 rounded-full" style={{ background: it.color }} />
          ) : (
            <span className="inline-block size-2.5 rounded-sm" style={{ background: it.color }} />
          )}
          {it.label}
        </span>
      ))}
    </div>
  );
}
