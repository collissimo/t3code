import * as NodeAssert from "node:assert/strict";

import { orchestratorModeInstructions } from "@t3tools/provider-core/server/orchestratorModeInstructions";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(
          runtime,
          availability,
          orchestratorModeInstructions({ workerModel: "claude-opus-5-5" }),
        );
        NodeAssert.equal(
          context.t3_code_orchestration_05?.value.split("\n")[0],
          "### Working with workers",
        );

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });

  it("uses compact worker-lane orchestration instructions when slimWorkerInstructions is set", () => {
    const full = Object.entries(buildCodexAdditionalContext({ model: "gpt-6.1-sol" }))
      .filter(([key]) => key.startsWith("t3_code_orchestration_"))
      .map(([, entry]) => entry.value)
      .join("\n");
    const slim = Object.entries(
      buildCodexAdditionalContext(
        { model: "gpt-6.1-sol" },
        { browser: true, device: false, slimWorkerInstructions: true },
      ),
    )
      .filter(([key]) => key.startsWith("t3_code_orchestration_"))
      .map(([, entry]) => entry.value)
      .join("\n");

    NodeAssert.ok(slim.includes("delegated worker subagent"));
    NodeAssert.ok(!slim.includes("t3_thread_launch"));
    NodeAssert.ok(!slim.includes("t3_environment_links"));
    NodeAssert.ok(Buffer.byteLength(slim, "utf8") < Buffer.byteLength(full, "utf8") / 4);
  });
});
