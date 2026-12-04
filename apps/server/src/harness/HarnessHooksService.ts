// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { trustCodexGateHooks } from "./CodexHookTrust.ts";

export type Harness = "claude" | "codex" | "antigravity";

export class HarnessHooksSyncError extends Schema.TaggedError<HarnessHooksSyncError>()(
  "HarnessHooksSyncError",
  {
    harness: Schema.Literals(["claude", "codex", "antigravity"]),
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to sync ${this.harness} hooks at ${this.path}.`;
  }
}

export interface HarnessSyncSummary {
  /** Whether the gate is wired in (`true`) or was taken out (`false`). */
  readonly enabled: boolean;
  readonly binaryPath: string | null;
  readonly updated: ReadonlyArray<Harness>;
  readonly skipped: ReadonlyArray<Harness>;
  readonly failed: ReadonlyArray<Harness>;
  /** Gate hooks T3 marked as reviewed in Codex, which skips a hook until then. */
  readonly codexHooksTrusted: number;
}

type JsonObject = Record<string, unknown>;

const GATE_BINARY_NAME = "t3-harness-gate";
const LEGACY_NODE_HOOKS = [
  "ui-gate.mjs",
  "verify-gate.mjs",
  "limits-gate.mjs",
  "sim-gate.mjs",
] as const;
type LegacyNodeHook = (typeof LEGACY_NODE_HOOKS)[number];
type LegacyScripts = Partial<Record<LegacyNodeHook, string>>;

const UI_WRITE_MATCHER = "Write|Edit|Artifact|mcp__t3-code__html_preview|mcp__t3-code__html_render";
const EDIT_AND_SHELL_MATCHER = "Write|Edit|MultiEdit|Bash";
const CONTEXT_RESET_MATCHER = "compact|clear";
// The gate does or calls the work of every Node hook, so it listens where any of them did.
const CLAUDE_GATE_MATCHER =
  "Bash|Write|Edit|MultiEdit|Artifact|mcp__t3-code__html_preview|mcp__t3-code__html_render";
const HOOK_EVENTS = ["PreToolUse", "PostToolUse", "SessionStart"] as const;
type HookEvent = (typeof HOOK_EVENTS)[number];

const isGateCommand = (command: unknown) =>
  typeof command === "string" && command.includes(GATE_BINARY_NAME);
const isLegacyCommand = (command: unknown) =>
  typeof command === "string" && LEGACY_NODE_HOOKS.some((name) => command.includes(name));
const isManagedCommand = (command: unknown) => isGateCommand(command) || isLegacyCommand(command);

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Drops the matching hook commands and any matcher group they leave empty; keeps everything else. */
function withoutCommands(groups: unknown, drop: (command: unknown) => boolean): Array<JsonObject> {
  if (!Array.isArray(groups)) return [];
  const kept: Array<JsonObject> = [];
  for (const group of groups) {
    if (!isObject(group)) continue;
    const hooks = Array.isArray(group.hooks)
      ? group.hooks.filter((hook) => !(isObject(hook) && drop(hook.command)))
      : [];
    if (hooks.length > 0) kept.push({ ...group, hooks });
  }
  return kept;
}

/** Sets the three hook events on a config's `hooks` table. An event left without hooks is removed. */
function withHookEvents(
  existing: JsonObject,
  events: Record<HookEvent, ReadonlyArray<JsonObject>>,
): JsonObject {
  const hooks: JsonObject = isObject(existing.hooks) ? { ...existing.hooks } : {};
  for (const event of HOOK_EVENTS) {
    if (events[event].length > 0) hooks[event] = events[event];
    else delete hooks[event];
  }
  if (Object.keys(hooks).length === 0 && !isObject(existing.hooks)) return existing;
  return { ...existing, hooks };
}

function userHookGroups(
  existing: JsonObject,
  drop: (command: unknown) => boolean,
): Record<HookEvent, Array<JsonObject>> {
  const hooks = isObject(existing.hooks) ? existing.hooks : {};
  return {
    PreToolUse: withoutCommands(hooks.PreToolUse, drop),
    PostToolUse: withoutCommands(hooks.PostToolUse, drop),
    SessionStart: withoutCommands(hooks.SessionStart, drop),
  };
}

const gateHook = (binaryPath: string) => ({ type: "command", command: binaryPath, timeout: 25 });

function claudeWithGate(existing: JsonObject, binaryPath: string, uiRulesRead: string): JsonObject {
  const gate = gateHook(binaryPath);
  const user = userHookGroups(existing, isManagedCommand);
  return withHookEvents(existing, {
    PreToolUse: [
      ...user.PreToolUse,
      { matcher: CLAUDE_GATE_MATCHER, hooks: [gate] },
      {
        matcher: "Read",
        hooks: [{ type: gate.type, command: gate.command, if: uiRulesRead, timeout: gate.timeout }],
      },
    ],
    PostToolUse: [...user.PostToolUse, { matcher: EDIT_AND_SHELL_MATCHER, hooks: [gate] }],
    SessionStart: [...user.SessionStart, { matcher: CONTEXT_RESET_MATCHER, hooks: [gate] }],
  });
}

/** Takes the gate out and wires the Node hooks it replaced back in, for each script still on disk. */
function claudeWithoutGate(
  existing: JsonObject,
  legacy: LegacyScripts,
  uiRulesRead: string,
): JsonObject {
  const node = (script: string) => ({ type: "command", command: `node ${script}` });
  const user = userHookGroups(existing, isManagedCommand);
  const ui = legacy["ui-gate.mjs"];
  const verify = legacy["verify-gate.mjs"];
  const limits = legacy["limits-gate.mjs"];
  const sim = legacy["sim-gate.mjs"];
  return withHookEvents(existing, {
    PreToolUse: [
      ...user.PreToolUse,
      ...(ui === undefined
        ? []
        : [
            { matcher: UI_WRITE_MATCHER, hooks: [node(ui)] },
            { matcher: "Read", hooks: [{ ...node(ui), if: uiRulesRead }] },
          ]),
      ...(verify === undefined ? [] : [{ matcher: "Bash", hooks: [node(verify)] }]),
      ...(limits === undefined ? [] : [{ matcher: "Bash", hooks: [node(limits)] }]),
      ...(sim === undefined ? [] : [{ matcher: EDIT_AND_SHELL_MATCHER, hooks: [node(sim)] }]),
    ],
    PostToolUse: [
      ...user.PostToolUse,
      ...(sim === undefined ? [] : [{ matcher: EDIT_AND_SHELL_MATCHER, hooks: [node(sim)] }]),
    ],
    SessionStart: [
      ...user.SessionStart,
      ...(ui === undefined ? [] : [{ matcher: CONTEXT_RESET_MATCHER, hooks: [node(ui)] }]),
      ...(sim === undefined ? [] : [{ matcher: CONTEXT_RESET_MATCHER, hooks: [node(sim)] }]),
    ],
  });
}

function codexWithGate(existing: JsonObject, binaryPath: string): JsonObject {
  const gate = gateHook(binaryPath);
  const user = userHookGroups(existing, isGateCommand);
  return withHookEvents(existing, {
    PreToolUse: [
      ...user.PreToolUse,
      { matcher: "Bash|shell|exec_command|apply_patch|Write|Edit|Read", hooks: [gate] },
    ],
    PostToolUse: [
      ...user.PostToolUse,
      { matcher: "Bash|shell|exec_command|apply_patch|Write|Edit", hooks: [gate] },
    ],
    SessionStart: [...user.SessionStart, { matcher: CONTEXT_RESET_MATCHER, hooks: [gate] }],
  });
}

const codexWithoutGate = (existing: JsonObject): JsonObject =>
  withHookEvents(existing, userHookGroups(existing, isGateCommand));

/** Antigravity keys `hooks.json` by a name per hook set; the gate owns the one named after it. */
function antigravityWithGate(existing: JsonObject, binaryPath: string): JsonObject {
  const gate = gateHook(binaryPath);
  return {
    ...existing,
    [GATE_BINARY_NAME]: {
      enabled: true,
      PreToolUse: [
        {
          // No read tools: the gate must answer every call it sees, and has nothing to say on a read.
          matcher:
            "run_command|write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|.*html_preview|.*html_render",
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

function antigravityWithoutGate(existing: JsonObject): JsonObject {
  if (!Object.hasOwn(existing, GATE_BINARY_NAME)) return existing;
  const { [GATE_BINARY_NAME]: _gate, ...rest } = existing;
  return rest;
}

const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJsonPretty = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

/** Where the gate's C source is: in a source checkout, or beside the executable in a CLI archive. */
function defaultGateSourcePaths(): ReadonlyArray<string> {
  return [
    NodePath.resolve(import.meta.dirname, "../../native/harness-gate.c"),
    NodePath.resolve(import.meta.dirname, "native/harness-gate.c"),
  ];
}

const compileGateBinary = (sourcePath: string, outputPath: string): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    const child = NodeChildProcess.spawn(
      "cc",
      ["-O2", "-Wall", "-Wextra", "-o", outputPath, sourcePath],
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
    /** The installed gate, rebuilt first when its source changed. `null` when there is none to run. */
    readonly resolveBinaryPath: Effect.Effect<string | null>;
    /**
     * Wires the gate into Claude Code, Codex and Antigravity when `fastHooksEnabled` is on, and
     * takes it out again when the setting is off.
     */
    readonly syncAllHarnesses: Effect.Effect<HarnessSyncSummary>;
  }
>()("t3/harness/HarnessHooksService") {}

export interface HarnessHooksOptions {
  readonly homeDir?: string;
  /** The gate's C source. Defaults to the checkout's or the CLI archive's copy. */
  readonly sourcePath?: string;
  readonly binaryPath?: string;
  /** Marks the gate hooks as reviewed in Codex and returns how many; `undefined` skips the step. */
  readonly trustCodexHooks?:
    | ((input: { readonly gateCommand: string; readonly cwd: string }) => Effect.Effect<number>)
    | undefined;
}

export const makeWithOptions = Effect.fn("HarnessHooksService.makeWithOptions")(function* (
  options?: HarnessHooksOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostHome = yield* HostProcess.HomeDirectory;
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);

  const homeDir = options?.homeDir ?? hostHome;
  const sourcePaths =
    options?.sourcePath === undefined ? defaultGateSourcePaths() : [options.sourcePath];
  const targetBinary = options?.binaryPath ?? path.join(homeDir, ".local", "bin", GATE_BINARY_NAME);
  // Records which source the installed binary was built from, so a changed source rebuilds it.
  const sourceStampPath = `${targetBinary}.source-sha256`;
  const uiRulesRead = `Read(/${homeDir.replace(/\/+$/, "")}/.claude/notes/ui.md)`;

  const existsSafe = (p: string) => fs.exists(p).pipe(Effect.orElseSucceed(() => false));

  const readGateSource = Effect.fnUntraced(function* () {
    for (const candidate of sourcePaths) {
      const text = yield* fs.readFileString(candidate).pipe(Effect.option);
      if (Option.isSome(text)) {
        return {
          path: candidate,
          digest: NodeCrypto.createHash("sha256").update(text.value).digest("hex"),
        };
      }
    }
    return null;
  });

  const resolveBinaryPath = Effect.fn("HarnessHooksService.resolveBinaryPath")(function* () {
    const installed = (yield* existsSafe(targetBinary)) ? targetBinary : null;
    const source = yield* readGateSource();
    if (source === null) return installed;
    if (installed !== null) {
      const builtFrom = yield* fs.readFileString(sourceStampPath).pipe(
        Effect.map((stamp) => stamp.trim()),
        Effect.orElseSucceed(() => ""),
      );
      if (builtFrom === source.digest) return installed;
    }
    yield* fs.makeDirectory(path.dirname(targetBinary), { recursive: true }).pipe(Effect.ignore);
    const staged = `${targetBinary}.tmp-${process.pid}`;
    const compiled = yield* compileGateBinary(source.path, staged);
    // A rename swaps the binary in one step, so a hook that starts mid-update never runs half a file.
    const swapped =
      compiled &&
      (yield* fs.rename(staged, targetBinary).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      ));
    if (!swapped) {
      yield* fs.remove(staged, { force: true }).pipe(Effect.ignore);
      return installed;
    }
    yield* fs.writeFileString(sourceStampPath, `${source.digest}\n`).pipe(Effect.ignore);
    return targetBinary;
  });

  /** Applies `change` to a JSON config file. Rewrites it only when the parsed content changes. */
  const rewriteJson = Effect.fnUntraced(function* (
    harness: Harness,
    filePath: string,
    change: (existing: JsonObject) => JsonObject,
  ) {
    const fail = (cause: unknown) => new HarnessHooksSyncError({ harness, path: filePath, cause });
    const raw = yield* fs.readFileString(filePath).pipe(Effect.option);
    const parsed = Option.isSome(raw)
      ? yield* decodeJsonUnknown(raw.value).pipe(Effect.mapError(fail))
      : {};
    // Anything but an object is not a config this code understands; leave it alone.
    if (!isObject(parsed)) return false;
    const encoded = yield* encodeJsonPretty(change(parsed)).pipe(Effect.mapError(fail));
    if (encoded === (yield* encodeJsonPretty(parsed).pipe(Effect.mapError(fail)))) return false;
    yield* fs
      .makeDirectory(path.dirname(filePath), { recursive: true })
      .pipe(Effect.mapError(fail));
    const staged = `${filePath}.tmp-${process.pid}`;
    yield* fs
      .writeFileString(staged, `${encoded}\n`)
      .pipe(Effect.andThen(fs.rename(staged, filePath)), Effect.mapError(fail));
    return true;
  });

  const legacyScriptsOnDisk = Effect.fnUntraced(function* () {
    const found: LegacyScripts = {};
    for (const name of LEGACY_NODE_HOOKS) {
      const script = path.join(homeDir, ".claude", "hooks", name);
      if (yield* existsSafe(script)) found[name] = script;
    }
    return found;
  });

  const syncAllHarnesses = Effect.fn("HarnessHooksService.syncAllHarnesses")(function* () {
    const settings = Option.isSome(serverSettings)
      ? yield* serverSettings.value.getSettings.pipe(Effect.orElseSucceed(() => null))
      : null;
    const enabled = settings === null || settings.harnessPerformance.fastHooksEnabled;
    const binaryPath = enabled ? yield* resolveBinaryPath() : null;

    const updated: Array<Harness> = [];
    const skipped: Array<Harness> = [];
    const failed: Array<Harness> = [];
    // One harness's unreadable config must not keep the others from being wired.
    const apply = Effect.fnUntraced(function* (
      harness: Harness,
      present: boolean,
      filePath: string,
      change: (existing: JsonObject) => JsonObject,
    ) {
      if (!present) {
        skipped.push(harness);
        return;
      }
      const changed = yield* rewriteJson(harness, filePath, change).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to sync harness hooks", { error }).pipe(Effect.as(null)),
        ),
      );
      if (changed === null) failed.push(harness);
      else if (changed) updated.push(harness);
    });

    const claudeSettings = path.join(homeDir, ".claude", "settings.json");
    const codexDir = path.join(homeDir, ".codex");
    const codexHooks = path.join(codexDir, "hooks.json");
    const geminiDir = path.join(homeDir, ".gemini");
    const geminiHooks = path.join(geminiDir, "config", "hooks.json");

    if (enabled) {
      // Without a gate to run there is nothing to wire; whatever is configured stays.
      if (binaryPath === null) {
        return {
          enabled,
          binaryPath,
          updated,
          skipped: ["claude", "codex", "antigravity"],
          failed,
          codexHooksTrusted: 0,
        } satisfies HarnessSyncSummary;
      }
      yield* apply("claude", yield* existsSafe(claudeSettings), claudeSettings, (existing) =>
        claudeWithGate(existing, binaryPath, uiRulesRead),
      );
      yield* apply("codex", yield* existsSafe(codexDir), codexHooks, (existing) =>
        codexWithGate(existing, binaryPath),
      );
      yield* apply("antigravity", yield* existsSafe(geminiDir), geminiHooks, (existing) =>
        antigravityWithGate(existing, binaryPath),
      );
      const codexWired = (yield* existsSafe(codexHooks)) && !failed.includes("codex");
      const codexHooksTrusted =
        codexWired && options?.trustCodexHooks !== undefined
          ? yield* options.trustCodexHooks({ gateCommand: binaryPath, cwd: homeDir })
          : 0;
      return {
        enabled,
        binaryPath,
        updated,
        skipped,
        failed,
        codexHooksTrusted,
      } satisfies HarnessSyncSummary;
    }

    const legacy = yield* legacyScriptsOnDisk();
    yield* apply("claude", yield* existsSafe(claudeSettings), claudeSettings, (existing) =>
      claudeWithoutGate(existing, legacy, uiRulesRead),
    );
    yield* apply("codex", yield* existsSafe(codexHooks), codexHooks, codexWithoutGate);
    yield* apply(
      "antigravity",
      yield* existsSafe(geminiHooks),
      geminiHooks,
      antigravityWithoutGate,
    );
    return {
      enabled,
      binaryPath,
      updated,
      skipped,
      failed,
      codexHooksTrusted: 0,
    } satisfies HarnessSyncSummary;
  });

  return HarnessHooksService.of({
    resolveBinaryPath: resolveBinaryPath(),
    syncAllHarnesses: syncAllHarnesses(),
  });
});

/**
 * Only the installed server manages the user's harness configs. A development or test server runs
 * on other state, and must not rewire the hooks the user's own agents run under.
 */
export const servesLiveInstall = Effect.fn("HarnessHooksService.servesLiveInstall")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  return path.resolve(config.stateDir) === path.join(home, ".t3", "userdata");
});

export const layer = Layer.effect(
  HarnessHooksService,
  Effect.gen(function* () {
    const context =
      yield* Effect.context<Effect.Services<ReturnType<typeof trustCodexGateHooks>>>();
    return yield* makeWithOptions({
      trustCodexHooks: (input) =>
        trustCodexGateHooks(input).pipe(
          Effect.provide(context),
          Effect.catch((error) =>
            Effect.logWarning("Failed to mark the gate hooks as reviewed in Codex", {
              error,
            }).pipe(Effect.as(0)),
          ),
        ),
    });
  }),
);
