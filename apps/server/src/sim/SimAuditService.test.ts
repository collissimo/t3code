// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SimAuditServiceLive from "./SimAuditService.ts";
import { SimAuditService, SimService, resolveSimPaths } from "./SimContracts.ts";
import * as SimServiceLive from "./SimService.ts";
import * as SimStore from "./SimStore.ts";

const RULE = "Always run the build before you claim done.";
const at = (day: number, minute = 0) =>
  `2026-11-${String(day).padStart(2, "0")}T10:${String(minute).padStart(2, "0")}:00.000Z`;

function sandbox() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sim-test-"));
  const harnessDir = NodePath.join(root, "claude");
  NodeFS.mkdirSync(NodePath.join(harnessDir, "notes"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(harnessDir, "AGENTS.md"), `# Rules\n- ${RULE}\n`);
  const layer = SimAuditServiceLive.layer.pipe(
    Layer.provideMerge(SimServiceLive.layer),
    Layer.provideMerge(ServerSettings.layerTest({ sim: { harnessDir } })),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );
  return {
    root,
    harnessDir,
    paths: resolveSimPaths({ harnessDir }),
    layer,
    [Symbol.dispose]: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
}

interface SeedThread {
  readonly id: string;
  readonly title: string;
  readonly provider: string;
  readonly parent?: string;
  readonly relationship?: "subagent" | "fork";
  readonly sideChat?: boolean;
  readonly runs: ReadonlyArray<{
    readonly model: string;
    readonly provider?: string;
    readonly status?: string;
    readonly day?: number;
    readonly completedAt?: string;
    readonly checkpointId?: string;
    readonly restartContinuationOfRunId?: string;
    readonly usageLimitContinuationOfRunId?: string;
    readonly user?: string;
    readonly createdBy?: "user" | "agent";
    readonly extraUsers?: ReadonlyArray<{
      readonly text: string;
      readonly minute: number;
      readonly day?: number;
      readonly createdBy?: "user" | "agent";
    }>;
  }>;
  readonly assistant?: string;
}

const seedThread = Effect.fn("test.seedThread")(function* (thread: SeedThread, day: number) {
  const sql = yield* SqlClient.SqlClient;
  const payload = {
    id: thread.id,
    title: thread.title,
    providerInstanceId: thread.provider,
    modelSelection: { instanceId: thread.provider, model: thread.runs[0]?.model ?? "unknown" },
    worktreePath: "/work/repo",
    ...(thread.parent
      ? {
          lineage: {
            parentThreadId: thread.parent,
            relationshipToParent: thread.relationship ?? "subagent",
            ...(thread.sideChat ? { sideChat: true } : {}),
          },
        }
      : {}),
  };
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
    VALUES (${thread.id}, 'project-1', ${thread.title}, ${thread.provider}, 'full-access', 'default', ${at(day)}, ${at(day, 30)}, ${JSON.stringify(payload)})`;
  for (const [index, run] of thread.runs.entries()) {
    const ordinal = index + 1;
    const runDay = run.day ?? day;
    const runId = `${thread.id}:run:${ordinal}`;
    const provider = run.provider ?? thread.provider;
    const messageId = `${runId}:user`;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${runId}, ${thread.id}, ${ordinal}, ${provider}, ${run.status ?? "completed"}, ${at(runDay, ordinal)}, ${run.completedAt ?? null},
        ${JSON.stringify({
          providerInstanceId: provider,
          modelSelection: { instanceId: provider, model: run.model },
          userMessageId: messageId,
          ...(run.checkpointId ? { checkpointId: run.checkpointId } : {}),
          ...(run.restartContinuationOfRunId
            ? { restartContinuationOfRunId: run.restartContinuationOfRunId }
            : {}),
          ...(run.usageLimitContinuationOfRunId
            ? { usageLimitContinuationOfRunId: run.usageLimitContinuationOfRunId }
            : {}),
        })})`;
    if (run.user) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${messageId}, ${thread.id}, ${runId}, 'user', 0, ${at(runDay, ordinal)}, ${at(runDay, ordinal)},
          ${JSON.stringify({
            text: `<t3_code_instructions>be terse, wrong instead</t3_code_instructions>${run.user}`,
            ...(run.createdBy ? { createdBy: run.createdBy } : {}),
          })})`;
    }
    for (const [extraIndex, extra] of (run.extraUsers ?? []).entries()) {
      const extraDay = extra.day ?? runDay;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${`${runId}:user:${extraIndex + 2}`}, ${thread.id}, ${runId}, 'user', 0, ${at(extraDay, extra.minute)}, ${at(extraDay, extra.minute)},
          ${JSON.stringify({
            text: extra.text,
            ...(extra.createdBy ? { createdBy: extra.createdBy } : {}),
          })})`;
    }
  }
  if (thread.assistant) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${`${thread.id}:assistant`}, ${thread.id}, NULL, 'assistant', 0, ${at(day, 20)}, ${at(day, 20)},
        ${JSON.stringify({ text: thread.assistant })})`;
  }
});

const seedItem = Effect.fn("test.seedItem")(function* (
  threadId: string,
  type: string,
  payload: object,
  day: number,
  status = "completed",
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
    VALUES (${`${threadId}:${type}:${status}:${JSON.stringify(payload).length}`}, ${threadId}, ${`${threadId}:run:1`}, 1, ${type}, ${status}, ${at(day, 5)}, ${JSON.stringify({ type, ...payload })})`;
});

const seedEvent = Effect.fn("test.seedEvent")(function* (
  threadId: string,
  type: string,
  payload: object,
  day: number,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_events (event_id, thread_id, event_type, occurred_at, payload_json)
    VALUES (${`${threadId}:${type}`}, ${threadId}, ${type}, ${at(day, 10)}, ${JSON.stringify(payload)})`;
});

const seedAppEvent = Effect.fn("test.seedAppEvent")(function* (
  threadId: string,
  type: string,
  payload: object,
  day: number,
  minute = 10,
  streamVersion = 1,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_events
      (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
    VALUES (${`${threadId}:${type}:${streamVersion}`}, 'thread', ${threadId}, ${streamVersion}, ${type}, ${at(day, minute)}, 'server', ${JSON.stringify(payload)}, '{}', 2)`;
});

const auditor = { sessionId: "t3:auditor", threadId: ThreadId.make("auditor") };

const seedWorld = (harnessDir: string) =>
  Effect.gen(function* () {
    const sim = yield* SimService;
    // SIM already knows claude-opus-5-5 and has thread-recorded edited a note.
    NodeFS.writeFileSync(
      NodePath.join(harnessDir, "notes", "build-notes.md"),
      "## Build\nRun the build first.\n",
    );
    const recorder = {
      sessionId: "t3:thread-recorded",
      threadId: ThreadId.make("thread-recorded"),
      model: "claude-opus-5-5",
      driver: "claudeAgent",
      workspaceRoot: "/work/repo",
    };
    yield* sim.read(recorder, { action: "index" });
    yield* sim.applyHarnessChange(recorder, {
      file: "~/.claude/AGENTS.md",
      oldText: `- ${RULE}\n`,
      newText: `- ${RULE}\n- Always quote the failing build output.\n`,
      attempt: {
        new: "Agents paraphrase failing build output instead of quoting it",
        action: "add",
        what: "Quote rule",
        why: "Paraphrased errors hid causes",
        anchor: "quote the failing build output",
        depends_on: ["model"],
        predicted: ["paraphrased-build-errors"],
        expect: "Errors appear verbatim",
        files: ["~/.claude/notes/build-notes.md"],
      },
    });
    yield* seedThread(
      {
        id: "thread-claude",
        title: "Fix the login form",
        provider: "claudeAgent",
        runs: [
          { model: "claude-opus-5-5", user: "Fix the login form" },
          {
            model: "gpt-5",
            provider: "codex",
            user: "Nein, das ist falsch, ich meinte das Passwortfeld",
          },
        ],
      },
      10,
    );
    yield* seedItem(
      "thread-claude",
      "file_change",
      { fileName: NodePath.join(harnessDir, "AGENTS.md") },
      10,
    );
    yield* seedThread(
      {
        id: "thread-codex",
        title: "Refactor parser",
        provider: "codex",
        runs: [
          { model: "gpt-5", status: "interrupted", user: "Refactor the parser" },
          { model: "gpt-5", user: "Stop, keep the old API instead" },
        ],
      },
      11,
    );
    yield* seedEvent(
      "thread-codex",
      "checkpoint.rollback-requested",
      { checkpointId: "checkpoint-7" },
      11,
    );
    yield* seedThread(
      {
        id: "thread:delegated-task:review-1",
        title: "Review the parser refactor",
        provider: "antigravity",
        parent: "thread-codex",
        runs: [{ model: "gemini-4-ultra", user: "Review the diff for bugs" }],
        assistant: "Found 2 issues: the old API lost its default export.",
      },
      12,
    );
    yield* seedThread(
      {
        id: "thread-recorded",
        title: "Notes",
        provider: "claudeAgent",
        runs: [{ model: "claude-opus-5-5", user: "Tidy notes" }],
      },
      12,
    );
    yield* seedItem(
      "thread-recorded",
      "command_execution",
      { input: `echo hi >> ${NodePath.join(harnessDir, "notes", "build-notes.md")}` },
      12,
    );
    yield* seedThread(
      {
        id: "thread-self",
        title: "[SIM-AUDIT] weekly",
        provider: "claudeAgent",
        runs: [{ model: "claude-opus-5-5", user: "nein, wrong" }],
      },
      12,
    );
    yield* seedThread(
      {
        id: "auditor",
        title: "Audit",
        provider: "claudeAgent",
        runs: [
          { model: "claude-opus-5-5", user: "a" },
          { model: "claude-opus-5-5", user: "nein, falsch" },
        ],
      },
      12,
    );
    yield* sim.recordTelemetry({
      ts: at(13),
      kind: "new_model_observed",
      providerInstanceId: "kimi",
      model: "kimi-k3",
    });
    yield* sim.recordTelemetry({
      ts: at(13),
      kind: "checkpoint_rollback",
      threadId: "thread-other",
      checkpointId: "c-1",
    });
  });

describe("SimAuditService", () => {
  it.effect(
    "aggregates corrections, harness edits and runtime signals across every provider",
    () => {
      const sb = sandbox();
      return Effect.gen(function* () {
        yield* seedWorld(sb.harnessDir);
        const projects = NodePath.join(sb.harnessDir, "projects");
        NodeFS.mkdirSync(NodePath.join(projects, "-work-repo"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(projects, "-tmp-sandbox"), { recursive: true });
        const transcript = [
          {
            type: "user",
            timestamp: at(14),
            cwd: "/work/repo",
            message: { content: "Add caching" },
          },
          {
            type: "assistant",
            timestamp: at(14, 1),
            message: {
              model: "claude-opus-5-5",
              content: [
                {
                  type: "tool_use",
                  name: "Edit",
                  input: { file_path: NodePath.join(sb.harnessDir, "AGENTS.md") },
                },
              ],
            },
          },
          {
            type: "user",
            timestamp: at(14, 2),
            message: { content: "why did you change AGENTS.md? that's not what I asked" },
          },
        ];
        NodeFS.writeFileSync(
          NodePath.join(projects, "-work-repo", "session-1.jsonl"),
          transcript.map((row) => JSON.stringify(row)).join("\n"),
        );
        NodeFS.writeFileSync(
          NodePath.join(projects, "-tmp-sandbox", "session-2.jsonl"),
          transcript.map((row) => JSON.stringify(row)).join("\n"),
        );

        const audit = yield* SimAuditService;
        const report = yield* audit.audit(auditor, { since: "2026-11-01" });

        expect(report.threadsScanned).toBe(4);
        expect(report.claudeSessionsScanned).toBe(1);
        expect(report.signals).toMatchObject({
          verbalCorrections: 3,
          checkpointRollbacks: 2,
          midThreadModelSwitches: 1,
          interruptedWithSteer: 1,
          delegatedReviews: 1,
          unrecordedHarnessEdits: 2,
        });
        expect(report.signals.newlyObservedModels.map((item) => item.model).sort()).toEqual([
          "gemini-4-ultra",
          "gpt-5",
          "kimi-k3",
        ]);
        expect(report.sim).toMatchObject({ journalBroken: null, liveRules: 1, openPredictions: 1 });
        expect(report.text).toContain(
          "SWITCH thread-claude: claudeAgent/claude-opus-5-5 -> codex/gpt-5",
        );
        expect(report.text).toMatch(/INTERRUPTED .*then: "Stop, keep the old API instead"/);
        expect(report.text).toMatch(
          /REVIEW thread:delegated-task:review-1 \[antigravity\/gemini-4-ultra\].*default export/,
        );
        expect(report.text).toMatch(
          /t3 thread-recorded .* recorded: ~\/\.claude\/notes\/build-notes\.md/,
        );
        expect(report.text).toMatch(/t3 thread-claude .* UNRECORDED\?: ~\/\.claude\/AGENTS\.md/);
        expect(report.text).toContain(
          'U2 (followup-correction): "Nein, das ist falsch, ich meinte das Passwortfeld"',
        );
        expect(report.text).not.toContain("thread-self");
        expect(report.text).not.toContain("session-2");
        expect(report.advisorEscalation?.candidates.map((candidate) => candidate.kind)).toContain(
          "new_model_generation",
        );
      }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
    },
  );

  it.effect("shows which tool calls of a thread failed, and why when the error was kept", () => {
    const sb = sandbox();
    return Effect.gen(function* () {
      yield* seedWorld(sb.harnessDir);
      yield* seedItem(
        "thread-codex",
        "dynamic_tool",
        {
          toolName: "mcp__t3-code__sim_write",
          status: "failed",
          output: {
            content:
              'Error: {"_tag":"OrchestratorMcpFailure","code":"invalid_request","message":"observation: target must be a kebab-case slug"}',
          },
        },
        11,
      );
      yield* seedItem(
        "thread-codex",
        "dynamic_tool",
        {
          toolName: "mcp__t3-code__sim_read",
          status: "completed",
          output: { content: "Error: Invalid parameters for tool 'sim_read'" },
        },
        11,
      );
      yield* seedItem(
        "thread-codex",
        "dynamic_tool",
        { toolName: "Run mcp_t3-code_sim_apply_harness_change", status: "failed" },
        11,
      );
      yield* seedItem("thread-codex", "command_execution", { input: "ls", output: "ok" }, 11);
      const audit = yield* SimAuditService;
      const tools = (yield* audit.inspectThread(auditor, "thread-co")).text
        .split("\n")
        .filter((line) => line.startsWith("  tool:"));
      expect(tools.toSorted()).toEqual([
        "  tool: command(ls)",
        "  tool: dynamic_tool(Run mcp_t3-code_sim_apply_harness_change) FAILED",
        "  tool: dynamic_tool(mcp__t3-code__sim_read) FAILED: Invalid parameters for tool 'sim_read'",
        "  tool: dynamic_tool(mcp__t3-code__sim_write) FAILED: observation: target must be a kebab-case slug",
      ]);
    }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
  });

  it.effect("inspects one thread turn by turn and keeps a watermark for the next audit", () => {
    const sb = sandbox();
    return Effect.gen(function* () {
      yield* seedWorld(sb.harnessDir);
      const audit = yield* SimAuditService;
      const inspection = yield* audit.inspectThread(auditor, "thread-co");
      expect(inspection.threadId).toBe("thread-codex");
      expect(inspection.text.split("\n")).toEqual([
        "Thread thread-codex | Refactor parser | models: codex/gpt-5 | runs: 2 | user turns: 2 | has interrupted runs | lines 1-5 of 5",
        "run 1 [codex/gpt-5] interrupted",
        "U1 [2026-11-11 10:01:00]: Refactor the parser",
        "run 2 [codex/gpt-5] completed",
        "U2 [2026-11-11 10:02:00]: Stop, keep the old API instead",
        "ROLLBACK requested to checkpoint-7",
      ]);
      expect(inspection).toMatchObject({ totalLines: 5, nextFrom: null });

      const page = yield* audit.inspectThread(auditor, "thread-co", { from: 2, limit: 2 });
      expect(page).toMatchObject({ totalLines: 5, nextFrom: 4 });
      expect(page.text.split("\n").slice(1)).toEqual([
        "U1 [2026-11-11 10:01:00]: Refactor the parser",
        "run 2 [codex/gpt-5] completed",
        "... (2 more lines; read on with inspect_thread from=4)",
      ]);
      expect(page.text).toContain("| lines 2-3 of 5\n");

      const last = yield* audit.inspectThread(auditor, "thread-co", { from: 4, limit: 2 });
      expect(last.nextFrom).toBeNull();
      expect(last.text.split("\n").slice(1)).toEqual([
        "U2 [2026-11-11 10:02:00]: Stop, keep the old API instead",
        "ROLLBACK requested to checkpoint-7",
      ]);

      const past = yield* audit.inspectThread(auditor, "thread-co", { from: 9 });
      expect(past).toMatchObject({ totalLines: 5, nextFrom: null });
      expect(past.text.split("\n")).toHaveLength(1);

      for (const options of [{ from: 0 }, { from: 1.5 }, { limit: 0 }, { limit: Number.NaN }]) {
        const error = yield* Effect.flip(audit.inspectThread(auditor, "thread-co", options));
        expect(error.code).toBe("validation");
      }
      expect((yield* Effect.flip(audit.inspectThread(auditor, "thread-"))).code).toBe("validation");
      expect((yield* Effect.flip(audit.inspectThread(auditor, "nope"))).code).toBe("not_found");

      const done = yield* audit.markAuditDone(auditor);
      expect(JSON.parse(NodeFS.readFileSync(done.statePath, "utf8"))).toEqual({
        last_audit_at: done.lastAuditAt,
        by: "t3:auditor",
      });
      const next = yield* audit.audit(auditor, { includeClaudeLogs: false });
      expect(next.window.source).toBe(`watermark (${done.lastAuditAt})`);
      expect(SimStore.isTestSimDir(sb.paths)).toBe(true);

      // A write that cannot be moved into place leaves no temp file behind.
      NodeFS.rmSync(done.statePath);
      NodeFS.mkdirSync(done.statePath);
      expect((yield* Effect.flip(audit.markAuditDone(auditor))).code).toBe("io");
      expect(NodeFS.readdirSync(NodePath.dirname(done.statePath))).toEqual([
        NodePath.basename(done.statePath),
      ]);
    }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
  });

  it.effect(
    "flags standing fixed observations from a fork thread recorded via CLI, while allowing delegated children",
    () => {
      const sb = sandbox();
      return Effect.gen(function* () {
        yield* seedWorld(sb.harnessDir);
        // Simulate a fork thread and an independent delegated child in SQLite.
        yield* seedThread(
          {
            id: "thread-fork",
            title: "Fork of recorded",
            provider: "codex",
            parent: "thread-recorded",
            relationship: "fork",
            runs: [{ model: "gpt-5", user: "Check build output" }],
          },
          13,
        );
        yield* seedThread(
          {
            id: "thread-delegate-grader",
            title: "Independent grader",
            provider: "codex",
            parent: "thread-recorded",
            relationship: "subagent",
            runs: [{ model: "gpt-5", user: "Verify build quoting" }],
          },
          13,
        );
        // Write observations directly through SimStore without MCP forkFamilySessionIds (like CLI sim.mjs).
        const sim = yield* SimService;
        yield* sim.write(
          { sessionId: "t3:thread-fork", model: "gpt-5", driver: "codex" },
          {
            action: "observe",
            input: {
              attempt: "A1",
              target: "paraphrased-build-errors",
              result: "fixed",
              evidence: "Fork ran CLI sim.mjs observe fixed directly",
              source: "test",
            },
          },
        );
        yield* sim.write(
          { sessionId: "t3:thread-delegate-grader", model: "gpt-5", driver: "codex" },
          {
            action: "observe",
            input: {
              attempt: "A1",
              target: "paraphrased-build-errors",
              result: "fixed",
              evidence: "Delegated grader independently verified verbatim build output",
              source: "test",
            },
          },
        );

        const audit = yield* SimAuditService;
        const report = yield* audit.audit(auditor, {
          since: "2026-11-01",
          includeClaudeLogs: false,
        });
        expect(report.text).toContain(
          "FORK SELF-GRADE A1 (P1) outcome 1: fixed by t3:thread-fork (same fork/side-chat family as t3:thread-recorded",
        );
        expect(report.text).not.toContain("t3:thread-delegate-grader");
      }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
    },
  );

  it.effect("checks the record file by file and ignores commands that only read", () => {
    const sb = sandbox();
    return Effect.gen(function* () {
      yield* seedWorld(sb.harnessDir);
      yield* seedItem(
        "thread-recorded",
        "command_execution",
        { input: "cd ~/.claude/notes && echo more >> other-notes.md" },
        12,
      );
      yield* seedThread(
        {
          id: "thread-reader",
          title: "Read the rules",
          provider: "codex",
          runs: [{ model: "gpt-5", user: "Show me the rules" }],
        },
        12,
      );
      const rules = NodePath.join(sb.harnessDir, "AGENTS.md");
      yield* seedItem(
        "thread-reader",
        "command_execution",
        {
          input: `grep -c Rules ${rules} > /dev/null; cp ${rules} ${rules}.bak; cp ${rules} /work/repo/copy.txt; node sim.mjs show --file ${rules} 2>&1`,
        },
        12,
      );
      // The observer reports what was unrecorded at run end; the scan already lists these files.
      const sim = yield* SimService;
      yield* sim.recordTelemetry({
        ts: at(13),
        kind: "unrecorded_harness_edit",
        threadId: "thread-recorded",
        files: ["~/.claude/notes/build-notes.md", "~/.claude/notes/other-notes.md"],
      });

      const audit = yield* SimAuditService;
      const report = yield* audit.audit(auditor, {
        since: "2026-11-01",
        includeClaudeLogs: false,
      });
      const edits = report.text
        .split("\n")
        .filter((line) => line.includes("thread-recorded [") || line.includes("thread-reader"));
      expect(edits).toEqual([
        "  2026-11-12 t3 thread-recorded [claudeAgent/claude-opus-5-5] UNRECORDED?: ~/.claude/notes/other-notes.md",
        "  2026-11-12 t3 thread-recorded [claudeAgent/claude-opus-5-5] recorded: ~/.claude/notes/build-notes.md",
      ]);
    }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
  });

  it.effect("skips agent prompts, the caller's own threads, and non-code reviews", () => {
    const sb = sandbox();
    return Effect.gen(function* () {
      yield* seedWorld(sb.harnessDir);
      const friction = "schon wieder kaputt";
      for (const thread of [
        { id: "thread:delegated-task:research", title: "Review the clinical evidence" },
        { id: "thread:subagent:abc", title: "Worker" },
        { id: "thread-child", title: "Worker", parent: "thread-codex" },
        {
          id: "thread-side-chat",
          title: "Review the diff",
          parent: "thread-codex",
          sideChat: true,
        },
        {
          id: "thread:delegated-task:own-child",
          title: "Review the harness diff",
          parent: "auditor",
        },
      ]) {
        yield* seedThread(
          { ...thread, provider: "codex", runs: [{ model: "gpt-5", user: friction }] },
          12,
        );
      }
      yield* seedItem(
        "thread:delegated-task:own-child",
        "file_change",
        { fileName: NodePath.join(sb.harnessDir, "AGENTS.md") },
        12,
      );
      const sim = yield* SimService;
      yield* sim.recordTelemetry({
        ts: at(13),
        kind: "checkpoint_rollback",
        threadId: "thread:delegated-task:own-child",
        checkpointId: "own-checkpoint",
      });

      const audit = yield* SimAuditService;
      const report = yield* audit.audit(auditor, {
        since: "2026-11-01",
        includeClaudeLogs: false,
      });
      const flagged = [...report.text.matchAll(/^ {2}\S+ t3 (\S+) \[.*user turns\]/gm)].map(
        (match) => match[1],
      );
      // Only people's threads count: the side chat is one, the spawned threads are not.
      expect(flagged.sort()).toEqual(["thread-claude", "thread-codex", "thread-side-chat"]);
      expect(report.signals.delegatedReviews).toBe(1);
      // Caller's own child skips friction/reviews/rollbacks, but still reports unrecorded harness edits.
      expect(report.text).not.toContain("own-checkpoint");
      expect(report.text).toMatch(
        /t3 thread:delegated-task:own-child .* UNRECORDED\?: ~\/\.claude\/AGENTS\.md/,
      );
    }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
  });

  it.effect("flags later-day unrecorded edits even when an earlier day was recorded", () => {
    const sb = sandbox();
    return Effect.gen(function* () {
      const sim = yield* SimService;
      const writer = {
        sessionId: "t3:thread-long",
        threadId: ThreadId.make("thread-long"),
        model: "claude-opus-5-5",
        driver: "claudeAgent",
        workspaceRoot: "/work/repo",
      };
      // The session records its AGENTS.md change on 2026-11-10, then edits the file again on 11-12.
      yield* Effect.acquireUseRelease(
        Effect.sync(() => vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 10, 12) })),
        () =>
          Effect.gen(function* () {
            yield* sim.read(writer, { action: "index" });
            yield* sim.applyHarnessChange(writer, {
              file: "~/.claude/AGENTS.md",
              oldText: `- ${RULE}\n`,
              newText: `- ${RULE}\n- Run the build before you commit.\n`,
              attempt: {
                new: "Agents skip build checks",
                action: "add",
                what: "Build rule",
                why: "Broken builds landed",
                anchor: "Run the build before you commit",
                depends_on: ["model"],
                predicted: ["skipped-build-checks"],
                expect: "Builds run before commits",
                files: ["~/.claude/AGENTS.md"],
              },
            });
          }),
        () => Effect.sync(() => vi.useRealTimers()),
      );
      yield* seedThread(
        {
          id: "thread-long",
          title: "Long-lived session",
          provider: "claudeAgent",
          runs: [{ model: "claude-opus-5-5", user: "Update rules" }],
        },
        12,
      );
      yield* seedItem(
        "thread-long",
        "file_change",
        { fileName: NodePath.join(sb.harnessDir, "AGENTS.md") },
        12,
      );
      const audit = yield* SimAuditService;
      const report = yield* audit.audit(auditor, {
        since: "2026-11-01",
        includeClaudeLogs: false,
      });
      expect(report.text).toMatch(/t3 thread-long .* UNRECORDED\?: ~\/\.claude\/AGENTS\.md/);
    }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
  });

  it.effect("lists never-observed open predictions oldest first and reaches all of them", () => {
    const sb = sandbox();
    return Effect.gen(function* () {
      const sim = yield* SimService;
      const writer = { sessionId: "t3:thread-backfill", model: "claude-opus-5-5" };
      yield* sim.read(writer, { action: "index" });
      for (let day = 1; day <= 12; day += 1) {
        yield* sim.write(writer, {
          action: "attempt",
          input: {
            new: `Agents forget rule number ${day} again`,
            action: "add",
            what: `Rule ${day}`,
            why: "It kept happening",
            anchor: RULE,
            depends_on: ["model"],
            predicted: [`forgot-rule-${day}`],
            files: ["~/.claude/AGENTS.md"],
            policy: "claude-opus-5-5",
            domain: "global",
            backfilled: true,
            round: `2026-10-${String(day).padStart(2, "0")}`,
          },
        });
      }
      // The oldest rule already has an outcome, so it no longer needs a look first.
      yield* sim.write(
        { sessionId: "t3:thread-grader", model: "claude-opus-5-5" },
        {
          action: "observe",
          input: {
            attempt: "A1",
            target: "forgot-rule-1",
            result: "inconclusive",
            evidence: "Not enough sessions yet",
            source: "log",
          },
        },
      );
      const audit = yield* SimAuditService;
      const section = (text: string) =>
        text.slice(text.indexOf("== 7.")).split("\n\n")[0]!.split("\n");
      const shown = section(
        (yield* audit.audit(auditor, { since: "2026-11-01", includeClaudeLogs: false })).text,
      );
      expect(shown.slice(1, 3)).toEqual([
        "  A2 (P2, 2026-10-02) ~/.claude/AGENTS.md, open: forgot-rule-2",
        "  A3 (P3, 2026-10-03) ~/.claude/AGENTS.md, open: forgot-rule-3",
      ]);
      expect(shown.at(-1)).toBe("  … 2 more; list them all with audit limit=12");
      const all = section(
        (yield* audit.audit(auditor, { since: "2026-11-01", includeClaudeLogs: false, limit: 12 }))
          .text,
      );
      expect(all).toHaveLength(13);
      expect(all.at(-1)).toBe("  A1 (P1, 2026-10-01) ~/.claude/AGENTS.md, open: forgot-rule-1");
    }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
  });

  it.effect("refuses audit, inspectThread, and markAuditDone while sim.enabled is off", () => {
    const sb = sandbox();
    return Effect.gen(function* () {
      yield* seedWorld(sb.harnessDir);
      const settings = yield* ServerSettings.ServerSettingsService;
      const audit = yield* SimAuditService;

      yield* settings.updateSettings({ sim: { enabled: false } });
      expect((yield* Effect.flip(audit.audit(auditor, { includeClaudeLogs: false }))).code).toBe(
        "disabled",
      );
      expect((yield* Effect.flip(audit.inspectThread(auditor, "thread-co"))).code).toBe("disabled");
      expect((yield* Effect.flip(audit.markAuditDone(auditor))).code).toBe("disabled");

      yield* settings.updateSettings({ sim: { enabled: true } });
      const inspection = yield* audit.inspectThread(auditor, "thread-co");
      expect(inspection.threadId).toBe("thread-codex");
    }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
  });

  it.effect(
    "reads orchestration_events, merges with legacy v2 events, and falls back to rolled_back runs without double-counting",
    () => {
      const sb = sandbox();
      return Effect.gen(function* () {
        yield* seedThread(
          {
            id: "thread-app-events",
            title: "Model switched via app events",
            provider: "claudeAgent",
            runs: [{ model: "claude-opus-5-5", user: "Check model" }],
          },
          14,
        );
        yield* seedEvent(
          "thread-app-events",
          "checkpoint.rollback-requested",
          { checkpointId: "cp-legacy" },
          14,
        );
        yield* seedAppEvent(
          "thread-app-events",
          "thread.model-selection-updated",
          {
            providerInstanceId: "codex",
            modelSelection: { instanceId: "codex", model: "gpt-5" },
          },
          14,
          12,
          1,
        );

        yield* seedThread(
          {
            id: "thread-pruned-rollback",
            title: "Pruned rollback events",
            provider: "codex",
            runs: [
              {
                model: "gpt-5",
                status: "rolled_back",
                completedAt: at(15, 4),
                checkpointId: "cp-pruned-1",
                user: "Try change",
              },
            ],
          },
          15,
        );

        yield* seedThread(
          {
            id: "thread-telem-rollback",
            title: "Telemetry rollback dedup",
            provider: "codex",
            runs: [
              {
                model: "gpt-5",
                status: "rolled_back",
                completedAt: at(15, 5),
                checkpointId: "cp-run-1",
                user: "Try change 2",
              },
            ],
          },
          15,
        );
        const sim = yield* SimService;
        yield* sim.recordTelemetry({
          ts: at(15, 5),
          kind: "checkpoint_rollback",
          threadId: "thread-telem-rollback",
          checkpointId: "cp-target-0",
        });

        yield* seedThread(
          {
            id: "thread-event-rollback",
            title: "Event rollback dedup",
            provider: "codex",
            runs: [
              {
                model: "gpt-5",
                status: "rolled_back",
                completedAt: at(15, 6),
                checkpointId: "cp-run-2",
                user: "Try change 3",
              },
            ],
          },
          15,
        );
        yield* seedAppEvent(
          "thread-event-rollback",
          "checkpoint.rollback-requested",
          { checkpointId: "cp-ev-0" },
          15,
          6,
          1,
        );

        const audit = yield* SimAuditService;
        const report = yield* audit.audit(auditor, {
          since: "2026-11-01",
          includeClaudeLogs: false,
        });
        expect(report.signals.midThreadModelSwitches).toBe(1);
        expect(report.signals.checkpointRollbacks).toBe(4);
        expect(report.text).toContain(
          "SWITCH thread-app-events: claudeAgent/claude-opus-5-5 -> codex/gpt-5",
        );
        expect(report.text).toContain("ROLLBACK 2026-11-15 thread-pruned-rollback -> cp-pruned-1");
        expect(report.text).toContain("ROLLBACK 2026-11-15 thread-telem-rollback -> cp-target-0");
        expect(report.text).not.toContain("cp-run-1");
        expect(report.text).toContain("ROLLBACK 2026-11-15 thread-event-rollback -> cp-ev-0");
        expect(report.text).not.toContain("cp-run-2");

        const inspection = yield* audit.inspectThread(auditor, "thread-app-events");
        expect(inspection.text.split("\n").slice(1)).toEqual([
          "run 1 [claudeAgent/claude-opus-5-5] completed",
          "U1 [2026-11-14 10:01:00]: Check model",
          "ROLLBACK requested to cp-legacy",
          "MODEL thread.model-selection-updated: codex/gpt-5",
        ]);
      }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
    },
  );

  it.effect(
    "excludes agent-created messages from turns and flags, preserves scheduled [SIM-AUDIT] skip and delegated review prompt detection",
    () => {
      const sb = sandbox();
      return Effect.gen(function* () {
        yield* seedThread(
          {
            id: "thread-agent-msgs",
            title: "Watch & background messages",
            provider: "claudeAgent",
            runs: [
              {
                model: "claude-opus-5-5",
                user: "PR #1 is still broken, wrong check",
                createdBy: "agent",
                extraUsers: [
                  {
                    text: '[T3 Code: the agent in T3 thread "parent" sent this message, not the user.]\n\nwhy did you break this?',
                    minute: 2,
                    createdBy: "user",
                  },
                  {
                    text: "Please check the build",
                    minute: 3,
                    createdBy: "user",
                  },
                ],
              },
            ],
          },
          12,
        );
        yield* seedThread(
          {
            id: "thread-scheduled-audit",
            title: "Weekly SIM Harness Audit",
            provider: "claudeAgent",
            runs: [
              {
                model: "claude-opus-5-5",
                user: "[SIM-AUDIT] Weekly audit: wrong, failed",
                createdBy: "agent",
              },
            ],
          },
          12,
        );
        yield* seedThread(
          {
            id: "thread:delegated-task:agent-review",
            title: "Check output",
            provider: "codex",
            parent: "thread-agent-msgs",
            runs: [
              {
                model: "gpt-5",
                user: "Delegated task role: review\n\nReview the diff in this branch",
                createdBy: "agent",
              },
            ],
            assistant: "LGTM, no regressions.",
          },
          12,
        );
        const sim = yield* SimService;
        yield* sim.recordTelemetry({
          ts: at(12),
          kind: "checkpoint_rollback",
          threadId: "thread-scheduled-audit",
          checkpointId: "cp-audit-self",
        });

        const audit = yield* SimAuditService;
        const report = yield* audit.audit(auditor, {
          since: "2026-11-01",
          includeClaudeLogs: false,
        });
        expect(report.threadsScanned).toBe(2);
        expect(report.signals.verbalCorrections).toBe(0);
        expect(report.signals.checkpointRollbacks).toBe(0);
        expect(report.signals.delegatedReviews).toBe(1);
        expect(report.text).not.toContain("thread-scheduled-audit");
        expect(report.text).not.toContain("cp-audit-self");
        expect(report.text).toContain("REVIEW thread:delegated-task:agent-review");

        const inspection = yield* audit.inspectThread(auditor, "thread-agent-msgs");
        expect(inspection.text.split("\n")).toEqual([
          "Thread thread-agent-msgs | Watch & background messages | models: claudeAgent/claude-opus-5-5 | runs: 1 | user turns: 1 | lines 1-3 of 3",
          "run 1 [claudeAgent/claude-opus-5-5] completed",
          "  agent-input [2026-11-12 10:01:00]: PR #1 is still broken, wrong check",
          "U1 [2026-11-12 10:03:00]: Please check the build",
        ]);
      }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
    },
  );

  it.effect(
    "detects live mid-turn human steers and suppresses interrupts on delegated threads and continuations",
    () => {
      const sb = sandbox();
      return Effect.gen(function* () {
        yield* seedThread(
          {
            id: "thread-live-steer",
            title: "Mid-turn steering",
            provider: "codex",
            runs: [
              {
                model: "gpt-5",
                day: 10,
                user: "Old run",
                extraUsers: [{ text: "Old steer before window", minute: 2, day: 10 }],
              },
              {
                model: "gpt-5",
                day: 12,
                user: "Build the login form",
                extraUsers: [
                  { text: "Background check finished", minute: 3, day: 12, createdBy: "agent" },
                  { text: "Wait, validate emails too", minute: 4, day: 12, createdBy: "user" },
                ],
              },
            ],
          },
          12,
        );
        yield* seedThread(
          {
            id: "thread-continuation",
            title: "Server restarted",
            provider: "claudeAgent",
            runs: [
              { model: "claude-opus-5-5", status: "interrupted", user: "Do task" },
              {
                model: "claude-opus-5-5",
                restartContinuationOfRunId: "thread-continuation:run:1",
                user: "Continue where you left off",
              },
              { model: "claude-opus-5-5", status: "interrupted", user: "More work" },
              {
                model: "claude-opus-5-5",
                usageLimitContinuationOfRunId: "thread-continuation:run:3",
                user: "Resume after limit",
              },
            ],
          },
          12,
        );
        yield* seedThread(
          {
            id: "thread:delegated-task:sub-steer",
            title: "Delegated worker",
            provider: "codex",
            parent: "thread-live-steer",
            runs: [
              { model: "gpt-5", status: "interrupted", user: "First" },
              {
                model: "gpt-5",
                user: "Second",
                extraUsers: [{ text: "Third", minute: 3 }],
              },
            ],
          },
          12,
        );

        const audit = yield* SimAuditService;
        const report = yield* audit.audit(auditor, {
          since: "2026-11-11",
          includeClaudeLogs: false,
        });
        expect(report.signals.interruptedWithSteer).toBe(1);
        expect(report.text).toContain(
          '  STEER thread-live-steer [codex/gpt-5], mid-turn: "Wait, validate emails too"',
        );
        expect(report.text).not.toContain("Old steer before window");
        expect(report.text).not.toContain("thread-continuation");
        expect(report.text).not.toContain("thread:delegated-task:sub-steer");
      }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
    },
  );

  it.effect(
    "skips never-executed T3 tools and failed patches, filters errored Claude edits, and resolves cwd and direct record edits",
    () => {
      const sb = sandbox();
      return Effect.gen(function* () {
        yield* seedThread(
          {
            id: "thread-failed-items",
            title: "Failed edits",
            provider: "codex",
            runs: [{ model: "gpt-5", user: "Try editing harness" }],
          },
          12,
        );
        yield* seedItem(
          "thread-failed-items",
          "file_change",
          { fileName: NodePath.join(sb.harnessDir, "AGENTS.md") },
          12,
          "failed",
        );
        yield* seedItem(
          "thread-failed-items",
          "command_execution",
          {
            input: `echo bad >> ${NodePath.join(sb.harnessDir, "AGENTS.md")}`,
            toolNonExecutionKind: "permission-rule",
          },
          12,
          "failed",
        );

        const projects = NodePath.join(sb.harnessDir, "projects");
        NodeFS.mkdirSync(NodePath.join(projects, "-work-repo"), { recursive: true });
        const transcript = [
          {
            type: "user",
            timestamp: at(13),
            cwd: "/work/repo",
            message: { content: "Update local skill" },
          },
          {
            type: "assistant",
            timestamp: at(13, 1),
            message: {
              model: "claude-opus-5-5",
              content: [
                {
                  type: "tool_use",
                  id: "tool-err-edit",
                  name: "Edit",
                  input: { file_path: NodePath.join(sb.harnessDir, "AGENTS.md") },
                },
                {
                  type: "tool_use",
                  id: "tool-err-record",
                  name: "Bash",
                  input: { command: `echo bad >> ${sb.paths.journalPath}` },
                },
                {
                  type: "tool_use",
                  id: "tool-ok-skill",
                  name: "Write",
                  input: { file_path: ".claude/skills/lint/SKILL.md" },
                },
                {
                  type: "tool_use",
                  id: "tool-ok-record",
                  name: "Bash",
                  input: { command: `echo '{}' >> ${sb.paths.journalPath}` },
                },
              ],
            },
          },
          {
            type: "user",
            timestamp: at(13, 2),
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tool-err-edit",
                  is_error: true,
                  content: "denied",
                },
                {
                  type: "tool_result",
                  tool_use_id: "tool-err-record",
                  is_error: true,
                  content: "denied",
                },
                {
                  type: "tool_result",
                  tool_use_id: "tool-ok-skill",
                  is_error: false,
                  content: "ok",
                },
                {
                  type: "tool_result",
                  tool_use_id: "tool-ok-record",
                  is_error: false,
                  content: "ok",
                },
              ],
            },
          },
        ];
        NodeFS.writeFileSync(
          NodePath.join(projects, "-work-repo", "session-claude.jsonl"),
          transcript.map((row) => JSON.stringify(row)).join("\n"),
        );

        const audit = yield* SimAuditService;
        const report = yield* audit.audit(auditor, { since: "2026-11-01" });
        expect(report.signals.unrecordedHarnessEdits).toBe(1);
        expect(report.text).not.toContain("thread-failed-items");
        expect(report.text).not.toContain("UNRECORDED?: ~/.claude/AGENTS.md");
        expect(report.text).toContain(
          "claude session-claude [claudeAgent/claude-opus-5-5] UNRECORDED?: /work/repo/.claude/skills/lint/SKILL.md",
        );
        expect(report.text).toContain(
          "DIRECT RECORD EDIT 2026-11-13 claude session-claude [claudeAgent/claude-opus-5-5]: ~/.claude/sim/sim.jsonl",
        );
      }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
    },
  );

  it.effect(
    "deduplicates and prunes stale unrecorded_harness_edit in advisorEscalation and renders verify-gate.log",
    () => {
      const sb = sandbox();
      return Effect.gen(function* () {
        const sim = yield* SimService;
        const recorder = {
          sessionId: "t3:thread-rec",
          threadId: ThreadId.make("thread-rec"),
          model: "claude-opus-5-5",
          driver: "claudeAgent",
          workspaceRoot: "/work/repo",
        };
        yield* sim.read(recorder, { action: "index" });
        yield* sim.applyHarnessChange(recorder, {
          file: "~/.claude/AGENTS.md",
          oldText: `- ${RULE}\n`,
          newText: `- ${RULE}\n- Also print failing stderr.\n`,
          attempt: {
            new: "Agents omit stderr",
            action: "add",
            what: "Stderr rule",
            why: "Hidden stderr",
            anchor: "Also print failing stderr",
            depends_on: ["model"],
            predicted: ["omitted-stderr"],
            expect: "Stderr printed",
            files: ["~/.claude/AGENTS.md"],
          },
        });
        yield* seedThread(
          {
            id: "thread-rec",
            title: "Recorded later",
            provider: "claudeAgent",
            runs: [{ model: "claude-opus-5-5", user: "Update AGENTS" }],
          },
          12,
        );
        yield* seedItem(
          "thread-rec",
          "file_change",
          { fileName: NodePath.join(sb.harnessDir, "AGENTS.md") },
          12,
        );
        yield* seedThread(
          {
            id: "thread-unrec",
            title: "Unrecorded once",
            provider: "claudeAgent",
            runs: [{ model: "claude-opus-5-5", user: "Edit note" }],
          },
          12,
        );
        yield* seedItem(
          "thread-unrec",
          "file_change",
          { fileName: NodePath.join(sb.harnessDir, "notes", "unrec.md") },
          12,
        );

        // One stale event for thread-rec and one duplicate event for thread-unrec must yield 1 unrecorded total (< 2 -> no repeated_drift).
        yield* sim.recordTelemetry({
          ts: at(12, 6),
          kind: "unrecorded_harness_edit",
          threadId: "thread-rec",
          files: ["~/.claude/AGENTS.md"],
        });
        yield* sim.recordTelemetry({
          ts: at(12, 7),
          kind: "unrecorded_harness_edit",
          threadId: "thread-unrec",
          files: ["~/.claude/notes/unrec.md"],
        });

        NodeFS.mkdirSync(NodePath.join(sb.harnessDir, "state"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(sb.harnessDir, "state", "verify-gate.log"),
          [
            JSON.stringify({
              time: at(1, 0),
              outcome: "would-block",
              session: "old-sess",
              repo: "/work/old",
            }),
            JSON.stringify({
              time: at(12, 1),
              outcome: "stamped",
              session: "sess-123456789",
              repo: "/work/repo",
            }),
            JSON.stringify({
              time: at(12, 2),
              outcome: "stamped",
              session: "sess-123456789",
              repo: "/work/repo",
            }),
            JSON.stringify({
              time: at(12, 5),
              outcome: "would-block",
              session: "sess-123456789",
              repo: "/work/repo",
            }),
          ].join("\n"),
        );

        const audit = yield* SimAuditService;
        const report = yield* audit.audit(auditor, { since: "2026-11-10" });
        expect(report.signals.unrecordedHarnessEdits).toBe(1);
        expect(
          report.advisorEscalation?.candidates.map((candidate) => candidate.kind) ?? [],
        ).not.toContain("repeated_drift");
        expect(report.text).toContain("verify-gate.log: 3 events (stamped=2, would-block=1)");
        expect(report.text).toContain(
          "  [2026-11-12T10:05] would-block session=sess-1234567 /work/repo",
        );
      }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
    },
  );

  it.effect("skips a thread as an audit only by its title or first message", () => {
    const sb = sandbox();
    return Effect.gen(function* () {
      yield* seedThread(
        {
          id: "thread-mentions-audit",
          title: "Harness work",
          provider: "codex",
          runs: [
            { model: "gpt-5", user: "Tighten the build rule" },
            {
              model: "gpt-5",
              user: "Background command finished: the schedule carries the [SIM-AUDIT] marker",
              createdBy: "agent",
            },
            { model: "gpt-5", user: "No, that is wrong, revert the stderr rule" },
          ],
        },
        12,
      );
      yield* seedItem(
        "thread-mentions-audit",
        "file_change",
        { fileName: NodePath.join(sb.harnessDir, "AGENTS.md") },
        12,
      );
      const sim = yield* SimService;
      yield* sim.recordTelemetry({
        ts: at(12),
        kind: "checkpoint_rollback",
        threadId: "thread-mentions-audit",
        checkpointId: "cp-kept",
      });

      const audit = yield* SimAuditService;
      const report = yield* audit.audit(auditor, {
        since: "2026-11-01",
        includeClaudeLogs: false,
      });
      expect(report.threadsScanned).toBe(1);
      expect(report.signals.verbalCorrections).toBe(1);
      expect(report.text).toMatch(
        /t3 thread-mentions-audit .* UNRECORDED\?: ~\/\.claude\/AGENTS\.md/,
      );
      expect(report.text).toContain("thread-mentions-audit -> cp-kept");
    }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
  });

  it.effect("counts harness writes from commands that ran but exited non-zero", () => {
    const sb = sandbox();
    return Effect.gen(function* () {
      yield* seedThread(
        {
          id: "thread-failed-command",
          title: "Copy then test",
          provider: "codex",
          runs: [{ model: "gpt-5", user: "Copy the rule and run the tests" }],
        },
        12,
      );
      yield* seedItem(
        "thread-failed-command",
        "command_execution",
        { input: `cp rule.md ${NodePath.join(sb.harnessDir, "notes", "ran.md")} && vp test` },
        12,
        "failed",
      );

      const projects = NodePath.join(sb.harnessDir, "projects", "-work-repo");
      NodeFS.mkdirSync(projects, { recursive: true });
      const transcript = [
        { type: "user", timestamp: at(13), cwd: "/work/repo", message: { content: "Copy it" } },
        {
          type: "assistant",
          timestamp: at(13, 1),
          message: {
            model: "claude-opus-5-5",
            content: [
              {
                type: "tool_use",
                id: "tool-bash-failed",
                name: "Bash",
                input: {
                  command: `cp rule.md ${NodePath.join(sb.harnessDir, "notes", "claude-ran.md")} && vp test`,
                },
              },
            ],
          },
        },
        {
          type: "user",
          timestamp: at(13, 2),
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "tool-bash-failed",
                is_error: true,
                content: "1 test failed",
              },
            ],
          },
        },
      ];
      NodeFS.writeFileSync(
        NodePath.join(projects, "session-bash.jsonl"),
        transcript.map((row) => JSON.stringify(row)).join("\n"),
      );

      const audit = yield* SimAuditService;
      const report = yield* audit.audit(auditor, { since: "2026-11-01" });
      expect(report.text).toMatch(
        /t3 thread-failed-command .* UNRECORDED\?: ~\/\.claude\/notes\/ran\.md/,
      );
      expect(report.text).toMatch(
        /claude session-bash .* UNRECORDED\?: ~\/\.claude\/notes\/claude-ran\.md/,
      );
    }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
  });

  it.effect("treats every human message except the run's trigger as a steer", () => {
    const sb = sandbox();
    return Effect.gen(function* () {
      yield* seedThread(
        {
          id: "thread-agent-run",
          title: "Agent-started run",
          provider: "codex",
          runs: [
            {
              model: "gpt-5",
              user: "Watch PR #1",
              createdBy: "agent",
              extraUsers: [{ text: "Also fix the flaky test", minute: 3, createdBy: "user" }],
            },
          ],
        },
        12,
      );
      yield* seedThread(
        {
          id: "thread-late-trigger",
          title: "Trigger stored after a note",
          provider: "codex",
          runs: [
            {
              model: "gpt-5",
              user: "Start the refactor",
              extraUsers: [{ text: "Keep the old API", minute: 0 }],
            },
          ],
        },
        12,
      );

      const audit = yield* SimAuditService;
      const report = yield* audit.audit(auditor, {
        since: "2026-11-01",
        includeClaudeLogs: false,
      });
      expect(report.text).toContain(
        '  STEER thread-agent-run [codex/gpt-5], mid-turn: "Also fix the flaky test"',
      );
      expect(report.text).toContain(
        '  STEER thread-late-trigger [codex/gpt-5], mid-turn: "Keep the old API"',
      );
      expect(report.text).not.toContain('mid-turn: "Start the refactor"');
    }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
  });

  it.effect("surfaces open and regressed removals on probation and harness weight in audit", () => {
    const sb = sandbox();
    return Effect.gen(function* () {
      const sim = yield* SimService;
      const authorCaller = {
        sessionId: "t3:thread-rem-author",
        threadId: ThreadId.make("thread-rem-author"),
        model: "claude-opus-5-5",
        driver: "claudeAgent",
      };
      const otherCaller = {
        sessionId: "t3:thread-rem-other",
        threadId: ThreadId.make("thread-rem-other"),
        model: "claude-opus-5-5",
        driver: "claudeAgent",
      };

      yield* sim.read(authorCaller, { action: "index" });
      yield* sim.write(authorCaller, {
        action: "attempt",
        input: {
          new: "Agents skip lint before pushing",
          action: "add",
          what: "Run lint before push",
          why: "Lint failed in CI",
          files: ["~/.claude/AGENTS.md"],
          anchor: "run the build before you claim done",
          depends_on: ["model"],
          predicted: ["unlinted-push"],
          expect: "No lint failures after push",
        },
      });
      yield* sim.read(authorCaller, { action: "show", ids: ["P1"] });
      yield* sim.write(authorCaller, {
        action: "attempt",
        input: {
          problem: "P1",
          action: "remove",
          what: "Drop lint reminder",
          why: "Testing whether frontier model runs lint on its own",
          files: ["~/.claude/AGENTS.md"],
          supersedes: ["A1"],
          predicted: ["unlinted-push"],
          expect: "No unlinted pushes return",
        },
      });
      yield* sim.write(authorCaller, {
        action: "attempt",
        input: {
          new: "Agents ignore schema check",
          action: "remove",
          what: "Drop schema reminder",
          why: "Testing whether frontier model runs schema check on its own",
          files: ["~/.claude/AGENTS.md"],
          predicted: ["broken-schema"],
          expect: "No schema regressions return",
        },
      });
      yield* sim.write(otherCaller, {
        action: "observe",
        input: {
          attempt: "A3",
          target: "schema-broke-again",
          result: "regressed",
          evidence: "Next session broke schema right after rule removal",
          source: "log",
        },
      });

      const audit = yield* SimAuditService;
      const report = yield* audit.audit(auditor, {
        since: "2026-11-01",
        includeClaudeLogs: false,
      });
      expect(report.sim.openRemovals).toBe(1);
      expect(report.sim.regressedRemovals).toBe(1);
      expect(report.text).toContain("Removals on probation: 1 open, 1 regressed");
      expect(report.text).toContain("harness weight: 1 always-loaded file");
      expect(report.text).toContain("REGRESSED REMOVAL A3 (P2,");
      expect(report.text).toContain("A2 (P1,");
      expect(report.text).toContain("open: unlinted-push");
    }).pipe(Effect.provide(sb.layer), Effect.ensuring(Effect.sync(() => sb[Symbol.dispose]())));
  });
});
