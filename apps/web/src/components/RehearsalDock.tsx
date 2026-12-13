import { useState } from "react";
import type { Project } from "../types";
import type { RehearsalController } from "../use-rehearsal";
import { RUNTIME_STATUS_LABELS, redactRuntimeText } from "../rehearsal-api";
import "./RehearsalDock.css";

const raw = (value: unknown) =>
  redactRuntimeText(
    typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "未知"
  );

export function RehearsalDock({
  project,
  controller,
}: {
  project: Project | null;
  controller: RehearsalController;
}) {
  const [expanded, setExpanded] = useState(false);
  const { run, starting, cancelling, polling, error } = controller;
  if (!run && !starting && !error) return null;
  const label = starting
    ? "创建演练任务…"
    : cancelling
    ? "正在停止演练…"
    : run
    ? RUNTIME_STATUS_LABELS[run.executionStatus]
    : "无法启动演练";
  const blocks =
    run?.trace.filter((entry) => entry.event === "block_observation") ?? [];
  return (
    <section
      className="rehearsal-dock"
      data-testid="rehearsal-dock"
      data-status={error ? "failed" : run?.executionStatus ?? "starting"}
      aria-label="演练状态与证据"
    >
      <div className="rehearsal-summary">
        <span role="status" aria-live="polite">
          <i className="status-dot ready" />
          {label}
        </span>
        <span className="rehearsal-engine">
          {run?.engineProvenance?.observer?.name ??
            (starting ? "正在匹配服务端插件" : "")}
        </span>
        {run && (
          <span>
            {run.observedTicks ?? 0} / {run.ticks} tick
          </span>
        )}
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls="rehearsal-evidence"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "收起证据" : "查看证据"}
        </button>
      </div>
      {(error || run?.error) && (
        <div className="runtime-error" role="alert">
          {redactRuntimeText(error || run?.error || "")}
          {error && run && (
            <button type="button" onClick={controller.retry}>
              重试读取
            </button>
          )}
        </div>
      )}
      {expanded && (
        <div id="rehearsal-evidence" className="rehearsal-evidence">
          <p>
            在精确版本服务端的隔离副本中演练 40 个自然
            tick；不启动原始服务端、不修改项目、不导入实体。停止即取消本次演练，不提供暂停或确定性步进。
          </p>
          {run && (
            <>
              <dl>
                <dt>任务</dt>
                <dd>
                  <code>{run.runId}</code>
                </dd>
                <dt>运行时</dt>
                <dd>
                  {run.engineProvenance?.runtime.name ?? "等待握手"}{" "}
                  {run.engineProvenance?.gameVersion}
                </dd>
                <dt>快照</dt>
                <dd>
                  {run.sourceRevision ?? "等待快照"}
                  {run.sourceRevision &&
                  run.sourceRevision !== project?.updatedAt
                    ? "（项目已更新，证据属于旧快照）"
                    : ""}
                </dd>
                <dt>覆盖</dt>
                <dd>
                  {run.observationCompleteness?.scope ?? "pending"} ·{" "}
                  {run.observationCompleteness?.status ?? "pending"}
                </dd>
                <dt>结论</dt>
                <dd>
                  {run.verdict ?? "not-evaluated"} · 执行结束不等于测试通过
                </dd>
              </dl>
              <p>
                {polling ? "正在读取服务端证据" : "证据读取已结束 / 暂停"}
                。只展示实际回传，不推测红石功率或补造事件。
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
                {blocks.length ? (
                  blocks.map((entry, index) => (
                    <article key={index}>
                      <strong>
                        tick {entry.tick} · {entry.pos?.join(", ")} ·{" "}
                        {entry.block ?? "未知方块"}
                      </strong>
                      <pre>{raw(entry.states ?? entry)}</pre>
                    </article>
                  ))
                ) : (
                  <p>尚无方块观测；未知状态保持未知。</p>
                )}
              </details>
              <details>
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
                <summary>原始事件 / NBT（{run.events.length}）</summary>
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
                <p>证据或界面缓存已达上限，不能据此认定完整性。</p>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
