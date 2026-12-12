import { useEffect, useRef, useState } from "react";
import type { Project, RuntimeRun } from "../types";
import {
  cancelRuntimeRun,
  inspectRuntimeRun,
  mergeRuntimePage,
  nextRuntimeCursor,
  RUNTIME_STATUS_LABELS,
  redactRuntimeText,
  runtimeTerminal,
  startRuntimeRun,
} from "../rehearsal-api";
import "./RehearsalPanel.css";

const raw = (value: unknown) =>
  redactRuntimeText(
    typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "未知"
  );

export function RehearsalPanel({ project }: { project: Project | null }) {
  const [run, setRun] = useState<RuntimeRun | null>(null);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [polling, setPolling] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const generation = useRef(0);
  const activeRun = useRef<RuntimeRun | null>(null);
  const startPending = useRef(false);
  const cursor = useRef({ afterSequence: 0, logOffset: 0 });

  useEffect(() => {
    generation.current++;
    activeRun.current = null;
    startPending.current = false;
    cursor.current = { afterSequence: 0, logOffset: 0 };
    setRun(null);
    setStarting(false);
    setCancelling(false);
    setPolling(false);
    setError("");
    return () => {
      generation.current++;
      const owned = activeRun.current;
      if (owned && !runtimeTerminal(owned.executionStatus)) {
        void cancelRuntimeRun(owned.projectId, owned.runId).catch(() => {});
      }
    };
  }, [project?.id]);

  const runId = run?.runId;
  useEffect(() => {
    const initial = activeRun.current;
    if (!initial || !runId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const requestGeneration = generation.current;
    const poll = async () => {
      setPolling(true);
      try {
        const page = await inspectRuntimeRun(
          initial.projectId,
          runId,
          cursor.current
        );
        if (stopped || generation.current !== requestGeneration) return;
        cursor.current = nextRuntimeCursor(cursor.current, page);
        const merged = mergeRuntimePage(activeRun.current, page);
        activeRun.current = merged;
        setRun(merged);
        const finished = runtimeTerminal(page.executionStatus);
        if (finished) setCancelling(false);
        if (finished && !page.hasMore && !page.logs.hasMore) {
          setPolling(false);
          return;
        }
        timer = setTimeout(
          () => void poll(),
          page.hasMore || page.logs.hasMore ? 50 : 800
        );
      } catch (cause) {
        if (stopped || generation.current !== requestGeneration) return;
        setError(
          `读取任务失败，可重试继续观察：${
            cause instanceof Error ? cause.message : String(cause)
          }`
        );
        setPolling(false);
      }
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [runId, retry]);

  const start = async () => {
    if (
      !project ||
      startPending.current ||
      (run && !runtimeTerminal(run.executionStatus))
    )
      return;
    startPending.current = true;
    const requestGeneration = generation.current;
    setStarting(true);
    setError("");
    try {
      const next = await startRuntimeRun(project);
      // A project switch can happen while startup is in flight. Never leave its server running.
      if (generation.current !== requestGeneration) {
        if (!runtimeTerminal(next.executionStatus))
          void cancelRuntimeRun(next.projectId, next.runId).catch(() => {});
        return;
      }
      cursor.current = nextRuntimeCursor(
        { afterSequence: 0, logOffset: 0 },
        next
      );
      const merged = mergeRuntimePage(null, next);
      activeRun.current = merged;
      setRun(merged);
    } catch (cause) {
      if (generation.current === requestGeneration)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (generation.current === requestGeneration) {
        startPending.current = false;
        setStarting(false);
      }
    }
  };

  const cancel = async () => {
    if (!run || cancelling || runtimeTerminal(run.executionStatus)) return;
    const requestGeneration = generation.current;
    setCancelling(true);
    setError("");
    try {
      const result = await cancelRuntimeRun(run.projectId, run.runId);
      if (generation.current !== requestGeneration) return;
      // Cancellation can race completion; trust backend status, not the click.
      // Drain evidence with our cursors, not the cancel response's offset zero.
      const current = activeRun.current;
      if (current?.runId === result.runId) {
        const updated = {
          ...current,
          executionStatus: result.executionStatus,
          status: result.status,
          error: result.error,
        };
        activeRun.current = updated;
        setRun(updated);
      }
      setCancelling(!runtimeTerminal(result.executionStatus));
      setRetry((value) => value + 1);
    } catch (cause) {
      if (generation.current === requestGeneration) {
        setError(cause instanceof Error ? cause.message : String(cause));
        setCancelling(false);
      }
    }
  };

  const active = run && !runtimeTerminal(run.executionStatus);
  const blocks =
    run?.trace.filter((entry) => entry.event === "block_observation") || [];
  return (
    <div className="runtime-panel" data-testid="runtime-panel">
      <p className="runtime-disclaimer">
        在匹配版本的服务端隔离副本中运行 40 个自然
        tick；不启动原始服务端、不改项目，默认不导入实体。动画预览与演练互相独立。
      </p>
      <div className="runtime-actions">
        <button
          type="button"
          className="primary-button"
          disabled={!project || starting || Boolean(active)}
          onClick={() => void start()}
        >
          {starting ? "创建任务…" : "开始真实演练"}
        </button>
        {active && (
          <button
            type="button"
            disabled={cancelling}
            onClick={() => void cancel()}
          >
            {cancelling ? "正在取消…" : "取消演练"}
          </button>
        )}
      </div>
      <p className="runtime-disclaimer">
        需已安装精确版本的 Java / BDS 运行时；Bedrock 还需认证观测插件。Java
        RCON 仅提供实际命令与 NBT /
        游戏时间证据，不承诺完整方块观测。切换项目会取消本页未完成任务。
      </p>
      {error && (
        <div className="runtime-error" role="alert">
          <p>{redactRuntimeText(error)}</p>
          {run && (
            <button
              type="button"
              onClick={() => {
                setError("");
                setRetry((value) => value + 1);
              }}
            >
              重试读取任务
            </button>
          )}
        </div>
      )}
      {run && (
        <>
          <div
            className="runtime-state"
            data-status={run.executionStatus}
            role="status"
          >
            <strong>{RUNTIME_STATUS_LABELS[run.executionStatus]}</strong>
            <span>{polling ? "正在读取证据" : "观察已暂停 / 结束"}</span>
          </div>
          <dl className="runtime-meta">
            <dt>任务</dt>
            <dd>
              <code>{run.runId}</code>
            </dd>
            <dt>运行时</dt>
            <dd>
              {run.engineProvenance?.runtime.name || "等待来源信息"}{" "}
              {run.engineProvenance?.gameVersion}
            </dd>
            <dt>快照版本</dt>
            <dd>
              {run.sourceRevision || "等待快照"}
              {run.sourceRevision && run.sourceRevision !== project?.updatedAt
                ? "（项目已更新，本次证据属于旧快照）"
                : ""}
            </dd>
            <dt>观测覆盖</dt>
            <dd>
              {run.observationCompleteness?.scope || "pending"} ·{" "}
              {run.observationCompleteness?.status || "pending"}
            </dd>
            <dt>结论</dt>
            <dd>{run.verdict || "not-evaluated"} · 执行结束不代表测试通过</dd>
          </dl>
          {run.error && (
            <p className="runtime-error" role="alert">
              {redactRuntimeText(run.error)}
            </p>
          )}
          <p className="runtime-disclaimer">
            仅显示服务端返回的真实观测，不推测红石功率、不合成逐 tick
            事件、不作确定性回放或全机制认证。
          </p>
          {!!run.warnings?.length && (
            <details>
              <summary>限制与警告（{run.warnings.length}）</summary>
              <ul>
                {run.warnings.map((warning) => (
                  <li key={warning}>{redactRuntimeText(warning)}</li>
                ))}
              </ul>
            </details>
          )}
          <details open>
            <summary>实际方块状态（{blocks.length}）</summary>
            {!blocks.length ? (
              <p>
                暂无方块观测。未知状态保持未知，Java
                命令证据不等于完整方块状态。
              </p>
            ) : (
              blocks.map((entry, index) => (
                <article key={index}>
                  <strong>
                    tick {entry.tick} · {entry.pos?.join(", ")} ·{" "}
                    {entry.block || "未知方块"}
                  </strong>
                  <pre>{raw(entry.states ?? entry)}</pre>
                </article>
              ))
            )}
          </details>
          <details open={Boolean(run.commands.length)}>
            <summary>实际命令结果（{run.commands.length}）</summary>
            {run.commands.map((entry, index) => (
              <article key={index}>
                <strong>
                  tick {entry.tick} ·{" "}
                  {entry.success === true
                    ? "成功"
                    : entry.success === false
                    ? "失败"
                    : "无成功断言"}
                </strong>
                <pre>
                  {raw(entry.command)}
                  {"\n"}
                  {raw(entry.output ?? entry.message ?? entry)}
                </pre>
              </article>
            ))}
          </details>
          <details>
            <summary>原始事件 / NBT 证据（{run.events.length}）</summary>
            <pre>{raw(run.events)}</pre>
          </details>
          <details open={Boolean(run.error)}>
            <summary>服务端日志（{run.logs.entries.length}）</summary>
            <pre>
              {redactRuntimeText(
                run.logs.entries
                  .map((entry) => `[${entry.at}] ${entry.text}`)
                  .join("\n")
              ) || "暂无日志"}
            </pre>
          </details>
          {(run.traceTruncated || run.logs.truncated) && (
            <p className="runtime-disclaimer">
              证据或界面缓存已达上限，可能截断；不得据此认定完整性。
            </p>
          )}
        </>
      )}
    </div>
  );
}
