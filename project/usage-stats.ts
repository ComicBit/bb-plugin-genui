// Scans active and archived BB threads to quantify GenUI component usage,
// caching per-thread summaries in genui's SQLite database so only new or
// updated threads are re-read.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { COMPONENTS, type ComponentName } from "../core/catalog";
import {
  summarizeMessagesUsage,
  type ComponentTally,
  type ComponentUsageRow,
  type UsageStatsReport,
} from "../core/usage";

const LIST_PAGE_SIZE = 200;
const TIMELINE_SEGMENT_LIMIT = "100";
const MAX_TIMELINE_PAGES = 50;
const SCAN_CONCURRENCY = 6;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS component_usage_threads (
  thread_id TEXT PRIMARY KEY,
  updated_at INTEGER NOT NULL,
  archived INTEGER NOT NULL,
  ui_blocks INTEGER NOT NULL,
  app_blocks INTEGER NOT NULL,
  directive_blocks INTEGER NOT NULL,
  broken_blocks INTEGER NOT NULL,
  components_json TEXT NOT NULL
);
`;

interface CachedThreadRow {
  thread_id: string;
  updated_at: number;
  archived: number;
  ui_blocks: number;
  app_blocks: number;
  directive_blocks: number;
  broken_blocks: number;
  components_json: string;
}

interface ThreadMeta {
  readonly id: string;
  readonly updatedAt: number;
  readonly archived: boolean;
}

export type UiResolver = (id: string) => Promise<{ readonly source: string; readonly language: "ui" | "app" } | null>;

export interface UsageStatsSource {
  /** Scans any new/updated active and archived threads (incremental) and returns aggregated stats. */
  getStats(options?: { force?: boolean }): Promise<UsageStatsReport>;
}

async function listBucket(bb: BbPluginApi, archived: boolean): Promise<ThreadMeta[]> {
  const out: ThreadMeta[] = [];
  let offset = 0;
  for (;;) {
    const page = await bb.sdk.threads.list({ archived, limit: LIST_PAGE_SIZE, offset });
    for (const thread of page) {
      out.push({ id: thread.id, updatedAt: thread.updatedAt, archived: thread.archivedAt !== null || archived });
    }
    if (page.length < LIST_PAGE_SIZE) break;
    offset += page.length;
  }
  return out;
}

async function readAssistantMessages(bb: BbPluginApi, threadId: string): Promise<string[]> {
  const seenRowIds = new Set<string>();
  const messages: string[] = [];
  let beforeAnchorId: string | undefined;
  let beforeAnchorSeq: string | undefined;

  for (let page = 0; page < MAX_TIMELINE_PAGES; page++) {
    const response = await bb.sdk.threads.timeline({
      threadId,
      segmentLimit: TIMELINE_SEGMENT_LIMIT,
      ...(beforeAnchorId !== undefined ? { beforeAnchorId, beforeAnchorSeq } : {}),
    });
    for (const row of response.rows) {
      if (row.kind === "conversation" && row.role === "assistant" && !seenRowIds.has(row.id)) {
        seenRowIds.add(row.id);
        if (row.text.trim() !== "") messages.push(row.text);
      }
    }
    const cursor = response.timelinePage?.olderCursor ?? null;
    if (cursor === null) break;
    if (cursor.anchorId === beforeAnchorId && String(cursor.anchorSeq) === beforeAnchorSeq) break;
    beforeAnchorId = cursor.anchorId;
    beforeAnchorSeq = String(cursor.anchorSeq);
  }
  return messages;
}

async function mapBounded<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const run = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await worker(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
}

function parseComponentsJson(raw: string): Record<string, ComponentTally> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return parsed as Record<string, ComponentTally>;
  } catch {
    return {};
  }
}

export function createUsageStatsSource(
  bb: BbPluginApi,
  openDb: () => Database.Database,
  resolveUi: UiResolver,
): UsageStatsSource {
  let db: Database.Database | null = null;
  let inFlight: Promise<UsageStatsReport> | null = null;

  function database(): Database.Database {
    if (db === null) {
      db = openDb();
      db.exec(SCHEMA);
    }
    return db;
  }

  async function scan(force: boolean): Promise<UsageStatsReport> {
    const conn = database();
    const [active, archived] = await Promise.all([listBucket(bb, false), listBucket(bb, true)]);
    const byId = new Map<string, ThreadMeta>();
    for (const thread of [...active, ...archived]) byId.set(thread.id, thread);
    const allThreads = [...byId.values()];

    const existingRows = conn.prepare("SELECT * FROM component_usage_threads").all() as CachedThreadRow[];
    const existingById = new Map(existingRows.map((row) => [row.thread_id, row]));

    // Prune threads that no longer exist.
    const deleteStmt = conn.prepare("DELETE FROM component_usage_threads WHERE thread_id = ?");
    const staleIds = existingRows.filter((row) => !byId.has(row.thread_id)).map((row) => row.thread_id);
    if (staleIds.length > 0) {
      const tx = conn.transaction((ids: readonly string[]) => {
        for (const id of ids) deleteStmt.run(id);
      });
      tx(staleIds);
    }

    const upsertStmt = conn.prepare(`
      INSERT INTO component_usage_threads (
        thread_id, updated_at, archived, ui_blocks, app_blocks, directive_blocks, broken_blocks, components_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        updated_at = excluded.updated_at,
        archived = excluded.archived,
        ui_blocks = excluded.ui_blocks,
        app_blocks = excluded.app_blocks,
        directive_blocks = excluded.directive_blocks,
        broken_blocks = excluded.broken_blocks,
        components_json = excluded.components_json
    `);

    const toScan = allThreads.filter((thread) => {
      if (force) return true;
      const cached = existingById.get(thread.id);
      return cached === undefined || cached.updated_at !== thread.updatedAt || (cached.archived === 1) !== thread.archived;
    });

    await mapBounded(toScan, SCAN_CONCURRENCY, async (thread) => {
      try {
        const messages = await readAssistantMessages(bb, thread.id);
        const summary = await summarizeMessagesUsage(messages, resolveUi);
        upsertStmt.run(
          thread.id,
          thread.updatedAt,
          thread.archived ? 1 : 0,
          summary.uiBlocks,
          summary.appBlocks,
          summary.directiveBlocks,
          summary.brokenBlocks,
          JSON.stringify(summary.components),
        );
      } catch (cause) {
        bb.log.warn(`usage scan skipped ${thread.id}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    });

    const rows = conn.prepare("SELECT * FROM component_usage_threads").all() as CachedThreadRow[];
    let threadsActive = 0;
    let threadsArchived = 0;
    let threadsWithUi = 0;
    let uiBlocks = 0;
    let appBlocks = 0;
    let directiveBlocks = 0;
    let brokenBlocks = 0;

    const totals = new Map<ComponentName, { calls: number; blocks: number; threads: number }>();
    for (const name of Object.keys(COMPONENTS) as ComponentName[]) {
      totals.set(name, { calls: 0, blocks: 0, threads: 0 });
    }

    for (const row of rows) {
      if (row.archived === 1) threadsArchived += 1;
      else threadsActive += 1;
      if (row.ui_blocks > 0 || row.app_blocks > 0) threadsWithUi += 1;
      uiBlocks += row.ui_blocks;
      appBlocks += row.app_blocks;
      directiveBlocks += row.directive_blocks;
      brokenBlocks += row.broken_blocks;

      const parsed = parseComponentsJson(row.components_json);
      for (const [name, tally] of Object.entries(parsed)) {
        if (!Object.hasOwn(COMPONENTS, name)) continue;
        const entry = totals.get(name as ComponentName)!;
        entry.calls += tally.calls;
        entry.blocks += tally.blocks;
        if (tally.calls > 0) entry.threads += 1;
      }
    }

    let totalCalls = 0;
    let usedComponents = 0;
    for (const entry of totals.values()) {
      totalCalls += entry.calls;
      if (entry.calls > 0) usedComponents += 1;
    }

    const components: ComponentUsageRow[] = [...totals.entries()]
      .map(([name, entry]) => ({
        name,
        group: COMPONENTS[name].group,
        calls: entry.calls,
        blocks: entry.blocks,
        threads: entry.threads,
        share: totalCalls > 0 ? entry.calls / totalCalls : 0,
      }))
      .sort((a, b) => b.calls - a.calls || b.blocks - a.blocks || a.name.localeCompare(b.name));

    return {
      scannedAt: Date.now(),
      threadsTotal: rows.length,
      threadsActive,
      threadsArchived,
      threadsWithUi,
      uiBlocks,
      appBlocks,
      directiveBlocks,
      brokenBlocks,
      totalCalls,
      usedComponents,
      totalComponents: components.length,
      components,
    };
  }

  return {
    getStats(options) {
      const force = options?.force === true;
      if (inFlight !== null && !force) return inFlight;
      const run = scan(force).finally(() => {
        if (inFlight === run) inFlight = null;
      });
      inFlight = run;
      return run;
    },
  };
}
