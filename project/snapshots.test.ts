import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { ChangesView, CommitsView } from "../core/project";
import { DB_MIGRATIONS } from "../db";
import { createSqliteSnapshots, migrateKvSnapshots, type SnapshotStorage } from "./snapshots";

function openDb() {
  const db = new Database(":memory:");
  for (const statement of DB_MIGRATIONS) db.exec(statement);
  return db;
}

function sampleChanges(patchSize = 20_000): ChangesView {
  return {
    ok: true,
    scope: { kind: "branch", branch: "perf/x", head: null, base: "main", onBase: false },
    files: [
      {
        path: "src/app.ts",
        previousPath: null,
        kind: "modified",
        additions: 100,
        deletions: 40,
        untracked: false,
        diff: "inline",
      },
    ],
    totalFiles: 1,
    filter: null,
    listTruncated: false,
    patches: [
      {
        path: "src/app.ts",
        patch: Array.from({ length: Math.ceil(patchSize / 40) }, (_, i) => `+const value_${i} = "unchanged line";\n-const old_${i} = "old line";`).join("\n"),
        truncated: false,
      },
    ],
    livePatches: false,
    takenAt: 1000,
    stored: true,
  };
}

function sampleCommits(): CommitsView {
  return {
    ok: true,
    branch: "perf/x",
    checkout: "branch",
    head: "abcdef1",
    base: "main",
    onBase: false,
    ahead: 1,
    behind: 0,
    commits: [{ sha: "abcdef1234567890", shortSha: "abcdef1", subject: "Perf fix", author: "Dev", authoredAt: 1000 }],
    commitsTruncated: false,
    takenAt: 1000,
    stored: true,
  };
}

describe("createSqliteSnapshots", () => {
  it("compresses diff snapshots and round-trips changes and commits", async () => {
    const db = openDb();
    const store = createSqliteSnapshots(() => db, { now: () => 1_000 });
    const changes = sampleChanges(24_000);
    const commits = sampleCommits();
    const rawBytes = Buffer.byteLength(JSON.stringify({ v: 1, kind: "changes", threadId: "thr_a0000", view: changes }));

    await store.writeChanges("snapshot:thr_a0000:c1", "thr_a0000", changes);
    await store.writeCommits("snapshot:thr_a0000:m1", "thr_a0000", commits);

    expect(store.count()).toBe(2);
    expect(store.size()).toBeLessThan(rawBytes / 3);
    expect(await store.readChanges("snapshot:thr_a0000:c1", "thr_a0000")).toEqual(changes);
    expect(await store.readCommits("snapshot:thr_a0000:m1", "thr_a0000")).toEqual(commits);
    // Thread isolation is enforced.
    expect(await store.readChanges("snapshot:thr_a0000:c1", "thr_other")).toBeNull();
  });

  it("evicts expired and least-recently-used rows when over bounds", async () => {
    const db = openDb();
    let now = 1_000;
    const store = createSqliteSnapshots(() => db, { maxRows: 3, ttlMs: 5_000, touchIntervalMs: 0, now: () => now });
    const commits = sampleCommits();

    await store.writeCommits("k1", "thr_a0000", commits);
    now = 1_100;
    await store.writeCommits("k2", "thr_a0000", commits);
    now = 1_200;
    await store.writeCommits("k3", "thr_a0000", commits);
    // Touch k1 so k2 becomes the oldest.
    now = 1_300;
    expect(await store.readCommits("k1", "thr_a0000")).not.toBeNull();
    now = 1_400;
    await store.writeCommits("k4", "thr_a0000", commits);

    expect(store.count()).toBeLessThanOrEqual(2);
    expect(await store.readCommits("k2", "thr_a0000")).toBeNull();
    expect(await store.readCommits("k4", "thr_a0000")).not.toBeNull();

    // Advance past TTL: expired rows return null.
    now = 10_000;
    expect(await store.readCommits("k4", "thr_a0000")).toBeNull();
  });

  it("throttles used_at writes within touchIntervalMs", async () => {
    const db = openDb();
    let now = 1_000;
    const store = createSqliteSnapshots(() => db, { touchIntervalMs: 60_000, now: () => now });
    await store.writeCommits("k1", "thr_a0000", sampleCommits());
    const initial = db.prepare("SELECT used_at FROM project_snapshots WHERE key = 'k1'").get() as { used_at: number };
    expect(initial.used_at).toBe(1_000);

    now = 10_000;
    await store.readCommits("k1", "thr_a0000");
    const skipped = db.prepare("SELECT used_at FROM project_snapshots WHERE key = 'k1'").get() as { used_at: number };
    expect(skipped.used_at).toBe(1_000);

    now = 65_000;
    await store.readCommits("k1", "thr_a0000");
    const updated = db.prepare("SELECT used_at FROM project_snapshots WHERE key = 'k1'").get() as { used_at: number };
    expect(updated.used_at).toBe(65_000);
  });
});

describe("migrateKvSnapshots", () => {
  it("moves legacy snapshot:* rows into SQLite and deletes them from KV", async () => {
    const db = openDb();
    const store = createSqliteSnapshots(() => db);
    const kvMap = new Map<string, unknown>([
      ["ui:abc1234567", { source: "Card('x', [])" }],
      ["snapshot:thr_a0000:one", { v: 1, kind: "changes", threadId: "thr_a0000", view: sampleChanges(4_000) }],
      ["snapshot:thr_a0000:two", { v: 1, kind: "commits", threadId: "thr_a0000", view: sampleCommits() }],
      ["snapshot:thr_a0000:corrupt", { v: 99 }],
    ]);
    const kv: SnapshotStorage = {
      get: async <T>(key: string) => kvMap.get(key) as T | undefined,
      set: async (key: string, value: unknown) => void kvMap.set(key, value),
      delete: async (key: string) => void kvMap.delete(key),
      list: async (prefix = "") => [...kvMap.keys()].filter((key) => key.startsWith(prefix)),
    };

    const result = await migrateKvSnapshots(kv, store);
    expect(result).toEqual({ migrated: 2, removed: 3 });
    expect(kvMap.has("ui:abc1234567")).toBe(true);
    expect([...kvMap.keys()].filter((key) => key.startsWith("snapshot:"))).toEqual([]);
    expect(await store.readChanges("snapshot:thr_a0000:one", "thr_a0000")).not.toBeNull();
    expect(await store.readCommits("snapshot:thr_a0000:two", "thr_a0000")).not.toBeNull();
  });
});
