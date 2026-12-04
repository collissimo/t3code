// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import {
  classifyHarnessPath,
  harnessTargetCovers,
  ownReport,
  resolveSimPaths,
  SIM_FORMAT,
  SIM_GENESIS,
  SimServiceError,
  type SimApplyHarnessChangeRequest,
  type SimCallerContext,
  type SimJournalEvent,
  type SimResolvedPaths,
  type SimWriteRequest,
} from "./SimContracts.ts";
import * as SimStore from "./SimStore.ts";

vi.mock("node:fs", { spy: true });

function sandbox() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sim-test-"));
  const harnessDir = NodePath.join(root, "claude");
  NodeFS.mkdirSync(NodePath.join(harnessDir, "notes"), { recursive: true });
  const paths = resolveSimPaths({ harnessDir }, root);
  return {
    paths,
    harness: (rel: string, text: string) => {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(harnessDir, rel)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(harnessDir, rel), text);
    },
    [Symbol.dispose]: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
}

const caller = (name: string, extra: Partial<SimCallerContext> = {}): SimCallerContext => ({
  sessionId: `t3:${name}`,
  threadId: ThreadId.make(name),
  model: "gpt-5",
  driver: "codex",
  ...extra,
});
const author = caller("author", { alsoSessionId: "cc:author-native" });
const reviewer = caller("reviewer", { model: "claude-opus-5-5", driver: "claudeAgent" });

const write = (paths: SimResolvedPaths, who: SimCallerContext, request: SimWriteRequest) =>
  SimStore.runWrite(paths, who, request);

const journal = (paths: SimResolvedPaths): Array<SimJournalEvent> =>
  NodeFS.readFileSync(paths.journalPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SimJournalEvent);

const isSimServiceError = Schema.is(SimServiceError);

const failure = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (isSimServiceError(error)) return error;
    throw error;
  }
  throw new Error("expected a SimServiceError");
};

const RULE = "Always run the build before you claim done.";

function readIndex(paths: SimResolvedPaths, who = author) {
  return SimStore.runRead(
    {
      paths,
      loaded: SimStore.loadReadOnly(paths),
      caller: who,
      settings: { advisorModelSelection: null },
      telemetry: [],
    },
    { action: "index" },
  );
}

function recordRule(paths: SimResolvedPaths, who = author) {
  readIndex(paths, who);
  return write(paths, who, {
    action: "attempt",
    input: {
      new: "Agents claim done without running the build",
      action: "add",
      what: "Rule to run the build first",
      why: "Two threads claimed done on a red build",
      files: ["~/.claude/AGENTS.md"],
      anchor: "run the build before you claim done",
      depends_on: ["model"],
      predicted: ["unverified-done"],
      expect: "No done claim without build output",
    },
  });
}

const observe = (
  paths: SimResolvedPaths,
  who: SimCallerContext,
  extra: Record<string, unknown> = {},
) =>
  write(paths, who, {
    action: "observe",
    input: {
      attempt: "A1",
      target: "unverified-done",
      result: "fixed",
      evidence: "the next thread ran the build before claiming done",
      source: "log",
      ...extra,
    },
  });

describe("SimStore journal", () => {
  it("keeps harness on the event envelope and replays it onto attempts and outcomes", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `# Rules\n- ${RULE}\n`);
    recordRule(sb.paths);
    observe(sb.paths, reviewer);

    const [attemptEvent, observeEvent] = journal(sb.paths);
    expect(attemptEvent?.harness).toBe("codex");
    expect(attemptEvent?.also).toBe("cc:author-native");
    expect(attemptEvent?.data).not.toHaveProperty("harness");
    expect(observeEvent?.harness).toBe("claudeAgent");
    expect(observeEvent?.data.observation).not.toHaveProperty("harness");

    const { state } = SimStore.load(sb.paths);
    const attempt = state.problems[0]!.attempts[0]!;
    expect(attempt.harness).toBe("codex");
    expect(attempt.observations[0]?.harness).toBe("claudeAgent");
    expect(attempt.fixed).toEqual(["unverified-done"]);
  });

  it("writes schema-3 sim.json without harness fields, never rewrites on read-only load, and notes hand edits on locked load", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n`);
    recordRule(sb.paths);
    observe(sb.paths, reviewer);
    const written = NodeFS.readFileSync(sb.paths.recordPath, "utf8");
    const parsed = JSON.parse(written) as {
      schema: number;
      problems: Array<{ attempts: Array<Record<string, unknown>> }>;
    };
    expect(parsed.schema).toBe(3);
    expect(parsed.problems[0]!.attempts[0]).not.toHaveProperty("harness");
    expect(
      (parsed.problems[0]!.attempts[0]!.observations as Array<Record<string, unknown>>)[0],
    ).not.toHaveProperty("harness");

    // Read-only load replays harness in memory from sim.jsonl without rewriting sim.json on disk.
    const edited = JSON.stringify({ ...parsed, problems: [] });
    NodeFS.writeFileSync(sb.paths.recordPath, edited);
    const ro = SimStore.loadReadOnly(sb.paths);
    expect(ro.healed).toBe(false);
    expect(ro.state.problems[0]!.attempts[0]!.harness).toBe("codex");
    expect(NodeFS.readFileSync(sb.paths.recordPath, "utf8")).toBe(edited);

    // Locked load rebuilds a hand-edited schema-3 sim.json and notes it, while an older schema rebuilds silently.
    expect(SimStore.load(sb.paths).healed).toBe(true);
    expect(NodeFS.readFileSync(sb.paths.recordPath, "utf8")).toBe(written);

    NodeFS.writeFileSync(
      sb.paths.recordPath,
      JSON.stringify({ ...parsed, schema: 2, problems: [] }),
    );
    expect(SimStore.load(sb.paths).healed).toBe(false);
    expect(NodeFS.readFileSync(sb.paths.recordPath, "utf8")).toBe(written);
  });

  it("refuses writes after a past line was edited, and restore puts back the last written journal", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n`);
    recordRule(sb.paths);
    observe(sb.paths, reviewer);
    const lines = NodeFS.readFileSync(sb.paths.journalPath, "utf8").split("\n");
    NodeFS.writeFileSync(
      sb.paths.journalPath,
      [lines[0]!.replace("Two threads", "Ten threads"), ...lines.slice(1)].join("\n"),
    );

    expect(SimStore.load(sb.paths).journal.broken).toMatch(/does not continue the line before it/);
    expect(failure(() => observe(sb.paths, reviewer)).code).toBe("journal_broken");

    const restored = SimStore.restore(sb.paths);
    expect(restored.events).toBe(2);
    expect(restored.kept && NodeFS.existsSync(restored.kept)).toBe(true);
    expect(SimStore.load(sb.paths).journal.broken).toBeNull();
  });

  it("flags a journal that was cut below what sim.json and the backup hold", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n`);
    recordRule(sb.paths);
    observe(sb.paths, reviewer);
    const first = NodeFS.readFileSync(sb.paths.journalPath, "utf8").split("\n")[0];
    NodeFS.writeFileSync(sb.paths.journalPath, `${first}\n`);
    expect(SimStore.load(sb.paths).journal.broken).toMatch(/sim\.json holds 2 events/);
    NodeFS.rmSync(sb.paths.recordPath);
    expect(SimStore.load(sb.paths).journal.broken).toMatch(/backup sim-.*holds 2 events/);
  });

  it("refuses the same change twice and a backfill of today's own change", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n`);
    recordRule(sb.paths);
    expect(failure(() => recordRule(sb.paths)).problems.join()).toMatch(
      /already in the record as A1/,
    );
    const backfill = failure(() =>
      write(sb.paths, author, {
        action: "attempt",
        input: {
          problem: "P1",
          action: "add",
          what: "Another rule",
          why: "Backfilling my own change",
          files: ["~/.claude/AGENTS.md"],
          anchor: "run the build before you claim done",
          depends_on: ["model"],
          predicted: ["unverified-done"],
          backfilled: true,
          round: SimStore.today(),
        },
      }),
    );
    expect(backfill.problems.join()).toMatch(/a change made today is recorded as it is/);
  });

  it("fills in what a write leaves unambiguous instead of refusing it", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n`);
    recordRule(sb.paths);
    observe(sb.paths, reviewer, { target: undefined });
    expect(journal(sb.paths).at(-1)?.data.observation).toMatchObject({ target: "unverified-done" });
    SimStore.runRead(
      {
        paths: sb.paths,
        loaded: SimStore.loadReadOnly(sb.paths),
        caller: author,
        settings: { advisorModelSelection: null },
        telemetry: [],
      },
      { action: "show", ids: ["P1"] },
    );

    // Two paths of one file, as with symlinked GEMINI.md copies, hold the anchor once.
    sb.harness("notes/shared.md", "- Name the files you changed.\n");
    const linked = NodePath.join(sb.paths.homeDir, ".gemini", "GEMINI.md");
    NodeFS.mkdirSync(NodePath.dirname(linked), { recursive: true });
    NodeFS.symlinkSync(NodePath.join(sb.paths.harnessDir, "notes", "shared.md"), linked);
    write(sb.paths, author, {
      action: "attempt",
      input: {
        policy: "P1",
        action: "add",
        what: "Rule to name changed files",
        why: "A report left out a changed file",
        files: ["~/.claude/notes/shared.md", "~/.gemini/GEMINI.md"],
        anchor: "Name the files you changed",
        depends_on: ["model"],
        predicted: ["changed-file-missing"],
        expect: "Reports list every changed file",
      },
    });
    const attempt = SimStore.load(sb.paths).state.problems[0]!.attempts.at(-1)!;
    expect(attempt).toMatchObject({
      policy: "gpt-5",
      files: ["~/.claude/notes/shared.md", "~/.gemini/GEMINI.md"],
    });
  });
});

describe("SimStore self-grading", () => {
  const cases: Array<[string, SimCallerContext, Record<string, unknown>, string | null]> = [
    ["the same session", author, {}, "same session as the change"],
    [
      "a session sharing the native cc: id",
      caller("other", { alsoSessionId: "cc:author-native" }),
      {},
      "same session as the change",
    ],
    [
      "the same id under the other kind",
      { ...caller("x"), sessionId: "cc:author" },
      {},
      "same session as the change",
    ],
    ["a self-reported source", reviewer, { source: "self" }, "self-reported"],
    [
      "an unknown session",
      { sessionId: "unknown", model: "gpt-5" },
      {},
      "the reporting session is unknown",
    ],
    [
      "a fork of the author",
      caller("fork", { forkFamilySessionIds: ["t3:author"] }),
      {},
      "reported from the fork or side-chat family of the session that made the change",
    ],
    [
      "a server-detected self grade",
      reviewer,
      { selfGradeReason: "side chat of the author" },
      "side chat of the author",
    ],
    ["an unrelated session", reviewer, {}, null],
  ];

  it.each(cases)("a fix reported by %s", (_label, who, extra, reason) => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n`);
    recordRule(sb.paths);
    const result = observe(sb.paths, who, extra);
    expect(result.unconfirmedReason ?? null).toBe(reason);
    expect(result.settled).toBe(reason === null);
    const recorded = journal(sb.paths)[1]!.data.observation as Record<string, unknown>;
    if (
      reason !== null &&
      reason !== "same session as the change" &&
      reason !== "the reporting session is unknown"
    ) {
      // Coerced to "self" on disk, so sim.mjs refuses to settle it as well.
      expect(recorded.source).toBe("self");
    }
    expect(SimStore.load(sb.paths).state.problems[0]!.attempts[0]!.fixed).toEqual(
      reason === null ? ["unverified-done"] : [],
    );
  });

  it("compares by/also exactly and only sample by bare id, as sim.mjs does", () => {
    const backfilled = { by: "t3:s", sample: "unknown", backfilled: true };
    const report = { by: "cc:s", source: "log" } as const;
    expect(ownReport(backfilled, report)).toBeNull();
    expect(ownReport({ ...backfilled, sample: "t3:s" }, report)).toBe("same session as the change");
  });

  it("preserves the original source when a fork records a non-fixed observation", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n`);
    recordRule(sb.paths);
    observe(sb.paths, caller("fork", { forkFamilySessionIds: ["t3:author"] }), {
      result: "missed",
      source: "user",
      evidence: "user caught another unverified done claim in a fork",
    });
    const recorded = journal(sb.paths)[1]!.data.observation as Record<string, unknown>;
    expect(recorded.result).toBe("missed");
    expect(recorded.source).toBe("user");
  });
});

describe("classifyHarnessPath", () => {
  it("matches sim-gate.mjs for harness directories, project .claude directories, and /var/tmp", () => {
    using sb = sandbox();
    const project = NodePath.join(sb.paths.homeDir, "repo");
    const opts = { allowTmp: false };
    expect(
      classifyHarnessPath(
        NodePath.join(sb.paths.harnessDir, "skills/review/SKILL.md"),
        sb.paths,
        undefined,
        opts,
      ),
    ).toBe("harness");
    expect(
      classifyHarnessPath(
        NodePath.join(sb.paths.harnessDir, "agents/critic.md"),
        sb.paths,
        undefined,
        opts,
      ),
    ).toBe("harness");
    expect(
      classifyHarnessPath(
        NodePath.join(sb.paths.harnessDir, "commands/check.md"),
        sb.paths,
        undefined,
        opts,
      ),
    ).toBe("harness");
    expect(
      classifyHarnessPath(
        NodePath.join(sb.paths.harnessDir, "output-styles/concise.md"),
        sb.paths,
        undefined,
        opts,
      ),
    ).toBe("harness");
    expect(
      classifyHarnessPath(
        NodePath.join(sb.paths.harnessDir, "settings.local.json"),
        sb.paths,
        undefined,
        opts,
      ),
    ).toBe("harness");
    expect(
      classifyHarnessPath(NodePath.join(project, ".claude/hooks/check.mjs"), sb.paths, undefined, {
        allowTmp: true,
      }),
    ).toBe("harness");
    expect(
      classifyHarnessPath(
        NodePath.join(project, ".claude/skills/foo/SKILL.md"),
        sb.paths,
        undefined,
        { allowTmp: true },
      ),
    ).toBe("harness");
    expect(classifyHarnessPath("/var/tmp/AGENTS.md", sb.paths, undefined, opts)).toBeNull();
  });

  it("counts whole harness directories and bulk-copy globs by the entries they can name", () => {
    using sb = sandbox();
    const project = NodePath.join(sb.paths.homeDir, "repo");
    const kind = (path: string) =>
      classifyHarnessPath(path, sb.paths, undefined, { allowTmp: true });
    expect(kind(NodePath.join(sb.paths.harnessDir, "skills"))).toBe("harness");
    expect(kind(NodePath.join(project, ".claude/hooks"))).toBe("harness");
    expect(kind(NodePath.join(sb.paths.harnessDir, "*"))).toBe("harness");
    expect(kind(NodePath.join(sb.paths.harnessDir, "*.md"))).toBe("harness");
    expect(kind(NodePath.join(sb.paths.harnessDir, "*.txt"))).toBeNull();
    expect(kind(NodePath.join(sb.paths.simDir, "*"))).toBe("record");
    expect(kind(NodePath.join(project, ".claude/*"))).toBe("harness");
    expect(kind(NodePath.join(project, "*"))).toBeNull();
    expect(kind(sb.paths.harnessDir)).toBeNull();
  });
});

describe("harnessTargetCovers", () => {
  it("settles a write by the same file, a file under a written directory, or a glob match", () => {
    expect(harnessTargetCovers("~/.claude/AGENTS.md", "~/.claude/AGENTS.md")).toBe(true);
    expect(harnessTargetCovers("~/.claude/skills/x", "~/.claude/skills/x/SKILL.md")).toBe(true);
    expect(harnessTargetCovers("~/.claude/hooks/*.mjs", "~/.claude/hooks/gate.mjs")).toBe(true);
    expect(harnessTargetCovers("~/.claude/*", "~/.claude/skills/x/SKILL.md")).toBe(true);
    expect(harnessTargetCovers("~/.claude/hooks/*.mjs", "~/.claude/hooks/sub/a.mjs")).toBe(false);
    expect(harnessTargetCovers("~/.claude/skills/x", "~/.claude/skills/xy/SKILL.md")).toBe(false);
    expect(harnessTargetCovers("~/.claude/skills/x/SKILL.md", "~/.claude/skills/x")).toBe(false);
  });
});

describe("SimStore harness inspection", () => {
  it("reports Scars and hooks without a record, and drift once a recorded anchor vanishes", () => {
    using sb = sandbox();
    sb.harness(
      "AGENTS.md",
      `# Rules\n\n## Scars\n- Scar: ${RULE}\n- Scar: never push to main without asking.\n`,
    );
    sb.harness("hooks/gate.mjs", "export {};\n");
    recordRule(sb.paths);

    const before = SimStore.inspectHarness(SimStore.load(sb.paths).state, sb.paths);
    expect(before.drift).toEqual([]);
    expect(before.uncovered.map((unit) => unit.text ?? unit.file)).toEqual([
      "- Scar: never push to main without asking.",
      "~/.claude/hooks/gate.mjs",
    ]);

    sb.harness("AGENTS.md", "# Rules\n\n## Scars\n- Scar: build first.\n");
    const after = SimStore.inspectHarness(SimStore.load(sb.paths).state, sb.paths);
    expect(after.drift.map((item) => item.attempt.id)).toEqual(["A1"]);
  });

  it("counts every recipes.md section as a rule that needs a record, as sim.mjs does", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n`);
    sb.harness("notes/recipes.md", "# Recipes\n\n## Flaky test\nFind the cause.\n");
    recordRule(sb.paths);
    const { uncovered } = SimStore.inspectHarness(SimStore.load(sb.paths).state, sb.paths);
    expect(uncovered.map((unit) => unit.file)).toEqual(["~/.claude/notes/recipes.md"]);
  });

  it("find flags partial matches on the first page only and lists the valid status filters", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n`);
    recordRule(sb.paths);
    const find = (query: string) =>
      SimStore.runRead(
        {
          paths: sb.paths,
          loaded: SimStore.loadReadOnly(sb.paths),
          caller: author,
          settings: { advisorModelSelection: null },
          telemetry: [],
        },
        { action: "find", query },
      ).text;
    expect(find("build zebra")).toMatch(/^No entry contains every word/);
    expect(find("build")).not.toMatch(/No entry contains every word/);
    expect(failure(() => find("status:opne")).problems.join(" ")).toContain(
      "use one of: open, live, nolive",
    );
  });
});

describe("SimStore seen tracking", () => {
  const read = (paths: SimResolvedPaths, who: SimCallerContext, ids?: Array<string>) =>
    SimStore.runRead(
      {
        paths,
        loaded: SimStore.load(paths),
        caller: who,
        settings: { advisorModelSelection: null },
        telemetry: [],
      },
      ids ? { action: "show", ids } : { action: "brief_all" },
    );

  it("counts an entry shown in parts only once every part was shown", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n`);
    recordRule(sb.paths);
    const { state } = SimStore.load(sb.paths);
    const problem = state.problems[0]!;
    const scope = SimStore.seenScope(sb.paths, reviewer);
    SimStore.markShown(sb.paths, state, [{ problem, from: 0, to: 40, of: 100 }], "full", scope);
    SimStore.markShown(sb.paths, state, [{ problem, from: 60, to: 100, of: 100 }], "full", scope);
    expect(SimStore.shownTo(sb.paths, state, scope).has("P1")).toBe(false);
    SimStore.markShown(sb.paths, state, [{ problem, from: 35, to: 65, of: 100 }], "full", scope);
    expect(SimStore.shownTo(sb.paths, state, scope).get("P1")).toBe("full");
  });

  it("asks a new root cause for every name in the index and its closest entries in brief", () => {
    using sb = sandbox();
    sb.harness(
      "AGENTS.md",
      `- ${RULE}\n- Always quote the failing build output.\n- Never force push.\n`,
    );
    recordRule(sb.paths);
    read(sb.paths, author);
    write(sb.paths, author, {
      action: "attempt",
      input: {
        new: "Agents force push shared feature branches without consent",
        action: "add",
        what: "Forbid force push",
        why: "Lost reviewer commits",
        files: ["~/.claude/AGENTS.md"],
        anchor: "Never force push.",
        depends_on: ["user"],
        predicted: ["force-push-loss"],
        expect: "No force pushes",
      },
    });
    const newCause = () =>
      write(sb.paths, reviewer, {
        action: "attempt",
        input: {
          new: "Agents paraphrase the failing build output instead of quoting it",
          action: "add",
          what: "Rule to quote the failing build output",
          why: "Paraphrased errors hid the real cause",
          files: ["~/.claude/AGENTS.md"],
          anchor: "quote the failing build output",
          depends_on: ["model"],
          predicted: ["paraphrased-build-errors"],
          expect: "Build errors appear verbatim",
        },
      });
    const unseen = failure(newCause);
    expect(unseen.code).toBe("seen_required");
    expect(unseen.problems.join("\n")).toMatch(/at least in brief first: .*ids P1 and brief/);
    expect(unseen.problems.join("\n")).toMatch(/every root cause in view first: .*"index"/);
    read(sb.paths, reviewer, ["P1"]);
    expect(failure(newCause).problems.join("\n")).not.toMatch(/P1/);
    readIndex(sb.paths, reviewer);
    write(sb.paths, author, {
      action: "amend",
      target: "P2",
      field: "name",
      value: "Agents rewrite shared branch history without asking anyone first",
      reason: "clearer",
    });
    // A renamed entry is a different candidate home: its new name must be seen again.
    expect(failure(newCause).problems.join("\n")).toMatch(/1 of 2 entries not shown/);
    readIndex(sb.paths, reviewer);
    expect(newCause().problemId).toBe("P3");
  });

  it("voids readings from before a compaction, across reloads and for the native session too", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n`);
    recordRule(sb.paths);
    const reader = caller("reader", { alsoSessionId: "cc:reader-native" });
    const continueP1 = () =>
      write(sb.paths, reader, {
        action: "amend",
        target: "A1",
        field: "why",
        value: "Two threads claimed done on a red build, seen twice",
        reason: "more evidence",
      });
    read(sb.paths, reader, ["P1"]);
    const nativeLog = NodePath.join(
      sb.paths.seenDir,
      `${SimStore.sha("cc:reader-native").slice(0, 16)}.json`,
    );
    const preCompaction = NodeFS.readFileSync(nativeLog, "utf8");
    expect(JSON.parse(preCompaction).full.P1).toBeTypeOf("string");

    expect(SimStore.resetThreadSeenEpoch(sb.paths, "reader", ["cc:reader-native"])).toBe(1);
    expect(SimStore.getThreadSeenEpoch(sb.paths, "reader")).toBe(1);
    // A log from the old context put back (or written late) must not count either.
    NodeFS.writeFileSync(nativeLog, preCompaction);
    const scope = SimStore.seenScope(sb.paths, reader);
    expect(SimStore.shownTo(sb.paths, SimStore.load(sb.paths).state, scope).size).toBe(0);
    expect(failure(continueP1).code).toBe("seen_required");

    read(sb.paths, reader, ["P1"]);
    expect(JSON.parse(NodeFS.readFileSync(nativeLog, "utf8")).t3_epoch).toBe(1);
    expect(continueP1().text).toBe("amended A1.");
  });

  it("requires index or by_file in the current epoch before recording an attempt, even after show P1", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n- Always quote build errors.\n- Never force push.\n`);
    recordRule(sb.paths);
    // Add a second problem so show P1 alone does not cover the entire record.
    read(sb.paths, author);
    read(sb.paths, author, ["P1"]);
    write(sb.paths, author, {
      action: "attempt",
      input: {
        new: "Agents force push shared feature branches without consent",
        action: "add",
        what: "Forbid force push",
        why: "Lost reviewer commits",
        files: ["~/.claude/AGENTS.md"],
        anchor: "Never force push.",
        depends_on: ["user"],
        predicted: ["force-push-loss"],
        expect: "No force pushes",
      },
    });
    const other = caller("other-reader");
    read(sb.paths, other, ["P1"]);
    const revise = () =>
      write(sb.paths, other, {
        action: "attempt",
        input: {
          problem: "P1",
          action: "revise",
          supersedes: ["A1"],
          what: "Tighten build rule",
          why: "Still missed once",
          files: ["~/.claude/AGENTS.md"],
          anchor: "Always quote build errors.",
          depends_on: ["model"],
          predicted: ["unverified-done"],
          expect: "Build output quoted",
        },
      });
    const missingIndex = failure(revise);
    expect(missingIndex.code).toBe("seen_required");
    expect(missingIndex.problems.join("\n")).toMatch(/index.*by_file/);

    SimStore.runRead(
      {
        paths: sb.paths,
        loaded: SimStore.loadReadOnly(sb.paths),
        caller: other,
        settings: { advisorModelSelection: null },
        telemetry: [],
      },
      { action: "by_file", file: "~/.claude/AGENTS.md" },
    );
    expect(revise().attemptId).toBe("A3");
  });

  it("persists active providerThreadId across reloads and bumps the epoch when it switches", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n`);
    recordRule(sb.paths);
    const reader = caller("restart-reader", { alsoSessionId: "cc:old-native" });
    readIndex(sb.paths, reader);
    read(sb.paths, reader, ["P1"]);

    expect(
      SimStore.trackProviderThread(sb.paths, "restart-reader", "pt-1", ["cc:old-native"]),
    ).toBe(false);
    expect(SimStore.getThreadSeenEpoch(sb.paths, "restart-reader")).toBe(0);
    // Same provider thread after a simulated restart does not reset.
    expect(
      SimStore.trackProviderThread(sb.paths, "restart-reader", "pt-1", ["cc:old-native"]),
    ).toBe(false);
    expect(SimStore.getThreadSeenEpoch(sb.paths, "restart-reader")).toBe(0);

    // Switching provider thread after a restart resets the epoch and clears prior readings.
    expect(SimStore.trackProviderThread(sb.paths, "restart-reader", "pt-2", [])).toBe(true);
    expect(SimStore.getThreadSeenEpoch(sb.paths, "restart-reader")).toBe(1);
    const scope = SimStore.seenScope(sb.paths, reader);
    expect(SimStore.shownTo(sb.paths, SimStore.loadReadOnly(sb.paths).state, scope).size).toBe(0);
  });
});

describe("SimStore review and escalation", () => {
  const advisor = {
    advisorModelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-fable-5-2",
    },
  };

  it("reviews live rules under the newest carried model and harness, failures first", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n- Always quote the failing build output.\n`);
    recordRule(sb.paths);
    SimStore.runRead(
      {
        paths: sb.paths,
        loaded: SimStore.load(sb.paths),
        caller: author,
        settings: advisor,
        telemetry: [],
      },
      { action: "show", ids: ["P1"] },
    );
    write(sb.paths, author, {
      action: "attempt",
      input: {
        problem: "P1",
        action: "add",
        what: "Rule to quote the failing build output",
        why: "Paraphrased errors hid the real cause",
        files: ["~/.claude/AGENTS.md"],
        anchor: "quote the failing build output",
        depends_on: ["user"],
        predicted: ["paraphrased-build-errors"],
        expect: "Build errors appear verbatim",
      },
    });
    write(sb.paths, author, {
      action: "carry",
      fromPolicy: "gpt-5",
      toPolicy: "gpt-6",
      fromHarness: "codex",
      toHarness: "codex",
    });
    write(sb.paths, caller("tester", { model: "gpt-6" }), {
      action: "observe",
      input: {
        attempt: "A2",
        target: "paraphrased-build-errors",
        result: "missed",
        evidence: "gpt-6 paraphrased the error again",
        source: "user",
      },
    });
    const review = SimStore.renderReview(SimStore.load(sb.paths).state, {});
    const rows = review.split("\n").filter((line) => /^A\d/.test(line));
    expect(review).toMatch(/under gpt-6 on codex: 2 \(1 with a failure/);
    expect(rows.map((row) => row.split(" ")[0])).toEqual(["A2", "A1"]);
  });

  it("escalates recurring failures, cross-harness conflicts, unseen models and repeated drift only when an advisor is set", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n- Always quote the failing build output.\n`);
    recordRule(sb.paths);
    observe(sb.paths, reviewer);
    observe(sb.paths, caller("codex-user"), {
      result: "missed",
      evidence: "codex claimed done on a red build again",
    });
    const { state } = SimStore.load(sb.paths);
    const telemetry = [
      {
        ts: "2026-11-10T00:00:00Z",
        kind: "new_model_observed" as const,
        providerInstanceId: "antigravity",
        model: "gemini-4",
      },
      {
        ts: "2026-11-10T00:00:00Z",
        kind: "new_model_observed" as const,
        providerInstanceId: "codex",
        model: "gpt-5",
      },
      {
        ts: "2026-11-10T00:00:00Z",
        kind: "unrecorded_harness_edit" as const,
        threadId: "t",
        files: ["~/.claude/AGENTS.md"],
      },
    ];
    const health = { drift: [{ attempt: state.problems[0]!.attempts[0]!, reason: "gone" }] };
    const escalation = SimStore.buildAdvisorEscalation(state, advisor, health, telemetry);
    expect(escalation?.candidates.map((candidate) => candidate.kind)).toEqual([
      "cross_harness_conflict",
      "new_model_generation",
      "repeated_drift",
    ]);
    expect(escalation?.guidance).toMatch(
      /delegate_task with role "design" and target \{"providerInstanceId":"claudeAgent","model":"claude-fable-5-2"\}/,
    );
    expect(escalation?.guidance).not.toContain("modelSelection");
    expect(
      SimStore.buildAdvisorEscalation(state, { advisorModelSelection: null }, health, telemetry),
    ).toBeUndefined();
    expect(
      SimStore.buildAdvisorEscalation(state, advisor, { drift: [] }, [])?.candidates.map(
        (c) => c.kind,
      ),
    ).toEqual(["cross_harness_conflict"]);

    // index and check never attach advisorEscalation; review does.
    const readCtx = {
      paths: sb.paths,
      loaded: SimStore.loadReadOnly(sb.paths),
      caller: reviewer,
      settings: advisor,
      telemetry,
    };
    expect(SimStore.runRead(readCtx, { action: "index" }).advisorEscalation).toBeUndefined();
    expect(SimStore.runRead(readCtx, { action: "check" }).advisorEscalation).toBeUndefined();
    expect(
      SimStore.runRead(readCtx, { action: "review", policy: "gpt-5" }).advisorEscalation?.candidates
        .length,
    ).toBeGreaterThan(0);

    // Once a superseding live attempt fixes the problem with no failures, recurring_failures stays quiet.
    readIndex(sb.paths, author);
    SimStore.runRead({ ...readCtx, caller: author }, { action: "show", ids: ["P1"] });
    write(sb.paths, author, {
      action: "attempt",
      input: {
        problem: "P1",
        action: "revise",
        supersedes: ["A1"],
        what: "Tighten build verification rule",
        why: "A1 missed under codex",
        files: ["~/.claude/AGENTS.md"],
        anchor: "Always quote the failing build output.",
        depends_on: ["user"],
        predicted: ["unverified-done"],
        expect: "Verified every run",
      },
    });
    observe(sb.paths, caller("codex-user"), {
      attempt: "A2",
      result: "missed",
      evidence: "A2 missed once too before A3",
    });
    expect(
      SimStore.buildAdvisorEscalation(
        SimStore.loadReadOnly(sb.paths).state,
        advisor,
        { drift: [] },
        [],
      )?.candidates.map((c) => c.kind),
    ).toContain("recurring_failures");
    sb.harness(
      "AGENTS.md",
      `- ${RULE}\n- Always quote the failing build output.\n- Paste build exit code.\n`,
    );
    readIndex(sb.paths, author);
    SimStore.runRead(
      { ...readCtx, loaded: SimStore.loadReadOnly(sb.paths), caller: author },
      { action: "show", ids: ["P1"] },
    );
    write(sb.paths, author, {
      action: "attempt",
      input: {
        problem: "P1",
        action: "revise",
        supersedes: ["A2"],
        what: "Require exit code",
        why: "A2 still missed",
        files: ["~/.claude/AGENTS.md"],
        anchor: "Paste build exit code.",
        depends_on: ["user"],
        predicted: ["unverified-done"],
        expect: "Exit code pasted",
      },
    });
    observe(sb.paths, reviewer, {
      attempt: "A3",
      result: "fixed",
      evidence: "A3 fixed the issue cleanly",
    });
    expect(
      SimStore.buildAdvisorEscalation(
        SimStore.loadReadOnly(sb.paths).state,
        advisor,
        { drift: [] },
        [],
      ),
    ).toBeUndefined();
  });
});

describe("SimStore telemetry", () => {
  it("trims the telemetry file to its newest lines once it grows past its cap", () => {
    using sb = sandbox();
    const event = (index: number) => ({
      ts: "2026-11-10T00:00:00Z",
      kind: "checkpoint_rollback" as const,
      threadId: `thread-${index}`,
      checkpointId: `checkpoint-${"x".repeat(200)}-${index}`,
    });
    for (let index = 0; index < 2_100; index += 1) SimStore.appendTelemetry(sb.paths, event(index));
    const kept = SimStore.readTelemetry(sb.paths);
    expect(kept.length).toBeLessThanOrEqual(2_000);
    expect(kept[kept.length - 1]).toEqual(event(2_099));
    expect(SimStore.readTelemetry(sb.paths, Date.parse("2026-11-11T00:00:00Z"))).toEqual([]);
  });
});

/** Write a hash-chained journal directly, as another tool would have left it. */
function writeJournal(
  paths: SimResolvedPaths,
  events: ReadonlyArray<{ by: string; op: SimJournalEvent["op"]; data: Record<string, unknown> }>,
) {
  NodeFS.mkdirSync(paths.simDir, { recursive: true });
  let prev = SIM_GENESIS;
  const lines = events.map((event, index) => {
    const line = JSON.stringify({
      seq: index + 1,
      ts: "2026-02-01T10:00:00.000Z",
      day: "2026-02-01",
      by: event.by,
      v: SIM_FORMAT,
      op: event.op,
      data: event.data,
      prev,
    });
    prev = SimStore.sha(line);
    return line;
  });
  NodeFS.writeFileSync(paths.journalPath, `${lines.join("\n")}\n`);
}

const oldChange = (extra: Record<string, unknown>) => ({
  backfilled: true,
  round: "2026-01-10",
  what: "Rule to run the build first",
  files: ["~/.claude/AGENTS.md"],
  anchor: "run the build before you claim done",
  depends_on: ["model"],
  predicted: ["unverified-done", "red-build-merge"],
  policy: "gpt-5",
  domain: "global",
  ...extra,
});

describe("SimStore derive", () => {
  it("links each attempt to the first standing attempt that changes it, and keeps sim.json key order", () => {
    using sb = sandbox();
    const by = "t3:author";
    writeJournal(sb.paths, [
      {
        by,
        op: "attempt",
        data: oldChange({
          new: "Agents claim done without running the build",
          action: "add",
          why: "first try",
        }),
      },
      {
        by,
        op: "attempt",
        data: oldChange({ problem: "P1", action: "revise", supersedes: ["A1"], why: "second" }),
      },
      { by, op: "retract", data: { attempt: "A2", reason: "recorded by mistake" } },
      {
        by,
        op: "attempt",
        data: oldChange({ problem: "P1", action: "replace", supersedes: ["A1"], why: "third" }),
      },
      {
        by,
        op: "attempt",
        data: {
          problem: "P1",
          action: "revise",
          backfilled: true,
          round: "2026-01-10",
          what: "Drop the build rule again",
          why: "a proposal nobody carried out",
          supersedes: ["A3"],
          accepted: false,
          rejected_because: "the rule still helps",
          policy: "gpt-5",
          domain: "global",
        },
      },
      {
        by,
        op: "amend",
        data: { target: "A3", field: "why", value: "third, reworded", reason: "clearer reason" },
      },
      ...(["fixed", "missed"] as const).map((result, index) => ({
        by: "t3:reviewer",
        op: "observe" as const,
        data: {
          attempt: "A3",
          observation: {
            target: index === 0 ? "unverified-done" : "red-build-merge",
            result,
            evidence: "the next thread showed it in its build log",
            source: "log",
            policy: "gpt-5",
            domain: "global",
          },
        },
      })),
      {
        by,
        op: "attempt",
        data: oldChange({ problem: "P1", action: "revise", supersedes: ["A3"], why: "fifth" }),
      },
    ]);
    const { state, journal: read } = SimStore.load(sb.paths);
    expect(read.broken).toBeNull();
    const attempts = SimStore.allAttempts(state);
    const quadratic = (id: string) =>
      attempts.find((item) => item.accepted && !item.retracted && item.supersedes.includes(id))
        ?.id ?? null;
    expect(attempts.map(({ id, superseded_by, live }) => ({ id, superseded_by, live }))).toEqual([
      { id: "A1", superseded_by: "A3", live: false },
      { id: "A2", superseded_by: null, live: false },
      { id: "A3", superseded_by: "A5", live: false },
      { id: "A4", superseded_by: null, live: false },
      { id: "A5", superseded_by: null, live: true },
    ]);
    for (const item of attempts)
      expect(item.superseded_by).toBe(item.accepted ? quadratic(item.id) : null);
    const a3 = SimStore.findAttempt(state, "A3")!.attempt;
    expect([a3.fixed, a3.missed, a3.pending]).toEqual([
      ["unverified-done"],
      ["red-build-merge"],
      [],
    ]);

    const derived = ["missed", "fixed", "pending", "passed", "total", "superseded_by", "live"];
    const onDisk = JSON.parse(NodeFS.readFileSync(sb.paths.recordPath, "utf8")) as {
      problems: Array<{ attempts: Array<Record<string, unknown>> }>;
    };
    const diskA3 = Object.keys(onDisk.problems[0]!.attempts.find((item) => item.id === "A3")!);
    expect(diskA3.slice(-derived.length)).toEqual(derived);
    expect(diskA3.indexOf("amended")).toBeLessThan(diskA3.indexOf("missed"));
    expect(Object.keys(a3).filter((key) => key !== "harness")).toEqual(diskA3);
  });
});

describe("SimStore lock and file writes", () => {
  it("releases sim.lock only while this process still holds it", () => {
    using sb = sandbox();
    expect(SimStore.tryLock(sb.paths)).toBe(true);
    // Another process took the lock over after ours went stale.
    NodeFS.writeFileSync(sb.paths.lockPath, `${process.pid + 1}`);
    SimStore.unlock(sb.paths);
    expect(NodeFS.readFileSync(sb.paths.lockPath, "utf8")).toBe(`${process.pid + 1}`);

    NodeFS.writeFileSync(sb.paths.lockPath, `${process.pid}`);
    SimStore.unlock(sb.paths);
    expect(NodeFS.existsSync(sb.paths.lockPath)).toBe(false);
    expect(() => SimStore.unlock(sb.paths)).not.toThrow();
  });

  it("leaves no temp file behind when the final rename fails", () => {
    using sb = sandbox();
    const target = NodePath.join(sb.paths.simDir, "occupied");
    NodeFS.mkdirSync(NodePath.join(target, "child"), { recursive: true });
    expect(() => SimStore.writeWhole(target, "content")).toThrow();
    expect(NodeFS.readdirSync(sb.paths.simDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("SimStore apply safety", () => {
  const QUOTE = "Always quote build errors.";

  /** A1 anchors RULE and A2 anchors QUOTE in AGENTS.md; the author has read the index and P1. */
  function twoRules() {
    const sb = sandbox();
    sb.harness("AGENTS.md", `# Rules\n- ${RULE}\n- ${QUOTE}\n`);
    recordRule(sb.paths);
    write(sb.paths, author, {
      action: "attempt",
      input: {
        problem: "P1",
        action: "add",
        what: "Quote build errors",
        why: "Paraphrased errors hid the cause",
        files: ["~/.claude/AGENTS.md"],
        anchor: QUOTE,
        depends_on: ["model"],
        predicted: ["unverified-done"],
        expect: "Build errors quoted verbatim",
      },
    });
    SimStore.runRead(
      {
        paths: sb.paths,
        loaded: SimStore.loadReadOnly(sb.paths),
        caller: author,
        settings: { advisorModelSelection: null },
        telemetry: [],
      },
      { action: "show", ids: ["P1"] },
    );
    return sb;
  }

  const apply = (
    sb: ReturnType<typeof sandbox>,
    request: Omit<SimApplyHarnessChangeRequest, "attempt"> & {
      readonly attempt?: Partial<SimApplyHarnessChangeRequest["attempt"]>;
    },
  ) =>
    SimStore.runApplyHarnessChange(
      sb.paths,
      author,
      {
        ...request,
        attempt: {
          problem: "P1",
          action: "add",
          what: "Add a rule",
          why: "A guard test",
          anchor: "Extra rule here.",
          depends_on: ["model"],
          predicted: ["unverified-done"],
          expect: "Holds",
          ...request.attempt,
        },
      },
      {
        classify: (absolute) =>
          classifyHarnessPath(absolute, sb.paths, undefined, { allowTmp: true }),
      },
    );
  const agents = (sb: ReturnType<typeof sandbox>) =>
    NodeFS.readFileSync(NodePath.join(sb.paths.harnessDir, "AGENTS.md"), "utf8");

  it("refuses a glob instead of creating a file named after the pattern", () => {
    using sb = twoRules();
    const err = failure(() =>
      apply(sb, { file: "~/.claude/*.md", content: "- Extra rule here.\n" }),
    );
    expect(err.code).toBe("forbidden_path");
    expect(NodeFS.existsSync(NodePath.join(sb.paths.harnessDir, "*.md"))).toBe(false);
  });

  it.skipIf(!symlinksSupported)("refuses a directory and a symlink to a directory", () => {
    using sb = twoRules();
    const skills = NodePath.join(sb.paths.harnessDir, "skills");
    NodeFS.mkdirSync(NodePath.join(skills, "tool"), { recursive: true });
    NodeFS.symlinkSync(skills, NodePath.join(sb.paths.harnessDir, "agents"));
    for (const file of ["~/.claude/skills", "~/.claude/agents"]) {
      expect(failure(() => apply(sb, { file, content: "- Extra rule here.\n" })).code).toBe(
        "forbidden_path",
      );
    }
    expect(NodeFS.lstatSync(NodePath.join(sb.paths.harnessDir, "agents")).isSymbolicLink()).toBe(
      true,
    );
  });

  it.skipIf(!symlinksSupported)("fails on a dangling symlink and leaves the link in place", () => {
    using sb = twoRules();
    const link = NodePath.join(sb.paths.harnessDir, "notes", "dangling.md");
    NodeFS.symlinkSync(NodePath.join(sb.paths.harnessDir, "notes", "missing.md"), link);
    const err = failure(() =>
      apply(sb, { file: "~/.claude/notes/dangling.md", content: "- Extra rule here.\n" }),
    );
    expect(err.code).toBe("io");
    expect(NodeFS.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  // chmod cannot make a file unreadable for root or on Windows.
  it.skipIf(process.getuid?.() === 0 || HostProcess.Platform.defaultValue() === "win32")(
    "fails on an unreadable file instead of overwriting it as if it were missing",
    () => {
      using sb = twoRules();
      const locked = NodePath.join(sb.paths.harnessDir, "notes", "locked.md");
      NodeFS.writeFileSync(locked, "original content\n");
      NodeFS.chmodSync(locked, 0o000);
      try {
        const err = failure(() =>
          apply(sb, { file: "~/.claude/notes/locked.md", content: "- Extra rule here.\n" }),
        );
        expect(err.code).toBe("io");
      } finally {
        NodeFS.chmodSync(locked, 0o644);
      }
      expect(NodeFS.readFileSync(locked, "utf8")).toBe("original content\n");
    },
  );

  it("refuses a replacement mixed with content", () => {
    using sb = twoRules();
    const before = agents(sb);
    const err = failure(() =>
      apply(sb, {
        file: "~/.claude/AGENTS.md",
        oldText: QUOTE,
        newText: `${QUOTE}\n- Extra rule here.`,
        content: "- Extra rule here.\n",
      }),
    );
    expect(err.code).toBe("validation");
    expect(agents(sb)).toBe(before);
  });

  it("refuses an edit that removes another live rule's anchor, also in a dry run", () => {
    using sb = twoRules();
    const before = agents(sb);
    const rewrite = { file: "~/.claude/AGENTS.md", oldText: QUOTE, newText: "Extra rule here." };
    for (const dryRun of [true, false]) {
      const err = failure(() => apply(sb, { ...rewrite, dryRun }));
      expect(err.code).toBe("drift");
      expect(err.problems.join("\n")).toContain("DRIFT A2");
    }
    expect(agents(sb)).toBe(before);

    const revised = apply(sb, { ...rewrite, attempt: { action: "revise", supersedes: ["A2"] } });
    expect(revised.result.attemptId).toBe("A3");
    expect(agents(sb)).toContain("Extra rule here.");
  });

  it("does not overwrite an edit another tool made while the change was prepared", async () => {
    const actual = await vi.importActual<typeof NodeFS>("node:fs");
    using sb = twoRules();
    const agentsPath = NodePath.join(sb.paths.harnessDir, "AGENTS.md");
    const concurrent = `${agents(sb)}- Rule another tool added meanwhile.\n`;
    const read = vi.mocked(NodeFS.readFileSync);
    let raced = false;
    // The seen logs are read while the attempt is prepared, after the harness file was read.
    read.mockImplementation(((file: NodeFS.PathOrFileDescriptor, options?: unknown) => {
      if (!raced && String(file).startsWith(sb.paths.seenDir)) {
        raced = true;
        actual.writeFileSync(agentsPath, concurrent);
      }
      return actual.readFileSync(file, options as never);
    }) as typeof NodeFS.readFileSync);
    try {
      const err = failure(() =>
        apply(sb, {
          file: "~/.claude/AGENTS.md",
          oldText: `- ${QUOTE}\n`,
          newText: `- ${QUOTE}\n- Extra rule here.\n`,
        }),
      );
      expect(raced).toBe(true);
      expect(err.code).toBe("drift");
    } finally {
      read.mockRestore();
    }
    expect(NodeFS.readFileSync(agentsPath, "utf8")).toBe(concurrent);
    expect(journal(sb.paths)).toHaveLength(2);
  });

  it("requires predicted and expect for live removals while keeping backfilled removals replayable", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n`);
    recordRule(sb.paths);
    SimStore.runRead(
      {
        paths: sb.paths,
        loaded: SimStore.loadReadOnly(sb.paths),
        caller: author,
        settings: { advisorModelSelection: null },
        telemetry: [],
      },
      { action: "show", ids: ["P1"] },
    );

    const missing = failure(() =>
      write(sb.paths, author, {
        action: "attempt",
        input: {
          problem: "P1",
          action: "remove",
          what: "Drop build rule",
          why: "Model already checks builds",
          files: ["~/.claude/AGENTS.md"],
          supersedes: ["A1"],
        },
      }),
    );
    expect(missing.code).toBe("validation");
    expect(missing.problems.join("\n")).toContain("predicted is required for remove");
    expect(missing.problems.join("\n")).toContain("expect is required for remove");

    // Live accepted removal succeeds with predicted + expect, and regressed surfaces in stats.
    write(sb.paths, author, {
      action: "attempt",
      input: {
        problem: "P1",
        action: "remove",
        what: "Drop build rule",
        why: "Model already checks builds",
        files: ["~/.claude/AGENTS.md"],
        supersedes: ["A1"],
        predicted: ["unverified-done"],
        expect: "No unverified done claims; relapse counts as regressed",
      },
    });
    const openStats = SimStore.runRead(
      {
        paths: sb.paths,
        loaded: SimStore.loadReadOnly(sb.paths),
        caller: reviewer,
        settings: { advisorModelSelection: null },
        telemetry: [],
      },
      { action: "stats" },
    );
    expect(openStats.text).toContain("- P1 A2");
    expect(openStats.text).toContain("open (unverified-done)");

    write(sb.paths, reviewer, {
      action: "observe",
      input: {
        attempt: "A2",
        target: "done-without-build",
        result: "regressed",
        evidence: "the next session claimed done on a broken build after removal",
        source: "log",
      },
    });
    const regressedStats = SimStore.runRead(
      {
        paths: sb.paths,
        loaded: SimStore.loadReadOnly(sb.paths),
        caller: reviewer,
        settings: { advisorModelSelection: null },
        telemetry: [],
      },
      { action: "stats" },
    );
    expect(regressedStats.text).toContain("REGRESSED (regressed)");
    expect(regressedStats.text).not.toContain("open (unverified-done)");

    // Historical backfilled removal without predicted/expect still works for replay/backfill.
    SimStore.runRead(
      {
        paths: sb.paths,
        loaded: SimStore.loadReadOnly(sb.paths),
        caller: author,
        settings: { advisorModelSelection: null },
        telemetry: [],
      },
      { action: "show", ids: ["P1"] },
    );
    write(sb.paths, author, {
      action: "attempt",
      input: {
        problem: "P1",
        action: "remove",
        what: "Older removal without prediction",
        why: "Historical cleanup",
        files: ["~/.claude/AGENTS.md"],
        backfilled: true,
        round: "2026-10-01",
      },
    });
    expect(SimStore.load(sb.paths).journal.broken).toBeNull();
  });

  it("reports harness weight in stats, check, and applyHarnessChange deltas", () => {
    using sb = sandbox();
    sb.harness("AGENTS.md", `- ${RULE}\n`);
    sb.harness("notes/extra.md", "- Check edge cases in migrations.\n");
    recordRule(sb.paths);
    SimStore.runRead(
      {
        paths: sb.paths,
        loaded: SimStore.loadReadOnly(sb.paths),
        caller: author,
        settings: { advisorModelSelection: null },
        telemetry: [],
      },
      { action: "show", ids: ["P1"] },
    );
    write(sb.paths, author, {
      action: "attempt",
      input: {
        problem: "P1",
        action: "add",
        what: "Migration checklist note",
        why: "Missed migration edge case",
        files: ["~/.claude/notes/extra.md"],
        anchor: "Check edge cases in migrations",
        depends_on: ["model"],
        predicted: ["migration-miss"],
        expect: "Migrations checked before done",
      },
    });

    const stats = SimStore.runRead(
      {
        paths: sb.paths,
        loaded: SimStore.loadReadOnly(sb.paths),
        caller: author,
        settings: { advisorModelSelection: null },
        telemetry: [],
      },
      { action: "stats" },
    );
    expect(stats.text).toContain("## Harness Weight");
    expect(stats.text).toContain("~/.claude/AGENTS.md");
    expect(stats.text).toContain(
      "Live rules: 1 in always-loaded files, 1 in on-demand files/hooks",
    );

    const check = SimStore.runRead(
      {
        paths: sb.paths,
        loaded: SimStore.loadReadOnly(sb.paths),
        caller: author,
        settings: { advisorModelSelection: null },
        telemetry: [],
      },
      { action: "check" },
    );
    expect(check.text).toContain("harness weight: 1 always-loaded file");
    expect(check.text).toContain("1 always-loaded vs 1 on-demand live rules");

    const added = "- New always-loaded rule line.\n";
    const dryAlways = apply(sb, {
      file: "~/.claude/AGENTS.md",
      oldText: `- ${RULE}\n`,
      newText: `- ${RULE}\n${added}`,
      dryRun: true,
      attempt: {
        problem: "P1",
        anchor: "New always-loaded rule line",
      },
    });
    expect(dryAlways.result.weightLine).toContain(
      `+${Buffer.byteLength(added, "utf8")} B in an always-loaded file`,
    );
    expect(dryAlways.result.text).toContain(dryAlways.result.weightLine!);

    const dryOnDemand = apply(sb, {
      file: "~/.claude/notes/extra.md",
      oldText: "- Check edge cases in migrations.\n",
      newText: "- Check edge cases in migrations.\n- Verify rollback path.\n",
      dryRun: true,
      attempt: {
        problem: "P1",
        anchor: "Verify rollback path",
      },
    });
    expect(dryOnDemand.result.weightLine).toContain("in an on-demand file");
    expect(dryOnDemand.result.weightLine).toContain("always-loaded total unchanged");
  });
});
