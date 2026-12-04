// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const SOURCE_PATH = NodePath.resolve(import.meta.dirname, "../../native/harness-gate.c");

function sha16(text: string): string {
  return NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

describe("t3-harness-gate C binary", () => {
  let tmpRoot = "";
  let binaryPath = "";
  let harnessDir = "";
  let simDir = "";
  let hasCompiler = false;

  beforeAll(() => {
    tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-harness-gate-test-"));
    harnessDir = NodePath.join(tmpRoot, "home", ".claude");
    simDir = NodePath.join(harnessDir, "sim");
    NodeFS.mkdirSync(NodePath.join(harnessDir, "notes"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(simDir, "seen"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(harnessDir, "notes", "ui.md"),
      "# UI Rules\nUse crisp visual hierarchy.\n",
    );
    NodeFS.writeFileSync(NodePath.join(harnessDir, "AGENTS.md"), "# Rules\n");
    NodeFS.writeFileSync(NodePath.join(simDir, "sim.json"), '{"head":"genesis"}\n');

    binaryPath = NodePath.join(tmpRoot, "t3-harness-gate");
    const compile = NodeChildProcess.spawnSync(
      "cc",
      ["-O2", "-Wall", "-Wextra", "-Werror", "-o", binaryPath, SOURCE_PATH],
      { encoding: "utf8" },
    );
    hasCompiler = compile.status === 0;
    if (!hasCompiler && compile.error?.message.includes("ENOENT") !== true) {
      throw new Error(`Failed to compile harness-gate.c:\n${compile.stderr}`);
    }
  });

  afterAll(() => {
    if (tmpRoot) NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const runGate = (payload: unknown, extraEnv: Record<string, string> = {}) => {
    const res = NodeChildProcess.spawnSync(binaryPath, [], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: NodePath.join(tmpRoot, "home"),
        SIM_HARNESS: harnessDir,
        SIM_DIR: simDir,
        T3_PSI_GATE_THRESHOLD: "0",
        ...extraEnv,
      },
    });
    expect(res.status).toBe(0);
    return res.stdout.trim() ? JSON.parse(res.stdout) : null;
  };

  it("enforces ui-gate once per session across Claude, Codex apply_patch, and Antigravity", () => {
    if (!hasCompiler) return;

    // Claude: first .tsx Edit denied with ui.md, retry allowed, SessionStart resets
    const deny1 = runGate({
      hook_event_name: "PreToolUse",
      session_id: "sess-ui-1",
      tool_name: "Edit",
      tool_input: { file_path: "/tmp/App.tsx" },
      cwd: "/tmp",
    });
    expect(deny1?.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(deny1?.hookSpecificOutput?.permissionDecisionReason).toContain(
      "Use crisp visual hierarchy",
    );

    const allowRetry = runGate({
      hook_event_name: "PreToolUse",
      session_id: "sess-ui-1",
      tool_name: "Edit",
      tool_input: { file_path: "/tmp/App.tsx" },
      cwd: "/tmp",
    });
    expect(allowRetry).toBeNull();

    runGate({ hook_event_name: "SessionStart", source: "compact", session_id: "sess-ui-1" });
    const denyAfterReset = runGate({
      hook_event_name: "PreToolUse",
      session_id: "sess-ui-1",
      tool_name: "Write",
      tool_input: { file_path: "/tmp/Page.css" },
      cwd: "/tmp",
    });
    expect(denyAfterReset?.hookSpecificOutput?.permissionDecision).toBe("deny");

    // Reading ui.md preemptively satisfies ui-gate for Antigravity
    const agyRead = runGate({
      hookEventName: "PreToolUse",
      conversationId: "conv-agy-1",
      toolCall: {
        id: "t1",
        name: "read_file",
        args: { Path: NodePath.join(harnessDir, "notes", "ui.md") },
      },
      cwd: "/tmp",
    });
    // "allow" would approve the call and skip Antigravity's own permission prompt; no answer at
    // all denies it. "ask" hands the decision back.
    expect(agyRead).toEqual({ decision: "ask" });
    const agyWrite = runGate({
      hookEventName: "PreToolUse",
      conversationId: "conv-agy-1",
      toolCall: { id: "t2", name: "write_file", args: { Path: "/tmp/Button.tsx" } },
      cwd: "/tmp",
    });
    expect(agyWrite).toEqual({ decision: "ask" });

    // Codex apply_patch touching a .tsx file as second file is still caught
    const codexDeny = runGate({
      hook_event_name: "PreToolUse",
      session_id: "sess-codex-ui",
      tool_name: "apply_patch",
      tool_input: {
        patch: "*** Update File: src/util.ts\n@@\n*** Update File: src/View.tsx\n@@\n",
      },
      cwd: "/tmp",
    });
    expect(codexDeny?.hookSpecificOutput?.permissionDecision).toBe("deny");

    // Codex gives a hook the patch as `command`. A gate that looks elsewhere lets every patch through.
    const codexHookPayload = runGate({
      hook_event_name: "PreToolUse",
      session_id: "sess-codex-hook",
      tool_name: "apply_patch",
      tool_input: {
        command: "*** Begin Patch\n*** Add File: probe.html\n+<p>x</p>\n*** End Patch",
      },
      cwd: "/tmp",
    });
    expect(codexHookPayload?.hookSpecificOutput?.permissionDecision).toBe("deny");

    // A file moved into the harness is written there, whatever its old name was.
    const movedIntoHarness = runGate({
      hook_event_name: "PreToolUse",
      session_id: "sess-codex-move",
      tool_name: "apply_patch",
      tool_input: {
        command: `*** Begin Patch\n*** Update File: notes.md\n*** Move to: ${NodePath.join(harnessDir, "AGENTS.md")}\n@@\n*** End Patch`,
      },
      cwd: "/tmp",
    });
    expect(movedIntoHarness?.hookSpecificOutput?.permissionDecisionReason).toContain(
      "Harness edit blocked",
    );
  });

  it("blocks SIM record edits always and gates harness edits until SIM is consulted", () => {
    if (!hasCompiler) return;

    // Direct sim.json edit always denied (Antigravity dialect)
    const recDeny = runGate({
      hookEventName: "PreToolUse",
      conversationId: "conv-sim-1",
      toolCall: {
        id: "t1",
        name: "edit_file",
        args: { Path: NodePath.join(simDir, "sim.json") },
      },
      cwd: "/tmp",
    });
    expect(recDeny?.decision).toBe("deny");
    expect(recDeny?.reason).toContain("SIM record");

    // Unconsulted AGENTS.md edit denied
    const agentsPath = NodePath.join(harnessDir, "AGENTS.md");
    const harDeny = runGate({
      hook_event_name: "PreToolUse",
      session_id: "sess-sim-2",
      tool_name: "Edit",
      tool_input: { file_path: agentsPath },
      cwd: "/tmp",
    });
    expect(harDeny?.hookSpecificOutput?.permissionDecision).toBe("deny");

    // Writing seen marker with a fixed future epoch unlocks edit
    const seenKey = "cc:sess-sim-2";
    NodeFS.writeFileSync(
      NodePath.join(simDir, "seen", `${sha16(seenKey)}.json`),
      JSON.stringify({ session: seenKey, index_at: 4_102_444_800_000 }),
    );
    const harAllow = runGate({
      hook_event_name: "PreToolUse",
      session_id: "sess-sim-2",
      tool_name: "Edit",
      tool_input: { file_path: agentsPath },
      cwd: "/tmp",
    });
    expect(harAllow).toBeNull();
  });

  it("enforces verify-gate on git commit while masking heredocs and quoted strings", () => {
    if (!hasCompiler) return;

    const repoDir = NodePath.join(tmpRoot, "my-repo");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    NodeChildProcess.execFileSync("git", ["init", "-q", repoDir]);

    // Heredoc containing 'git commit' must NOT trigger verify-gate
    const heredocOk = runGate(
      {
        hook_event_name: "PreToolUse",
        session_id: "sess-ver-1",
        tool_name: "Bash",
        tool_input: { command: "python3 - <<'EOF'\nprint('git commit -m foo')\nEOF" },
        cwd: repoDir,
      },
      { T3_VERIFY_GATE_MODE: "enforce" },
    );
    expect(heredocOk).toBeNull();

    // Unstamped git commit blocked in enforce mode
    const blocked = runGate(
      {
        hook_event_name: "PreToolUse",
        session_id: "sess-ver-1",
        tool_name: "Bash",
        tool_input: { command: 'git commit -m "feat: stuff"' },
        cwd: repoDir,
      },
      { T3_VERIFY_GATE_MODE: "enforce" },
    );
    expect(blocked?.hookSpecificOutput?.permissionDecision).toBe("deny");

    // Stamped git commit passes
    const stamped = runGate(
      {
        hook_event_name: "PreToolUse",
        session_id: "sess-ver-1",
        tool_name: "Bash",
        tool_input: { command: 'git commit -m "feat: stuff\n\nVerified: vp test"' },
        cwd: repoDir,
      },
      { T3_VERIFY_GATE_MODE: "enforce" },
    );
    expect(stamped).toBeNull();

    // The Node hook's file says its MODE constant is the switch; it must still be one.
    const commit = {
      hook_event_name: "PreToolUse",
      session_id: "sess-ver-2",
      tool_name: "Bash",
      tool_input: { command: 'git commit -m "feat: stuff"' },
      cwd: repoDir,
    };
    const script = NodePath.join(harnessDir, "hooks", "verify-gate.mjs");
    NodeFS.mkdirSync(NodePath.dirname(script), { recursive: true });
    NodeFS.writeFileSync(script, 'const MODE = "enforce";\nconst MAX_BLOCKS = 1;\n');
    expect(runGate(commit)?.hookSpecificOutput?.permissionDecision).toBe("deny");
    // After MAX_BLOCKS blocks the next commit passes, so an agent is never stuck.
    expect(runGate(commit)).toBeNull();
    NodeFS.writeFileSync(script, 'const MODE = "observe";\n');
    expect(runGate({ ...commit, session_id: "sess-ver-3" })).toBeNull();
    NodeFS.rmSync(script);
  });

  it("asks the limits hook about git and gh commands only and relays its denial in each dialect", () => {
    if (!hasCompiler) return;

    // Stands in for the user's hook: notes what it was asked and denies a forced push.
    const script = NodePath.join(harnessDir, "hooks", "limits-gate.mjs");
    const asked = NodePath.join(tmpRoot, "limits-asked.jsonl");
    NodeFS.mkdirSync(NodePath.dirname(script), { recursive: true });
    NodeFS.writeFileSync(
      script,
      `import { appendFileSync, readFileSync } from "node:fs";
const input = JSON.parse(readFileSync(0, "utf8"));
appendFileSync(${JSON.stringify(asked)}, JSON.stringify({ event: input.hook_event_name, command: input.tool_input.command, cwd: input.cwd }) + "\\n");
if (input.tool_input.command.includes("--force")) {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no forced pushes" } }));
}
`,
    );
    const askedCommands = () =>
      NodeFS.existsSync(asked)
        ? NodeFS.readFileSync(asked, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { event: string; command: string; cwd: string })
        : [];
    const claude = (command: string, event = "PreToolUse") =>
      runGate({
        hook_event_name: event,
        session_id: "sess-limits-1",
        tool_use_id: "tool-1",
        tool_name: "Bash",
        tool_input: { command },
        cwd: tmpRoot,
      });

    try {
      const denied = claude("git push --force origin work");
      expect(denied?.hookSpecificOutput?.permissionDecision).toBe("deny");
      expect(denied?.hookSpecificOutput?.permissionDecisionReason).toBe("no forced pushes");

      // Codex names the shell differently and says where the command runs in `workdir`.
      const codex = runGate({
        hook_event_name: "PreToolUse",
        session_id: "sess-limits-2",
        tool_name: "exec_command",
        tool_input: { cmd: "git push --force", workdir: "repo-a" },
        cwd: tmpRoot,
      });
      expect(codex?.hookSpecificOutput?.permissionDecision).toBe("deny");

      const agy = runGate({
        hookEventName: "PreToolUse",
        conversationId: "conv-limits-1",
        toolCall: {
          id: "t1",
          name: "run_command",
          args: { CommandLine: "gh pr merge 5 --force", Cwd: NodePath.join(tmpRoot, "repo-b") },
        },
      });
      expect(agy).toEqual({ decision: "deny", reason: "no forced pushes" });

      // The hook finds the repo from where the command runs, so that must reach it.
      expect(askedCommands().map((entry) => entry.cwd)).toEqual([
        tmpRoot,
        NodePath.join(tmpRoot, "repo-a"),
        NodePath.join(tmpRoot, "repo-b"),
      ]);

      expect(claude("/usr/bin/git status")).toBeNull();
      expect(claude("cd repo && (git log -1; gh pr view)")).toBeNull();
      expect(askedCommands()).toHaveLength(5);

      // Neither a name that merely contains the letters nor a finished command is the hook's business.
      claude("ls .github legit && cat weigh.txt --force");
      claude("git push --force origin work", "PostToolUse");
      expect(askedCommands()).toHaveLength(5);
    } finally {
      NodeFS.rmSync(script);
    }
  });

  it("ends a hook that hangs or takes too much memory, lets the command pass and logs it", () => {
    if (!hasCompiler) return;

    const script = NodePath.join(harnessDir, "hooks", "limits-gate.mjs");
    const marker = NodePath.join(tmpRoot, "hook-got-its-memory");
    const logPath = NodePath.join(tmpRoot, "hook-limits.log");
    NodeFS.mkdirSync(NodePath.dirname(script), { recursive: true });
    const push = (extraEnv: Record<string, string>) =>
      runGate(
        {
          hook_event_name: "PreToolUse",
          session_id: "sess-hook-limits",
          tool_name: "Bash",
          tool_input: { command: "git push origin work" },
          cwd: tmpRoot,
        },
        { SIM_GATE_LOG: logPath, ...extraEnv },
      );
    const logEntries = () =>
      NodeFS.existsSync(logPath)
        ? NodeFS.readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { outcome: string; file: string })
        : [];

    try {
      // A hook that never answers would hold up every shell command.
      NodeFS.writeFileSync(script, "setInterval(() => {}, 1000);\n");
      expect(push({ T3_HOOK_TIME_LIMIT_SECONDS: "1" })).toBeNull();
      expect(logEntries()).toEqual([
        expect.objectContaining({ outcome: "hook-killed", file: "hooks/limits-gate.mjs" }),
      ]);

      // 3 GB in one piece: refused under a 2 GB limit, so the hook never gets to leave its mark.
      NodeFS.writeFileSync(
        script,
        `import { writeFileSync } from "node:fs";
const held = Buffer.alloc(3 * 1024 ** 3);
writeFileSync(${JSON.stringify(marker)}, String(held.length));
`,
      );
      expect(push({ T3_HOOK_MEMORY_LIMIT_MB: "2048" })).toBeNull();
      expect(NodeFS.existsSync(marker)).toBe(false);
      const afterMem = logEntries();
      expect(afterMem).toHaveLength(2);
      expect(["hook-killed", "hook-failed"]).toContain(afterMem[1]?.outcome);
      expect(afterMem[1]?.file).toBe("hooks/limits-gate.mjs");
    } finally {
      NodeFS.rmSync(script);
    }
  });

  it("gates heavy build commands when CPU PSI avg10 exceeds threshold", () => {
    if (!hasCompiler) return;

    const psiPath = NodePath.join(tmpRoot, "fake-psi-cpu");
    const psiLogPath = NodePath.join(tmpRoot, "psi-wait.log");
    NodeFS.writeFileSync(
      psiPath,
      "some avg10=72.50 avg60=55.00 avg300=20.00 total=12345\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
    );

    const res = runGate(
      {
        hook_event_name: "PreToolUse",
        session_id: "sess-psi-1",
        tool_name: "Bash",
        tool_input: { command: "vp run build" },
        cwd: "/tmp",
      },
      {
        T3_PSI_PROC_PATH: psiPath,
        T3_PSI_LOG_PATH: psiLogPath,
        T3_PSI_GATE_THRESHOLD: "40",
        T3_PSI_GATE_MAX_WAIT_SECS: "1",
      },
    );
    expect(res).toBeNull();
    const waitLog = NodeFS.readFileSync(psiLogPath, "utf8");
    expect(waitLog).toContain("waited=1 avg10=72.50 cmd=vp run build");

    // Non-build command does not wait even under high PSI
    const psiLog2 = NodePath.join(tmpRoot, "psi-wait-2.log");
    runGate(
      {
        hook_event_name: "PreToolUse",
        session_id: "sess-psi-1",
        tool_name: "Bash",
        tool_input: { command: "git status" },
        cwd: "/tmp",
      },
      {
        T3_PSI_PROC_PATH: psiPath,
        T3_PSI_LOG_PATH: psiLog2,
        T3_PSI_GATE_THRESHOLD: "40",
        T3_PSI_GATE_MAX_WAIT_SECS: "5",
      },
    );
    expect(NodeFS.existsSync(psiLog2)).toBe(false);

    // A build tool counts where a command starts, not as a word in a path or a message.
    let waitLogs = 0;
    const waited = (command: string) => {
      waitLogs += 1;
      const log = NodePath.join(tmpRoot, `psi-position-${waitLogs}.log`);
      runGate(
        {
          hook_event_name: "PreToolUse",
          session_id: "sess-psi-2",
          tool_name: "Bash",
          tool_input: { command },
          cwd: "/tmp",
        },
        {
          T3_PSI_PROC_PATH: psiPath,
          T3_PSI_LOG_PATH: log,
          T3_PSI_GATE_THRESHOLD: "40",
          T3_PSI_GATE_MAX_WAIT_SECS: "1",
        },
      );
      return NodeFS.existsSync(log);
    };
    expect(waited("ls node_modules/vite")).toBe(false);
    expect(waited('git log --grep "make it faster"')).toBe(false);
    expect(waited("cd app && CI=1 ./node_modules/.bin/vp test run")).toBe(true);
  });
});
