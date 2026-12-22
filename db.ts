// Shared SQLite handle and ordered schema migrations for the plugin's own
// database (`<dataDir>/plugins/genui/data.db`). Keeping every migration in one
// append-only array preserves `_bb_migrations` index hashes across upgrades.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { CACHE_MIGRATIONS } from "./web/cache";

/** Append-only migration for compressed Changes/Commits snapshots (index 1). */
export const SNAPSHOT_MIGRATION = `CREATE TABLE project_snapshots (
    key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    body BLOB NOT NULL,
    encoding TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER NOT NULL
  );
  CREATE INDEX project_snapshots_used ON project_snapshots (used_at);
  CREATE INDEX project_snapshots_expires ON project_snapshots (expires_at);`;

/** All plugin database migrations in permanent order. Never reorder or edit applied entries. */
export const DB_MIGRATIONS: readonly string[] = [...CACHE_MIGRATIONS, SNAPSHOT_MIGRATION];

/** Returns a migrated handle to the plugin's SQLite database, migrating once per handle. */
export function createPluginDbOpener(bb: BbPluginApi): () => Database.Database {
  let migrated: Database.Database | null = null;
  return () => {
    const db = bb.storage.database();
    if (db !== migrated) {
      bb.storage.migrate(db, [...DB_MIGRATIONS]);
      migrated = db;
    }
    return db;
  };
}
