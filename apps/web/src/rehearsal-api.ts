import { post } from "./api";
import type {
  Project,
  RuntimeExecutionStatus,
  RuntimeRun,
  RuntimeTraceEntry,
} from "./types";

export const RUNTIME_STATUS_LABELS: Record<RuntimeExecutionStatus, string> = {
  queued: "排队中",
  preparing: "准备隔离副本",
  starting: "启动中",
  loading: "加载世界",
  running: "实际运行中",
  collecting: "收集证据",
  completed: "执行已结束",
  failed: "执行失败",
  cancelled: "已取消",
  interrupted: "已中断",
};

export function runtimeTerminal(status: RuntimeExecutionStatus) {
  return ["completed", "failed", "cancelled", "interrupted"].includes(status);
}

export function redactRuntimeText(value: string): string {
  return value
    .replace(/(https?:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, "$1[REDACTED]@")
    .replace(/\bBearer\s+[^\s\"',;]+/gi, "Bearer [REDACTED]")
    .replace(
      /(\b(?:[\w.-]*(?:token|password|secret)|authorization|proxy-authorization)\b[\"']?\s*[:=]\s*[\"']?)[^\s\"',;}\]]+/gi,
      "$1[REDACTED]"
    );
}

function requireRuntime(
  run: RuntimeRun,
  projectId: string,
  runId?: string,
  logOffset = 0
): RuntimeRun {
  if (
    !run ||
    run.fidelity !== "runtime" ||
    !run.runId ||
    run.projectId !== projectId ||
    (runId && run.runId !== runId) ||
    !Object.hasOwn(RUNTIME_STATUS_LABELS, run.executionStatus) ||
    !Array.isArray(run.events) ||
    !Array.isArray(run.trace) ||
    !Array.isArray(run.commands) ||
    !Array.isArray(run.logs?.entries)
  ) {
    throw new Error(
      "后端未返回本项目的真实运行时任务；旧逻辑子集结果不能作为演练证据，请更新服务端。"
    );
  }
  return { ...run, logs: { ...run.logs, offset: logOffset } };
}

export async function startRuntimeRun(project: Project) {
  const { result } = await post<{ result: RuntimeRun }>("/api/tools/dry_run", {
    projectId: project.id,
    expectedUpdatedAt: project.updatedAt,
    ticks: 40,
    inputs: [],
    wait: false,
    includeEntities: false,
    requirePlugin: true,
  });
  return requireRuntime(result, project.id);
}

export interface RuntimeCursor {
  afterSequence: number;
  logOffset: number;
}

export async function inspectRuntimeRun(
  projectId: string,
  runId: string,
  cursor: RuntimeCursor
) {
  const { result } = await post<{ result: RuntimeRun }>(
    "/api/tools/dry_run_inspect",
    {
      projectId,
      runId,
      ...cursor,
      limit: 100,
    }
  );
  return requireRuntime(result, projectId, runId, cursor.logOffset);
}

export async function cancelRuntimeRun(projectId: string, runId: string) {
  const { result } = await post<{ result: RuntimeRun }>(
    "/api/tools/dry_run_cancel",
    { projectId, runId }
  );
  return requireRuntime(result, projectId, runId);
}

export function nextRuntimeCursor(
  cursor: RuntimeCursor,
  page: RuntimeRun
): RuntimeCursor {
  return {
    afterSequence: Math.max(
      cursor.afterSequence,
      page.nextAfterSequence ?? 0,
      ...page.events.map((event) => event.sequence)
    ),
    logOffset: Math.max(
      cursor.logOffset,
      page.logs.nextOffset ??
        (page.logs.offset ?? cursor.logOffset) + page.logs.entries.length
    ),
  };
}

// Sequence IDs preserve legitimate repeated commands; JSON content is not an identity.
export function mergeRuntimePage(
  previous: RuntimeRun | null,
  page: RuntimeRun
): RuntimeRun {
  const sameRun =
    previous?.runId === page.runId && previous.projectId === page.projectId;
  const prior = sameRun ? previous : null;
  const lastSequence = Math.max(
    prior?.nextAfterSequence ?? 0,
    ...(prior?.events.map((event) => event.sequence) ?? [0])
  );
  const sequences = new Set<number>();
  const freshEvents = page.events.filter((event) => {
    if (event.sequence <= lastSequence || sequences.has(event.sequence))
      return false;
    sequences.add(event.sequence);
    return true;
  });
  const freshEvidence = (entries: RuntimeTraceEntry[]) =>
    entries.filter((entry) =>
      typeof entry.eventSequence === "number"
        ? sequences.has(entry.eventSequence)
        : !page.events.length || freshEvents.length > 0
    );
  const trace = [...(prior?.trace ?? []), ...freshEvidence(page.trace)];
  const commands = [
    ...(prior?.commands ?? []),
    ...freshEvidence(page.commands),
  ];
  const events = [...(prior?.events ?? []), ...freshEvents];
  const previousLogEnd =
    (prior?.logs.offset ?? 0) + (prior?.logs.entries.length ?? 0);
  const pageOffset = page.logs.offset ?? previousLogEnd;
  const entries = [
    ...(prior?.logs.entries ?? []),
    ...page.logs.entries.slice(Math.max(0, previousLogEnd - pageOffset)),
  ];
  const logEnd = Math.max(
    previousLogEnd,
    pageOffset + page.logs.entries.length
  );
  return {
    ...page,
    // Inspect returns page-local metrics, including zero on later log-only pages.
    observedTicks: Math.max(prior?.observedTicks ?? 0, page.observedTicks ?? 0),
    blockObservation:
      page.blockObservation?.status === "pending" && prior?.blockObservation
        ? prior.blockObservation
        : page.blockObservation,
    trace: trace.slice(-1000),
    commands: commands.slice(-500),
    events: events.slice(-1000),
    nextAfterSequence: Math.max(
      lastSequence,
      page.nextAfterSequence ?? 0,
      ...sequences
    ),
    logs: {
      ...page.logs,
      offset: logEnd - Math.min(entries.length, 500),
      truncated: Boolean(
        prior?.logs.truncated || page.logs.truncated || entries.length > 500
      ),
      entries: entries.slice(-500),
    },
    traceTruncated:
      prior?.traceTruncated ||
      page.traceTruncated ||
      trace.length > 1000 ||
      commands.length > 500 ||
      events.length > 1000,
    warnings: [
      ...new Set([...(prior?.warnings || []), ...(page.warnings || [])]),
    ],
  };
}
