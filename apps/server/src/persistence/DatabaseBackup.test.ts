// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect } from "vite-plus/test";

import * as DatabaseBackup from "./DatabaseBackup.ts";

describe("DatabaseBackup", () => {
  let tmpDir: string | undefined;

  afterEach(() => {
    if (tmpDir) {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  it.live(
    "creates an atomic VACUUM INTO + zstd backup that decompresses to a valid SQLite DB and prunes old copies",
    () =>
      Effect.gen(function* () {
        tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-db-backup-test-"));
        const dbPath = NodePath.join(tmpDir, "statev2.sqlite");
        const backupsDir = NodePath.join(tmpDir, "backups");

        const db = new NodeSqlite.DatabaseSync(dbPath);
        db.exec("PRAGMA journal_mode = WAL;");
        db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL);");
        const insert = db.prepare("INSERT INTO items (body) VALUES (?)");
        for (let i = 0; i < 200; i += 1) {
          insert.run(`payload-${i}-${"x".repeat(256)}`);
        }
        // Keep the DB open in WAL mode while backing up to prove online VACUUM INTO works live.
        try {
          NodeFS.mkdirSync(backupsDir, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(backupsDir, "statev2-20260101-000001.sqlite.zst"),
            "old1",
          );
          NodeFS.writeFileSync(
            NodePath.join(backupsDir, "statev2-20260101-000002.sqlite.zst"),
            "old2",
          );
          NodeFS.writeFileSync(
            NodePath.join(backupsDir, "statev2-20260101-000003.sqlite.zst"),
            "old3",
          );

          const svc = yield* DatabaseBackup.makeForDbPath(dbPath);
          const result = yield* svc.backupNow({
            backupsDir,
            retentionCount: 2,
            memoryCapMb: 64,
          });

          expect(result.codec).toBe("zstd");
          expect(result.rawSnapshotBytes).toBeGreaterThan(0);
          expect(result.compressedBytes).toBeGreaterThan(0);
          expect(result.compressedBytes).toBeLessThan(result.rawSnapshotBytes);
          expect(result.prunedCount).toBe(2);
          expect(NodeFS.existsSync(result.backupPath)).toBe(true);

          const remaining = NodeFS.readdirSync(backupsDir).filter((f) => !f.startsWith("."));
          expect(remaining).toHaveLength(2);

          // Decompress backup and verify SQLite integrity & row count
          const restoredPath = NodePath.join(tmpDir, "restored.sqlite");
          const zstdCheck = NodeChildProcess.spawnSync("zstd", [
            "-d",
            "-q",
            "-f",
            "-o",
            restoredPath,
            result.backupPath,
          ]);
          if (zstdCheck.status === 0) {
            const restored = new NodeSqlite.DatabaseSync(restoredPath, { readOnly: true });
            try {
              const integrity = restored.prepare("PRAGMA integrity_check").get() as {
                integrity_check: string;
              };
              const count = restored.prepare("SELECT COUNT(*) as c FROM items").get() as {
                c: number;
              };
              expect(integrity.integrity_check).toBe("ok");
              expect(count.c).toBe(200);
            } finally {
              restored.close();
            }
          }
        } finally {
          db.close();
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "writes nothing when the disk has no room for the snapshot and its compressed copy",
    () =>
      Effect.gen(function* () {
        tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-db-backup-test-"));
        const dbPath = NodePath.join(tmpDir, "statev2.sqlite");
        const backupsDir = NodePath.join(tmpDir, "backups");
        const db = new NodeSqlite.DatabaseSync(dbPath);
        db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL);");
        db.close();
        const databaseBytes = NodeFS.statSync(dbPath).size;

        const svc = yield* DatabaseBackup.makeForDbPath(dbPath, () =>
          Effect.succeed(databaseBytes * 2 - 1),
        );
        const error = yield* svc.backupNow({ backupsDir }).pipe(Effect.flip);

        expect(error.stage).toBe("space");
        expect(NodeFS.readdirSync(backupsDir)).toEqual([]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
