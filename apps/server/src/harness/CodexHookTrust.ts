import { providerProbeEnvironment } from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import type * as CodexSchema from "effect-codex-app-server/schema";

import { withCodexAppServerClient } from "../provider/CodexProvider.ts";

type CodexHook = CodexSchema.V2HooksListResponse["data"][number]["hooks"][number];

/**
 * The hooks T3 may mark as reviewed: only ones that run T3's own gate binary from the user's own
 * config, and only when Codex would otherwise skip them.
 */
export function selectUntrustedGateHooks(
  hooks: ReadonlyArray<CodexHook>,
  gateCommand: string,
): ReadonlyArray<CodexHook> {
  return hooks.filter(
    (hook) =>
      hook.handlerType === "command" &&
      hook.command === gateCommand &&
      hook.source === "user" &&
      !hook.isManaged &&
      (hook.trustStatus === "untrusted" || hook.trustStatus === "modified"),
  );
}

/**
 * Codex skips a hook until its definition is reviewed, and offers that review only in its TUI. T3
 * wrote the gate hooks itself, so it records their trust through Codex's own app-server, which
 * computes the hash. Returns how many hooks it marked.
 */
export const trustCodexGateHooks = Effect.fn("CodexHookTrust.trustCodexGateHooks")(
  function* (input: { readonly gateCommand: string; readonly cwd: string }) {
    const { client } = yield* withCodexAppServerClient({
      binaryPath: "codex",
      cwd: input.cwd,
      environment: providerProbeEnvironment(process.env),
    });
    const listed = yield* client.request("hooks/list", { cwds: [input.cwd] });
    const pending = selectUntrustedGateHooks(
      listed.data.flatMap((entry) => entry.hooks),
      input.gateCommand,
    );
    if (pending.length === 0) return 0;
    yield* client.request("config/batchWrite", {
      edits: [
        {
          keyPath: "hooks.state",
          mergeStrategy: "upsert",
          value: Object.fromEntries(
            pending.map((hook) => [hook.key, { trusted_hash: hook.currentHash }]),
          ),
        },
      ],
      reloadUserConfig: true,
    });
    return pending.length;
  },
  Effect.scoped,
  Effect.timeout("20 seconds"),
);
