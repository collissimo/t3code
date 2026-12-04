// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect } from "vite-plus/test";

import * as HarnessHooksService from "./HarnessHooksService.ts";

describe("HarnessHooksService", () => {
  let tmpDir: string | undefined;

  afterEach(() => {
    if (tmpDir) {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  it.effect(
    "syncs Claude, Codex, and Antigravity hook configs idempotently while preserving custom hooks",
    () =>
      Effect.gen(function* () {
        tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-harness-hooks-test-"));
        const homeDir = NodePath.join(tmpDir, "home");
        const binPath = NodePath.join(homeDir, ".local", "bin", "t3-harness-gate");
        NodeFS.mkdirSync(NodePath.dirname(binPath), { recursive: true });
        NodeFS.writeFileSync(binPath, "#!/bin/sh\nexit 0\n");

        // Seed all 3 harnesses with pre-existing custom hooks & legacy Node hooks
        NodeFS.mkdirSync(NodePath.join(homeDir, ".claude"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(homeDir, ".claude", "settings.json"),
          JSON.stringify({
            theme: "dark",
            hooks: {
              PreToolUse: [
                {
                  matcher: "Bash",
                  hooks: [
                    {
                      type: "command",
                      command: "node /home/testuser/.claude/hooks/verify-gate.mjs",
                    },
                    { type: "command", command: "node /home/testuser/.claude/hooks/sim-gate.mjs" },
                    { type: "command", command: "/usr/local/bin/custom-hook" },
                  ],
                },
              ],
            },
          }),
        );
        NodeFS.mkdirSync(NodePath.join(homeDir, ".codex"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(homeDir, ".gemini", "config"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(homeDir, ".gemini", "config", "hooks.json"),
          JSON.stringify({ "my-linter": { PostToolUse: [] } }),
        );

        const svc = yield* HarnessHooksService.makeWithOptions({
          homeDir,
          binaryPath: binPath,
        });

        const first = yield* svc.syncAllHarnesses;
        expect(first.binaryPath).toBe(binPath);
        expect(first.updated).toEqual(["claude", "codex", "antigravity"]);

        // Second run is a clean idempotent no-op
        const second = yield* svc.syncAllHarnesses;
        expect(second.updated).toEqual([]);

        const claude = JSON.parse(
          NodeFS.readFileSync(NodePath.join(homeDir, ".claude", "settings.json"), "utf8"),
        );
        expect(claude.theme).toBe("dark");
        const claudeCommands = claude.hooks.PreToolUse.flatMap(
          (g: { hooks: Array<{ command: string }> }) => g.hooks.map((h) => h.command),
        );
        expect(claudeCommands).toContain("/usr/local/bin/custom-hook");
        expect(claudeCommands).toContain(binPath);
        expect(claudeCommands.some((c: string) => c.includes("verify-gate.mjs"))).toBe(false);

        const codex = JSON.parse(
          NodeFS.readFileSync(NodePath.join(homeDir, ".codex", "hooks.json"), "utf8"),
        );
        expect(codex.hooks.PreToolUse[0].hooks[0].command).toBe(binPath);

        const agy = JSON.parse(
          NodeFS.readFileSync(NodePath.join(homeDir, ".gemini", "config", "hooks.json"), "utf8"),
        );
        expect(agy["my-linter"]).toEqual({ PostToolUse: [] });
        expect(agy["t3-harness-gate"].PreToolUse[0].hooks[0].command).toBe(binPath);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
