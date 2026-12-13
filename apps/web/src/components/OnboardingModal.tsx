import { useEffect, useRef, useState } from "react";
import { usePresence } from "./motion";
import type {
  DownloadSource,
  OnboardingComponentStatus,
  OnboardingInstallRequest,
  OnboardingItemState,
  OnboardingJob,
  OnboardingStatus,
} from "../types";

interface OnboardingModalProps {
  open: boolean;
  status: OnboardingStatus | null;
  loading: boolean;
  loadError: string;
  onClose: () => void;
  onRefresh: () => void;
  onStartInstall: (request: OnboardingInstallRequest) => Promise<void>;
  onCancelJob: (jobId?: string) => Promise<void>;
  onImportApk: (apkPath: string, version: string) => Promise<void>;
}

const STATE_LABELS: Record<OnboardingItemState, string> = {
  ready: "已就绪",
  shared: "共享可用",
  partial: "部分就绪",
  missing: "未安装",
};

function StateBadge({
  state,
  text,
}: {
  state: OnboardingItemState;
  text?: string;
}) {
  return (
    <span className="ob-badge" data-state={state}>
      <i aria-hidden="true" />
      {text || STATE_LABELS[state]}
    </span>
  );
}

function StatusCard({
  title,
  item,
  badgeText,
  extra,
}: {
  title: string;
  item?: OnboardingComponentStatus;
  badgeText?: string;
  extra?: string;
}) {
  const state: OnboardingItemState = item?.state || "missing";
  return (
    <div className="ob-status-card" data-state={state}>
      <div className="ob-status-card-head">
        <strong>{title}</strong>
        <StateBadge state={state} text={badgeText} />
      </div>
      <p>{item?.label || "等待检测"}</p>
      {(item?.detail || extra) && <small>{extra || item?.detail}</small>}
    </div>
  );
}

export function OnboardingModal({
  open,
  status,
  loading,
  loadError,
  onClose,
  onRefresh,
  onStartInstall,
  onCancelJob,
  onImportApk,
}: OnboardingModalProps) {
  const present = usePresence(open, 180);
  const dialogRef = useRef<HTMLDivElement>(null);
  const logEndRef = useRef<HTMLDivElement>(null);

  const [source, setSource] = useState<DownloadSource>("bmclapi");
  const [sourceTouched, setSourceTouched] = useState(false);
  const [javaVersion, setJavaVersion] = useState("1.21.1");
  const [installJavaResources, setInstallJavaResources] = useState(true);
  const [installJavaServer, setInstallJavaServer] = useState(false);
  const [installBedrockServer, setInstallBedrockServer] = useState(false);
  const [installPlugins, setInstallPlugins] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState("");

  const [apkOpen, setApkOpen] = useState(false);
  const [apkPath, setApkPath] = useState("");
  const [apkVersion, setApkVersion] = useState("");
  const [apkBusy, setApkBusy] = useState(false);
  const [apkMessage, setApkMessage] = useState("");
  const [apkError, setApkError] = useState("");

  const job: OnboardingJob | null = status?.job ?? null;
  const isRunning = job?.status === "running";
  const isFailed = job?.status === "failed";
  const isCompleted = job?.status === "completed";

  useEffect(() => {
    if (!status) return;
    if (!sourceTouched && status.defaultSource) {
      setSource(status.defaultSource);
    }
    if (status.recommendedJavaVersion) {
      setJavaVersion((current) => current || status.recommendedJavaVersion);
    }
    setApkVersion((current) =>
      current && status.availableBedrockVersions?.includes(current)
        ? current
        : status.defaultBedrockVersion ||
          status.availableBedrockVersions?.[0] ||
          ""
    );
    if (!isRunning) {
      setInstallJavaResources(status.javaResources.state !== "ready");
    }
  }, [status, sourceTouched, isRunning]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (open) {
      dialogRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    if (job?.logs.length) {
      logEndRef.current?.scrollIntoView({ block: "end" });
    }
  }, [job?.logs.length]);

  if (!present) return null;

  const versionOptions = status?.availableJavaVersions?.length
    ? status.availableJavaVersions
    : [status?.recommendedJavaVersion || "1.21.1", "1.20.1"].filter(
        (v, i, arr) => arr.indexOf(v) === i
      );

  const nothingSelected =
    !installJavaResources &&
    !installJavaServer &&
    !installBedrockServer &&
    !installPlugins;

  const submitInstall = async (overrideSource?: DownloadSource) => {
    if (submitting || isRunning) return;
    const targetSource = overrideSource || source;
    if (overrideSource) {
      setSource(overrideSource);
      setSourceTouched(true);
    }
    const effectiveJavaRes = installJavaResources || nothingSelected;
    setSubmitting(true);
    setActionError("");
    try {
      await onStartInstall({
        source: targetSource,
        javaVersion,
        installJavaResources: effectiveJavaRes,
        installJavaServer,
        installBedrockServer,
        installPlugins,
      });
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async () => {
    setActionError("");
    try {
      await onCancelJob(job?.id);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleImportApk = async () => {
    const trimmed = apkPath.trim();
    if (!trimmed || !apkVersion || apkBusy) return;
    setApkBusy(true);
    setApkError("");
    setApkMessage("");
    try {
      await onImportApk(trimmed, apkVersion);
      setApkMessage(`Bedrock ${apkVersion} APK 已导入并完成解析。`);
      setApkPath("");
    } catch (e) {
      setApkError(e instanceof Error ? e.message : String(e));
    } finally {
      setApkBusy(false);
    }
  };

  const serverSummaryState: OnboardingItemState = (() => {
    if (!status) return "missing";
    const j = status.servers.java.state;
    const b = status.servers.bedrock.state;
    if (j === "ready" && b === "ready") return "ready";
    if (j === "missing" && b === "missing") return "missing";
    return "partial";
  })();

  const serverSummaryItem: OnboardingComponentStatus = {
    state: serverSummaryState,
    label: status
      ? `Java: ${STATE_LABELS[status.servers.java.state]} · Bedrock: ${
          STATE_LABELS[status.servers.bedrock.state]
        }`
      : "等待检测外部演练服务端",
    detail: status
      ? [status.servers.java.detail, status.servers.bedrock.detail]
          .filter(Boolean)
          .join(" / ") || "用于真机演练与插件联调（可选安装）"
      : undefined,
  };

  const bedrockBadgeText = status?.bedrockResources.nativeApkImported
    ? "原生 APK"
    : status?.bedrockResources.sharedFromJava ||
      status?.bedrockResources.state === "shared"
    ? "共享 Java 资源"
    : undefined;

  return (
    <div
      className="ob-backdrop"
      data-visible={open}
      aria-hidden={!open || undefined}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="ob-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ob-title"
        tabIndex={-1}
        data-visible={open}
        inert={!open}
      >
        <header className="ob-header">
          <div>
            <div className="ob-title-row">
              <h2 id="ob-title">Minecraft 资源与环境引导</h2>
              {status && (
                <StateBadge
                  state={status.ready ? "ready" : "missing"}
                  text={status.ready ? "预览资源已就绪" : "需要初始化资源"}
                />
              )}
            </div>
            <p className="ob-subtitle">
              统一收敛管理 <code>{status?.resRoot || ".dynamicx-res"}</code>{" "}
              中的材质资源、外部演练服务端与插件补丁
            </p>
          </div>
          <div className="ob-header-actions">
            <button
              type="button"
              className="icon-button"
              onClick={onRefresh}
              disabled={loading}
              title="重新检测环境"
              aria-label="重新检测环境"
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M20 7V2m0 5h-5M4 17v5m0-5h5m-4-7a8 8 0 0 1 14-5M5 19a8 8 0 0 0 14-5" />
              </svg>
            </button>
            <button
              type="button"
              className="icon-button"
              onClick={onClose}
              title="关闭窗口"
              aria-label="关闭窗口"
            >
              <svg
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="m6 6 12 12M6 18 18 6" />
              </svg>
            </button>
          </div>
        </header>

        <div className="ob-body">
          {loadError && (
            <div className="ob-alert error" role="alert">
              <span>检测环境状态失败：{loadError}</span>
              <button type="button" onClick={onRefresh}>
                重试检测
              </button>
            </div>
          )}

          {actionError && (
            <div className="ob-alert error" role="alert">
              <span>{actionError}</span>
              <button type="button" onClick={() => setActionError("")}>
                关闭
              </button>
            </div>
          )}

          <section className="ob-section" aria-label="当前检测状态">
            <div className="ob-section-title">
              <span>当前环境检测</span>
              {loading && (
                <small className="ob-inline-loading">
                  <span className="spinner" /> 正在扫描 .dynamicx-res
                </small>
              )}
            </div>
            <div className="ob-status-grid">
              <StatusCard
                title="Java 版官方资源"
                item={status?.javaResources}
                extra={
                  status?.javaResources.versions?.length
                    ? `已安装版本：${status.javaResources.versions.join(", ")}`
                    : status?.javaResources.detail
                }
              />
              <StatusCard
                title="Bedrock 版资源"
                item={status?.bedrockResources}
                badgeText={bedrockBadgeText}
              />
              <StatusCard title="演练服务端与插件" item={serverSummaryItem} />
            </div>
          </section>

          <div className="ob-callout">
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="9" />
              <path d="M12 8h.01M11 12h1v4h1" />
            </svg>
            <div>
              <strong>一次获取，双端预览可用</strong>
              <p>
                仅需拉取一份 Java 版官方资源包，DynamicX
                即可通过方块映射同时驱动 <b>Java 版</b> 与 <b>Bedrock 版</b> 3D
                预览，无需费力寻找难以获取的 Bedrock
                APK；如有更高还原需求，下方仍支持手动导入原生 APK。
              </p>
            </div>
          </div>

          <section className="ob-section" aria-label="下载源选择">
            <div className="ob-section-title">
              <span>下载源</span>
              <small>中国大陆网络环境推荐 BMCLAPI 镜像</small>
            </div>
            <div
              className="ob-source-grid"
              role="radiogroup"
              aria-label="下载源选择"
            >
              <button
                type="button"
                role="radio"
                aria-checked={source === "bmclapi"}
                className={
                  "ob-source-card" + (source === "bmclapi" ? " active" : "")
                }
                disabled={isRunning}
                onClick={() => {
                  setSource("bmclapi");
                  setSourceTouched(true);
                }}
              >
                <div className="ob-source-head">
                  <strong>BMCLAPI 国内镜像</strong>
                  <span className="ob-tag recommended">推荐</span>
                </div>
                <small>
                  镜像加速 Mojang / NeoForge
                  资源，适合中国大陆地区稳定高速下载。
                </small>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={source === "official"}
                className={
                  "ob-source-card" + (source === "official" ? " active" : "")
                }
                disabled={isRunning}
                onClick={() => {
                  setSource("official");
                  setSourceTouched(true);
                }}
              >
                <div className="ob-source-head">
                  <strong>官方源</strong>
                  <span className="ob-tag">Official</span>
                </div>
                <small>
                  直连 Mojang / LiteLDev / NeoForge
                  官方服务器，适合海外或代理网络。
                </small>
              </button>
            </div>
          </section>

          <section className="ob-section" aria-label="安装内容选择">
            <div className="ob-section-title">
              <span>选择要获取的内容</span>
              <label className="ob-version-select">
                <span>Java 资源 / 服务端版本</span>
                <select
                  value={javaVersion}
                  disabled={
                    isRunning || (!installJavaResources && !installJavaServer)
                  }
                  onChange={(e) => setJavaVersion(e.target.value)}
                >
                  {versionOptions.map((v) => (
                    <option key={v} value={v}>
                      {v}
                      {v === status?.recommendedJavaVersion ? "（推荐）" : ""}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="ob-option-list">
              <label className="ob-option-item">
                <input
                  type="checkbox"
                  checked={installJavaResources}
                  disabled={isRunning}
                  onChange={(e) => setInstallJavaResources(e.target.checked)}
                />
                <div>
                  <strong>
                    Java 官方资源包（必需，同时支持 Bedrock 预览）
                  </strong>
                  <small>
                    提取官方方块模型与材质到 .dynamicx-res，立即启用双端预览。
                  </small>
                </div>
              </label>
              <label className="ob-option-item">
                <input
                  type="checkbox"
                  checked={installJavaServer}
                  disabled={isRunning}
                  onChange={(e) => setInstallJavaServer(e.target.checked)}
                />
                <div>
                  <strong>Java 外部演练服务端（NeoForge / Forge）</strong>
                  <small>
                    在新目录执行 Java 安装器 --installServer，自动写入
                    eula=true；验证启动文件和依赖库，不启动或认证真实服务端，也不修改已有服务端。
                  </small>
                </div>
              </label>
              <label className="ob-option-item">
                <input
                  type="checkbox"
                  checked={installBedrockServer}
                  disabled={isRunning}
                  onChange={(e) => setInstallBedrockServer(e.target.checked)}
                />
                <div>
                  <strong>Bedrock 外部演练服务端（BDS / LeviLamina）</strong>
                  <small>
                    仅准备受管目录；需自行提供对应版本 BDS / LeviLamina
                    文件，未实际启动前不代表演练通过。
                  </small>
                </div>
              </label>
              <label className="ob-option-item">
                <input
                  type="checkbox"
                  checked={installPlugins}
                  disabled={isRunning}
                  onChange={(e) => setInstallPlugins(e.target.checked)}
                />
                <div>
                  <strong>演练插件（BDS / NeoForge / Forge）</strong>
                  <small>
                    为受管服务端安装匹配版本的 DLL 或
                    JAR。底栏播放时在隔离副本中验证插件并读取方块状态，安装成功不代表握手通过。
                  </small>
                </div>
              </label>
            </div>
          </section>

          {job && job.status !== "idle" && (
            <section
              className="ob-section ob-progress-box"
              aria-label="下载与安装进度"
            >
              <div className="ob-progress-head">
                <div>
                  <strong>
                    {isRunning
                      ? "正在获取并配置环境…"
                      : isCompleted
                      ? "环境初始化完成"
                      : isFailed
                      ? "安装过程遇到错误"
                      : "任务已取消"}
                  </strong>
                  {job.currentStep && <small>{job.currentStep}</small>}
                </div>
                <span className="ob-progress-pct">
                  {Math.round(Math.max(0, Math.min(100, job.progress)))}%
                </span>
              </div>
              <div
                className="ob-progress-track"
                role="progressbar"
                aria-valuenow={Math.round(job.progress)}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className="ob-progress-fill"
                  data-status={job.status}
                  style={{
                    width: `${Math.max(0, Math.min(100, job.progress))}%`,
                  }}
                />
              </div>

              {job.steps.length > 0 && (
                <ul className="ob-step-list">
                  {job.steps.map((step) => (
                    <li key={step.id} data-status={step.status}>
                      <span className="ob-step-icon" aria-hidden="true">
                        {step.status === "running" ? (
                          <span className="spinner" />
                        ) : step.status === "done" ? (
                          "✓"
                        ) : step.status === "error" ? (
                          "!"
                        ) : step.status === "skipped" ? (
                          "–"
                        ) : (
                          "·"
                        )}
                      </span>
                      <span className="ob-step-label">{step.label}</span>
                      {step.detail && (
                        <small className="ob-step-detail">{step.detail}</small>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              {job.error && (
                <div className="ob-alert error" role="alert">
                  <span>{job.error}</span>
                  <div className="ob-alert-actions">
                    <button type="button" onClick={() => void submitInstall()}>
                      重试
                    </button>
                    {job.source === "official" && (
                      <button
                        type="button"
                        onClick={() => void submitInstall("bmclapi")}
                      >
                        改用 BMCLAPI 重试
                      </button>
                    )}
                  </div>
                </div>
              )}

              {job.logs.length > 0 && (
                <details className="ob-logs" open={isRunning || isFailed}>
                  <summary>执行日志（{job.logs.length} 行）</summary>
                  <pre className="ob-log-view">
                    {job.logs.slice(-120).join("\n")}
                    <div ref={logEndRef} />
                  </pre>
                </details>
              )}
            </section>
          )}

          <details
            className="ob-apk-box"
            open={apkOpen}
            onToggle={(e) =>
              setApkOpen((e.currentTarget as HTMLDetailsElement).open)
            }
          >
            <summary>可选：手动导入原生 Bedrock APK</summary>
            <div className="ob-apk-body">
              <p>
                填入正版 Minecraft Bedrock Android APK 的本机路径，并选择与 APK
                一致的版本。版本不会从文件名推测，旧版 APK
                不应标记为最新版；也可跳过并使用 Java 共享资源预览。
              </p>
              <label className="ob-version-select">
                <span>APK 对应 Bedrock 版本</span>
                <select
                  value={apkVersion}
                  disabled={
                    apkBusy ||
                    isRunning ||
                    !status?.availableBedrockVersions?.length
                  }
                  onChange={(e) => setApkVersion(e.target.value)}
                >
                  {!apkVersion && <option value="">等待版本列表</option>}
                  {status?.availableBedrockVersions?.map((version) => (
                    <option key={version} value={version}>
                      {version}
                    </option>
                  ))}
                </select>
              </label>
              <div className="ob-apk-form">
                <input
                  type="text"
                  value={apkPath}
                  disabled={apkBusy || isRunning}
                  onChange={(e) => setApkPath(e.target.value)}
                  placeholder="例如：D:\Downloads\minecraft-bedrock.apk"
                  aria-label="Bedrock APK 本地文件路径"
                />
                <button
                  type="button"
                  className="ob-secondary-btn"
                  disabled={
                    !apkPath.trim() || !apkVersion || apkBusy || isRunning
                  }
                  onClick={() => void handleImportApk()}
                >
                  {apkBusy ? "导入中…" : "导入 APK"}
                </button>
              </div>
              {apkMessage && <p className="ob-apk-ok">{apkMessage}</p>}
              {apkError && <p className="ob-apk-err">{apkError}</p>}
            </div>
          </details>
        </div>

        <footer className="ob-footer">
          <button type="button" className="ob-ghost-btn" onClick={onClose}>
            {isRunning ? "后台继续" : status?.ready ? "完成" : "稍后再说"}
          </button>
          <div className="ob-footer-right">
            {isRunning && (
              <button
                type="button"
                className="ob-secondary-btn"
                onClick={() => void handleCancel()}
              >
                取消任务
              </button>
            )}
            <button
              type="button"
              className="primary-button ob-primary-btn"
              disabled={submitting || isRunning || nothingSelected}
              onClick={() => void submitInstall()}
            >
              {isRunning ? (
                <>
                  <span className="spinner" /> 正在获取中…
                </>
              ) : isFailed ? (
                "重新获取"
              ) : status?.ready ? (
                "更新 / 安装所选项"
              ) : (
                "一键获取并配置"
              )}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
