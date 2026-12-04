// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeWorkerThreads from "node:worker_threads";
import * as NodeZlib from "node:zlib";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

export class DatabaseBackupError extends Schema.TaggedError<DatabaseBackupError>()(
  "DatabaseBackupError",
  {
    stage: Schema.Literals(["space", "vacuum", "compress", "finalize", "prune"]),
    sourcePath: Schema.String,
    destinationPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Database backup failed during ${this.stage} for ${this.sourcePath}.`;
  }
}

export interface DatabaseBackupOptions {
  readonly retentionCount?: number;
  readonly memoryCapMb?: number;
  readonly backupsDir?: string;
}

export interface DatabaseBackupResult {
  readonly backupPath: string;
  readonly compressedBytes: number;
  readonly rawSnapshotBytes: number;
  readonly codec: "zstd" | "gzip";
  readonly prunedCount: number;
  readonly durationMs: number;
}

const DEFAULT_RETENTION_COUNT = 5;
const DEFAULT_MEMORY_CAP_MB = 128;

// Online atomic copy via VACUUM INTO under bounded SQLite cache/temp settings; runs in a worker so the event loop stays free.
const backupWorkerSource = `
const { workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const database = new DatabaseSync(workerData.sourcePath, { readOnly: true });
try {
  database.exec("PRAGMA busy_timeout = 5000");
  database.exec("PRAGMA temp_store = FILE");
  database.exec("PRAGMA cache_size = -" + String(workerData.cacheSizeKb));
  database.prepare("VACUUM INTO ?").run(workerData.snapshotPath);
} finally {
  database.close();
}
`;

function formatBackupStamp(ms: number): string {
  const parts = DateTime.toPartsUtc(DateTime.makeUnsafe(ms));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${parts.year}${pad(parts.month)}${pad(parts.day)}-${pad(parts.hour)}${pad(parts.minute)}${pad(parts.second)}`;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

const compressWithZstdCli = (
  sourcePath: string,
  destinationPath: string,
): Effect.Effect<boolean, never> =>
  Effect.callback<boolean>((resume) => {
    const child = NodeChildProcess.spawn(
      "zstd",
      ["-q", "-f", "-3", "-T1", "-o", destinationPath, sourcePath],
      { stdio: "ignore" },
    );
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(ok));
    };
    child.once("error", () => finish(false));
    child.once("exit", (code) => finish(code === 0));
    return Effect.sync(() => {
      child.kill("SIGTERM");
    });
  });

const compressWithNodeStream = (
  sourcePath: string,
  destinationPath: string,
): Effect.Effect<"zstd" | "gzip", DatabaseBackupError> =>
  Effect.tryPromise({
    try: async () => {
      const createZstd = (
        NodeZlib as typeof NodeZlib & {
          createZstdCompress?: (options?: Record<string, unknown>) => NodeJS.ReadWriteStream;
        }
      ).createZstdCompress;
      if (typeof createZstd === "function") {
        await NodeStreamPromises.pipeline(
          NodeFS.createReadStream(sourcePath),
          createZstd(),
          NodeFS.createWriteStream(destinationPath),
        );
        return "zstd" as const;
      }
      await NodeStreamPromises.pipeline(
        NodeFS.createReadStream(sourcePath),
        NodeZlib.createGzip({ level: 6 }),
        NodeFS.createWriteStream(destinationPath),
      );
      return "gzip" as const;
    },
    catch: (cause) =>
      new DatabaseBackupError({
        stage: "compress",
        sourcePath,
        destinationPath,
        cause,
      }),
  });

const runVacuumIntoWorker = (
  sourcePath: string,
  snapshotPath: string,
  cacheSizeKb: number,
): Effect.Effect<void, DatabaseBackupError> =>
  Effect.callback<void, DatabaseBackupError>((resume) => {
    let settled = false;
    const finish = (effect: Effect.Effect<void, DatabaseBackupError>) => {
      if (settled) return;
      settled = true;
      resume(effect);
    };
    const worker = new NodeWorkerThreads.Worker(backupWorkerSource, {
      eval: true,
      workerData: { sourcePath, snapshotPath, cacheSizeKb },
    });
    worker.once("error", (cause) =>
      finish(
        Effect.fail(
          new DatabaseBackupError({
            stage: "vacuum",
            sourcePath,
            destinationPath: snapshotPath,
            cause,
          }),
        ),
      ),
    );
    worker.once("exit", (code) => {
      if (code === 0) {
        finish(Effect.void);
      } else {
        finish(
          Effect.fail(
            new DatabaseBackupError({
              stage: "vacuum",
              sourcePath,
              destinationPath: snapshotPath,
              cause: new Error(`VACUUM INTO worker exited with code ${code}`),
            }),
          ),
        );
      }
    });
    return Effect.promise(() => worker.terminate().then(() => undefined));
  });

export class DatabaseBackup extends Context.Service<
  DatabaseBackup,
  {
    /** Creates an atomic online `VACUUM INTO` snapshot, compresses with zstd, and prunes old copies. */
    readonly backupNow: (
      options?: DatabaseBackupOptions,
    ) => Effect.Effect<DatabaseBackupResult, DatabaseBackupError>;
  }
>()("t3/persistence/DatabaseBackup") {}

/** Bytes an unprivileged process may still write under `directory`; `null` when unknown. */
const readAvailableBytes = (directory: string): Effect.Effect<number | null> =>
  Effect.promise(() =>
    NodeFSP.statfs(directory).then(
      (stats) => stats.bavail * stats.bsize,
      () => null,
    ),
  );

export const makeForDbPath = Effect.fn("DatabaseBackup.makeForDbPath")(function* (
  dbPath: string,
  availableBytes: (directory: string) => Effect.Effect<number | null> = readAvailableBytes,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const removeAbandonedTemps = Effect.fnUntraced(function* (backupsDir: string) {
    const entries = yield* fs
      .readDirectory(backupsDir)
      .pipe(Effect.orElseSucceed((): Array<string> => []));
    for (const entry of entries) {
      const match = /^\.backup-tmp-(\d+)-/.exec(entry);
      if (match === null || isProcessAlive(Number(match[1]))) continue;
      yield* fs
        .remove(path.join(backupsDir, entry), { recursive: true, force: true })
        .pipe(Effect.ignore);
    }
  });

  const backupNow = Effect.fn("DatabaseBackup.backupNow")(function* (
    options?: DatabaseBackupOptions,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    const backupsDir = options?.backupsDir ?? path.join(path.dirname(dbPath), "backups");
    const retentionCount = Math.max(1, options?.retentionCount ?? DEFAULT_RETENTION_COUNT);
    const memoryCapMb = Math.max(16, options?.memoryCapMb ?? DEFAULT_MEMORY_CAP_MB);
    // Reserve half the memory cap for SQLite page cache (in KiB) so zstd/OS stay under the budget.
    const cacheSizeKb = Math.floor((memoryCapMb * 1024) / 2);

    yield* fs.makeDirectory(backupsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new DatabaseBackupError({
            stage: "finalize",
            sourcePath: dbPath,
            destinationPath: backupsDir,
            cause,
          }),
      ),
    );
    yield* removeAbandonedTemps(backupsDir);

    // The snapshot and its compressed copy sit side by side until the snapshot is removed. A disk
    // that fills up on the way would stop the live database from writing, so check for room first.
    const databaseBytes = yield* fs.stat(dbPath).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orElseSucceed(() => 0),
    );
    const freeBytes = yield* availableBytes(backupsDir);
    if (freeBytes !== null && freeBytes < databaseBytes * 2) {
      return yield* new DatabaseBackupError({
        stage: "space",
        sourcePath: dbPath,
        destinationPath: backupsDir,
        cause: new Error(
          `A backup needs ${databaseBytes * 2} free bytes and ${freeBytes} are available.`,
        ),
      });
    }

    const dbStem = path.basename(dbPath, path.extname(dbPath));
    const stamp = formatBackupStamp(startedAt);
    const tempDir = path.join(backupsDir, `.backup-tmp-${process.pid}-${startedAt}`);
    yield* fs.makeDirectory(tempDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new DatabaseBackupError({
            stage: "vacuum",
            sourcePath: dbPath,
            destinationPath: tempDir,
            cause,
          }),
      ),
    );

    const snapshotPath = path.join(tempDir, `${dbStem}.sqlite`);

    const result = yield* Effect.gen(function* () {
      yield* runVacuumIntoWorker(dbPath, snapshotPath, cacheSizeKb);
      const snapshotInfo = yield* fs.stat(snapshotPath).pipe(
        Effect.mapError(
          (cause) =>
            new DatabaseBackupError({
              stage: "vacuum",
              sourcePath: dbPath,
              destinationPath: snapshotPath,
              cause,
            }),
        ),
      );
      const rawSnapshotBytes = Number(snapshotInfo.size);

      const tempCompressedZst = path.join(tempDir, `${dbStem}.sqlite.zst`);
      const cliOk = yield* compressWithZstdCli(snapshotPath, tempCompressedZst);
      let codec: "zstd" | "gzip" = "zstd";
      let compressedTempPath = tempCompressedZst;
      if (!cliOk) {
        yield* fs.remove(tempCompressedZst, { force: true }).pipe(Effect.ignore);
        codec = yield* compressWithNodeStream(snapshotPath, tempCompressedZst);
        if (codec === "gzip") {
          const tempCompressedGz = path.join(tempDir, `${dbStem}.sqlite.gz`);
          yield* fs.rename(tempCompressedZst, tempCompressedGz).pipe(
            Effect.mapError(
              (cause) =>
                new DatabaseBackupError({
                  stage: "compress",
                  sourcePath: tempCompressedZst,
                  destinationPath: tempCompressedGz,
                  cause,
                }),
            ),
          );
          compressedTempPath = tempCompressedGz;
        }
      }

      const ext = codec === "zstd" ? "zst" : "gz";
      const finalPath = path.join(backupsDir, `${dbStem}-${stamp}.sqlite.${ext}`);
      yield* fs.rename(compressedTempPath, finalPath).pipe(
        Effect.mapError(
          (cause) =>
            new DatabaseBackupError({
              stage: "finalize",
              sourcePath: compressedTempPath,
              destinationPath: finalPath,
              cause,
            }),
        ),
      );

      const finalInfo = yield* fs.stat(finalPath).pipe(
        Effect.mapError(
          (cause) =>
            new DatabaseBackupError({
              stage: "finalize",
              sourcePath: dbPath,
              destinationPath: finalPath,
              cause,
            }),
        ),
      );

      const entries = yield* fs.readDirectory(backupsDir).pipe(
        Effect.mapError(
          (cause) =>
            new DatabaseBackupError({
              stage: "prune",
              sourcePath: dbPath,
              destinationPath: backupsDir,
              cause,
            }),
        ),
      );
      const prefix = `${dbStem}-`;
      const backupFiles = entries
        .filter(
          (name) =>
            name.startsWith(prefix) &&
            (name.endsWith(".sqlite.zst") || name.endsWith(".sqlite.gz")),
        )
        .toSorted();

      let prunedCount = 0;
      while (backupFiles.length > retentionCount) {
        const oldest = backupFiles.shift()!;
        yield* fs.remove(path.join(backupsDir, oldest), { force: true }).pipe(Effect.ignore);
        prunedCount += 1;
      }

      const finishedAt = yield* Clock.currentTimeMillis;
      return {
        backupPath: finalPath,
        compressedBytes: Number(finalInfo.size),
        rawSnapshotBytes,
        codec,
        prunedCount,
        durationMs: Math.max(0, finishedAt - startedAt),
      } satisfies DatabaseBackupResult;
    }).pipe(
      Effect.ensuring(fs.remove(tempDir, { recursive: true, force: true }).pipe(Effect.ignore)),
    );

    return result;
  });

  return DatabaseBackup.of({ backupNow });
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  return yield* makeForDbPath(config.dbPath);
});

export const layer = Layer.effect(DatabaseBackup, make);
