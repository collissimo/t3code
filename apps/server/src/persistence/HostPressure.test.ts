// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, describe, expect } from "vite-plus/test";

import * as HostPressure from "./HostPressure.ts";

describe("HostPressure", () => {
  let tmpDir: string | undefined;

  afterEach(() => {
    if (tmpDir) {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  it("parses /proc/pressure/cpu some averages and rejects malformed input", () => {
    const parsed = HostPressure.parseCpuPressure(
      "some avg10=42.75 avg60=18.20 avg300=5.10 total=9134283029\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
    );
    expect(parsed).toEqual({ someAvg10: 42.75, someAvg60: 18.2, someAvg300: 5.1 });
    expect(HostPressure.parseCpuPressure("not valid psi")).toBeNull();
  });

  it.effect("returns null gracefully when PSI file does not exist", () =>
    Effect.gen(function* () {
      const pressure = yield* HostPressure.makeWithPath("/nonexistent/proc/pressure/cpu");
      const snap = yield* pressure.readCpuPressure;
      const wait = yield* pressure.waitForCpuHeadroom({ thresholdPercent: 40, maxWaitMs: 500 });
      expect(snap).toBeNull();
      expect(wait.pressured).toBe(false);
      expect(wait.waitedMs).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("waits until CPU PSI drops below threshold", () =>
    Effect.gen(function* () {
      tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-psi-test-"));
      const psiFile = NodePath.join(tmpDir, "cpu");
      NodeFS.writeFileSync(psiFile, "some avg10=65.00 avg60=50.00 avg300=10.00 total=1\n");

      const pressure = yield* HostPressure.makeWithPath(psiFile);
      const fiber = yield* Effect.forkChild(
        pressure.waitForCpuHeadroom({
          thresholdPercent: 40,
          maxWaitMs: 2_000,
          pollIntervalMs: 100,
        }),
      );
      yield* TestClock.adjust("100 millis");
      NodeFS.writeFileSync(psiFile, "some avg10=12.50 avg60=30.00 avg300=10.00 total=2\n");
      yield* TestClock.adjust("100 millis");

      const result = yield* Fiber.join(fiber);
      expect(result.pressured).toBe(false);
      expect(result.lastAvg10).toBe(12.5);
      expect(result.waitedMs).toBeGreaterThanOrEqual(100);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
