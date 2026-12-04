# Fork: collissimo/t3code

Personal fork of [pingdotgg/t3code](https://github.com/pingdotgg/t3code). Upstream is
(mostly) not accepting contributions, so changes live here long-term.

## Branches

- `main`: pristine mirror of `upstream/main`. Never commit here; fast-forward only.
- `collin/main`: `main` + own changes. Work branches start here, PRs target here.
- Upstream nightly builds are just `v*-nightly.*` tags on upstream `main`, not a separate repo.
  The fork publishes its own (see Desktop builds).

## Remotes

- `origin` = `collissimo/t3code` (push here)
- `upstream` = `pingdotgg/t3code` (fetch only, push URL set to `DISABLED`)
- `gh repo set-default collissimo/t3code` is set, so `gh pr create` targets the fork.
  New clones must run it again, otherwise PRs default to pingdotgg.

## Sync with upstream

`sh fork/sync.sh` (from any checkout). It fast-forwards `main` to `upstream/main`, merges
`upstream/main` into `collin/main` without touching a working tree, pushes both, then
fast-forwards the local `collin/main` checkout if it is clean. Exit 1 = merge conflict, nothing
pushed; resolve by hand in a clean `collin/main` checkout:

```sh
git fetch upstream --tags
git merge upstream/main     # resolve conflicts, run checks
git push origin collin/main
```

A daily T3 scheduled task runs the script and handles conflicts.

To sync only up to a nightly instead of upstream tip, merge the tag:
`git merge v0.1.1-nightly.YYYYMMDD.NNNN`.

Merge, not rebase: history stays stable, no force-push needed.

`fork/pre-push` blocks any push to `main` that is not exactly `upstream/main`. Hooks are not
versioned; install per clone: `cp fork/pre-push "$(git rev-parse --git-common-dir)/hooks/pre-push"`.

## Desktop builds

The installed app is a fork build, so the update button stays on the fork. The desktop app looks
for updates in the repository it was built in (`app-update.yml`, from `GITHUB_REPOSITORY`); an
official Nightly would update to upstream and lose the fork features.

`.github/workflows/fork-release.yml` runs when upstream publishes a nightly, on every push to
`collin/main`, every 6 hours as a fallback, and on dispatch. GitHub cannot notify a fork of
upstream releases and its cron fires hours late in a fork, so the Cloudflare Worker in
`fork/upstream-nightly-watcher/` checks every minute and sends one `repository_dispatch` per new
upstream nightly (a failed build is retried by the 6-hour cron, not redispatched).
A Worker failure is silent on Cloudflare, so the 6-hour run's `watchdog` job fails (and GitHub
mails the owner) when an upstream nightly over an hour old was never dispatched.

Each run merges the commit of upstream's newest nightly into `collin/main` for the build only, skips when the last release already has both commits, builds
Windows x64 (NSIS, `nightly.yml`) and Linux x64 (AppImage, `nightly-linux.yml`) side by side, and
publishes both in one prerelease `v<x.y.z>-nightly.<date>.<10000 + run>`. The version scheme is
upstream's (the offset sorts a fork build above an upstream nightly of the same day), so the app's
nightly channel takes it, and a fork client and fork server on the other OS stay on the same
version. `-f force=true` builds without new commits.

`vp pack` does not typecheck, so every build typechecks the merge first
(`fork/resolve-merge.sh`): Claude Code (Opus, at most $5 per call) resolves merge conflicts, then
gets up to two calls to fix whatever the typecheck reports, also in files git merged cleanly (one
side calls what the other renamed) or broken on `collin/main` itself. Fixes go into the build
only. It needs the repository secret `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`; bills
the subscription's monthly Agent SDK credit) or `ANTHROPIC_API_KEY` (Console API credits; wins
when both are set). Each fork/upstream pair is checked once and cached, so retries cost nothing.
When Claude cannot make it typecheck, the run fails. The T3 scheduled task "Fork repair" looks for
a red `Fork release` or `Fork check` on `collin/main` every four hours, fixes the cause in a pull
request and merges it once `Fork check` is green; it needs the machine with T3 Code running. By
hand: sync `collin/main`, then `gh workflow run fork-release.yml` (`-f force=true` asks Claude
again instead).

Pull requests into `collin/main` and pushes to it run `.github/workflows/fork-check.yml` (frozen
install and the same typecheck). Upstream's CI needs Blacksmith runners a fork does not have.

Only `fork-check.yml` and `fork-release.yml` stay on. Every other workflow runs upstream's project
(releases, previews, relay deploys, PR labels, issue triage) and is disabled in Actions settings,
not deleted: a deleted file conflicts on sync whenever upstream edits it. Turn one back on with
`gh workflow enable "<name>"`. A workflow upstream adds later starts enabled; disable it the same way.

Watcher setup (once, or after the token expires), from `fork/upstream-nightly-watcher/`:
`npx wrangler deploy`, then copy a fine-grained token for `collissimo/t3code` (Contents: read and
write, Actions: read) and run `Get-Clipboard | npx wrangler secret put GITHUB_TOKEN`. `npx wrangler tail` shows each
check.

- Every machine must run a fork build once (installed by hand); from then on the update button,
  including "update everything" for connected servers, stays on the fork. A desktop app on the
  other feed (an official build) is never offered a server update from a fork client: it could
  not reach the fork version.
- Unsigned (SmartScreen warns on the first Windows install; updates do not verify a publisher),
  without the WSL runtime upstream bundles into the Windows app.
- T3 Connect needs the public relay and Clerk values that upstream bakes in. They are repository
  variables here: `T3CODE_RELAY_URL`, `T3CODE_CLERK_PUBLISHABLE_KEY`, `T3CODE_CLERK_JWT_TEMPLATE`,
  `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID`. Upstream's telemetry tokens are deliberately not copied.
- The tag sits on the `collin/main` commit. The release notes (`fork/release-notes.sh`) are
  upstream's notes for every nightly since the previous fork build, then the fork's pull
  requests and direct commits since the commit that build built; the update popup shows them. A hidden comment at the end records the fork
  and upstream commits, which the skip check, the watcher and the watchdog read.

## Keeping changes mergeable

- Prefer additive changes: new files, new modules, settings/flags. Avoid editing
  hot upstream files (AGENTS.md, shared configs) when a separate file works.
- Keep edits to existing upstream files small and isolated.
- Sync often; small merges are easier than large ones.
- Do not delete upstream code or workflows just because the fork does not use them; each deletion
  conflicts on sync when upstream edits that file.
- `agentContextBudget.json` stays equal to upstream's. `AgentContextBudget.test.ts` leaves fork-only
  MCP tools out of its measurement (`script` and the SIM tools today), so add new ones to its filter.

## Fork features

### Dictation

Mic button in the composer (next to "Attach files"), **F9** to start and stop, **F8** (or
shift-click, or ending with the word "Reinschrift") to get a structured prompt, **Esc** to
cancel a recording or to insert the plain transcript while it is being rewritten. Both keys
can be rebound in Settings → Keybindings ("Composer: Dictate").

- **Shift+F9** (or the arrow beside the mic) opens the history of everything dictated: Enter or
  the arrow button inserts an entry, a click shows it in full. A structured prompt keeps its plain
  transcript as the entry before it. The newest 10,000 stay in this client's IndexedDB.
- Dictated text starts with `[STT]`, once per prompt, so you and agents can tell it was spoken.
  Thread titles leave it out. The iPhone dictation does the same; the t3-voice app does not.
- Dictation expects German. The arrow beside the mic button switches the language
  (English, French, Spanish, Italian, Dutch, Polish). The choice is kept per client.
- The desktop app transcribes on its own computer, also for threads on a remote environment
  and with the local environment turned off: it starts `t3 dictation-worker` from the server
  package it ships, a process that only receives the audio and reads the model (no server,
  agents, files or terminals). A browser transcribes on the server it is served from. Both use
  [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp) (`transcribe-cpp` npm
  package). Nothing is downloaded; the best `.gguf` found is used, from
  `~/.t3/dictation/models` (`$T3CODE_HOME/dictation/models`; not `--home-dir`), Scrawl (`%LOCALAPPDATA%\Scrawl\models`) or Hex
  (`%APPDATA%\voice-control\models`). Best first: Canary 1B v2, Parakeet TDT 0.6b v3, Cohere
  Transcribe 03-2026. On real German dictation all three get about 13% of the words wrong; Canary
  invents the least in thinking pauses.
  `T3CODE_DICTATION_MODEL=<path to .gguf>` picks one. Without Scrawl or Hex,
  `fork/install-parakeet.ps1` downloads Parakeet into Scrawl's folder; the others come from
  [huggingface.co/handy-computer](https://huggingface.co/handy-computer) (the `Q8_0` file).
- Thinking pauses never reach the speech model when `silero-vad-v6.2-F32.gguf` lies in one of
  those folders ([download](https://huggingface.co/handy-computer/silero-vad-v6.2-gguf)): only
  what Silero marks as speech is transcribed. Without it the log says so and pauses go through.
- It runs on the GPU when there is one (Vulkan; the log says `loaded … on Vulkan0`), about five
  times faster than the CPU. `T3CODE_DICTATION_BACKEND=cpu` keeps it on the CPU.
- Long recordings are transcribed in pieces of at most 35 seconds, cut at pauses.
- The model (1 to 2.5 GB) loads on the first chunk of a recording and is let go after 15
  minutes without one.
- Structuring calls `claude --print --model haiku` on the thread's server; it needs a logged-in
  Claude Code. The instructions are built in; a file at `<T3 home>/dictation/structure-prompt.md`
  replaces them and is read on every rewrite.
- The browser only hands out the microphone on https:// or localhost, so a web client on a
  plain `http://<LAN IP>` cannot dictate. Mobile keeps its own on-device dictation.
- Code: `apps/server/src/dictation/`, `apps/desktop/src/dictation/`, `apps/web/src/dictation/`,
  `apps/web/src/components/chat/ComposerDictationButton.tsx`, `packages/contracts/src/dictation.ts`.
  The standalone app for every other program is [collissimo/t3-voice](https://github.com/collissimo/t3-voice);
  it leaves F9 to T3 Code while T3 Code is in front.

### Archive finished scheduled runs

A scheduled task that starts a new thread per run has an "Archive finished runs" switch in its
editor (web and mobile). When a run completes, the server archives its thread, so it never stays
in the sidebar; failed or interrupted runs stay visible, and so does a thread the user sent a
follow-up in. Archived runs remain under Settings → Archived threads. The choice is the server
setting `archiveScheduledTaskRuns` (task IDs) rather than a task column, so the fork adds no
database migration that could collide with upstream's numbering.
Code: `apps/server/src/scheduledTasks/ScheduledRunArchiveReactor.ts`,
`packages/client-runtime/src/scheduledTaskRunArchive.ts`.

### Orchestrator

The network icon in the sidebar footer (or "Turn on orchestrator mode" in the command palette)
switches orchestrator mode on and off for the open chat. Without an open chat it starts a new one
in the mode. An orchestrator is an ordinary thread, marked with the network icon beside its title:
its agent plans the work, hands it to workers through `delegate_task`, checks what comes back and
reports. It follows how Claude Code's Projects and its coordinator mode split the work. Workers
are listed under Lineage in the thread details.

- An unsent orchestrator starts on Claude Fable 5.2 when a provider offers it; change the model in
  the composer like in any thread. Workers start on the default model (Settings → General, or the
  project's own default), so with Opus 5.5 as the default Fable leads Opus workers. The
  orchestrator passes another model to `delegate_task` only when asked. Without a default model
  workers inherit the orchestrator's.
- Picking another project on an unsent, empty orchestrator moves the mode to that project's draft.
- The server must be a fork build. It says so with the `orchestratorMode` capability; on a server
  without it (an upstream release) the switch reports that instead of saving a setting that
  server would drop.
- Orchestrator threads are the server setting `orchestratorThreads` (thread IDs), again so the fork
  adds no database migration. The server reads it per turn: the thread gets the instructions in
  `orchestratorModeInstructions.ts` (Claude: system prompt; Codex: additional context; ACP and
  OpenCode: thread instructions; other providers get none yet) and its `delegate_task` calls default to the worker model, also on a
  linked environment.
- The instructions are measured by neither `agentContextBudget.json` nor the `mcp-tool-use` eval:
  both build the text for an ordinary thread, which is unchanged.

Code: `packages/shared/src/orchestratorMode.ts`,
`packages/provider-core/src/server/orchestratorModeInstructions.ts`,
`apps/web/src/lib/orchestratorMode.ts`, `apps/web/src/components/orchestrator/`,
`withWorkerModel` in
`apps/server/src/mcp/OrchestratorMcpService.ts`.

### Self-Improvement Memory (SIM)

Agents keep one shared record of the changes they make to their own harness (`AGENTS.md`,
`CLAUDE.md`, notes, hooks): what each change was meant to fix, what it predicted, and whether it
worked. It is a native, cross-provider port of the self-improvement memory from Yu et al. 2026
([arXiv:2611.18856](https://arxiv.org/abs/2611.18856)) and of the standalone
`~/.claude/sim/sim.mjs`. Both use the same files in `~/.claude/sim/`, so the CLI and T3 Code see
one record: `sim.jsonl` (the hash-chained journal, format v2, the source of truth), `sim.json`
(rebuilt from the journal), `telemetry.jsonl` (the signals below) and `t3-epochs.json` (context
epochs per thread). Nothing lives in SQLite, so the fork adds no database migration.

- Settings are the server setting `sim`: `enabled`, `simDir` and `harnessDir` (default
  `~/.claude/sim` and `~/.claude`), `injectRules`, `ruleFiles`, `providerOverrides` (on or off per
  provider) and `advisorModelSelection`. A toggle in **Settings → Labs** (web, desktop, and mobile)
  and in the command palette switches `sim.enabled` live per environment without restarting the
  server: turning it off hides `sim_read`, `sim_write`, and `sim_apply_harness_change` from MCP
  `tools/list`, blocks SIM and audit tool calls, stops rule injection on the next turn, and pauses
  `SimObserverReactor`. The advisor defaults to `claudeAgent` /
  `claude-fable-5-2`; any available model works (for example `antigravity` / `gemini-4-argon`),
  and `null` turns it off. It never runs by itself: SIM only suggests a `delegate_task` with
  `role: "design"` for the hard cases, such as an attempt that keeps failing or rules that
  conflict across models or harnesses.
- The MCP tools `sim_read`, `sim_write` and `sim_apply_harness_change` work in every provider. The
  server takes the caller from `McpInvocationContext`, never from tool arguments, and refuses a
  write or harness edit until the same thread has read `index` or `by_file` (plus the relevant
  entries) in its current context epoch. A new root cause needs every `index` page and the closest
  entries in brief; standalone `sim.mjs` still asks for every entry in brief. `sim_apply_harness_change` edits one harness file inside
  the configured `harnessDir` (following existing dotfiles symlinks in place while preserving file
  modes) or the thread's workspace and records the attempt in one step; live edits require a
  `full-access` thread in `default` mode, while `dryRun` previews the diff in any mode. No
  self-grading: on the MCP path, a `fixed` result from the attempt's own thread, its native
  subagents, or its forks and side chats stays `not confirmed`. Only an independent `delegate_task`
  grader or a later session settles a prediction. (A fork calling standalone `sim.mjs observe`
  directly from a shell cannot be blocked by the unmodified CLI, so `sim_read` with `action:
  "audit"` flags standing `fixed` observations whose author shares fork/side-chat lineage.)
- Codex, ACP (Antigravity) and OpenCode get the universal rules, filtered by harness, model and
  project, plus a short guide to the SIM tools, as thread instructions. The text is frozen in memory
  per context epoch, so prompt caches stay warm, and split under Codex's 4,000-byte limit per entry.
  Claude Code reads `~/.claude/AGENTS.md` itself, so T3 injects no SIM sections into Claude turns.
  A rule file another provider's CLI loads by itself (Antigravity's `~/.gemini/AGENTS.md` and
  `GEMINI.md`, Codex's `~/.codex/AGENTS.md`), linked or copied from a SIM rule file, is not
  injected a second time; the guide still is.
  ACP passes `threadInstructions` through for this, which also gives ACP threads orchestrator mode.
- `SimObserverReactor` watches every thread while the server runs. A compaction, a context
  handoff or a new provider conversation (`/clear`, fresh context, or provider switch, tracked in
  `t3-epochs.json` across server restarts) starts a new context epoch, so the agent must read
  again before it writes. It logs to `telemetry.jsonl`: harness edits that ended a turn without a
  recorded attempt (also through `full-access` file edits and shell redirects in any provider),
  direct edits of the SIM record files, checkpoint rollbacks, model switches after the first turn,
  runs a person stopped and followed up, completed review tasks, and models seen for the first
  time. `SimAuditService` reads it back for the audit.
- `sim_read` adds `stats` (a scorecard per model and harness, plus hotspots), a ranked `find`
  (stems, substrings, `status:`/`file:`/`model:`/`harness:` filters, partial matches when no
  entry has every word; standalone `sim.mjs find` still matches substrings only) and paged
  `inspect_thread`. Reads are cached behind a stat fingerprint of the record files and never wait
  on `sim.lock`. A `misfired` outcome withholds a rule only in the domain it was seen in, and the
  guide lists the rules it withheld. The audit treats threads that agents spawned as agents' work
  (no correction flags) and counts a delegated task as a review by its `delegate_task` role, then
  its title and the sentences that open its prompt.

Code: `apps/server/src/sim/`, `apps/server/src/mcp/toolkits/sim/`,
`packages/contracts/src/settings.ts` (`sim`),
`packages/provider-core/src/server/orchestrationInstructions.ts` (ACP thread instructions).

### Hook gate, worker instructions, backups and CPU pressure

Four parts under the server setting `harnessPerformance`, each with a switch in **Settings → Labs**
(web and desktop; not on mobile, since all four act on the server's own machine).

**Hook gate** (`fastHooksEnabled`). `apps/server/native/harness-gate.c` is one program for the
PreToolUse, PostToolUse and SessionStart hooks of Claude Code, Codex and Antigravity. It reads each
harness's hook input and answers in that harness's format, so the same rules hold in all three.

- The rules themselves stay in the Node hooks in `~/.claude/hooks/`. The gate decides alone only
  where nothing is at stake: a file edit outside the harness, a tool no hook cares about. Every
  shell command still goes to `sim-gate.mjs`, which compares the harness and record files before
  and after the command. An earlier version skipped that for commands without a harness keyword
  and so missed writes through `cd`, a symlink or a build script. Do not put a cheaper test in
  front of it again without the comparison suite below.
- `verify-gate.mjs` keeps its switches (`MODE`, `OWNER`, `MAX_BLOCKS`) at the top of its file, and
  the gate reads them from there. `T3_VERIFY_GATE_MODE` and `T3_VERIFY_GATE_OWNER` override them.
- A `limits-gate.mjs` in the same folder, if there is one, is asked before every shell command that
  names `git` or `gh`, with Claude's hook input and the directory the command runs in. What it
  denies is denied in all three harnesses. It is the place for limits one command can break (a
  forced push, a push to the default branch); the gate holds none of those rules itself. Commands
  that name neither tool never start it, so it costs nothing elsewhere.
- The installed server (state in `~/.t3/userdata`) builds the gate with `cc` into
  `~/.local/bin/t3-harness-gate`, again whenever the source changed
  (`t3-harness-gate.source-sha256` beside it names the source it was built from), and wires it into
  `~/.claude/settings.json`, `~/.codex/hooks.json` and `~/.gemini/config/hooks.json`. A CLI archive
  carries the source in `native/`. Without `cc`, an installed gate keeps running. A development or
  test server touches none of this.
- Codex runs a hook only after it was reviewed, and skips an unreviewed one without a word. T3
  records the review for its own gate hooks through `codex app-server` (`hooks/list`, then
  `hooks.state` in `config.toml`), never for another command or a repository's hook. Check with
  `hooks/list`: `trustStatus` must be `trusted`.
- Antigravity takes a hook's answer as the decision: `allow` approves the call without asking the
  user, and no answer denies it. The gate answers `ask`, which hands the call back to
  Antigravity's own permission flow. Under T3, Antigravity runs with a private `GEMINI_HOME`;
  `config/hooks.json` is linked into it.
- Off: the gate leaves all three files, and each Node hook whose script is still in
  `~/.claude/hooks/` is wired into Claude Code again.
- A call the gate cannot read in full (input over 64 MiB, JSON nested over 256 levels, a path over
  256 segments) is refused, not passed.
- The gate was compared against the Node hooks on about 4,000 generated hook calls, and run under
  ASan and UBSan. That suite needs the user's own hooks, so it is not in this repository; rerun it
  before changing what the gate decides alone.

**Worker instructions** (`slimWorkerInstructions`). A thread started by `delegate_task` gets a
short T3 section in place of the orchestration text (delegating, threads, previews), on every
provider. It keeps the rule to wait for background commands: without it a worker ends its turn over
a running test and its parent reads a half result. This shortens only T3's own text. The user's
rule files are loaded by Claude Code and Antigravity themselves and reach every worker in full.

**Database backups** (`dbBackupEnabled`, `dbBackupIntervalHours`, `dbBackupRetentionCount`). The
server copies `statev2.sqlite` with `VACUUM INTO` in a worker thread, compresses the copy with zstd
(gzip when zstd is missing) into `backups/` beside the database, and keeps the newest copies. It
skips a run when less than twice the database size is free. To restore: stop the server, move
`statev2.sqlite`, `statev2.sqlite-wal` and `statev2.sqlite-shm` aside, run
`zstd -d backups/statev2-<stamp>.sqlite.zst -o statev2.sqlite`, start the server.

**CPU pressure** (`psiGateThresholdPercent`, Linux only). While `some avg10` in
`/proc/pressure/cpu` is above the threshold, a worktree setup script waits up to 15 seconds,
database maintenance up to 30, and the gate holds a build or test command up to 15. The value is
a 10-second average read when the work starts, so it does not hold back several setups that start
in the same moment.

Code: `apps/server/native/harness-gate.c`, `apps/server/src/harness/`,
`apps/server/src/persistence/DatabaseBackup.ts`, `apps/server/src/persistence/HostPressure.ts`,
`packages/provider-core/src/server/orchestrationInstructions.ts` (worker section),
`packages/contracts/src/settings.ts` (`harnessPerformance`).

### Branch name without waiting

Upstream holds a new worktree thread's agent until the AI has named its branch (a Codex or Claude
CLI call, 4 to 8 seconds measured, which made a worktree take about 9 seconds). The fork waits for
that name at most 2 seconds after the worktree exists, or until a blocking setup script
(`async: false`) ends if that takes longer, since the agent cannot start before then. A name that is
not back by then is replaced by the first six words of the prompt, without the `[STT]` marker,
under the usual prefix (`t3/fix-the-parser-crash-on-empty`); the AI call is stopped. An AI call that
fails before the deadline still leaves the temporary name and a notice, as upstream does.

Code: `apps/server/src/orchestration-v2/instantBranchName.ts`, the race in
`ThreadLaunchService.ts` (`agentStartable`).
