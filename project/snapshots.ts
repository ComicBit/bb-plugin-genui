// What Changes and Commits first showed in a reply, kept in plugin storage so
// an old reply keeps meaning what it meant. Keyed by the thread, the reply's
// block (the runtime's `blockKey`) and the request, so a block that streamed
// through `Changes()` before settling on `Changes("uncommitted")` never shows
// one as the other.
//
// Production stores snapshots compressed (zlib deflate) in the plugin's own
// SQLite database (`project_snapshots` in `data.db`) with TTL, row-count and
// total-byte LRU bounds instead of storing large uncompressed JSON blobs in
// BB's shared `plugin_kv` table (`bb.db`). Legacy `snapshot:*` rows in
// `plugin_kv` are migrated lazily on startup and deleted after verifying the
// SQLite write.
import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import type Database from "better-sqlite3";
import type { ChangesView, CommitsView, FilePatch, ProjectRequest } from "../core/project";

/** Maximum uncompressed JSON bytes kept for one snapshot row. */
export const SNAPSHOT_BYTES = 128_000;

/** One file's patch larger than this is not kept: it would crowd out every other file's. */
export const PATCH_BYTES = 48_000;

/** Snapshots expire after 30 days without being read or refreshed. */
export const SNAPSHOT_TTL_MS = 30 * 86_400_000;

/** Maximum snapshot rows kept in `project_snapshots`. */
export const MAX_SNAPSHOT_ROWS = 200;

/** Maximum total compressed bytes kept in `project_snapshots`. */
export const MAX_SNAPSHOT_STORE_BYTES = 8 * 1024 * 1024;

/** Avoid rewriting `used_at` on every read to prevent WAL churn. */
export const SNAPSHOT_TOUCH_INTERVAL_MS = 10 * 60_000;

const ROW_OVERHEAD = 256;
const VERSION = 1;
const MIN_COMPRESS_BYTES = 512;

/** The part of plugin storage snapshots use (`bb.storage.kv`). */
export interface SnapshotStorage {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete?(key: string): Promise<void>;
  list?(prefix?: string): Promise<string[]>;
}

interface Envelope<K extends string, V> {
  readonly v: number;
  readonly kind: K;
  readonly threadId: string;
  readonly view: V;
}

export function snapshotKey(threadId: string, blockKey: string, request: ProjectRequest): string {
  const digest = createHash("sha256").update(JSON.stringify([blockKey, request])).digest("base64url").slice(0, 32);
  return `snapshot:${threadId}:${digest}`;
}

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/**
 * `view` cut to what fits in one storage row: every file's row if they fit
 * (else the first ones, marked truncated), then whole patches in file order
 * while they fit. A file whose patch isn't kept says so when opened.
 */
export function fitChanges(view: ChangesView, patches: readonly FilePatch[], maxBytes = SNAPSHOT_BYTES): ChangesView {
  let used = jsonBytes({ ...view, files: [], patches: [] });
  let files = view.files;
  let listTruncated = view.listTruncated;
  let fileBytes = 0;
  for (let index = 0; index < view.files.length; index++) {
    const size = jsonBytes(view.files[index]) + 1;
    if (used + fileBytes + size > maxBytes) {
      files = view.files.slice(0, index);
      listTruncated = true;
      break;
    }
    fileBytes += size;
  }
  used += fileBytes;
  const byPath = new Map(patches.map((patch) => [patch.path, patch]));
  const kept: FilePatch[] = [];
  for (const file of files) {
    const patch = byPath.get(file.path);
    if (patch === undefined) continue;
    const size = jsonBytes(patch) + 1;
    if (size > PATCH_BYTES || used + size > maxBytes) continue;
    kept.push(patch);
    used += size;
  }
  return { ...view, files, listTruncated, patches: kept, livePatches: false, stored: true };
}

/** Snapshots read and written for one thread; null when there is none (or it isn't readable). */
export interface Snapshots {
  readChanges(key: string, threadId: string): Promise<ChangesView | null>;
  writeChanges(key: string, threadId: string, view: ChangesView): Promise<void>;
  readCommits(key: string, threadId: string): Promise<CommitsView | null>;
  writeCommits(key: string, threadId: string, view: CommitsView): Promise<void>;
}

function validEnvelope<K extends string, V>(stored: unknown, kind: K, threadId: string): V | null {
  if (typeof stored !== "object" || stored === null) return null;
  const envelope = stored as Partial<Envelope<K, V>>;
  if (envelope.v !== VERSION || envelope.kind !== kind || envelope.threadId !== threadId || envelope.view === undefined) {
    return null;
  }
  return envelope.view;
}

export function createSnapshots(storage: SnapshotStorage): Snapshots {
  async function read<K extends string, V>(key: string, kind: K, threadId: string): Promise<V | null> {
    const stored = await storage.get<Envelope<K, V>>(key).catch(() => undefined);
    return validEnvelope<K, V>(stored, kind, threadId);
  }
  async function write<K extends string, V>(key: string, kind: K, threadId: string, view: V): Promise<void> {
    const envelope: Envelope<K, V> = { v: VERSION, kind, threadId, view };
    await storage.set(key, envelope);
  }
  return {
    readChanges: (key: string, threadId: string) => read<"changes", ChangesView>(key, "changes", threadId),
    writeChanges: (key: string, threadId: string, view: ChangesView) => write(key, "changes", threadId, view),
    readCommits: (key: string, threadId: string) => read<"commits", CommitsView>(key, "commits", threadId),
    writeCommits: (key: string, threadId: string, view: CommitsView) => write(key, "commits", threadId, view),
  };
}

interface SnapshotRow {
  kind: string;
  thread_id: string;
  body: Buffer;
  encoding: string;
  expires_at: number;
  used_at: number;
}

interface SnapshotStatements {
  get: Database.Statement;
  touch: Database.Statement;
  prevBytes: Database.Statement;
  put: Database.Statement;
  totals: Database.Statement;
  deleteExpired: Database.Statement;
  oldest: Database.Statement;
  remove: Database.Statement;
  totalBytes: number;
  rowCount: number;
}

export interface SqliteSnapshotOptions {
  readonly maxBytes?: number;
  readonly maxRows?: number;
  readonly ttlMs?: number;
  readonly touchIntervalMs?: number;
  readonly now?: () => number;
}

function encodeEnvelope<K extends string, V>(envelope: Envelope<K, V>): { body: Buffer; encoding: "deflate" | "json" } {
  const raw = Buffer.from(JSON.stringify(envelope), "utf8");
  if (raw.length >= MIN_COMPRESS_BYTES) {
    const compressed = deflateSync(raw, { level: 6 });
    if (compressed.length < raw.length) {
      return { body: compressed, encoding: "deflate" };
    }
  }
  return { body: raw, encoding: "json" };
}

function decodeEnvelope<K extends string, V>(body: Buffer, encoding: string, kind: K, threadId: string): V | null {
  try {
    const raw = encoding === "deflate" ? inflateSync(body, { maxOutputLength: 2 * 1024 * 1024 }) : body;
    return validEnvelope<K, V>(JSON.parse(raw.toString("utf8")), kind, threadId);
  } catch {
    return null;
  }
}

export interface SqliteSnapshots extends Snapshots {
  /** Number of rows currently stored. */
  count(): number;
  /** Total accounted bytes (compressed payload + row overhead). */
  size(): number;
  /** Writes a validated raw envelope directly (used by KV migration). */
  has(key: string): boolean;
}

/**
 * Bounded, deflate-compressed snapshot store backed by the plugin's own SQLite
 * database (`project_snapshots` table created by `DB_MIGRATIONS`).
 */
export function createSqliteSnapshots(database: () => Database.Database, options: SqliteSnapshotOptions = {}): SqliteSnapshots {
  const maxBytes = options.maxBytes ?? MAX_SNAPSHOT_STORE_BYTES;
  const maxRows = options.maxRows ?? MAX_SNAPSHOT_ROWS;
  const ttlMs = options.ttlMs ?? SNAPSHOT_TTL_MS;
  const touchIntervalMs = options.touchIntervalMs ?? SNAPSHOT_TOUCH_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const states = new WeakMap<Database.Database, SnapshotStatements>();

  function prepare(db: Database.Database): SnapshotStatements {
    let state = states.get(db);
    if (state !== undefined) return state;
    const totals = db.prepare("SELECT COALESCE(SUM(bytes), 0) AS total, COUNT(*) AS count FROM project_snapshots");
    const initial = totals.get() as { total: number; count: number };
    state = {
      get: db.prepare("SELECT kind, thread_id, body, encoding, expires_at, used_at FROM project_snapshots WHERE key = ?"),
      touch: db.prepare("UPDATE project_snapshots SET used_at = ? WHERE key = ?"),
      prevBytes: db.prepare("SELECT bytes FROM project_snapshots WHERE key = ?"),
      put: db.prepare(
        `INSERT INTO project_snapshots (key, kind, thread_id, body, encoding, bytes, expires_at, used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET kind = excluded.kind, thread_id = excluded.thread_id,
           body = excluded.body, encoding = excluded.encoding, bytes = excluded.bytes,
           expires_at = excluded.expires_at, used_at = excluded.used_at`,
      ),
      totals,
      deleteExpired: db.prepare("DELETE FROM project_snapshots WHERE expires_at <= ?"),
      oldest: db.prepare("SELECT key, bytes FROM project_snapshots ORDER BY used_at ASC LIMIT 64"),
      remove: db.prepare("DELETE FROM project_snapshots WHERE key = ?"),
      totalBytes: initial.total,
      rowCount: initial.count,
    };
    states.set(db, state);
    return state;
  }

  function evict(db: Database.Database, state: SnapshotStatements, currentTime: number): void {
    const expired = state.deleteExpired.run(currentTime);
    let mutated = expired.changes > 0;
    if (expired.changes > 0) {
      const refreshed = state.totals.get() as { total: number; count: number };
      state.totalBytes = refreshed.total;
      state.rowCount = refreshed.count;
    }
    if (state.totalBytes <= maxBytes && state.rowCount <= maxRows) {
      if (mutated) tryCheckpoint(db);
      return;
    }
    const targetBytes = maxBytes * 0.8;
    const targetRows = Math.floor(maxRows * 0.8);
    while (state.totalBytes > targetBytes || state.rowCount > targetRows) {
      const rows = state.oldest.all() as { key: string; bytes: number }[];
      if (rows.length === 0) break;
      db.transaction(() => {
        for (const row of rows) {
          if (state.totalBytes <= targetBytes && state.rowCount <= targetRows) break;
          state.remove.run(row.key);
          state.totalBytes = Math.max(0, state.totalBytes - row.bytes);
          state.rowCount = Math.max(0, state.rowCount - 1);
          mutated = true;
        }
      })();
    }
    if (mutated) tryCheckpoint(db);
  }

  function tryCheckpoint(db: Database.Database): void {
    try {
      db.pragma("wal_checkpoint(PASSIVE)");
    } catch {
      // Best-effort maintenance only.
    }
  }

  function readSync<K extends string, V>(key: string, kind: K, threadId: string): V | null {
    const db = database();
    const state = prepare(db);
    const row = state.get.get(key) as SnapshotRow | undefined;
    if (row === undefined) return null;
    const currentTime = now();
    if (row.expires_at <= currentTime) {
      state.remove.run(key);
      const refreshed = state.totals.get() as { total: number; count: number };
      state.totalBytes = refreshed.total;
      state.rowCount = refreshed.count;
      return null;
    }
    if (row.kind !== kind || row.thread_id !== threadId) return null;
    if (currentTime - row.used_at >= touchIntervalMs) {
      state.touch.run(currentTime, key);
    }
    return decodeEnvelope<K, V>(row.body, row.encoding, kind, threadId);
  }

  function writeSync<K extends string, V>(key: string, kind: K, threadId: string, view: V): void {
    const db = database();
    const state = prepare(db);
    const currentTime = now();
    const { body, encoding } = encodeEnvelope({ v: VERSION, kind, threadId, view });
    const bytes = body.length + ROW_OVERHEAD;
    const previous = state.prevBytes.get(key) as { bytes: number } | undefined;
    state.put.run(key, kind, threadId, body, encoding, bytes, currentTime + ttlMs, currentTime);
    if (previous === undefined) {
      state.rowCount += 1;
      state.totalBytes += bytes;
    } else {
      state.totalBytes = Math.max(0, state.totalBytes - previous.bytes + bytes);
    }
    evict(db, state, currentTime);
  }

  return {
    async readChanges(key, threadId) {
      return readSync<"changes", ChangesView>(key, "changes", threadId);
    },
    async writeChanges(key, threadId, view) {
      writeSync(key, "changes", threadId, view);
    },
    async readCommits(key, threadId) {
      return readSync<"commits", CommitsView>(key, "commits", threadId);
    },
    async writeCommits(key, threadId, view) {
      writeSync(key, "commits", threadId, view);
    },
    count() {
      const db = database();
      return prepare(db).rowCount;
    },
    size() {
      const db = database();
      return prepare(db).totalBytes;
    },
    has(key) {
      const db = database();
      return prepare(db).prevBytes.get(key) !== undefined;
    },
  };
}

/**
 * One-time lazy migration from legacy `snapshot:*` rows in BB's shared
 * `plugin_kv` table into compressed rows in `project_snapshots` (`data.db`).
 * Deletes each KV row only after it is safely written (or already present /
 * invalid), yielding to the event loop between rows so startup stays snappy.
 */
export async function migrateKvSnapshots(
  kv: SnapshotStorage,
  target: SqliteSnapshots,
  log?: { info?(message: string): void; warn(message: string): void },
): Promise<{ migrated: number; removed: number }> {
  if (typeof kv.list !== "function" || typeof kv.delete !== "function") {
    return { migrated: 0, removed: 0 };
  }
  let keys: string[];
  try {
    keys = await kv.list("snapshot:");
  } catch (cause) {
    log?.warn(`snapshot migration list failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    return { migrated: 0, removed: 0 };
  }
  let migrated = 0;
  let removed = 0;
  for (const key of keys) {
    try {
      if (!target.has(key)) {
        const stored = await kv.get<Envelope<string, unknown>>(key);
        if (stored !== undefined && stored !== null && stored.v === VERSION && typeof stored.threadId === "string") {
          if (stored.kind === "changes" && stored.view !== undefined) {
            await target.writeChanges(key, stored.threadId, stored.view as ChangesView);
            migrated += 1;
          } else if (stored.kind === "commits" && stored.view !== undefined) {
            await target.writeCommits(key, stored.threadId, stored.view as CommitsView);
            migrated += 1;
          }
        }
      }
      await kv.delete(key);
      removed += 1;
    } catch (cause) {
      log?.warn(`snapshot migration failed for ${key}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (removed > 0) {
    log?.info?.(`migrated ${migrated} snapshots from plugin_kv into data.db (removed ${removed} legacy rows)`);
  }
  return { migrated, removed };
}
