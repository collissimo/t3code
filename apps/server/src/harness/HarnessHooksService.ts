// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerSettings from "../serverSettings.ts";

export class HarnessHooksSyncError extends Schema.TaggedError<HarnessHooksSyncError>()(
  "HarnessHooksSyncError",
  {
    harness: Schema.Literals(["claude", "codex", "antigravity", "binary"]),
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to sync ${this.harness} hooks at ${this.path}.`;
  }
}

export interface HarnessSyncSummary {
  readonly binaryPath: string | null;
  readonly updated: ReadonlyArray<"claude" | "codex" | "antigravity">;
  readonly skipped: ReadonlyArray<"claude" | "codex" | "antigravity">;
}

interface HookCommandEntry {
  readonly type: "command";
  readonly command: string;
  readonly timeout: number;
  readonly if?: string;
}

interface HookMatcherGroup {
  readonly matcher?: string;
  readonly hooks: ReadonlyArray<HookCommandEntry>;
}

const LEGACY_NODE_HOOKS = ["ui-gate.mjs", "verify-gate.mjs", "sim-gate.mjs"];
const GATE_BINARY_NAME = "t3-harness-gate";

function isManagedHookCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  if (command.includes(GATE_BINARY_NAME)) return true;
  return LEGACY_NODE_HOOKS.some((name) => command.includes(name));
}

function stripManagedMatchers(
  groups: ReadonlyArray<unknown> | undefined,
): Array<Record<string, unknown>> {
  if (!Array.isArray(groups)) return [];
  const kept: Array<Record<string, unknown>> = [];
  for (const raw of groups) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const group = raw as Record<string, unknown>;
    const hooks = Array.isArray(group.hooks)
      ? group.hooks.filter(
          (h) =>
            !(
              h &&
              typeof h === "object" &&
              isManagedHookCommand((h as Record<string, unknown>).command)
            ),
        )
      : [];
    if (hooks.length > 0) kept.push({ ...group, hooks });
  }
  return kept;
}

/**
 * Replaces legacy Node hooks (`ui-gate.mjs`, `verify-gate.mjs`, `sim-gate.mjs`) and previous
 * `t3-harness-gate` entries in Claude Code `settings.json` with a single compiled binary,
 * preserving all unrelated settings and custom user hooks.
 */
function mergeClaudeHooksSettings(
  existing: Record<string, unknown>,
  binaryPath: string,
  homeDir?: string,
): Record<string, unknown> {
  const existingHooks =
    existing.hooks && typeof existing.hooks === "object" && !Array.isArray(existing.hooks)
      ? (existing.hooks as Record<string, unknown>)
      : {};
  const gate: HookCommandEntry = { type: "command", command: binaryPath, timeout: 25 };
  const uiRulesPattern = homeDir
    ? `Read(/${homeDir.replace(/\/+$/, "")}/.claude/notes/ui.md)`
    : "Read(~/.claude/notes/ui.md)";

  const preToolUse: Array<Record<string, unknown>> = [
    ...stripManagedMatchers(existingHooks.PreToolUse as ReadonlyArray<unknown> | undefined),
    {
      matcher:
        "Bash|Write|Edit|MultiEdit|Artifact|mcp__t3-code__html_preview|mcp__t3-code__html_render",
      hooks: [gate],
    },
    {
      matcher: "Read",
      hooks: [
        {
          ...gate,
          if: uiRulesPattern,
        },
      ],
    },
  ];

  const postToolUse: Array<Record<string, unknown>> = [
    ...stripManagedMatchers(existingHooks.PostToolUse as ReadonlyArray<unknown> | undefined),
    {
      matcher: "Write|Edit|MultiEdit|Bash",
      hooks: [gate],
    },
  ];

  const sessionStart: Array<Record<string, unknown>> = [
    ...stripManagedMatchers(existingHooks.SessionStart as ReadonlyArray<unknown> | undefined),
    {
      matcher: "compact|clear",
      hooks: [gate],
    },
  ];

  return {
    ...existing,
    hooks: {
      ...existingHooks,
      PreToolUse: preToolUse,
      PostToolUse: postToolUse,
      SessionStart: sessionStart,
    },
  };
}

/**
 * Idempotently configures Codex CLI `~/.codex/hooks.json` with `t3-harness-gate`, preserving any
 * unrelated user hook groups.
 */
function mergeCodexHooksConfig(
  existing: Record<string, unknown>,
  binaryPath: string,
): Record<string, unknown> {
  const existingHooks =
    existing.hooks && typeof existing.hooks === "object" && !Array.isArray(existing.hooks)
      ? (existing.hooks as Record<string, unknown>)
      : {};
  const gate: HookCommandEntry = { type: "command", command: binaryPath, timeout: 25 };

  const preToolUse: Array<HookMatcherGroup | Record<string, unknown>> = [
    ...stripManagedMatchers(existingHooks.PreToolUse as ReadonlyArray<unknown> | undefined),
    {
      matcher: "Bash|shell|exec_command|apply_patch|Write|Edit|Read",
      hooks: [gate],
    },
  ];
  const postToolUse: Array<HookMatcherGroup | Record<string, unknown>> = [
    ...stripManagedMatchers(existingHooks.PostToolUse as ReadonlyArray<unknown> | undefined),
    {
      matcher: "Bash|shell|exec_command|apply_patch|Write|Edit",
      hooks: [gate],
    },
  ];
  const sessionStart: Array<HookMatcherGroup | Record<string, unknown>> = [
    ...stripManagedMatchers(existingHooks.SessionStart as ReadonlyArray<unknown> | undefined),
    {
      matcher: "compact|clear",
      hooks: [gate],
    },
  ];

  return {
    ...existing,
    hooks: {
      ...existingHooks,
      PreToolUse: preToolUse,
      PostToolUse: postToolUse,
      SessionStart: sessionStart,
    },
  };
}

/**
 * Idempotently configures Antigravity CLI `~/.gemini/config/hooks.json` with a named
 * `"t3-harness-gate"` hook block, preserving all other named hook blocks.
 */
function mergeAntigravityHooksConfig(
  existing: Record<string, unknown>,
  binaryPath: string,
): Record<string, unknown> {
  const gate = { type: "command", command: binaryPath, timeout: 25 };
  return {
    ...existing,
    [GATE_BINARY_NAME]: {
      enabled: true,
      PreToolUse: [
        {
          matcher:
            "run_command|write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|read_file|view_file|.*html_preview|.*html_render",
          hooks: [gate],
        },
      ],
      PostToolUse: [
        {
          matcher:
            "run_command|write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content",
          hooks: [gate],
        },
      ],
      SessionStart: [gate],
    },
  };
}

const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJsonPretty = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

function defaultNativeSourcePath(): string {
  return NodePath.resolve(import.meta.dirname, "../../native/harness-gate.c");
}

const compileGateBinary = (sourcePath: string, targetPath: string): Effect.Effect<boolean, never> =>
  Effect.callback<boolean>((resume) => {
    const child = NodeChildProcess.spawn(
      "cc",
      ["-O2", "-Wall", "-Wextra", "-o", targetPath, sourcePath],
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

export class HarnessHooksService extends Context.Service<
  HarnessHooksService,
  {
    /** Resolves (or compiles if missing and a C compiler exists) `t3-harness-gate`. */
    readonly resolveBinaryPath: Effect.Effect<string | null>;
    /** Syncs Claude Code, Codex, and Antigravity hook configs when `fastHooksEnabled` is on. */
    readonly syncAllHarnesses: Effect.Effect<HarnessSyncSummary, HarnessHooksSyncError>;
  }
>()("t3/harness/HarnessHooksService") {}

export const makeWithOptions = Effect.fn("HarnessHooksService.makeWithOptions")(
  function* (options?: {
    readonly homeDir?: string;
    readonly sourcePath?: string;
    readonly binaryPath?: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hostHome = yield* HostProcess.HomeDirectory;
    const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);

    const homeDir = options?.homeDir ?? hostHome;
    const sourcePath = options?.sourcePath ?? defaultNativeSourcePath();
    const targetBinary =
      options?.binaryPath ?? path.join(homeDir, ".local", "bin", GATE_BINARY_NAME);

    const existsSafe = (p: string) => fs.exists(p).pipe(Effect.orElseSucceed(() => false));

    const resolveBinaryPath = Effect.fn("HarnessHooksService.resolveBinaryPath")(function* () {
      if (yield* existsSafe(targetBinary)) return targetBinary;
      if (!(yield* existsSafe(sourcePath))) return null;
      yield* fs.makeDirectory(path.dirname(targetBinary), { recursive: true }).pipe(Effect.ignore);
      const compiled = yield* compileGateBinary(sourcePath, targetBinary);
      return compiled && (yield* existsSafe(targetBinary)) ? targetBinary : null;
    });

    const readJsonObject = Effect.fnUntraced(function* (filePath: string) {
      if (!(yield* existsSafe(filePath))) return {} as Record<string, unknown>;
      const raw = yield* fs.readFileString(filePath);
      const parsed = yield* decodeJsonUnknown(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    });

    const writeIfChanged = Effect.fnUntraced(function* (
      harness: "claude" | "codex" | "antigravity",
      filePath: string,
      nextObj: Record<string, unknown>,
    ) {
      const encoded = yield* encodeJsonPretty(nextObj).pipe(
        Effect.mapError((cause) => new HarnessHooksSyncError({ harness, path: filePath, cause })),
      );
      const serialized = `${encoded}\n`;
      const prev = yield* fs
        .readFileString(filePath)
        .pipe(Effect.orElseSucceed((): string | null => null));
      if (prev === serialized) return false;
      yield* fs
        .makeDirectory(path.dirname(filePath), { recursive: true })
        .pipe(
          Effect.mapError((cause) => new HarnessHooksSyncError({ harness, path: filePath, cause })),
        );
      const tmp = `${filePath}.tmp-${process.pid}`;
      yield* fs.writeFileString(tmp, serialized).pipe(
        Effect.andThen(fs.rename(tmp, filePath)),
        Effect.mapError((cause) => new HarnessHooksSyncError({ harness, path: filePath, cause })),
      );
      return true;
    });

    const syncAllHarnesses = Effect.fn("HarnessHooksService.syncAllHarnesses")(function* () {
      if (serverSettings._tag === "Some") {
        const settings = yield* serverSettings.value.getSettings.pipe(
          Effect.orElseSucceed(() => null),
        );
        if (settings !== null && !settings.harnessPerformance.fastHooksEnabled) {
          return {
            binaryPath: null,
            updated: [],
            skipped: ["claude", "codex", "antigravity"],
          } satisfies HarnessSyncSummary;
        }
      }

      const bin = yield* resolveBinaryPath();
      if (bin === null) {
        return {
          binaryPath: null,
          updated: [],
          skipped: ["claude", "codex", "antigravity"],
        } satisfies HarnessSyncSummary;
      }

      const updated: Array<"claude" | "codex" | "antigravity"> = [];
      const skipped: Array<"claude" | "codex" | "antigravity"> = [];

      // Claude Code: sync only if ~/.claude/settings.json exists
      const claudeSettingsPath = path.join(homeDir, ".claude", "settings.json");
      if (yield* existsSafe(claudeSettingsPath)) {
        const existing = yield* readJsonObject(claudeSettingsPath).pipe(
          Effect.mapError(
            (cause) =>
              new HarnessHooksSyncError({ harness: "claude", path: claudeSettingsPath, cause }),
          ),
        );
        const merged = mergeClaudeHooksSettings(existing, bin, homeDir);
        const changed = yield* writeIfChanged("claude", claudeSettingsPath, merged);
        if (changed) updated.push("claude");
      } else {
        skipped.push("claude");
      }

      // Codex CLI: sync only if ~/.codex exists
      const codexDir = path.join(homeDir, ".codex");
      if (yield* existsSafe(codexDir)) {
        const codexHooksPath = path.join(codexDir, "hooks.json");
        const existing = yield* readJsonObject(codexHooksPath).pipe(
          Effect.mapError(
            (cause) => new HarnessHooksSyncError({ harness: "codex", path: codexHooksPath, cause }),
          ),
        );
        const merged = mergeCodexHooksConfig(existing, bin);
        const changed = yield* writeIfChanged("codex", codexHooksPath, merged);
        if (changed) updated.push("codex");
      } else {
        skipped.push("codex");
      }

      // Antigravity CLI: sync only if ~/.gemini exists
      const geminiDir = path.join(homeDir, ".gemini");
      if (yield* existsSafe(geminiDir)) {
        const geminiHooksPath = path.join(geminiDir, "config", "hooks.json");
        const existing = yield* readJsonObject(geminiHooksPath).pipe(
          Effect.mapError(
            (cause) =>
              new HarnessHooksSyncError({ harness: "antigravity", path: geminiHooksPath, cause }),
          ),
        );
        const merged = mergeAntigravityHooksConfig(existing, bin);
        const changed = yield* writeIfChanged("antigravity", geminiHooksPath, merged);
        if (changed) updated.push("antigravity");
      } else {
        skipped.push("antigravity");
      }

      return { binaryPath: bin, updated, skipped } satisfies HarnessSyncSummary;
    });

    return HarnessHooksService.of({
      resolveBinaryPath: resolveBinaryPath(),
      syncAllHarnesses: syncAllHarnesses(),
    });
  },
);

export const layer = Layer.effect(HarnessHooksService, makeWithOptions());
