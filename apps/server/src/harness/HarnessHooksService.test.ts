// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterEach, describe, expect } from "vite-plus/test";

import { ServerSettingsService } from "../serverSettings.ts";
import { selectUntrustedGateHooks } from "./CodexHookTrust.ts";
import * as HarnessHooksService from "./HarnessHooksService.ts";

const hasCompiler = NodeChildProcess.spawnSync("cc", ["--version"]).status === 0;

interface HookGroup {
  readonly matcher?: string;
  readonly hooks: ReadonlyArray<{ readonly command: string }>;
}
const commandsOf = (groups: ReadonlyArray<HookGroup> | undefined) =>
  (groups ?? []).flatMap((group) => group.hooks.map((hook) => hook.command));
const readJson = (file: string) => JSON.parse(NodeFS.readFileSync(file, "utf8"));

describe("HarnessHooksService", () => {
  let tmpDir: string | undefined;

  afterEach(() => {
    if (tmpDir) {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  /** A home with the three harnesses, the Node hooks wired into Claude, and one hook of the user's. */
  const seedHome = () => {
    tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-harness-hooks-test-"));
    const homeDir = NodePath.join(tmpDir, "home");
    const binaryPath = NodePath.join(homeDir, ".local", "bin", "t3-harness-gate");
    NodeFS.mkdirSync(NodePath.dirname(binaryPath), { recursive: true });
    NodeFS.writeFileSync(binaryPath, "#!/bin/sh\nexit 0\n");
    const hooksDir = NodePath.join(homeDir, ".claude", "hooks");
    NodeFS.mkdirSync(hooksDir, { recursive: true });
    for (const name of ["verify-gate.mjs", "limits-gate.mjs", "sim-gate.mjs"]) {
      NodeFS.writeFileSync(NodePath.join(hooksDir, name), "");
    }
    const claudeSettings = NodePath.join(homeDir, ".claude", "settings.json");
    NodeFS.writeFileSync(
      claudeSettings,
      JSON.stringify({
        theme: "dark",
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                { type: "command", command: `node ${hooksDir}/verify-gate.mjs` },
                { type: "command", command: `node ${hooksDir}/limits-gate.mjs` },
                { type: "command", command: `node ${hooksDir}/sim-gate.mjs` },
                { type: "command", command: "/usr/local/bin/custom-hook" },
              ],
            },
          ],
        },
      }),
    );
    NodeFS.mkdirSync(NodePath.join(homeDir, ".codex"), { recursive: true });
    const geminiHooks = NodePath.join(homeDir, ".gemini", "config", "hooks.json");
    NodeFS.mkdirSync(NodePath.dirname(geminiHooks), { recursive: true });
    NodeFS.writeFileSync(geminiHooks, JSON.stringify({ "my-linter": { PostToolUse: [] } }));
    return {
      homeDir,
      binaryPath,
      hooksDir,
      claudeSettings,
      codexHooks: NodePath.join(homeDir, ".codex", "hooks.json"),
      geminiHooks,
      // No source: the seeded binary stands in for a built gate.
      sourcePath: NodePath.join(homeDir, "no-source.c"),
    };
  };

  it.effect("wires the gate into all three harnesses once and keeps the user's own hooks", () =>
    Effect.gen(function* () {
      const home = seedHome();
      const trustRequests: Array<string> = [];
      const svc = yield* HarnessHooksService.makeWithOptions({
        ...home,
        trustCodexHooks: ({ gateCommand }) =>
          Effect.sync(() => {
            trustRequests.push(gateCommand);
            return 3;
          }),
      });

      const first = yield* svc.syncAllHarnesses;
      expect(first.updated).toEqual(["claude", "codex", "antigravity"]);
      // Codex runs no hook it has not been told to trust, so wiring alone would leave it ungated.
      expect(trustRequests).toEqual([home.binaryPath]);
      expect(first.codexHooksTrusted).toBe(3);

      const claude = readJson(home.claudeSettings);
      expect(claude.theme).toBe("dark");
      const preToolUse = commandsOf(claude.hooks.PreToolUse);
      expect(preToolUse).toContain("/usr/local/bin/custom-hook");
      expect(preToolUse).toContain(home.binaryPath);
      expect(preToolUse.some((command) => command.includes(".mjs"))).toBe(false);
      expect(commandsOf(readJson(home.codexHooks).hooks.PreToolUse)).toEqual([home.binaryPath]);
      const agy = readJson(home.geminiHooks);
      expect(agy["my-linter"]).toEqual({ PostToolUse: [] });
      expect(commandsOf(agy["t3-harness-gate"].PreToolUse)).toEqual([home.binaryPath]);

      // A second start changes nothing, so it must not touch files the user's agents are reading.
      const before = NodeFS.statSync(home.claudeSettings).mtimeMs;
      expect((yield* svc.syncAllHarnesses).updated).toEqual([]);
      expect(NodeFS.statSync(home.claudeSettings).mtimeMs).toBe(before);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "turning the setting off puts the Node hooks back and removes the gate everywhere",
    () =>
      Effect.gen(function* () {
        const home = seedHome();
        yield* (yield* HarnessHooksService.makeWithOptions(home)).syncAllHarnesses;

        const off = yield* HarnessHooksService.makeWithOptions(home).pipe(
          Effect.provide(
            ServerSettingsService.layerTest({ harnessPerformance: { fastHooksEnabled: false } }),
          ),
        );
        const summary = yield* off.syncAllHarnesses;
        expect(summary.enabled).toBe(false);
        expect(summary.updated).toEqual(["claude", "codex", "antigravity"]);

        const claude = readJson(home.claudeSettings);
        const everyCommand = [
          ...commandsOf(claude.hooks.PreToolUse),
          ...commandsOf(claude.hooks.PostToolUse),
          ...commandsOf(claude.hooks.SessionStart),
        ];
        expect(everyCommand.some((command) => command.includes("t3-harness-gate"))).toBe(false);
        expect(everyCommand).toContain("/usr/local/bin/custom-hook");
        const bashHooks = (claude.hooks.PreToolUse as ReadonlyArray<HookGroup>)
          .filter((group) => (group.matcher ?? "").split("|").includes("Bash"))
          .flatMap((group) => group.hooks.map((hook) => hook.command));
        expect(bashHooks).toContain(`node ${home.hooksDir}/verify-gate.mjs`);
        expect(bashHooks).toContain(`node ${home.hooksDir}/limits-gate.mjs`);
        expect(bashHooks).toContain(`node ${home.hooksDir}/sim-gate.mjs`);
        // ui-gate.mjs is not on disk here; a hook whose script is missing would fail every call.
        expect(everyCommand.some((command) => command.includes("ui-gate.mjs"))).toBe(false);

        expect(readJson(home.codexHooks)).toEqual({ hooks: {} });
        expect(readJson(home.geminiHooks)).toEqual({ "my-linter": { PostToolUse: [] } });
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer))),
  );

  it.effect("leaves a config it cannot parse untouched and still wires the other harnesses", () =>
    Effect.gen(function* () {
      const home = seedHome();
      NodeFS.writeFileSync(home.claudeSettings, "{ not json");

      const summary = yield* (yield* HarnessHooksService.makeWithOptions(home)).syncAllHarnesses;

      expect(summary.failed).toEqual(["claude"]);
      expect(summary.updated).toEqual(["codex", "antigravity"]);
      expect(NodeFS.readFileSync(home.claudeSettings, "utf8")).toBe("{ not json");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(!hasCompiler)(
    "rebuilds the installed gate when its source changes and keeps it when the build fails",
    () =>
      Effect.gen(function* () {
        const home = seedHome();
        const sourcePath = NodePath.join(home.homeDir, "gate.c");
        const program = (output: string) =>
          `#include <stdio.h>\nint main(void) { puts("${output}"); return 0; }\n`;
        const run = () => NodeChildProcess.spawnSync(home.binaryPath, { encoding: "utf8" }).stdout;
        const svc = yield* HarnessHooksService.makeWithOptions({ ...home, sourcePath });

        // The seeded binary was built from no known source, so the first source replaces it.
        NodeFS.writeFileSync(sourcePath, program("one"));
        expect(yield* svc.resolveBinaryPath).toBe(home.binaryPath);
        expect(run()).toBe("one\n");

        const builtAt = NodeFS.statSync(home.binaryPath).mtimeMs;
        yield* svc.resolveBinaryPath;
        expect(NodeFS.statSync(home.binaryPath).mtimeMs).toBe(builtAt);

        NodeFS.writeFileSync(sourcePath, program("two"));
        yield* svc.resolveBinaryPath;
        expect(run()).toBe("two\n");

        // A hook pointing at a missing binary fails every tool call, so a broken build changes nothing.
        NodeFS.writeFileSync(sourcePath, "this is not C");
        expect(yield* svc.resolveBinaryPath).toBe(home.binaryPath);
        expect(run()).toBe("two\n");
        expect(NodeFS.readdirSync(NodePath.dirname(home.binaryPath)).toSorted()).toEqual([
          "t3-harness-gate",
          "t3-harness-gate.source-sha256",
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("selectUntrustedGateHooks", () => {
  const gate = "/home/user/.local/bin/t3-harness-gate";
  const hook = (overrides: Record<string, unknown>) =>
    ({
      handlerType: "command",
      command: gate,
      source: "user",
      isManaged: false,
      trustStatus: "untrusted",
      key: "/home/user/.codex/hooks.json:pre_tool_use:0:0",
      currentHash: "sha256:abc",
      ...overrides,
    }) as Parameters<typeof selectUntrustedGateHooks>[0][number];

  it("marks only T3's own gate, and only where Codex would skip it", () => {
    const selected = selectUntrustedGateHooks(
      [
        hook({ key: "new" }),
        hook({ key: "changed", trustStatus: "modified" }),
        hook({ key: "already", trustStatus: "trusted" }),
        // Trusting these would run code nobody reviewed: another program, or a repo's own hook.
        hook({ key: "other-program", command: "/tmp/evil" }),
        hook({ key: "from-a-repo", source: "project" }),
      ],
      gate,
    );
    expect(selected.map((entry) => entry.key)).toEqual(["new", "changed"]);
  });
});
