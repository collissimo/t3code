// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  canonicalHarnessFile,
  estimateTokens,
  expandHarnessFile,
  expandHomeString,
  pluralize,
  resolveAlwaysLoadedRuleFiles,
  type SimResolvedPaths,
  type SimState,
} from "./SimContracts.ts";

export interface SimHarnessFileWeight {
  readonly file: string;
  readonly bytes: number;
  readonly estimatedTokens: number;
}

export interface SimHarnessWeightSummary {
  readonly files: ReadonlyArray<SimHarnessFileWeight>;
  readonly totalBytes: number;
  readonly totalEstimatedTokens: number;
  readonly alwaysLoadedLiveRules: number;
  readonly onDemandLiveRules: number;
}

function safeRealpath(filePath: string): string {
  try {
    return NodeFS.realpathSync(filePath);
  } catch {
    return NodePath.resolve(filePath);
  }
}

function readUtf8(filePath: string): string | undefined {
  try {
    return NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function formatHarnessBytes(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB (${bytes} B)` : `${bytes} B`;
}

function formatSignedBytes(delta: number): string {
  return delta > 0 ? `+${delta} B` : `${delta} B`;
}

function configuredAlwaysLoadedCandidates(
  paths: SimResolvedPaths,
  ruleFiles: ReadonlyArray<string>,
): Array<string> {
  return [
    NodePath.join(paths.harnessDir, "AGENTS.md"),
    ...ruleFiles.map((file) =>
      NodePath.resolve(
        paths.harnessDir,
        expandHomeString(expandHarnessFile(file, paths), paths.homeDir),
      ),
    ),
  ];
}

export function measureHarnessWeight(
  state: SimState,
  paths: SimResolvedPaths,
  ruleFiles: ReadonlyArray<string> = [],
): SimHarnessWeightSummary {
  const alwaysPaths = resolveAlwaysLoadedRuleFiles(paths, ruleFiles);
  const alwaysKeys = new Set<string>();
  const files: Array<SimHarnessFileWeight> = [];
  let totalBytes = 0;
  let totalEstimatedTokens = 0;

  for (const filePath of alwaysPaths) {
    const canonical = canonicalHarnessFile(filePath, paths);
    alwaysKeys.add(canonical);
    alwaysKeys.add(safeRealpath(filePath));
    const text = readUtf8(filePath);
    if (text === undefined) continue;
    const bytes = Buffer.byteLength(text, "utf8");
    const estimatedTokens = estimateTokens(text);
    files.push({ file: canonical, bytes, estimatedTokens });
    totalBytes += bytes;
    totalEstimatedTokens += estimatedTokens;
  }

  let alwaysLoadedLiveRules = 0;
  let onDemandLiveRules = 0;
  for (const problem of state.problems) {
    for (const attempt of problem.attempts) {
      if (!attempt.live) continue;
      const primary = attempt.files[0];
      if (!primary) {
        onDemandLiveRules += 1;
        continue;
      }
      const expanded = NodePath.resolve(
        paths.harnessDir,
        expandHomeString(expandHarnessFile(primary, paths), paths.homeDir),
      );
      if (alwaysKeys.has(primary) || alwaysKeys.has(safeRealpath(expanded))) {
        alwaysLoadedLiveRules += 1;
      } else {
        onDemandLiveRules += 1;
      }
    }
  }

  return {
    files,
    totalBytes,
    totalEstimatedTokens,
    alwaysLoadedLiveRules,
    onDemandLiveRules,
  };
}

export function renderHarnessWeightLines(summary: SimHarnessWeightSummary): Array<string> {
  if (summary.files.length === 0) {
    return [
      "- Always-loaded rule files: none (0 B)",
      `- Live rules: ${summary.alwaysLoadedLiveRules} in always-loaded files, ${summary.onDemandLiveRules} in on-demand files/hooks`,
    ];
  }
  return [
    `- Always-loaded rule files: ${pluralize(summary.files.length, "file")}, ${formatHarnessBytes(summary.totalBytes)}, ~${summary.totalEstimatedTokens} tokens`,
    ...summary.files.map(
      (entry) =>
        `  - ${entry.file}: ${formatHarnessBytes(entry.bytes)}, ~${entry.estimatedTokens} tokens`,
    ),
    `- Live rules: ${summary.alwaysLoadedLiveRules} in always-loaded files, ${summary.onDemandLiveRules} in on-demand files/hooks`,
  ];
}

export function formatHarnessWeightSummaryLine(summary: SimHarnessWeightSummary): string {
  return `harness weight: ${pluralize(summary.files.length, "always-loaded file")} (${formatHarnessBytes(summary.totalBytes)}, ~${summary.totalEstimatedTokens} tokens); ${summary.alwaysLoadedLiveRules} always-loaded vs ${summary.onDemandLiveRules} on-demand live rules`;
}

export function describeHarnessWeightChange(input: {
  readonly state: SimState;
  readonly paths: SimResolvedPaths;
  readonly ruleFiles?: ReadonlyArray<string> | undefined;
  readonly file: string;
  readonly absolutePath: string;
  readonly beforeText: string | null;
  readonly afterText: string;
}): string {
  const ruleFiles = input.ruleFiles ?? [];
  const base = measureHarnessWeight(input.state, input.paths, ruleFiles);
  const targetReal = safeRealpath(input.absolutePath);
  const candidateReals = new Set(
    configuredAlwaysLoadedCandidates(input.paths, ruleFiles).map(safeRealpath),
  );
  const candidateCanonicals = new Set(
    configuredAlwaysLoadedCandidates(input.paths, ruleFiles).map((candidate) =>
      canonicalHarnessFile(candidate, input.paths),
    ),
  );
  const isAlwaysLoaded = candidateReals.has(targetReal) || candidateCanonicals.has(input.file);
  const beforeBytes = Buffer.byteLength(input.beforeText ?? "", "utf8");
  const afterBytes = Buffer.byteLength(input.afterText, "utf8");
  const deltaBytes = afterBytes - beforeBytes;

  if (!isAlwaysLoaded) {
    return `harness weight: ${formatSignedBytes(deltaBytes)} in an on-demand file (${input.file}: ${formatHarnessBytes(afterBytes)}; always-loaded total unchanged at ${formatHarnessBytes(base.totalBytes)}, ~${base.totalEstimatedTokens} tokens)`;
  }

  const existing = base.files.find((entry) => entry.file === input.file);
  const afterTokens = estimateTokens(input.afterText);
  const afterTotalBytes = base.totalBytes - (existing?.bytes ?? 0) + afterBytes;
  const afterTotalTokens =
    base.totalEstimatedTokens - (existing?.estimatedTokens ?? 0) + afterTokens;
  return `harness weight: ${formatSignedBytes(deltaBytes)} in an always-loaded file (${input.file}: ${formatHarnessBytes(afterBytes)}; always-loaded total ${formatHarnessBytes(afterTotalBytes)}, ~${afterTotalTokens} tokens)`;
}
