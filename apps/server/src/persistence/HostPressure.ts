import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

export interface CpuPressureSnapshot {
  readonly someAvg10: number;
  readonly someAvg60: number;
  readonly someAvg300: number;
}

export interface WaitForCpuHeadroomOptions {
  readonly thresholdPercent: number;
  readonly maxWaitMs: number;
  readonly pollIntervalMs?: number;
}

export interface WaitForCpuHeadroomResult {
  readonly waitedMs: number;
  readonly lastAvg10: number | null;
  readonly pressured: boolean;
}

const DEFAULT_CPU_PSI_PATH = "/proc/pressure/cpu";
const DEFAULT_POLL_INTERVAL_MS = 1_000;

const SOME_LINE = /^some\s+avg10=([\d.]+)\s+avg60=([\d.]+)\s+avg300=([\d.]+)/m;

/** Parses Linux `/proc/pressure/cpu` `some` averages; returns null on malformed text. */
export function parseCpuPressure(raw: string): CpuPressureSnapshot | null {
  const match = SOME_LINE.exec(raw);
  if (match === null) return null;
  const someAvg10 = Number.parseFloat(match[1]!);
  const someAvg60 = Number.parseFloat(match[2]!);
  const someAvg300 = Number.parseFloat(match[3]!);
  if (!Number.isFinite(someAvg10) || !Number.isFinite(someAvg60) || !Number.isFinite(someAvg300)) {
    return null;
  }
  return { someAvg10, someAvg60, someAvg300 };
}

export class HostPressure extends Context.Service<
  HostPressure,
  {
    /** Reads Linux CPU PSI (`some avg10/60/300`); null when PSI is unavailable on this OS. */
    readonly readCpuPressure: Effect.Effect<CpuPressureSnapshot | null>;
    /** Waits up to `maxWaitMs` while `some avg10 > thresholdPercent`; no-op when PSI is absent. */
    readonly waitForCpuHeadroom: (
      options: WaitForCpuHeadroomOptions,
    ) => Effect.Effect<WaitForCpuHeadroomResult>;
  }
>()("t3/persistence/HostPressure") {}

export const makeWithPath = Effect.fn("HostPressure.makeWithPath")(function* (psiPath: string) {
  const fs = yield* FileSystem.FileSystem;

  const readCpuPressure = Effect.fn("HostPressure.readCpuPressure")(function* () {
    const text = yield* fs
      .readFileString(psiPath)
      .pipe(Effect.orElseSucceed((): string | null => null));
    return text === null ? null : parseCpuPressure(text);
  });

  const waitForCpuHeadroom = Effect.fn("HostPressure.waitForCpuHeadroom")(function* (
    options: WaitForCpuHeadroomOptions,
  ) {
    if (options.thresholdPercent <= 0 || options.maxWaitMs <= 0) {
      return { waitedMs: 0, lastAvg10: null, pressured: false };
    }
    const startedAt = yield* Clock.currentTimeMillis;
    const pollMs = Math.max(50, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    let snapshot = yield* readCpuPressure();
    while (snapshot !== null && snapshot.someAvg10 > options.thresholdPercent) {
      const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
      if (elapsed >= options.maxWaitMs) {
        return { waitedMs: elapsed, lastAvg10: snapshot.someAvg10, pressured: true };
      }
      const remaining = options.maxWaitMs - elapsed;
      yield* Effect.sleep(Duration.millis(Math.min(pollMs, remaining)));
      snapshot = yield* readCpuPressure();
    }
    const waitedMs = (yield* Clock.currentTimeMillis) - startedAt;
    return {
      waitedMs,
      lastAvg10: snapshot?.someAvg10 ?? null,
      pressured: snapshot !== null && snapshot.someAvg10 > options.thresholdPercent,
    };
  });

  return HostPressure.of({
    readCpuPressure: readCpuPressure(),
    waitForCpuHeadroom,
  });
});

export const layer = Layer.effect(HostPressure, makeWithPath(DEFAULT_CPU_PSI_PATH));
