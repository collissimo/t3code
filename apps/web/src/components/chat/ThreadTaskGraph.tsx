import {
  deriveTaskGraph,
  type TaskGraphNode,
  type TaskGraphStatus,
} from "@t3tools/client-runtime/state/task-graph";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { CheckIcon, XIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { useQuietThreadProjection, useThreadShell } from "../../state/entities";
import { AgentElapsed } from "./AgentElapsed";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const STATUS_LABEL = {
  pending: msg("Not started"),
  running: msg("Working"),
  completed: msg("Done"),
  failed: msg("Failed"),
  stopped: msg("Stopped"),
} satisfies Record<TaskGraphStatus, ReturnType<typeof msg>>;

/** The current turn as an outline: the prompt, its to-do steps, and the agents it started. */
export function ThreadTaskGraph({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const m = useMessages();
  const structure = useQuietThreadProjection({ environmentId, threadId });
  const root = structure === null ? null : deriveTaskGraph(structure.projection, m);
  if (root === null) return null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-task-graph-heading"
      title={gt("Task progress")}
      showHeading={false}
    >
      <div className="flex flex-col gap-1 px-2.5 py-1 text-xs">
        <TaskRow node={root} environmentId={environmentId} />
        {root.children.length > 0 ? (
          <ul className="-mr-1 flex max-h-[min(24rem,45vh)] flex-col overflow-y-auto pr-1">
            {root.children.map((child) => (
              <TaskItem key={child.id} node={child} environmentId={environmentId} />
            ))}
          </ul>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

function TaskItem({
  node,
  environmentId,
}: {
  readonly node: TaskGraphNode;
  readonly environmentId: EnvironmentId;
}) {
  return (
    <li>
      <TaskRow node={node} environmentId={environmentId} />
      {node.children.length > 0 ? (
        // The guide line runs down from the middle of the parent's status dot.
        <ul className="ml-[6.5px] flex flex-col border-l border-border/65 pl-2.5">
          {node.children.map((child) => (
            <TaskItem key={child.id} node={child} environmentId={environmentId} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function TaskRow({
  node,
  environmentId,
}: {
  readonly node: TaskGraphNode;
  readonly environmentId: EnvironmentId;
}) {
  const m = useMessages();
  const running = node.status === "running";
  const activity =
    running && node.activity !== null ? (
      <Activity text={node.activity} />
    ) : running && node.childThreadId !== null ? (
      <ChildThreadActivity environmentId={environmentId} threadId={node.childThreadId} />
    ) : null;
  // A finished node's check mark already says what a full bar would.
  const progress =
    node.leafCount > 0 && node.status !== "completed" ? <Progress node={node} /> : null;
  return (
    <div className="flex flex-col gap-1 py-1">
      <div className="flex min-w-0 items-start gap-2">
        <span className="flex h-4 shrink-0 items-center">
          <StatusDot status={node.status} />
          <span className="sr-only">{m(STATUS_LABEL[node.status])}</span>
        </span>
        <span
          className={cn(
            "line-clamp-2 min-w-0 flex-1 leading-4 wrap-anywhere",
            node.status === "pending" ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {node.label}
        </span>
        {node.timing !== null ? (
          <span className="shrink-0 leading-4 text-muted-foreground">
            <AgentElapsed agent={node.timing} />
          </span>
        ) : null}
      </div>
      {activity !== null || progress !== null ? (
        // Indented past the status dot, so both sit under the label.
        <div className="flex min-w-0 flex-col gap-1 pl-5.5 empty:hidden">
          {activity}
          {progress}
        </div>
      ) : null}
    </div>
  );
}

function Activity({ text }: { readonly text: string }) {
  return <span className="line-clamp-2 leading-4 wrap-anywhere text-muted-foreground">{text}</span>;
}

/** A delegated agent reports no activity of its own; its thread's latest reply stands in. */
function ChildThreadActivity({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const message = useThreadShell({ environmentId, threadId })?.source.latestVisibleMessage;
  if (!message || message.role !== "assistant") return null;
  const text = message.text
    .split("\n")
    .findLast((line) => line.trim().length > 0)
    ?.trim();
  return text ? <Activity text={text} /> : null;
}

function Progress({ node }: { readonly node: TaskGraphNode }) {
  const gt = useGT();
  const percent = Math.round(node.progress * 100);
  const label = gt("{done} of {total} done", {
    done: node.completedLeafCount,
    total: node.leafCount,
  });
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={node.leafCount}
      aria-valuenow={node.completedLeafCount}
      className="flex h-4 items-center gap-2"
    >
      <span className="h-[3px] min-w-0 flex-1 overflow-hidden rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20">
        <span
          className={cn(
            "block h-full rounded-full transition-[width] duration-300",
            node.status === "failed" ? "bg-destructive" : "bg-success",
          )}
          style={{ width: `${percent}%` }}
        />
      </span>
      <span className="w-8 shrink-0 text-right text-2xs font-medium text-muted-foreground tabular-nums">
        {percent}%
      </span>
    </div>
  );
}

function StatusDot({ status }: { readonly status: TaskGraphStatus }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-3.5 shrink-0 items-center justify-center rounded-full",
        status === "completed" && "bg-success text-background",
        status === "running" && "bg-warning/20 ring-2 ring-warning ring-inset",
        status === "pending" && "border border-dashed border-muted-foreground/70",
        status === "failed" && "bg-destructive text-background",
        status === "stopped" && "bg-muted-foreground/45",
      )}
    >
      {status === "completed" ? <CheckIcon className="size-2" strokeWidth={4} /> : null}
      {status === "failed" ? <XIcon className="size-2" strokeWidth={4} /> : null}
      {status === "running" ? <span className="size-1 rounded-full bg-warning" /> : null}
    </span>
  );
}
