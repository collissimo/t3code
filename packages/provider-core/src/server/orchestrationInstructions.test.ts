import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it.each([
    ["device", "## T3 Code devices"],
    ["browser", "## T3 Code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t3OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT3Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t3OrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(t3OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(t3OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## T3 Code browser"), hasBrowserTools);
      assert.equal(
        t3AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        t3AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## T3 Code browser",
      );
    }
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});

describe("ACP thread instructions", () => {
  const base = {
    interactionMode: "default",
    hasT3Mcp: true,
    hasDeviceTools: false,
    hasBrowserTools: false,
  } as const;
  const rules = "## Thread rules\n\nAlways run the focused tests.";

  it("add nothing to the ACP prompt when a thread has no instructions", () => {
    const plain = t3AcpPromptWithInstructions({ prompt: "Hi.", state: base });
    assert.match(
      plain,
      /escapes\.\n<\/t3_code_instructions>\n\n<user_request>\nHi\.\n<\/user_request>$/,
    );
    assert.notInclude(plain, "T3 thread instructions");
    for (const threadInstructions of [undefined, ""]) {
      assert.equal(
        t3AcpPromptWithInstructions({ prompt: "Hi.", state: { ...base, threadInstructions } }),
        plain,
      );
      assert.equal(
        t3AcpPromptWithInstructions({
          prompt: "Hi.",
          state: { ...base, threadInstructions },
          previousState: base,
        }),
        "Hi.",
      );
    }
  });

  it("deliver once, then again only when they change or are removed", () => {
    const state = { ...base, threadInstructions: rules };
    const first = t3AcpPromptWithInstructions({ prompt: "Go.", state });
    assert.include(first, `\n\n${rules}\n</t3_code_instructions>`);
    assert.notInclude(first, "replace earlier");

    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );

    const changed = t3AcpPromptWithInstructions({
      prompt: "Next.",
      state: { ...base, threadInstructions: "## Thread rules\n\nNew rule." },
      previousState: state,
    });
    assert.include(
      changed,
      "The following T3 thread instructions replace earlier T3 thread instructions:\n## Thread rules\n\nNew rule.\n</t3_code_instructions>",
    );

    const removed = t3AcpPromptWithInstructions({
      prompt: "Done.",
      state: base,
      previousState: state,
    });
    assert.include(
      removed,
      "Earlier T3 thread instructions no longer apply.\n</t3_code_instructions>",
    );
    assert.notInclude(removed, rules);
  });

  it("resend unchanged thread instructions without a replacement notice when the mode changes", () => {
    const state = { ...base, threadInstructions: rules };
    const planned = t3AcpPromptWithInstructions({
      prompt: "Plan.",
      state: { ...state, interactionMode: "plan" },
      previousState: state,
    });
    assert.include(planned, rules);
    assert.notInclude(planned, "replace earlier");
  });
});
