import type {
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2WorkflowAgent,
  ThreadId,
} from "@t3tools/contracts";
import { copySorted } from "@t3tools/shared/Array";
import * as DateTime from "effect/DateTime";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { formatSubagentDisplayTitle } from "./subagentDisplay.ts";
import { isoFromEpochMillis, promptTitle, type RuntimeSubagent } from "./subagentRuntime.ts";
import { resolveActiveThreadRun } from "./threadWorkflows.ts";

type Projection = Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "messages" | "plans" | "subagents"
>;

export type TaskGraphStatus = "pending" | "running" | "completed" | "failed" | "stopped";

export interface TaskGraphNode {
  readonly id: string;
  readonly kind: "prompt" | "step" | "agent" | "phase";
  readonly label: string;
  readonly status: TaskGraphStatus;
  readonly children: ReadonlyArray<TaskGraphNode>;
  /** Share of finished leaves below this node, 0 to 1; 1 for a finished leaf. */
  readonly progress: number;
  /** Leaves below this node; 0 for a leaf, which has nothing to count. */
  readonly leafCount: number;
  readonly completedLeafCount: number;
  /** What a working agent last reported doing. */
  readonly activity: string | null;
  /** The thread a delegated agent works in. */
  readonly childThreadId: ThreadId | null;
  /** When it started and ended; null for a step, which records neither. */
  readonly timing: Pick<RuntimeSubagent, "status" | "startedAt" | "completedAt"> | null;
}

const RUN_STATUS: Record<OrchestrationV2Run["status"], TaskGraphStatus> = {
  preparing: "running",
  queued: "pending",
  starting: "running",
  running: "running",
  waiting: "running",
  completed: "completed",
  interrupted: "stopped",
  failed: "failed",
  cancelled: "stopped",
  rolled_back: "stopped",
};

const SUBAGENT_STATUS: Record<OrchestrationV2Subagent["status"], TaskGraphStatus> = {
  pending: "pending",
  running: "running",
  waiting: "running",
  // An idle agent finished its turn and only waits to be addressed again.
  idle: "completed",
  completed: "completed",
  failed: "failed",
  cancelled: "stopped",
  interrupted: "stopped",
};

const WORKFLOW_AGENT_STATUS: Record<OrchestrationV2WorkflowAgent["state"], TaskGraphStatus> = {
  queued: "pending",
  running: "running",
  completed: "completed",
  failed: "failed",
};

function node(
  input: Pick<TaskGraphNode, "id" | "kind" | "label" | "children"> &
    Partial<Pick<TaskGraphNode, "status" | "activity" | "childThreadId" | "timing">>,
): TaskGraphNode {
  const leaves = collectLeaves(input.children);
  const completedLeafCount = leaves.filter((leaf) => leaf.status === "completed").length;
  const status = input.status ?? statusFromChildren(input.children);
  return {
    activity: null,
    childThreadId: null,
    timing: null,
    ...input,
    status,
    progress:
      leaves.length === 0 ? (status === "completed" ? 1 : 0) : completedLeafCount / leaves.length,
    leafCount: leaves.length,
    completedLeafCount,
  };
}

/** A grouping node without a status of its own reads as its children's state. */
function statusFromChildren(children: ReadonlyArray<TaskGraphNode>): TaskGraphStatus {
  if (children.some((child) => child.status === "running")) return "running";
  if (children.every((child) => child.status === "completed")) return "completed";
  if (children.some((child) => child.status === "failed")) return "failed";
  if (children.every((child) => child.status === "pending")) return "pending";
  if (children.some((child) => child.status === "pending")) return "running";
  return "stopped";
}

function collectLeaves(nodes: ReadonlyArray<TaskGraphNode>): TaskGraphNode[] {
  return nodes.flatMap((child) =>
    child.children.length === 0 ? [child] : collectLeaves(child.children),
  );
}

function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ""
  );
}

function workflowChildren(subagent: OrchestrationV2Subagent): TaskGraphNode[] {
  const workflow = subagent.workflow;
  if (workflow === undefined) return [];
  const agentNode = (agent: OrchestrationV2WorkflowAgent) =>
    node({
      id: `${subagent.id}:agent:${agent.index}`,
      kind: "agent",
      label: agent.label,
      status: WORKFLOW_AGENT_STATUS[agent.state],
      children: [],
      timing: {
        status: agent.state === "queued" ? "pending" : agent.state,
        startedAt: isoFromEpochMillis(agent.startedAt),
        completedAt:
          isoFromEpochMillis(agent.completedAt) ??
          (agent.startedAt !== undefined && agent.durationMs !== undefined
            ? isoFromEpochMillis(agent.startedAt + agent.durationMs)
            : null),
      },
    });
  const agents = copySorted(workflow.agents, (a, b) => a.index - b.index);
  if (workflow.phases.length === 0) return agents.map(agentNode);
  const phased = copySorted(workflow.phases, (a, b) => a.index - b.index).flatMap((phase) => {
    const members = agents.filter((agent) => agent.phaseIndex === phase.index);
    return members.length === 0
      ? []
      : [
          node({
            id: `${subagent.id}:phase:${phase.index}`,
            kind: "phase",
            label: phase.title,
            children: members.map(agentNode),
          }),
        ];
  });
  const phaseIndexes = new Set(workflow.phases.map((phase) => phase.index));
  const unphased = agents.filter(
    (agent) => agent.phaseIndex === undefined || !phaseIndexes.has(agent.phaseIndex),
  );
  return [...phased, ...unphased.map(agentNode)];
}

function startOrder(subagent: OrchestrationV2Subagent): number {
  return DateTime.toEpochMillis(subagent.startedAt ?? subagent.updatedAt);
}

/**
 * The newest turn as a tree: the prompt, the agent's to-do steps, and the agents it started.
 * Agents nest under the agent that started them, and a workflow under its phases.
 * Null only before the thread's first turn starts; a turn without steps or agents is the prompt alone.
 */
export function deriveTaskGraph(
  projection: Projection,
  resolve: MFunctionType = mFallback,
): TaskGraphNode | null {
  const run =
    resolveActiveThreadRun(projection) ??
    projection.runs.reduce<OrchestrationV2Run | null>(
      (latest, candidate) =>
        candidate.startedAt !== null &&
        candidate.status !== "rolled_back" &&
        (latest === null || candidate.ordinal > latest.ordinal)
          ? candidate
          : latest,
      null,
    );
  if (run === null) return null;

  const runStatus = RUN_STATUS[run.status];
  const runEnded = runStatus !== "running" && runStatus !== "pending";
  const todo = projection.plans.findLast(
    (plan) => plan.runId === run.id && plan.kind === "todo_list" && plan.status !== "superseded",
  );
  const steps =
    todo?.kind === "todo_list"
      ? todo.steps.map((step) =>
          node({
            id: `step:${step.id}`,
            kind: "step",
            label: step.text,
            // Providers leave the last step running when a turn is stopped.
            status: runEnded && step.status === "running" ? runStatus : step.status,
            children: [],
          }),
        )
      : [];

  const subagents = copySorted(
    projection.subagents.filter((subagent) => subagent.runId === run.id),
    (a, b) => startOrder(a) - startOrder(b) || a.id.localeCompare(b.id),
  );
  const subagentIds = new Set<string>(subagents.map((subagent) => subagent.id));
  const agentNode = (subagent: OrchestrationV2Subagent): TaskGraphNode =>
    node({
      id: subagent.id,
      kind: "agent",
      label: formatSubagentDisplayTitle(subagent.title ?? promptTitle(firstLine(subagent.prompt))),
      status: SUBAGENT_STATUS[subagent.status],
      activity:
        SUBAGENT_STATUS[subagent.status] === "running"
          ? subagent.progress?.replace(/\s+/gu, " ").trim() || null
          : null,
      childThreadId: subagent.childThreadId,
      timing: {
        status: subagent.status,
        startedAt: subagent.startedAt === null ? null : DateTime.formatIso(subagent.startedAt),
        completedAt:
          subagent.completedAt === null ? null : DateTime.formatIso(subagent.completedAt),
      },
      children: [
        ...workflowChildren(subagent),
        ...subagents.filter((child) => child.parentNodeId === subagent.id).map(agentNode),
      ],
    });
  const agents = subagents
    .filter((subagent) => !subagentIds.has(subagent.parentNodeId))
    .map(agentNode);

  const children = [...steps, ...agents];

  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  return node({
    id: run.id,
    kind: "prompt",
    label:
      (message === undefined || message.workflowScript
        ? ""
        : promptTitle(firstLine(message.text))) ||
      resolve(msg("Prompt", { $context: "the message that started the current turn" })),
    status: runStatus,
    children,
    timing: {
      status: runEnded ? "completed" : "running",
      startedAt: run.startedAt === null ? null : DateTime.formatIso(run.startedAt),
      completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
    },
  });
}
