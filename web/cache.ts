// A bounded cache of web lookups in the plugin's own SQLite database, so a UI
// rendered again (a reload, another device, the same search in a later reply)
// doesn't fetch again. Least recently used entries go first once the cache
// passes its size; expired entries are kept for conditional revalidation
// until then.
import type Database from "better-sqlite3";

/** Append-only migrations for `bb.storage.migrate`. */
export const CACHE_MIGRATIONS: readonly string[] = [
  `CREATE TABLE web_cache (
    key TEXT PRIMARY KEY,
    body BLOB NOT NULL,
    meta TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER NOT NULL
  );
  CREATE INDEX web_cache_used ON web_cache (used_at);`,
];

/** Per-row bookkeeping counted against the size cap, so tiny rows can't pile up unbounded. */
const ROW_OVERHEAD = 256;

export interface CacheEntry {
  readonly body: Buffer;
  /** JSON the writer stored beside the body (MIME type, validators, credits). */
  readonly meta: string;
  readonly expired: boolean;
}

interface Row {
  body: Buffer;
  meta: string;
  expires_at: number;
  used_at: number;
}

interface Statements {
  get: Database.Statement;
  touch: Database.Statement;
  prevBytes: Database.Statement;
  put: Database.Statement;
  renew: Database.Statement;
  total: Database.Statement;
  oldest: Database.Statement;
  remove: Database.Statement;
  totalBytes: number;
}

export class WebCache {
  private readonly states = new WeakMap<Database.Database, Statements>();

  constructor(
    private readonly database: () => Database.Database,
    private readonly maxBytes: number,
    private readonly now: () => number = Date.now,
    /** Minimum age before `get()` rewrites `used_at` (0 always updates; production throttles to avoid WAL churn). */
    private readonly touchIntervalMs = 0,
  ) {}

  private prepare(db: Database.Database): Statements {
    let state = this.states.get(db);
    if (state !== undefined) return state;
    const total = db.prepare("SELECT COALESCE(SUM(bytes), 0) AS total FROM web_cache");
    const row = total.get() as { total: number };
    state = {
      get: db.prepare("SELECT body, meta, expires_at, used_at FROM web_cache WHERE key = ?"),
      touch: db.prepare("UPDATE web_cache SET used_at = ? WHERE key = ?"),
      prevBytes: db.prepare("SELECT bytes FROM web_cache WHERE key = ?"),
      put: db.prepare(
        `INSERT INTO web_cache (key, body, meta, bytes, expires_at, used_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET body = excluded.body, meta = excluded.meta, bytes = excluded.bytes,
           expires_at = excluded.expires_at, used_at = excluded.used_at`,
      ),
      renew: db.prepare("UPDATE web_cache SET meta = ?, expires_at = ?, used_at = ? WHERE key = ?"),
      total,
      oldest: db.prepare("SELECT key, bytes FROM web_cache ORDER BY used_at ASC LIMIT 64"),
      remove: db.prepare("DELETE FROM web_cache WHERE key = ?"),
      totalBytes: row.total,
    };
    this.states.set(db, state);
    return state;
  }

  get(key: string): CacheEntry | null {
    const db = this.database();
    const state = this.prepare(db);
    const row = state.get.get(key) as Row | undefined;
    if (row === undefined) return null;
    const now = this.now();
    if (this.touchIntervalMs <= 0 || now - row.used_at >= this.touchIntervalMs) {
      state.touch.run(now, key);
    }
    return { body: row.body, meta: row.meta, expired: row.expires_at <= now };
  }

  put(key: string, body: Buffer, meta: string, ttlMs: number): void {
    const db = this.database();
    const state = this.prepare(db);
    const now = this.now();
    const bytes = body.length + meta.length + ROW_OVERHEAD;
    const previous = state.prevBytes.get(key) as { bytes: number } | undefined;
    state.put.run(key, body, meta, bytes, now + ttlMs, now);
    state.totalBytes = previous === undefined ? state.totalBytes + bytes : Math.max(0, state.totalBytes - previous.bytes + bytes);
    this.evict(db, state);
  }

  /** Extends an entry the origin confirmed unchanged (HTTP 304). */
  renew(key: string, meta: string, ttlMs: number): void {
    const db = this.database();
    const state = this.prepare(db);
    const now = this.now();
    state.renew.run(meta, now + ttlMs, now, key);
  }

  /** Total bytes held, as counted against the cap. */
  size(): number {
    return this.prepare(this.database()).totalBytes;
  }

  /** Drops least recently used rows until the cache is back under 80% of its cap. */
  private evict(db: Database.Database, state: Statements): void {
    if (state.totalBytes <= this.maxBytes) return;
    const target = this.maxBytes * 0.8;
    let deleted = false;
    while (state.totalBytes > target) {
      const rows = state.oldest.all() as { key: string; bytes: number }[];
      if (rows.length === 0) break;
      db.transaction(() => {
        for (const row of rows) {
          if (state.totalBytes <= target) break;
          state.remove.run(row.key);
          state.totalBytes = Math.max(0, state.totalBytes - row.bytes);
          deleted = true;
        }
      })();
    }
    if (deleted) {
      try {
        db.pragma("wal_checkpoint(PASSIVE)");
      } catch {
        // Best-effort maintenance only.
      }
    }
  }
}
