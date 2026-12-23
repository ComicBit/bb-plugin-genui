// Component usage statistics view inside the Gen-UI Gallery (/gallery/usage).
// Scans all active and archived BB threads via the `usage_stats` RPC (backed
// by an incremental SQLite cache on the server) and ranks every catalog
// component by call count, block count, and thread count.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { ComponentGroup, ComponentName } from "../core/catalog";
import type { UsageStatsReport } from "../core/usage";
import type { rpcContract } from "../server";
import { GALLERY_GROUPS } from "./gallery-search";

type State =
  | { status: "loading" }
  | { status: "failed"; message: string }
  | { status: "ready"; report: UsageStatsReport; refreshing: boolean };

type Filter = "all" | "used" | "unused";

export function UsagePanel({ onOpenComponent }: { onOpenComponent: (name: ComponentName) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<State>({ status: "loading" });
  const [filter, setFilter] = useState<Filter>("all");
  const [group, setGroup] = useState<ComponentGroup | "all">("all");

  const load = useCallback(
    (force: boolean) => {
      let live = true;
      setState((prev) => (prev.status === "ready" ? { ...prev, refreshing: true } : { status: "loading" }));
      rpc.call("usage_stats", { force }).then(
        (report) => {
          if (live) setState({ status: "ready", report, refreshing: false });
        },
        (cause: unknown) => {
          if (live) {
            setState({ status: "failed", message: cause instanceof Error ? cause.message : String(cause) });
          }
        },
      );
      return () => {
        live = false;
      };
    },
    [rpc],
  );

  useEffect(() => load(false), [load]);

  const rows = useMemo(() => {
    if (state.status !== "ready") return [];
    return state.report.components.filter((row) => {
      if (filter === "used" && row.calls === 0) return false;
      if (filter === "unused" && row.calls > 0) return false;
      if (group !== "all" && row.group !== group) return false;
      return true;
    });
  }, [state, filter, group]);

  if (state.status === "loading") {
    return (
      <div className="flex flex-col gap-4 py-6 text-sm text-muted-foreground">
        <div className="h-20 animate-pulse rounded-lg border border-border bg-surface-recessed" />
        <p className="m-0 text-xs">Scanning active and archived BB threads…</p>
      </div>
    );
  }

  if (state.status === "failed") {
    return (
      <div className="rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">
        <p className="m-0">Couldn&apos;t load component usage stats: {state.message}</p>
        <button
          type="button"
          onClick={() => load(false)}
          className="mt-3 inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-state-hover"
        >
          Retry
        </button>
      </div>
    );
  }

  const { report, refreshing } = state;
  const top10 = report.components.filter((row) => row.calls > 0).slice(0, 10);
  const maxCalls = top10[0]?.calls ?? 1;
  const top10Share = report.totalCalls > 0 ? (top10.reduce((sum, row) => sum + row.calls, 0) / report.totalCalls) * 100 : 0;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="m-0 text-base font-semibold text-foreground">Component usage across BB</h2>
          <p className="m-0 mt-0.5 text-xs text-muted-foreground">
            {report.threadsTotal} threads scanned ({report.threadsActive} active, {report.threadsArchived} archived) ·{" "}
            {report.threadsWithUi} with UI
          </p>
        </div>
        <button
          type="button"
          disabled={refreshing}
          onClick={() => load(true)}
          className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-border px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-state-hover disabled:opacity-50"
        >
          <Icon name="RefreshCw" aria-hidden className={cn("size-3.5", refreshing && "animate-spin")} />
          {refreshing ? "Rescanning…" : "Rescan all"}
        </button>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatCard
          label="Components used"
          value={`${report.usedComponents} / ${report.totalComponents}`}
          note={`${report.totalComponents - report.usedComponents} unused`}
        />
        <StatCard label="Total calls" value={report.totalCalls.toLocaleString()} note={`Top 10 = ${top10Share.toFixed(0)}%`} />
        <StatCard
          label="UI blocks"
          value={report.uiBlocks.toLocaleString()}
          note={`${report.directiveBlocks} render_ui · ${report.appBlocks} apps`}
        />
        <StatCard
          label="Broken blocks"
          value={report.brokenBlocks.toLocaleString()}
          note={report.uiBlocks > 0 ? `${((report.brokenBlocks / report.uiBlocks) * 100).toFixed(1)}% of UI blocks` : "0%"}
        />
      </div>

      {top10.length > 0 ? (
        <section className="rounded-lg border border-border p-4">
          <div className="mb-3 flex items-baseline justify-between gap-2">
            <h3 className="m-0 text-sm font-semibold text-foreground">Top {top10.length} components</h3>
            <span className="text-xs text-muted-foreground">Click any component to inspect its gallery examples</span>
          </div>
          <div className="flex flex-col gap-2">
            {top10.map((row, index) => (
              <button
                key={row.name}
                type="button"
                onClick={() => onOpenComponent(row.name)}
                className="group flex cursor-pointer items-center gap-3 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-state-hover"
              >
                <span className="w-5 text-right font-mono text-xs text-muted-foreground">{index + 1}</span>
                <span className="w-28 truncate text-xs font-medium text-foreground group-hover:underline">{row.name}</span>
                <div className="h-2 flex-1 overflow-hidden rounded-full bg-surface-recessed">
                  <div
                    className="h-full rounded-full bg-primary transition-all"
                    style={{ width: `${Math.max(2, Math.round((row.calls / maxCalls) * 100))}%` }}
                  />
                </div>
                <span className="w-24 text-right font-mono text-xs text-muted-foreground">
                  {row.calls.toLocaleString()} ({(row.share * 100).toFixed(1)}%)
                </span>
              </button>
            ))}
          </div>
        </section>
      ) : null}

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            {(["all", "used", "unused"] as const).map((option) => (
              <button
                key={option}
                type="button"
                onClick={() => setFilter(option)}
                className={cn(
                  "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium capitalize transition-colors",
                  filter === option
                    ? "bg-foreground text-background"
                    : "border border-border text-muted-foreground hover:bg-state-hover hover:text-foreground",
                )}
              >
                {option === "all"
                  ? `All (${report.totalComponents})`
                  : option === "used"
                    ? `Used (${report.usedComponents})`
                    : `Unused (${report.totalComponents - report.usedComponents})`}
              </button>
            ))}
          </div>
          <select
            aria-label="Filter by component group"
            value={group}
            onChange={(event) => setGroup(event.target.value as ComponentGroup | "all")}
            className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground"
          >
            <option value="all">All groups</option>
            {GALLERY_GROUPS.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        </div>

        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-surface-recessed text-muted-foreground">
                <th className="px-3 py-2 font-medium">Component</th>
                <th className="px-3 py-2 font-medium">Group</th>
                <th className="px-3 py-2 text-right font-medium">Calls</th>
                <th className="px-3 py-2 text-right font-medium">Blocks</th>
                <th className="px-3 py-2 text-right font-medium">Threads</th>
                <th className="px-3 py-2 text-right font-medium">Share</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={row.name}
                  onClick={() => onOpenComponent(row.name)}
                  className="cursor-pointer border-b border-border/60 last:border-b-0 hover:bg-state-hover"
                >
                  <td className="px-3 py-1.5 font-medium text-foreground">{row.name}</td>
                  <td className="px-3 py-1.5 text-muted-foreground">{row.group}</td>
                  <td className="px-3 py-1.5 text-right font-mono text-foreground">{row.calls.toLocaleString()}</td>
                  <td className="px-3 py-1.5 text-right font-mono text-muted-foreground">{row.blocks.toLocaleString()}</td>
                  <td className="px-3 py-1.5 text-right font-mono text-muted-foreground">{row.threads.toLocaleString()}</td>
                  <td className="px-3 py-1.5 text-right font-mono text-muted-foreground">
                    {row.calls > 0 ? `${(row.share * 100).toFixed(1)}%` : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function StatCard({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="rounded-lg border border-border bg-card px-3 py-2.5">
      <div className="text-[11px] font-medium text-muted-foreground">{label}</div>
      <div className="mt-1 font-mono text-lg font-semibold text-foreground">{value}</div>
      <div className="mt-0.5 text-[11px] text-muted-foreground">{note}</div>
    </div>
  );
}
