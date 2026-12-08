import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HandoffsError } from "../errors.ts";

const ATTEMPTS = 5;

/**
 * Opens a read-only copy of the database in a fresh temp dir, so reading never touches the live
 * files (no -shm, no checkpoint, no migration). Copies the main file and, when present, the -wal
 * (never the -shm: SQLite rebuilds it), and retries when the main file changed mid-copy.
 * `cleanup()` closes the copy and removes the temp dir.
 */
export function openSnapshot(dbPath: string): { db: Database; cleanup(): void } {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const tmp = mkdtempSync(join(tmpdir(), "handproof-stats-"));
    try {
      const before = statSync(dbPath);
      copyFileSync(dbPath, join(tmp, "db.sqlite"));
      if (existsSync(`${dbPath}-wal`)) copyFileSync(`${dbPath}-wal`, join(tmp, "db.sqlite-wal"));
      const after = statSync(dbPath);
      if (before.mtimeMs !== after.mtimeMs || before.size !== after.size) {
        rmSync(tmp, { recursive: true, force: true });
        continue; // a checkpoint ran mid-copy
      }
      const db = new Database(join(tmp, "db.sqlite"), { readwrite: true, create: false, strict: true });
      try {
        db.run("PRAGMA query_only = 1");
      } catch (err) {
        db.close();
        throw err;
      }
      return {
        db,
        cleanup(): void {
          db.close();
          rmSync(tmp, { recursive: true, force: true });
        },
      };
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      throw err;
    }
  }
  throw new HandoffsError("db_busy", "database kept changing while stats copied it; try again");
}
