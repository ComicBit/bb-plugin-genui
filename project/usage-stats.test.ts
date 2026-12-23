import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createUsageStatsSource } from "./usage-stats";

function fakeBb(
  threads: { active: Array<{ id: string; updatedAt: number; archivedAt: number | null }>; archived: Array<{ id: string; updatedAt: number; archivedAt: number | null }> },
  timelines: Record<string, string[]>,
) {
  const timelineSpy = vi.fn(async ({ threadId }: { threadId: string }) => ({
    rows: (timelines[threadId] ?? []).map((text, index) => ({
      id: `${threadId}-msg-${index}`,
      kind: "conversation" as const,
      role: "assistant" as const,
      text,
    })),
    timelinePage: { olderCursor: null },
  }));
  const listSpy = vi.fn(async ({ archived }: { archived?: boolean }) => (archived ? threads.archived : threads.active));
  const bb = {
    sdk: { threads: { list: listSpy, timeline: timelineSpy } },
    log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as BbPluginApi;
  return { bb, listSpy, timelineSpy };
}

describe("createUsageStatsSource", () => {
  it("scans active and archived threads, caches unchanged threads, and aggregates component counts", async () => {
    const db = new Database(":memory:");
    const { bb, timelineSpy } = fakeBb(
      {
        active: [{ id: "thr_active", updatedAt: 100, archivedAt: null }],
        archived: [{ id: "thr_arch", updatedAt: 200, archivedAt: 199 }],
      },
      {
        thr_active: ['```ui\nCard("A", [Metric("X", 1), Metric("Y", 2)])\n```'],
        thr_arch: ['::ui{id="abc1234567"}', '```app\n<title>App</title>\n```'],
      },
    );

    const source = createUsageStatsSource(bb, () => db, async (id) =>
      id === "abc1234567" ? { source: 'Card("B", [Table(["K"], [["V"]]), Badge("Ok", "good")])', language: "ui" } : null,
    );

    const first = await source.getStats();
    expect(first.threadsTotal).toBe(2);
    expect(first.threadsActive).toBe(1);
    expect(first.threadsArchived).toBe(1);
    expect(first.threadsWithUi).toBe(2);
    expect(first.uiBlocks).toBe(2);
    expect(first.appBlocks).toBe(1);
    expect(first.directiveBlocks).toBe(1);
    expect(timelineSpy).toHaveBeenCalledTimes(2);

    const byName = new Map(first.components.map((row) => [row.name, row]));
    expect(byName.get("Card")).toMatchObject({ calls: 2, blocks: 2, threads: 2 });
    expect(byName.get("Metric")).toMatchObject({ calls: 2, blocks: 1, threads: 1 });
    expect(byName.get("Table")).toMatchObject({ calls: 1, blocks: 1, threads: 1 });
    expect(byName.get("Badge")).toMatchObject({ calls: 1, blocks: 1, threads: 1 });
    expect(byName.get("Shader")).toMatchObject({ calls: 0, blocks: 0, threads: 0 });

    // Second call with same updatedAt hits SQLite cache without calling timeline() again.
    const second = await source.getStats();
    expect(timelineSpy).toHaveBeenCalledTimes(2);
    expect(second.totalCalls).toBe(first.totalCalls);
  });
});
