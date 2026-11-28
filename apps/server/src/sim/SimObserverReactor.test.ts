// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ProjectId,
  RunId,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RunStatus,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { USER_STOP_REASON } from "../orchestration-v2/RunExecutionService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  type SimState,
  SimService,
  type SimTelemetryEvent,
  canonicalHarnessFile,
  resolveSimPaths,
} from "./SimContracts.ts";
import * as SimObserverReactor from "./SimObserverReactor.ts";

const THREAD_ID = ThreadId.make("thread-sim");
const RUN_ID = RunId.make("run-1");
const OCCURRED_AT = "2026-11-19T12:00:00.000Z";
const ROOT = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sim-observer-"));
const HARNESS_DIR = NodePath.join(ROOT, "harness");
const SIM_DIR = NodePath.join(HARNESS_DIR, "sim");
const KNOWN_MODEL = "codex::gpt-5";

const localDay = (iso: string) =>
  DateTime.formatIsoDate(DateTime.setZone(DateTime.makeUnsafe(iso), DateTime.zoneMakeLocal()));

type Call =
  | { readonly kind: "reset"; readonly threadId: string; readonly sessions: ReadonlyArray<string> }
  | {
      readonly kind: "track";
      readonly threadId: string;
      readonly providerThreadId: string;
      readonly sessions: ReadonlyArray<string>;
    }
  | {
      readonly kind: "hasRecent";
      readonly file: string;
      readonly workspaceRoot: string | undefined;
    }
  | { readonly kind: "telemetry"; readonly event: SimTelemetryEvent }
  | { readonly kind: "read" };

interface SetupOptions {
  readonly enabled?: boolean;
  readonly runs?: ReadonlyArray<OrchestrationV2Run>;
  readonly activeProviderThreadId?: string;
  readonly worktreePath?: string | null;
  readonly projectWorkspaceRoot?: string;
  readonly hasRecentAttempt?: boolean;
  readonly state?: Partial<SimState>;
  readonly observedModels?: ReadonlyArray<string>;
  readonly priorTelemetry?: ReadonlyArray<SimTelemetryEvent>;
}

const setup = Effect.fnUntraced(function* (options: SetupOptions = {}) {
  const calls: Array<Call> = [];
  const projection = { activeProviderThreadId: options.activeProviderThreadId ?? null };
  const read = <A>(value: A) => Effect.sync(() => (calls.push({ kind: "read" }), value));
  const dependencies = Layer.mergeAll(
    Layer.mock(Orchestrator.OrchestratorV2)({}),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      findThread: () =>
        read({
          id: THREAD_ID,
          projectId: ProjectId.make("project-sim"),
          worktreePath: options.worktreePath ?? null,
          activeProviderThreadId: projection.activeProviderThreadId,
        } as never),
      getThreadRecords: () =>
        read({ thread: { id: THREAD_ID }, runs: options.runs ?? [] } as never),
    }),
    ...(options.projectWorkspaceRoot === undefined
      ? []
      : [
          Layer.mock(ProjectStoreV2)({
            getShell: () =>
              Effect.succeedSome({
                title: "Sim Repo",
                workspaceRoot: options.projectWorkspaceRoot!,
              } as OrchestrationProjectShell),
          }),
        ]),
    Layer.mock(SimService)({
      resetThreadSeenEpoch: (threadId, sessions) =>
        Effect.sync(() => {
          calls.push({ kind: "reset", threadId, sessions: sessions ?? [] });
          return calls.length;
        }),
      trackProviderThread: ({ threadId, providerThreadId, extraSessionIds }) =>
        Effect.sync(() => {
          calls.push({
            kind: "track",
            threadId,
            providerThreadId,
            sessions: extraSessionIds ?? [],
          });
          return true;
        }),
      recordTelemetry: (event) => Effect.sync(() => void calls.push({ kind: "telemetry", event })),
      readTelemetry: () => read(options.priorTelemetry ?? []),
      hasRecentAttemptForFile: ({ file, workspaceRoot }) =>
        Effect.sync(() => {
          calls.push({ kind: "hasRecent", file, workspaceRoot });
          return options.hasRecentAttempt ?? false;
        }),
      getStateSnapshot: () =>
        read(
          options.state
            ? ({ state: { problems: [], ...options.state }, broken: null } as never)
            : null,
        ),
      getObservedModels: () => read(new Set(options.observedModels ?? [KNOWN_MODEL])),
    }),
    ServerSettings.layerTest({
      sim: { enabled: options.enabled ?? true, simDir: SIM_DIR, harnessDir: HARNESS_DIR },
    }),
  );
  const reactor = yield* SimObserverReactor.SimObserverReactor.pipe(
    Effect.provide(SimObserverReactor.layer.pipe(Layer.provide(dependencies))),
  );
  const telemetry = () => calls.flatMap((call) => (call.kind === "telemetry" ? [call.event] : []));
  const resets = () => calls.filter((call) => call.kind === "reset");
  const tracks = () => calls.filter((call) => call.kind === "track");
  return { reactor, calls, telemetry, resets, tracks, projection };
});

const event = (type: string, payload: object, extra: object = {}) =>
  ({
    id: `event-${type}`,
    type,
    threadId: THREAD_ID,
    occurredAt: DateTime.makeUnsafe(OCCURRED_AT),
    payload,
    ...extra,
  }) as unknown as OrchestrationV2DomainEvent;

const turnItem = (id: string, fields: object) =>
  event(
    "turn-item.updated",
    { id, threadId: THREAD_ID, runId: RUN_ID, status: "completed", ...fields },
    { runId: RUN_ID },
  );

const fileChange = (id: string, fileName: string) =>
  turnItem(id, { type: "file_change", fileName });
const command = (id: string, input: string) => turnItem(id, { type: "command_execution", input });

function makeRun(
  id: string,
  status: OrchestrationV2RunStatus,
  options: {
    readonly ordinal?: number;
    readonly instanceId?: string;
    readonly model?: string;
  } = {},
) {
  return {
    id: RunId.make(id),
    threadId: THREAD_ID,
    ordinal: options.ordinal ?? 1,
    providerInstanceId: options.instanceId ?? "codex",
    modelSelection: { instanceId: options.instanceId ?? "codex", model: options.model ?? "gpt-5" },
    requestedAt: DateTime.makeUnsafe(OCCURRED_AT),
    status,
  } as unknown as OrchestrationV2Run;
}

const runEvent = (type: "run.created" | "run.updated", run: OrchestrationV2Run) =>
  event(type, run, { runId: run.id });

const selectionEvent = (instanceId: string, model: string) =>
  event("thread.model-selection-updated", {
    id: THREAD_ID,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model },
  });

const providerThread = (id: string, nativeId: string) =>
  event("provider-thread.updated", {
    id,
    driver: "claudeAgent",
    appThreadId: THREAD_ID,
    nativeThreadRef: { driver: "claudeAgent", nativeId, strength: "strong" },
    status: "active",
  });

describe("detectShellWriteTargets", () => {
  it.each([
    {
      name: "skips devices",
      command: "make > /dev/null 2> /dev/stderr | tee /dev/tty /dev/fd/3",
      targets: [],
    },
    {
      name: "skips backups but keeps a moved original",
      command:
        "cp AGENTS.md AGENTS.md.bak; cp a ~/.claude/backups/a; echo x > b.bak-1; mv CLAUDE.md CLAUDE.md.bak",
      targets: ["CLAUDE.md"],
    },
    {
      name: "follows cd into a home path",
      command: "cd ~/.claude && echo rule >> AGENTS.md; touch /etc/hosts ~/notes.md",
      cwd: "/work",
      targets: ["~/.claude/AGENTS.md", "/etc/hosts", "~/notes.md"],
    },
    {
      name: "follows relative and repeated cd",
      command: "cd sub && echo x >> CLAUDE.md; cd ..\necho y > a",
      cwd: "/work",
      targets: ["/work/sub/CLAUDE.md", "/work/a"],
    },
    {
      name: "keeps a relative cd relative without a start directory",
      command: "cd sub && echo x > a",
      targets: ["sub/a"],
    },
    {
      name: "keeps the cd of a guarded command",
      command: 'cd "$HOME/.claude/notes" || exit 1; echo x > a.md',
      targets: ["$HOME/.claude/notes/a.md"],
    },
    {
      name: "restores the directory after a subshell",
      command: "(cd sub && echo x > in.md) > log; echo y > out.md",
      cwd: "/work",
      targets: ["/work/sub/in.md", "/work/log", "/work/out.md"],
    },
    {
      name: "ignores a cd in a pipeline, a background job, or a fallback",
      command: "cd p | cat; cd bg & true ||\ncd q; cd a || cd b; echo > f; cd /x || touch y",
      cwd: "/work",
      targets: ["/work/a/f", "/work/a/y"],
    },
    {
      name: "normalizes backup traversals and tracks pushd/popd",
      command:
        "touch /w/notes/backups/../../AGENTS.md; touch ~/.claude/backups/../AGENTS.md; pushd ~/.claude && echo x >> CLAUDE.md; popd && rm notes/a.md",
      cwd: "/w",
      targets: ["/w/AGENTS.md", "~/.claude/AGENTS.md", "~/.claude/CLAUDE.md", "/w/notes/a.md"],
    },
    {
      name: "reads past wrapper flags and truncate size options",
      command:
        "sudo -u root cp a ~/.claude/AGENTS.md; truncate -s 0 ~/.claude/CLAUDE.md; sudo -uroot cp b ~/.claude/notes/x.md",
      targets: ["~/.claude/AGENTS.md", "~/.claude/CLAUDE.md", "~/.claude/notes/x.md"],
    },
    {
      name: "joins trailing-slash destinations with source basenames",
      command: "cp gate.mjs ~/.claude/hooks/; mv rule.md ~/.claude/notes/",
      targets: ["~/.claude/hooks/gate.mjs", "rule.md", "~/.claude/notes/rule.md"],
    },
    {
      name: "treats the last of three or more operands as a directory",
      command: "cp a.mjs b.mjs ~/.claude/hooks",
      targets: ["~/.claude/hooks/a.mjs", "~/.claude/hooks/b.mjs"],
    },
    {
      name: "loses the directory on pushd/popd stack indexes and follows a negated group",
      command:
        "pushd -1 && echo x >> AGENTS.md; cd /w; popd -1 && echo y >> CLAUDE.md; cd /w; cd /x || ! { touch a; touch b; }; touch c",
      cwd: "/w",
      targets: ["/w/a", "/w/b", "/x/c"],
    },
    {
      name: "keeps a bulk copy's glob and names a copied directory's contents",
      command:
        "cp hooks/*.mjs ~/.claude/hooks; rsync -a notes/ ~/.claude/notes; cp -r skills/. ~/.claude/skills/; cp skills/*/SKILL.md /out/; cp $SRC/* ~/.claude/agents/",
      targets: [
        "~/.claude/hooks/*.mjs",
        "~/.claude/notes/*",
        "~/.claude/skills/*",
        "/out/SKILL.md",
        "~/.claude/agents/",
      ],
    },
    {
      name: "keeps a cd guarded by || from moving its fallback group or pipeline",
      command: "cd x || { mkdir -p x; touch x/f; }; touch g; cd /y || touch a | tee b",
      cwd: "/w",
      targets: ["/w/x/f", "/w/x/g", "/w/x/a", "/w/x/b"],
    },
    {
      name: "reads past line continuations and shell keywords",
      command: "cd /d && \\\n  sed -i s/a/b/ x; if true; then rm y; else touch z; fi; { tee w; }",
      targets: ["/d/x", "/d/y", "/d/z", "/d/w"],
    },
    {
      name: "drops relative paths after an unresolvable cd",
      command: 'cd "$DIR" && echo x > AGENTS.md; rm /abs/y; cd - && rm z; cd /known && rm w',
      cwd: "/work",
      targets: ["/abs/y", "/known/w"],
    },
    {
      name: "takes the target directory over the last operand",
      command:
        "cp -t /one a; cp --target-directory=/two a; ln -s -t/three a; cp -rt /four a; install --target-directory /five -m 644 a; cp -t ~/.claude/hooks gate.mjs",
      targets: ["/one/a", "/two/a", "/three/a", "/four/a", "/five/a", "~/.claude/hooks/gate.mjs"],
    },
    {
      name: "keeps the removed sources of mv -t",
      command: "mv -t /dest a",
      targets: ["a", "/dest/a"],
    },
    {
      name: "skips option arguments",
      command: "rsync -t src /dest --exclude cache; install a /bin/b -m 755; cp a /c -S .orig",
      targets: ["/dest", "/bin/b", "/c"],
    },
    {
      name: "skips touch timestamps and references",
      command:
        "touch -d 2026-01-01 a; touch -r ref b; touch -amt 202601010000 c; touch --date yesterday d; touch --reference=ref e",
      targets: ["a", "b", "c", "d", "e"],
    },
    {
      name: "reads SIM tools run by a JS runner as no write",
      command: "node ~/.claude/sim/sim.mjs attempt --what x; bun sim-audit.mjs",
      targets: [],
    },
    {
      name: "reports commands that overwrite or remove SIM tools",
      command: "cp evil.js sim.mjs; rm sim-audit.mjs",
      targets: ["sim.mjs", "sim-audit.mjs"],
    },
  ])("$name", ({ command, cwd, targets }) => {
    assert.deepStrictEqual(SimObserverReactor.detectShellWriteTargets(command, cwd), targets);
  });
});

describe("isCodeReviewTask", () => {
  it.each([
    ["Check the parser diff", "Look at the change."],
    ["Review the parser refactor", "Review the diff for bugs"],
    ["Re-check", "Look at PR 12 again."],
    ["Adversarial review", ""],
    ["Diff auditor", ""],
    ["Code auditor", ""],
    ["Independent grader", ""],
    ["SIM audit", ""],
    ["sim review", ""],
    ["Round 2 review", ""],
    ["Verify review findings", ""],
    ["Worker", "Act as the review sub-agent for this task.\n\nRead the notes and report."],
    ["audit:checkout", "Workdir /work/app (branch t3/checkout). Read the brief first."],
    ["pruefen:code", "Repo /work/app. Lies zuerst den Auftrag."],
    ["Überprüfe den Code", ""],
    ["Second look", "Repo /work/app, branch t3/foo. Review the diff for bugs."],
    ["Fix-pass grader", "You are an independent grader. Read the diff."],
    ["prüfung:quellen", "Arbeitsordner /work/app (Zweig t3/x). Lies zuerst den Auftrag."],
  ])("accepts %s", (title, prompt) => {
    assert.isTrue(SimObserverReactor.isCodeReviewTask(title, prompt));
  });

  it.each([
    [
      "Pollen forecast evidence and safety",
      "Review the clinical evidence and report your findings.",
    ],
    ["Verify email draft", "Check the tone and give a verdict."],
    ["review the clinical evidence", ""],
    ["Implement the parser", `${"Handle every token. ".repeat(40)}Verify with the tests.`],
    ["Plot the gradient", "Use the code in the notebook."],
    ["Add dark mode", "Implement dark mode. Run the tests and verify they pass."],
    ["Implement parser fix", "Update parser on branch foo, then verify the build and commit."],
    ["Refactor the grading module", "Refactor the grading module in the codebase."],
    ["Write tests for the review queue feature", ""],
    ["Explore the repository", "Explore the repository and audit where logging is configured."],
    ["Implement the search filter", "Implement the filter and review the code afterwards."],
    ["Verify the login flow", "Run the tests afterwards."],
    [
      "Stage A: review fixes",
      "Act as the implementation sub-agent for this task.\n\nFix the review findings in the diff.",
    ],
    [
      "seite",
      "Arbeitsordner: /work/app (Zweig t3/x). Lies zuerst brief.md; das ist der Auftrag mit Prüfpunkten für den Code.",
    ],
    ["Recherche", "Prüfe, ob die Studie stimmt."],
    ["Prüfung der Quellen", ""],
    ["Search filter", "Implement the filter and review the code afterwards."],
    ["Logging", "Explore the repository and audit where logging is configured."],
  ])("rejects %s", (title, prompt) => {
    assert.isFalse(SimObserverReactor.isCodeReviewTask(title, prompt));
  });
});

describe("SimObserverReactor", () => {
  it.effect(
    "resets the seen epoch once per completed compaction, handoff, and context switch",
    () =>
      Effect.gen(function* () {
        const { reactor, resets } = yield* setup({ activeProviderThreadId: "pt-2" });
        const compaction = turnItem("item-compact", { type: "compaction", driver: "codex" });
        const handoff = event("context-handoff.updated", { id: "handoff-1", status: "ready" });
        for (const repeated of [compaction, compaction, handoff, handoff]) {
          yield* reactor.handle(repeated);
        }
        assert.strictEqual(resets().length, 2);

        const switching = yield* setup({ activeProviderThreadId: "pt-1" });
        yield* switching.reactor.handle(providerThread("pt-1", "native-a"));
        assert.deepStrictEqual(switching.tracks(), [
          {
            kind: "track",
            threadId: THREAD_ID,
            providerThreadId: "pt-1",
            sessions: ["cc:native-a"],
          },
        ]);
        // A native subagent's provider thread is not the thread's context and does not clobber claudeSession.
        yield* switching.reactor.handle(providerThread("pt-sub", "native-sub"));
        assert.strictEqual(switching.tracks().length, 1);
        yield* switching.reactor.handle(
          turnItem("item-compact-2", { type: "compaction", driver: "claudeAgent" }),
        );
        assert.deepStrictEqual(switching.resets(), [
          { kind: "reset", threadId: THREAD_ID, sessions: ["cc:native-a"] },
        ]);
      }),
  );

  it.effect("tracks active provider thread changes with both Claude sessions (restart-safe)", () =>
    Effect.gen(function* () {
      const { reactor, tracks, projection } = yield* setup({ activeProviderThreadId: "pt-1" });
      yield* reactor.handle(providerThread("pt-1", "native-a"));
      projection.activeProviderThreadId = "pt-2";
      yield* reactor.handle(providerThread("pt-2", "native-b"));
      yield* reactor.handle(providerThread("pt-2", "native-b"));
      assert.deepStrictEqual(tracks(), [
        {
          kind: "track",
          threadId: THREAD_ID,
          providerThreadId: "pt-1",
          sessions: ["cc:native-a"],
        },
        {
          kind: "track",
          threadId: THREAD_ID,
          providerThreadId: "pt-2",
          sessions: ["cc:native-a", "cc:native-b"],
        },
      ]);
    }),
  );

  it.effect(
    "resolves relative workspace harness edits against project workspaceRoot when no worktree is set",
    () =>
      Effect.gen(function* () {
        const workspace = NodePath.join(ROOT, "project-repo");
        const { reactor, calls, telemetry } = yield* setup({
          worktreePath: null,
          projectWorkspaceRoot: workspace,
        });
        yield* reactor.handle(command("item-rel", "sed -i 's/old/new/' AGENTS.md"));
        yield* reactor.handle(runEvent("run.updated", makeRun(RUN_ID, "completed")));
        const expectedFile = canonicalHarnessFile(
          NodePath.join(workspace, "AGENTS.md"),
          resolveSimPaths({ simDir: SIM_DIR, harnessDir: HARNESS_DIR }),
        );
        assert.deepStrictEqual(
          calls.filter((call) => call.kind === "hasRecent"),
          [{ kind: "hasRecent", file: expectedFile, workspaceRoot: workspace }],
        );
        assert.deepStrictEqual(telemetry(), [
          {
            ts: OCCURRED_AT,
            kind: "unrecorded_harness_edit",
            threadId: THREAD_ID,
            runId: RUN_ID,
            providerInstanceId: "codex",
            model: "gpt-5",
            files: [expectedFile],
          },
        ]);
      }),
  );

  it.effect("reports a harness edit made by name after cd into the harness dir", () =>
    Effect.gen(function* () {
      const { reactor, telemetry } = yield* setup({ worktreePath: "/work/repo" });
      yield* reactor.handle(command("item-cd", "cd ~/.claude/notes && echo rule >> build.md"));
      yield* reactor.handle(runEvent("run.updated", makeRun(RUN_ID, "completed")));
      assert.deepStrictEqual(
        telemetry().map((entry) => ("files" in entry ? entry.files : [])),
        [["~/.claude/notes/build.md"]],
      );
    }),
  );

  it.effect.each([
    { name: "unrecorded edit is reported", options: {}, reported: true },
    {
      name: "suppressed by a recent attempt in the turn",
      options: { hasRecentAttempt: true },
      reported: false,
    },
    {
      name: "suppressed by a same-day attempt from this thread",
      options: {
        state: {
          problems: [
            {
              attempts: [
                {
                  by: `t3:${THREAD_ID}`,
                  round: localDay(OCCURRED_AT),
                  files: ["~/.claude/AGENTS.md"],
                },
              ],
            },
          ],
        } as never,
      },
      reported: false,
    },
  ])("harness file_change at run end: $name", ({ options, reported }) =>
    Effect.gen(function* () {
      const { reactor, telemetry } = yield* setup(options);
      yield* reactor.handle(fileChange("item-edit", NodePath.join(HARNESS_DIR, "AGENTS.md")));
      yield* reactor.handle(command("item-ws", "echo hi > ./notes.txt"));
      assert.deepStrictEqual(telemetry(), [], "nothing is reported before the run ends");
      yield* reactor.handle(runEvent("run.updated", makeRun(RUN_ID, "completed")));
      assert.deepStrictEqual(
        telemetry(),
        reported
          ? [
              {
                ts: OCCURRED_AT,
                kind: "unrecorded_harness_edit",
                threadId: THREAD_ID,
                runId: RUN_ID,
                providerInstanceId: "codex",
                model: "gpt-5",
                files: ["~/.claude/AGENTS.md"],
              },
            ]
          : [],
      );
    }),
  );

  it.effect.each([
    { name: "a copied hook", recorded: "~/.claude/hooks/gate.mjs", reported: false },
    { name: "an unrelated note", recorded: "~/.claude/notes/x.md", reported: true },
  ])("bulk copy into a harness dir, same-day record of $name", ({ recorded, reported }) =>
    Effect.gen(function* () {
      const { reactor, telemetry } = yield* setup({
        state: {
          problems: [
            {
              attempts: [
                { by: `t3:${THREAD_ID}`, round: localDay(OCCURRED_AT), files: [recorded] },
              ],
            },
          ],
        } as never,
      });
      yield* reactor.handle(command("item-bulk", "cp new/*.mjs ~/.claude/hooks/"));
      yield* reactor.handle(runEvent("run.updated", makeRun(RUN_ID, "completed")));
      assert.deepStrictEqual(
        telemetry().map((entry) => ("files" in entry ? entry.files : [])),
        reported ? [["~/.claude/hooks/*.mjs"]] : [],
      );
    }),
  );

  it.effect(
    "reports direct SIM record edits immediately and ignores sim.mjs and heredoc bodies",
    () =>
      Effect.gen(function* () {
        const { reactor, telemetry } = yield* setup();
        const journal = NodePath.join(SIM_DIR, "sim.jsonl");
        yield* reactor.handle(command("item-sim", `node ${SIM_DIR}/sim.mjs attempt --what x`));
        yield* reactor.handle(
          command("item-heredoc", `cat > /dev/null <<'EOF'\necho x >> ${journal}\nEOF`),
        );
        assert.deepStrictEqual(telemetry(), []);

        yield* reactor.handle(fileChange("item-journal", journal));
        yield* reactor.handle(command("item-bash", `echo '{}' >> "${journal}" && ls`));
        yield* reactor.handle(command("item-bash", `echo '{}' >> "${journal}"`));
        assert.deepStrictEqual(
          telemetry().map((entry) => [entry.kind, "files" in entry ? entry.files : []]),
          [
            ["direct_sim_record_edit", ["~/.claude/sim/sim.jsonl"]],
            ["direct_sim_record_edit", ["~/.claude/sim/sim.jsonl"]],
          ],
        );
      }),
  );

  it.effect("reports checkpoint rollbacks", () =>
    Effect.gen(function* () {
      const { reactor, telemetry } = yield* setup();
      yield* reactor.handle(runEvent("run.created", makeRun(RUN_ID, "running")));
      yield* reactor.handle(
        event(
          "checkpoint.rollback-requested",
          { scopeId: "scope", checkpointId: "cp-1" },
          { runId: RUN_ID },
        ),
      );
      assert.deepStrictEqual(telemetry(), [
        {
          ts: OCCURRED_AT,
          kind: "checkpoint_rollback",
          threadId: THREAD_ID,
          runId: RUN_ID,
          checkpointId: "cp-1",
          providerInstanceId: "codex",
          model: "gpt-5",
        },
      ]);
    }),
  );

  it.effect.each([
    { name: "before the first turn", runs: [], switched: false },
    {
      name: "when a follow-up run executes on the new model",
      runs: [makeRun(RUN_ID, "completed")],
      switched: true,
    },
  ])("model selection change $name", ({ runs, switched }) =>
    Effect.gen(function* () {
      const { reactor, telemetry } = yield* setup({ runs });
      yield* reactor.handle(
        event("thread.created", {
          id: THREAD_ID,
          providerInstanceId: "codex",
          modelSelection: { instanceId: "codex", model: "gpt-5" },
        }),
      );
      // Picker toggles without executing a run must not emit fake switches.
      yield* reactor.handle(selectionEvent("claudeAgent", "claude-fable-5-2"));
      yield* reactor.handle(selectionEvent("codex", "gpt-5"));
      assert.deepStrictEqual(telemetry(), []);

      if (switched) {
        yield* reactor.handle(selectionEvent("claudeAgent", "claude-opus-5-5"));
        assert.deepStrictEqual(telemetry(), []);
        yield* reactor.handle(
          runEvent(
            "run.created",
            makeRun("run-2", "queued", {
              ordinal: 2,
              instanceId: "claudeAgent",
              model: "claude-opus-5-5",
            }),
          ),
        );
      }
      assert.deepStrictEqual(
        telemetry(),
        switched
          ? [
              {
                ts: OCCURRED_AT,
                kind: "mid_thread_model_switch",
                threadId: THREAD_ID,
                fromProvider: "codex",
                fromModel: "gpt-5",
                toProvider: "claudeAgent",
                toModel: "claude-opus-5-5",
              },
            ]
          : [],
      );
    }),
  );

  it.effect.each([
    { name: "a person's stop", reason: USER_STOP_REASON, steered: true },
    { name: "an unknown stop", reason: undefined, steered: true },
    { name: "an agent's stop", reason: "Stopped by the orchestrator", steered: false },
  ])("interrupted run followed by a new run after $name", ({ reason, steered }) =>
    Effect.gen(function* () {
      const { reactor, telemetry } = yield* setup();
      if (reason !== undefined) {
        yield* reactor.handle(
          turnItem("item-stop", {
            type: "run_interrupt_request",
            message: reason,
            status: "running",
          }),
        );
      }
      yield* reactor.handle(runEvent("run.updated", makeRun(RUN_ID, "interrupted")));
      yield* reactor.handle(runEvent("run.created", makeRun("run-2", "queued", { ordinal: 2 })));
      yield* reactor.handle(runEvent("run.created", makeRun("run-3", "queued", { ordinal: 3 })));
      assert.deepStrictEqual(
        telemetry(),
        steered
          ? [
              {
                ts: OCCURRED_AT,
                kind: "interrupted_with_steer",
                threadId: THREAD_ID,
                interruptedRunId: RUN_ID,
                followupRunId: "run-2",
                providerInstanceId: "codex",
                model: "gpt-5",
                reason,
              },
            ]
          : [],
      );
    }),
  );

  it.effect(
    "reports a newly observed model once across restarts and flags a known model on a new harness",
    () =>
      Effect.gen(function* () {
        const { reactor, telemetry } = yield* setup({
          observedModels: [KNOWN_MODEL, "claudeAgent::claude-opus-5-5", "claude-opus-5-5"],
          priorTelemetry: [
            {
              ts: OCCURRED_AT,
              kind: "new_model_observed",
              threadId: THREAD_ID,
              providerInstanceId: "codex",
              model: "gpt-6-luna",
            },
          ],
        });
        const newModel = { instanceId: "antigravity", model: "gemini-4-argon" };
        const crossHarness = { instanceId: "antigravity", model: "claude-opus-5-5" };
        yield* reactor.handle(runEvent("run.updated", makeRun(RUN_ID, "running")));
        // Already seen in prior telemetry before server restart: must not duplicate.
        yield* reactor.handle(
          runEvent(
            "run.updated",
            makeRun("run-prior", "completed", { instanceId: "codex", model: "gpt-6-luna" }),
          ),
        );
        yield* reactor.handle(runEvent("run.updated", makeRun("run-2", "running", newModel)));
        yield* reactor.handle(runEvent("run.updated", makeRun("run-2", "completed", newModel)));
        yield* reactor.handle(runEvent("run.updated", makeRun("run-3", "running", crossHarness)));
        assert.deepStrictEqual(telemetry(), [
          {
            ts: OCCURRED_AT,
            kind: "new_model_observed",
            threadId: THREAD_ID,
            providerInstanceId: "antigravity",
            model: "gemini-4-argon",
          },
          {
            ts: OCCURRED_AT,
            kind: "new_model_observed",
            threadId: THREAD_ID,
            providerInstanceId: "antigravity",
            model: "claude-opus-5-5",
          },
        ]);
      }),
  );

  it.effect("reports completed review subagents with a bounded excerpt", () =>
    Effect.gen(function* () {
      const { reactor, telemetry } = yield* setup();
      const subagent = (id: string, title: string, result: string) =>
        event("subagent.updated", {
          id,
          status: "completed",
          title,
          prompt: "Look at the change.",
          result,
          childThreadId: "child-1",
          providerInstanceId: "claudeAgent",
          model: "claude-fable-5-2",
        });
      const verdict = `Verdict: ship it. ${"x".repeat(400)}`;
      yield* reactor.handle(subagent("task-impl", "Implement the parser", "Done."));
      // A review word in the result alone says nothing about what the task asked for.
      yield* reactor.handle(subagent("task-wording", "Implement the lexer", verdict));
      yield* reactor.handle(subagent("task-review", "Check the parser diff", verdict));
      yield* reactor.handle(subagent("task-review", "Check the parser diff", verdict));
      const reports = telemetry();
      assert.strictEqual(reports.length, 1);
      const [review] = reports;
      assert.strictEqual(review?.kind, "delegated_review_completed");
      if (review?.kind !== "delegated_review_completed") return;
      assert.strictEqual(review.title, "Check the parser diff");
      assert.strictEqual(review.childThreadId, "child-1");
      assert.strictEqual(review.model, "claude-fable-5-2");
      assert.strictEqual(review.excerpt?.length, 300);
    }),
  );

  it.effect("does nothing while SIM is disabled", () =>
    Effect.gen(function* () {
      const { reactor, calls } = yield* setup({
        enabled: false,
        runs: [makeRun(RUN_ID, "completed")],
        activeProviderThreadId: "pt-1",
      });
      for (const disabled of [
        turnItem("item-compact", { type: "compaction", driver: "codex" }),
        event("context-handoff.updated", { id: "handoff-1", status: "ready" }),
        providerThread("pt-1", "native-a"),
        fileChange("item-journal", NodePath.join(SIM_DIR, "sim.jsonl")),
        fileChange("item-edit", NodePath.join(HARNESS_DIR, "AGENTS.md")),
        event("checkpoint.rollback-requested", { scopeId: "s", checkpointId: "cp" }),
        selectionEvent("claudeAgent", "claude-opus-5-5"),
        runEvent("run.updated", makeRun(RUN_ID, "interrupted", { model: "new-model" })),
        runEvent("run.created", makeRun("run-2", "queued", { ordinal: 2 })),
      ]) {
        yield* reactor.handle(disabled);
      }
      assert.deepStrictEqual(calls, []);
    }),
  );
});
