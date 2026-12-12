import { ProjectBadges } from "./project-badges";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { get, post } from "./api";
import { Viewport } from "./Viewport";
import type { ViewportHandle } from "./Viewport";
import type {
  Addon,
  Block,
  JavaMod,
  Preview,
  ProjectSummary,
  Vec3,
  LogicRun,
  OnboardingInstallRequest,
  OnboardingStatus,
} from "./types";
import {
  formatEditionLabel,
  formatLoaderName,
  resolveProjectEdition,
  shortName,
} from "./types";
import { hasBlockStates, hasMeaningfulNbt } from "./inspector";
import { Select } from "./components/Select";
import { Collapsible } from "./components/Collapsible";
import { Message } from "./components/Message";
import { Range } from "./components/Range";
import { usePresence } from "./components/motion";
import { OnboardingModal } from "./components/OnboardingModal";
import {
  cancelOnboardingJob,
  fetchOnboardingStatus,
  importBedrockApk,
  startOnboardingInstall,
} from "./onboarding-api";

function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const paths: Record<string, string> = {
    play: "m8 4 12 8-12 8V4Z",
    pause: "M8 4v16M16 4v16",
    cube: "M12 3 3 8v9l9 5 9-5V8L12 3Zm0 9L3 8m9 4 9-4m-9 4v10M7.5 5.5l9 5",
    fit: "M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5M8 8h8v8H8z",
    close: "m6 6 12 12M6 18 18 6",
    layers: "m12 3 10 5-10 5L2 8l10-5ZM2 12l10 5 10-5M2 16l10 5 10-5",
    folder: "M3 6h7l2 3h9v11H3V6Z",
    warning: "m12 3 10 18H2L12 3Zm0 5v6m0 3v1",
    panel: "M3 4h18v16H3V4Zm11 0v16m3-12h2m-2 4h2",
    pin: "M12 22s7-8 7-13A7 7 0 0 0 5 9c0 5 7 13 7 13Zm0-10a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
    region: "M3 3h6v6H3V3Zm12 12h6v6h-6v-6ZM9 6h12v9M6 9v12h9",
    image: "M3 4h18v16H3V4Zm0 12 5-5 5 5 4-4 4 4M16 8h.01",
    check: "m5 12 4 4L19 6",
    refresh:
      "M20 7V2m0 5h-5M4 17v5m0-5h5m-4-7a8 8 0 0 1 14-5M5 19a8 8 0 0 0 14-5",
    plus: "M12 5v14M5 12h14",
    resources:
      "M12 3v11m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2",
  };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name] || paths.cube} />
    </svg>
  );
}
interface Annotation {
  id: string;
  kind: "block" | "region";
  from: Vec3;
  to?: Vec3;
  text?: string;
  createdAt?: string;
}
interface Asset {
  id: string;
  name: string;
  scope?: string;
  description?: string;
  tags?: string[];
  blockCount?: number;
  size?: number | Vec3;
  createdAt?: string;
}
interface ReferenceImage {
  id: string;
  name: string;
  url: string;
}
const basenameOf = (value?: string) => {
  if (!value) return "";
  const parts = value.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || value;
};
const unwrapMods = (value: unknown): JavaMod[] => {
  if (Array.isArray(value)) return value as JavaMod[];
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.mods)) return record.mods as JavaMod[];
    if (Array.isArray(record.addons)) return record.addons as JavaMod[];
  }
  return [];
};
const parsePos = (text: string): Vec3 => {
  const values = text
    .trim()
    .split(/[\s,，]+/)
    .map(Number);
  if (values.length !== 3 || !values.every(Number.isInteger))
    throw new Error("坐标需要三个整数，例如 0, 0, 0");
  return values as Vec3;
};
const pretty = (value: unknown) => JSON.stringify(value, null, 2);
const unwrap = <T,>(value: T | Record<string, T>, key: string): T =>
  value && typeof value === "object" && key in value
    ? (value as Record<string, T>)[key]
    : (value as T);
function EmptyList({ children }: { children: React.ReactNode }) {
  return <p className="quiet-empty">{children}</p>;
}

export default function App() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]),
    [activeId, setActiveId] = useState(""),
    [preview, setPreview] = useState<Preview | null>(null);
  const fileInput = useRef<HTMLInputElement>(null),
    sidebarToggle = useRef<HTMLButtonElement>(null);
  const previousReference = useRef<ReferenceImage | undefined>(undefined);
  const activeRef = useRef(""),
    loadVersion = useRef(0),
    viewport = useRef<ViewportHandle>(null);
  const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth > 760),
    [busy, setBusy] = useState(false),
    [connected, setConnected] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [selected, setSelected] = useState<Block | null>(null),
    [layer, setLayer] = useState<number | null>(null),
    [renderStats, setRenderStats] = useState({
      visible: 0,
      missing: [] as string[],
      loading: false,
    });
  const [mode, setMode] = useState<"inspect" | "block" | "region">("inspect"),
    [corner, setCorner] = useState<Vec3 | null>(null),
    [range, setRange] = useState<{ from: Vec3; to: Vec3 } | null>(null),
    [markerFrom, setMarkerFrom] = useState("0, 0, 0"),
    [markerTo, setMarkerTo] = useState("0, 0, 0"),
    [markerText, setMarkerText] = useState(""),
    [markers, setMarkers] = useState<Annotation[]>([]);
  const [projectAssets, setProjectAssets] = useState<Asset[]>([]),
    [globalAssets, setGlobalAssets] = useState<Asset[]>([]),
    [addons, setAddons] = useState<Addon[]>([]),
    [mods, setMods] = useState<JavaMod[]>([]),
    [references, setReferences] = useState<ReferenceImage[]>([]),
    [auxError, setAuxError] = useState("");
  const projectsRef = useRef<ProjectSummary[]>([]);
  const [referenceId, setReferenceId] = useState(""),
    [compareMode, setCompareMode] = useState<"off" | "overlay" | "side">("off"),
    [opacity, setOpacity] = useState(45),
    [referenceError, setReferenceError] = useState(false);
  const [playing, setPlaying] = useState(false),
    [logicRun, setLogicRun] = useState<LogicRun | null>(null),
    [playLoading, setPlayLoading] = useState(false);
  const [onboardingStatus, setOnboardingStatus] =
      useState<OnboardingStatus | null>(null),
    [onboardingOpen, setOnboardingOpen] = useState(false),
    [onboardingLoading, setOnboardingLoading] = useState(false),
    [onboardingError, setOnboardingError] = useState("");
  const onboardingAutoChecked = useRef(false),
    prevJobStatus = useRef<string | undefined>(undefined);
  const playbackRequest = useRef(0);
  const project = preview?.project,
    reference = references.find((r) => r.id === referenceId),
    selectedRange = range || undefined;
  const chosenProject = projects.find((p) => p.id === activeId);
  const isJavaProject =
    resolveProjectEdition(chosenProject || project) === "java";
  const sideReferenceVisible = compareMode === "side" && !!reference,
    overlayReferenceVisible =
      compareMode === "overlay" && !!reference && !referenceError;
  const sideReferencePresent = usePresence(sideReferenceVisible, 200),
    overlayReferencePresent = usePresence(overlayReferenceVisible, 180);
  if (reference) previousReference.current = reference;
  const shownReference = reference || previousReference.current;
  const closeSidebar = () => {
    setSidebarOpen(false);
    sidebarToggle.current?.focus();
  };
  const bounds = useMemo(() => {
    let minY = Infinity,
      maxY = -Infinity;
    for (const block of project?.blocks || []) {
      minY = Math.min(minY, block.pos[1]);
      maxY = Math.max(maxY, block.pos[1]);
    }
    return Number.isFinite(minY) ? { minY, maxY } : { minY: 0, maxY: 1 };
  }, [project]);
  const refreshList = useCallback(async () => {
    const list = await get<ProjectSummary[]>("/api/projects");
    projectsRef.current = list;
    setProjects(list);
    return list;
  }, []);
  const loadExtras = useCallback(
    async (id: string, edition?: "java" | "bedrock") => {
      if (!id) {
        setMarkers([]);
        setProjectAssets([]);
        setGlobalAssets([]);
        setAddons([]);
        setMods([]);
        setReferences([]);
        return;
      }
      const isJava = edition === "java";
      if (isJava) setAddons([]);
      else setMods([]);
      const requests = await Promise.allSettled([
        get<{ markers: Annotation[] }>("/api/annotations/" + id),
        get<{ assets: Asset[] }>("/api/assets?scope=project&projectId=" + id),
        get<{ assets: Asset[] }>("/api/assets?scope=global"),
        isJava
          ? get<{ mods?: JavaMod[]; addons?: JavaMod[] }>("/api/mods/" + id)
          : get<{ addons: Addon[] }>("/api/addons/" + id),
        get<{ references: ReferenceImage[] }>("/api/references/" + id),
      ]);
      if (activeRef.current !== id) return;
      const errors: string[] = [];
      const setters = [
        (value: unknown) =>
          setMarkers(unwrap<Annotation[]>(value as never, "markers") || []),
        (value: unknown) =>
          setProjectAssets(unwrap<Asset[]>(value as never, "assets") || []),
        (value: unknown) =>
          setGlobalAssets(unwrap<Asset[]>(value as never, "assets") || []),
        (value: unknown) => {
          if (isJava) setMods(unwrapMods(value));
          else setAddons(unwrap<Addon[]>(value as never, "addons") || []);
        },
        (value: unknown) =>
          setReferences(
            unwrap<ReferenceImage[]>(value as never, "references") || []
          ),
      ];
      requests.forEach((result, i) => {
        if (result.status === "fulfilled") setters[i](result.value);
        else errors.push(result.reason?.message || "附加数据暂不可用");
      });
      setAuxError([...new Set(errors)].join("；"));
    },
    []
  );
  const loadProject = useCallback(
    async (id: string, knownEdition?: "java" | "bedrock") => {
      const request = ++loadVersion.current;
      activeRef.current = id;
      setActiveId(id);
      if (!id) {
        setPreview(null);
        setSelected(null);
        const url = new URL(location.href);
        url.pathname = "/";
        url.searchParams.delete("project");
        history.replaceState(null, "", url);
        localStorage.removeItem("dynamicx-project");
        void loadExtras("");
        return;
      }
      const p = await get<Preview>("/api/preview/" + id);
      if (request !== loadVersion.current) return;
      setPreview(p);
      setSelected((current) =>
        current
          ? p.project.blocks.find(
              (b) => b.pos.join(",") === current.pos.join(",")
            ) || null
          : null
      );
      localStorage.setItem("dynamicx-project", id);
      const url = new URL(location.href);
      url.pathname = "/";
      url.searchParams.set("project", id);
      history.replaceState(null, "", url);
      const listed = projectsRef.current.find((item) => item.id === id);
      const edition = resolveProjectEdition(
        p.project.edition
          ? p.project
          : knownEdition
          ? { edition: knownEdition, version: p.project.version }
          : listed || p.project
      );
      void loadExtras(id, edition);
    },
    [loadExtras]
  );
  const refreshOnboarding = useCallback(
    async (opts?: { autoOpen?: boolean }) => {
      setOnboardingLoading(true);
      setOnboardingError("");
      try {
        const next = await fetchOnboardingStatus();
        setOnboardingStatus(next);
        if (opts?.autoOpen && !onboardingAutoChecked.current) {
          onboardingAutoChecked.current = true;
          if (next.needsOnboarding || !next.ready) setOnboardingOpen(true);
        }
        return next;
      } catch (e) {
        setOnboardingError(e instanceof Error ? e.message : String(e));
        return null;
      } finally {
        setOnboardingLoading(false);
      }
    },
    []
  );
  useEffect(() => {
    let live = true;
    if (location.pathname !== "/") {
      const url = new URL(location.href);
      url.pathname = "/";
      history.replaceState(null, "", url);
    }
    void refreshList()
      .then((list) => {
        if (!live) return;
        const desired =
          new URLSearchParams(location.search).get("project") ||
          localStorage.getItem("dynamicx-project");
        const initial = list.find((p) => p.id === desired) || list[0];
        if (initial) return loadProject(initial.id, initial.edition);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    void refreshOnboarding({ autoOpen: true });
    return () => {
      live = false;
    };
  }, [loadProject, refreshList, refreshOnboarding]);
  useEffect(() => {
    const currentStatus = onboardingStatus?.job?.status;
    if (prevJobStatus.current === "running" && currentStatus === "completed") {
      setNotice("Minecraft 资源与环境已就绪，正在刷新预览。");
      if (activeRef.current)
        void loadProject(activeRef.current).catch(() => {});
    }
    prevJobStatus.current = currentStatus;
  }, [onboardingStatus?.job?.status, loadProject]);
  useEffect(() => {
    if (onboardingStatus?.job?.status !== "running") return;
    const timer = setInterval(() => {
      void fetchOnboardingStatus()
        .then(setOnboardingStatus)
        .catch(() => {});
    }, 1200);
    return () => clearInterval(timer);
  }, [onboardingStatus?.job?.status]);
  useEffect(() => {
    const events = new EventSource("/api/events");
    let timer: ReturnType<typeof setTimeout>;
    events.onopen = () => setConnected(true);
    events.onerror = () => setConnected(false);
    events.onmessage = (message) => {
      const event = JSON.parse(message.data);
      if (event.type === "activity") {
        setProjects((list) =>
          list.map((p) =>
            p.id === event.projectId
              ? { ...p, constructionStatus: event.constructionStatus }
              : p
          )
        );
        return;
      }
      if (event.type === "onboarding") {
        if (
          event.status &&
          typeof event.status === "object" &&
          "resRoot" in event.status
        ) {
          setOnboardingStatus(event.status as OnboardingStatus);
        } else if (event.job) {
          setOnboardingStatus((prev) =>
            prev ? { ...prev, job: event.job } : prev
          );
        }
        if (
          event.job?.status === "completed" ||
          event.job?.status === "failed" ||
          event.job?.status === "cancelled"
        ) {
          void refreshOnboarding();
        }
        return;
      }
      if (event.projectId && event.projectId !== activeRef.current) {
        void refreshList();
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => {
        void refreshList()
          .then((list) => {
            const target =
              list.find((p) => p.id === activeRef.current) || list[0];
            return loadProject(target?.id || "", target?.edition);
          })
          .catch((e) => setError(e.message));
      }, 180);
    };
    return () => {
      events.close();
      clearTimeout(timer);
    };
  }, [refreshList, loadProject, refreshOnboarding]);
  useEffect(() => {
    setSelected(null);
    setCorner(null);
    setRange(null);
    setLayer(null);
    setReferenceId("");
    setCompareMode("off");
    setMarkerText("");
    setMode("inspect");
  }, [activeId]);
  useEffect(() => {
    playbackRequest.current++;
    setPlaying(false);
    setLogicRun(null);
    setPlayLoading(false);
  }, [activeId, project?.id, project?.updatedAt]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 5000);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => setReferenceError(false), [reference?.url]);
  const perform = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const togglePlayback = async () => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (!project || playLoading) return;
    const request = ++playbackRequest.current;
    setPlayLoading(true);
    try {
      if (!logicRun && !isJavaProject) {
        const hasLogic = project.blocks.some((b) =>
          /redstone|repeater|command_block|lever|button/.test(b.name)
        );
        if (hasLogic && project.blocks.length > 100000)
          setNotice(
            "建筑超过逻辑测试上限：仅播放材质与实体动画，请分离电路后测试。"
          );
        if (hasLogic && project.blocks.length <= 100000) {
          const response = await post<{ result: LogicRun }>(
            "/api/tools/dry_run",
            {
              projectId: project.id,
              ticks: Math.min(
                100,
                Math.floor(10000000 / Math.max(1, project.blocks.length))
              ),
              inputs: [],
            }
          );
          if (request !== playbackRequest.current) return;
          setLogicRun(response.result);
        }
      }
      if (request === playbackRequest.current) setPlaying(true);
    } catch (e) {
      if (request === playbackRequest.current)
        setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (request === playbackRequest.current) setPlayLoading(false);
    }
  };
  const switchProject = (id: string) => {
    void perform(() => loadProject(id));
  };
  const chooseBlock = (block: Block) => {
    setSelected(block);
    if (mode === "block") {
      setMarkerFrom(block.pos.join(", "));
      setMarkerTo(block.pos.join(", "));
      setRange(null);
      setSidebarOpen(true);
    } else if (mode === "region") {
      if (!corner) {
        setCorner(block.pos);
        setMarkerFrom(block.pos.join(", "));
        setMarkerTo(block.pos.join(", "));
        setRange({ from: block.pos, to: block.pos });
        setNotice("已选第一个角点，再点击另一个方块完成区域。");
      } else {
        const from = corner.map((v, i) => Math.min(v, block.pos[i])) as Vec3,
          to = corner.map((v, i) => Math.max(v, block.pos[i])) as Vec3;
        setRange({ from, to });
        setMarkerFrom(from.join(", "));
        setMarkerTo(to.join(", "));
        setCorner(null);
        setSidebarOpen(true);
      }
    }
  };
  const chooseMode = (value: typeof mode) => {
    setMode(value);
    setCorner(null);
    setRange(null);
    if (value !== "inspect") {
      setSidebarOpen(true);
      if (selected) {
        setMarkerFrom(selected.pos.join(", "));
        setMarkerTo(selected.pos.join(", "));
      }
    }
  };
  const saveMarker = async () => {
    if (!activeId || mode === "inspect") return;
    const from = parsePos(markerFrom),
      to = mode === "region" ? parsePos(markerTo) : undefined;
    await post("/api/tools/annotation", {
      projectId: activeId,
      action: "add",
      kind: mode,
      from,
      ...(to ? { to } : {}),
      text: markerText.trim(),
    });
    await loadExtras(activeId, isJavaProject ? "java" : "bedrock");
    setMarkerText("");
    setNotice("标记已保存，LLM 可通过项目上下文读取。");
  };
  const removeMarker = async (id: string) => {
    await post("/api/tools/annotation", {
      projectId: activeId,
      action: "remove",
      id,
    });
    await loadExtras(activeId, isJavaProject ? "java" : "bedrock");
  };
  const inspectMarker = (marker: Annotation) => {
    setLayer(null);
    setMode("inspect");
    setCorner(null);
    const block = project?.blocks.find(
      (b) => b.pos.join(",") === marker.from.join(",")
    );
    setSelected(block || null);
    setRange(
      marker.kind === "region"
        ? { from: marker.from, to: marker.to || marker.from }
        : { from: marker.from, to: marker.from }
    );
    setNotice(marker.text || "已高亮此标记的位置。");
  };
  const uploadReference = async (file: File) => {
    if (!activeId) return;
    if (file.size > 10 * 1024 * 1024)
      throw new Error("参考图片不能超过 10 MiB");
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type))
      throw new Error("支持 PNG、JPEG 或 WebP 图片");
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(new Error("无法读取参考图片"));
      reader.readAsDataURL(file);
    });
    await post("/api/references/" + activeId, {
      name: file.name,
      base64,
      mime: file.type,
    });
    await loadExtras(activeId, isJavaProject ? "java" : "bedrock");
    setNotice("参考图已添加。");
  };
  const chooseReference = (id: string) => {
    setReferenceId(id);
    setCompareMode(id ? "side" : "off");
  };
  const section = (
    title: string,
    content: React.ReactNode,
    count?: number,
    open = false
  ) => (
    <Collapsible key={title} title={title} count={count} initiallyOpen={open}>
      {content}
    </Collapsible>
  );
  const assetList = (assets: Asset[], scope: string) =>
    assets.length ? (
      <div className="asset-list">
        {assets.map((asset) => (
          <article className="asset-item" key={asset.id}>
            <span className="asset-symbol">
              <Icon name="cube" size={20} />
            </span>
            <div>
              <strong>{asset.name}</strong>
              {asset.description && <p>{asset.description}</p>}
              <small>
                {asset.blockCount?.toLocaleString() || "—"} 个方块
                {Array.isArray(asset.size)
                  ? ` · ${asset.size.join(" × ")}`
                  : ""}
              </small>
              {asset.tags?.length ? (
                <div className="asset-tags">
                  {asset.tags.map((tag) => (
                    <span key={tag}>{tag}</span>
                  ))}
                </div>
              ) : null}
            </div>
          </article>
        ))}
      </div>
    ) : (
      <EmptyList>
        {scope === "project"
          ? "这个项目还没有保存的建筑资产。"
          : "全局资产库为空。LLM 可以在项目间保存和复用建筑模块。"}
      </EmptyList>
    );

  const handleStartOnboarding = useCallback(
    async (request: OnboardingInstallRequest) => {
      const res = await startOnboardingInstall(request);
      if (res.status) setOnboardingStatus(res.status);
      else if (res.job)
        setOnboardingStatus((prev) =>
          prev ? { ...prev, job: res.job } : prev
        );
      void refreshOnboarding();
    },
    [refreshOnboarding]
  );
  const handleCancelOnboarding = useCallback(
    async (jobId?: string) => {
      const res = await cancelOnboardingJob(jobId);
      if (res.job)
        setOnboardingStatus((prev) =>
          prev ? { ...prev, job: res.job } : prev
        );
      void refreshOnboarding();
    },
    [refreshOnboarding]
  );
  const handleImportApk = useCallback(
    async (apkPath: string, version: string) => {
      const res = await importBedrockApk({ apkPath, version });
      if (res.status) setOnboardingStatus(res.status);
      else await refreshOnboarding();
      if (activeRef.current)
        void loadProject(activeRef.current).catch(() => {});
    },
    [refreshOnboarding, loadProject]
  );
  const onboardingBadgeState =
    onboardingStatus?.job?.status === "running"
      ? "running"
      : onboardingStatus &&
        (!onboardingStatus.ready || onboardingStatus.needsOnboarding)
      ? "missing"
      : "ready";
  return (
    <div className={"review-app" + (sidebarOpen ? " sidebar-open" : "")}>
      <main className="preview-main">
        <div className="review-brand" aria-label="DynamicX 预览与标注">
          <span className="brand-icon">
            <img
              src="/dynamicx.svg"
              width="30"
              height="30"
              alt=""
              aria-hidden="true"
            />
          </span>
          <div>
            <strong>DynamicX</strong>
            <small>预览与标注</small>
          </div>
        </div>
        <div className="project-label">
          <strong>
            {chosenProject?.name || project?.name || "等待建筑项目"}
          </strong>
          {chosenProject && <ProjectBadges project={chosenProject} />}
        </div>
        <div className="floating-actions">
          <button
            className={
              "round-button has-badge" + (onboardingOpen ? " active" : "")
            }
            title="Minecraft 资源与环境管理"
            aria-label="Minecraft 资源与环境管理"
            data-testid="onboarding-trigger"
            onClick={() => {
              setOnboardingOpen(true);
              void refreshOnboarding();
            }}
          >
            <Icon name="resources" />
            <span
              className="round-button-dot"
              data-state={onboardingBadgeState}
              aria-hidden="true"
            />
          </button>
          <button
            className="round-button"
            title="刷新预览"
            aria-label="刷新预览"
            disabled={busy}
            onClick={() =>
              void perform(async () => {
                await refreshList();
                await loadProject(activeId);
              })
            }
          >
            <Icon name="refresh" />
          </button>
          <button
            ref={sidebarToggle}
            className={"round-button" + (sidebarOpen ? " active" : "")}
            aria-controls="project-sidebar"
            title={sidebarOpen ? "收起侧栏" : "展开侧栏"}
            aria-label={sidebarOpen ? "收起侧栏" : "展开侧栏"}
            aria-expanded={sidebarOpen}
            onClick={() =>
              sidebarOpen ? closeSidebar() : setSidebarOpen(true)
            }
          >
            <Icon name="panel" />
          </button>
        </div>
        <Message
          text={error}
          className="error-banner"
          role="alert"
          icon={<Icon name="warning" />}
          onClose={() => setError("")}
        />
        <div
          className={
            "preview-content" +
            (compareMode === "side" && reference ? " comparing" : "")
          }
        >
          <div className="model-view">
            <Viewport
              ref={viewport}
              playing={playing}
              logicRun={logicRun}
              preview={preview}
              selected={selected}
              selectionBox={selectedRange}
              layer={layer}
              onSelect={chooseBlock}
              onStats={setRenderStats}
            />
            {(!project || !project.blocks.length) && (
              <div className="waiting-preview">
                <Icon name="cube" size={35} />
                <p>{project ? "项目还没有方块" : "暂无建筑项目"}</p>
                <small>由 LLM 通过 MCP 构建，完成后会在这里实时显示。</small>
              </div>
            )}
            {overlayReferencePresent && shownReference && (
              <div
                className="reference-overlay"
                data-visible={overlayReferenceVisible}
                aria-hidden={!overlayReferenceVisible || undefined}
                style={{ opacity: overlayReferenceVisible ? opacity / 100 : 0 }}
              >
                <img
                  key={shownReference.id}
                  src={shownReference.url}
                  alt={shownReference.name}
                  onError={() => setReferenceError(true)}
                />
              </div>
            )}
            {renderStats.loading && (
              <div className="loading-pill">
                <span className="spinner" />
                正在加载官方材质
              </div>
            )}
            {renderStats.missing.length > 0 && (
              <details className="texture-warning">
                <summary>
                  <Icon name="warning" size={14} />
                  {renderStats.missing.length} 种方块缺少可用官方表面
                </summary>
                <p>预览跳过这些方块。建筑数据保持完整。</p>
                <ul>
                  {renderStats.missing.slice(0, 40).map((name) => (
                    <li key={name}>{name}</li>
                  ))}
                </ul>
              </details>
            )}
            {mode !== "inspect" && (
              <div className="selection-instruction">
                <Icon name={mode === "block" ? "pin" : "region"} size={16} />
                {mode === "block"
                  ? "点击方块，添加单块标记"
                  : corner
                  ? "点击另一个方块，确定区域终点"
                  : "点击两个方块，确定区域角点"}
                <button onClick={() => chooseMode("inspect")}>退出</button>
              </div>
            )}
          </div>
          {sideReferencePresent && shownReference && (
            <div
              className="reference-pane"
              data-visible={sideReferenceVisible}
              aria-hidden={!sideReferenceVisible || undefined}
              inert={!sideReferenceVisible}
            >
              <div>
                <span>
                  <Icon name="image" size={14} />
                  {shownReference.name}
                </span>
                <button
                  onClick={() => setCompareMode("off")}
                  aria-label="关闭参考图比较"
                >
                  <Icon name="close" size={16} />
                </button>
              </div>
              {referenceError ? (
                <EmptyList>参考图片无法加载，请检查图片来源。</EmptyList>
              ) : (
                <img
                  key={shownReference.id}
                  src={shownReference.url}
                  alt={shownReference.name}
                  onError={() => setReferenceError(true)}
                />
              )}
            </div>
          )}
        </div>
        <div className="bottom-controls">
          <div className="view-tools" aria-label="预览视角">
            <button
              className={"playback-button" + (playing ? " active" : "")}
              data-testid="preview-playback"
              aria-label={
                playing
                  ? isJavaProject
                    ? "暂停预览动画"
                    : "暂停预览与逻辑回放"
                  : isJavaProject
                  ? "播放预览动画"
                  : "播放预览与逻辑回放"
              }
              title={
                playing
                  ? isJavaProject
                    ? "暂停预览动画"
                    : "暂停预览与逻辑回放"
                  : isJavaProject
                  ? "播放材质与实体动画预览（不修改项目）"
                  : "播放动画及 Bedrock 逻辑子集（不修改项目）"
              }
              aria-pressed={playing}
              disabled={!project || playLoading}
              onClick={() => void togglePlayback()}
            >
              {playLoading ? (
                <span className="spinner" />
              ) : (
                <Icon name={playing ? "pause" : "play"} size={17} />
              )}
            </button>
            <span className="tool-divider" />
            <button onClick={() => viewport.current?.view("perspective")}>
              透视
            </button>
            <button onClick={() => viewport.current?.view("top")}>俯视</button>
            <button
              aria-label="适应建筑大小"
              title="适应建筑大小"
              onClick={() => viewport.current?.fit()}
            >
              <Icon name="fit" size={17} />
            </button>
            <span className="tool-divider" />
            <button
              className={mode === "block" ? "active" : ""}
              disabled={!project}
              onClick={() => chooseMode(mode === "block" ? "inspect" : "block")}
              aria-pressed={mode === "block"}
              title="单块标记"
            >
              <Icon name="pin" size={17} />
              <span>单块</span>
            </button>
            <button
              className={mode === "region" ? "active" : ""}
              disabled={!project}
              onClick={() =>
                chooseMode(mode === "region" ? "inspect" : "region")
              }
              aria-pressed={mode === "region"}
              title="区域标记"
            >
              <Icon name="region" size={17} />
              <span>区域</span>
            </button>
          </div>
          <div className="layer-tools">
            <Icon name="layers" size={16} />
            <label htmlFor="layer">剖层</label>
            <Range
              id="layer"
              min={bounds.minY}
              max={Math.max(bounds.maxY, bounds.minY + 1)}
              value={layer ?? bounds.maxY}
              disabled={!project?.blocks.length}
              onChange={(e) => setLayer(Number(e.target.value))}
            />
            <output>{layer === null ? "全部" : `Y ≤ ${layer}`}</output>
            {layer !== null && (
              <button
                onClick={() => setLayer(null)}
                title="显示全部层"
                aria-label="显示全部层"
              >
                <Icon name="close" size={13} />
              </button>
            )}
          </div>
        </div>
        <div className="preview-status">
          <span>
            <i className={"status-dot " + (connected ? "ready" : "")} />
            {connected ? "实时同步" : "重新连接中"}
          </span>
          <span>{renderStats.visible.toLocaleString()} 个表面方块</span>
          {project && project.entities.length > 0 && (
            <span>
              {project.entities.length} 个实体
              {project.entities.length > 2000 ? "（仅预览前 2K）" : ""}
            </span>
          )}
          {project && (playing || logicRun) && (
            <span title="实体使用示意模型；轨道运动、速度及流体贴图为视觉预览，不模拟碰撞、动力或流体传播">
              动画仅供预览
              {logicRun
                ? ` · 逻辑${
                    logicRun.status === "incomplete" ? "有未支持项" : "子集"
                  }`
                : ""}
            </span>
          )}
        </div>
      </main>
      <div className="sidebar-shell" data-open={sidebarOpen}>
        <aside
          id="project-sidebar"
          className="review-sidebar"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              closeSidebar();
            }
          }}
          aria-hidden={!sidebarOpen || undefined}
          inert={!sidebarOpen}
        >
          <header>
            <h1>项目工作区</h1>
            <button
              className="icon-button"
              onClick={closeSidebar}
              aria-label="关闭项目侧栏"
            >
              <Icon name="close" size={18} />
            </button>
          </header>
          <div className="sidebar-scroll">
            <div className="project-picker">
              <Select
                id="project-switch"
                label="当前项目"
                icon={<Icon name="folder" size={16} />}
                value={activeId}
                disabled={busy || !sidebarOpen}
                onChange={switchProject}
                options={[
                  { value: "", label: "选择项目" },
                  ...projects.map((p) => ({
                    value: p.id,
                    label: p.name,
                    badges: <ProjectBadges project={p} />,
                    description: `${formatEditionLabel(p)} · ${p.version}`,
                  })),
                ]}
              />
            </div>
            {section(
              "位置标记",
              <>
                {mode !== "inspect" && (
                  <div className="marker-form">
                    <label>
                      {mode === "region" ? "起点" : "方块"}坐标 x, y, z
                      <input
                        value={markerFrom}
                        onChange={(e) => {
                          setMarkerFrom(e.target.value);
                          try {
                            const from = parsePos(e.target.value);
                            setRange({
                              from,
                              to: mode === "region" ? parsePos(markerTo) : from,
                            });
                          } catch {}
                        }}
                      />
                    </label>
                    {mode === "region" && (
                      <label>
                        终点坐标 x, y, z
                        <input
                          value={markerTo}
                          onChange={(e) => {
                            setMarkerTo(e.target.value);
                            try {
                              setRange({
                                from: parsePos(markerFrom),
                                to: parsePos(e.target.value),
                              });
                            } catch {}
                          }}
                        />
                      </label>
                    )}
                    <label>
                      给 LLM 的修改意见
                      <textarea
                        rows={3}
                        value={markerText}
                        onChange={(e) => setMarkerText(e.target.value)}
                        placeholder="例如：将这一侧窗户提高一格"
                        maxLength={2000}
                      />
                    </label>
                    <button
                      className="primary-button"
                      disabled={!project || busy}
                      onClick={() => void perform(saveMarker)}
                    >
                      <Icon name="plus" size={15} />
                      保存标记
                    </button>
                  </div>
                )}
                {markers.length ? (
                  <div className="marker-list">
                    {markers.map((marker, index) => (
                      <article key={marker.id} className="marker-item">
                        <button
                          className="marker-content"
                          onClick={() => inspectMarker(marker)}
                        >
                          <span className="marker-index">{index + 1}</span>
                          <div>
                            <strong>{marker.text || "未填写备注"}</strong>
                            <small>
                              {marker.kind === "region" ? "区域" : "方块"}{" "}
                              {marker.from.join(", ")}
                              {marker.kind === "region" && marker.to
                                ? " ～ " + marker.to.join(", ")
                                : ""}
                            </small>
                          </div>
                        </button>
                        <button
                          className="icon-button"
                          onClick={() =>
                            void perform(() => removeMarker(marker.id))
                          }
                          disabled={busy}
                          aria-label="删除标记"
                          title="删除标记"
                        >
                          <Icon name="close" size={13} />
                        </button>
                      </article>
                    ))}
                  </div>
                ) : (
                  <EmptyList>
                    使用底部工具栏的「单块」或「区域」工具选取位置，为 LLM
                    留下修改意见。
                  </EmptyList>
                )}
              </>,
              markers.length,
              true
            )}
            {section(
              "选中方块",
              selected ? (
                <>
                  <div className="selected-block-name">
                    <Icon name="cube" size={18} />
                    <span>{shortName(selected.name)}</span>
                    <button
                      className="icon-button"
                      onClick={() => {
                        setSelected(null);
                        setRange(null);
                      }}
                      aria-label="清除选择"
                    >
                      <Icon name="close" size={13} />
                    </button>
                  </div>
                  <div className="coordinate-readout">
                    {selected.pos.map((value, i) => (
                      <span key={i}>
                        <small>{["X", "Y", "Z"][i]}</small>
                        {value}
                      </span>
                    ))}
                  </div>
                  {hasBlockStates(selected.states) && (
                    <div className="inspector-data" data-testid="block-states">
                      <h3 className="data-label">方块状态</h3>
                      <pre className="readonly-json">
                        {pretty(selected.states)}
                      </pre>
                    </div>
                  )}
                  {hasMeaningfulNbt(selected.nbt) && (
                    <div className="inspector-data" data-testid="block-nbt">
                      <h3 className="data-label">NBT 数据 · 只读</h3>
                      <pre className="readonly-json">
                        {pretty(selected.nbt)}
                      </pre>
                    </div>
                  )}
                </>
              ) : (
                <EmptyList>点击预览中的方块，读取坐标、朝向与 NBT。</EmptyList>
              ),
              undefined,
              true
            )}
            {section(
              "项目资产库",
              assetList(projectAssets, "project"),
              projectAssets.length
            )}
            {section(
              "全局资产库",
              assetList(globalAssets, "global"),
              globalAssets.length
            )}
            {isJavaProject
              ? section(
                  "项目 Mod",
                  mods.filter((m) => m.enabled).length ? (
                    <div className="addon-list mod-list">
                      {mods
                        .filter((m) => m.enabled)
                        .map((mod) => {
                          const inactive =
                            mod.active === false || mod.compatible === false;
                          const loaderLabel = formatLoaderName(mod.loader);
                          const versionLabel = mod.modVersion || mod.version;
                          const sourceFile = basenameOf(
                            mod.fileName || mod.source || mod.path
                          );
                          const modIdText = mod.modIds?.length
                            ? mod.modIds.join(", ")
                            : "";
                          const metaParts = [
                            [loaderLabel, versionLabel]
                              .filter(Boolean)
                              .join(" "),
                            sourceFile,
                            mod.blockCount === undefined
                              ? "Mod 资源"
                              : `${mod.blockCount} 个方块定义`,
                          ].filter(Boolean);
                          return (
                            <article key={mod.id}>
                              <span
                                className={
                                  "addon-dot" + (inactive ? " inactive" : "")
                                }
                              />
                              <div>
                                <div className="mod-heading">
                                  <strong>{mod.name}</strong>
                                  {modIdText && modIdText !== mod.name && (
                                    <code className="mod-id">{modIdText}</code>
                                  )}
                                </div>
                                <span
                                  className={
                                    "addon-state" +
                                    (inactive ? " inactive" : "")
                                  }
                                >
                                  {mod.compatible === false
                                    ? "版本不兼容 · 已停用"
                                    : mod.active === false
                                    ? "已停用"
                                    : "已启用"}
                                </span>
                                <small
                                  title={
                                    mod.source || mod.path || sourceFile || ""
                                  }
                                >
                                  {metaParts.join(" · ")}
                                </small>
                                {mod.compatibilityWarning && (
                                  <p className="addon-compatibility">
                                    {mod.compatibilityWarning}
                                  </p>
                                )}
                                {mod.description && (
                                  <p className="addon-description">
                                    {mod.description}
                                  </p>
                                )}
                                {mod.warnings?.length ? (
                                  <ul className="addon-warnings">
                                    {mod.warnings.map((warning, i) => (
                                      <li key={i}>{warning}</li>
                                    ))}
                                  </ul>
                                ) : null}
                              </div>
                            </article>
                          );
                        })}
                    </div>
                  ) : (
                    <EmptyList>此项目尚未启用 Mod。</EmptyList>
                  ),
                  mods.filter((m) => m.enabled).length
                )
              : section(
                  "项目 Addon",
                  addons.filter((a) => a.enabled).length ? (
                    <div className="addon-list">
                      {addons
                        .filter((a) => a.enabled)
                        .map((addon) => (
                          <article key={addon.id}>
                            <span
                              className={
                                "addon-dot" +
                                (addon.active === false ||
                                addon.compatible === false
                                  ? " inactive"
                                  : "")
                              }
                            />
                            <div>
                              <strong>{addon.name}</strong>
                              <span
                                className={
                                  "addon-state" +
                                  (addon.active === false ||
                                  addon.compatible === false
                                    ? " inactive"
                                    : "")
                                }
                              >
                                {addon.compatible === false
                                  ? "版本不兼容 · 已停用"
                                  : addon.active === false
                                  ? "已停用"
                                  : "已启用"}
                              </span>
                              <small>
                                {addon.blockCount === undefined
                                  ? "扩展资源"
                                  : `${addon.blockCount} 个方块定义`}
                              </small>
                              {addon.compatibilityWarning && (
                                <p className="addon-compatibility">
                                  {addon.compatibilityWarning}
                                </p>
                              )}
                              {addon.description && (
                                <p className="addon-description">
                                  {addon.description}
                                </p>
                              )}
                              {addon.warnings?.length ? (
                                <ul className="addon-warnings">
                                  {addon.warnings.map((warning, i) => (
                                    <li key={i}>{warning}</li>
                                  ))}
                                </ul>
                              ) : null}
                            </div>
                          </article>
                        ))}
                    </div>
                  ) : (
                    <EmptyList>此项目尚未启用 Addon。</EmptyList>
                  ),
                  addons.filter((a) => a.enabled).length
                )}
            {section(
              "参考图对比",
              <>
                <input
                  ref={fileInput}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  hidden
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void perform(() => uploadReference(file));
                  }}
                />
                <button
                  className="reference-upload"
                  disabled={!project || busy}
                  onClick={() => fileInput.current?.click()}
                >
                  <Icon name="plus" size={15} />
                  添加参考图
                </button>
                {references.length ? (
                  <>
                    <Select
                      id="reference-select"
                      className="reference-select"
                      label="选择参考图"
                      disabled={!sidebarOpen}
                      value={referenceId}
                      onChange={chooseReference}
                      options={[
                        { value: "", label: "不显示参考图" },
                        ...references.map((r) => ({
                          value: r.id,
                          label: r.name,
                        })),
                      ]}
                    />
                    {reference && (
                      <>
                        <div className="reference-thumbnail">
                          <img
                            key={reference.id}
                            src={reference.url}
                            alt={reference.name}
                          />
                        </div>
                        <div className="compare-modes">
                          <button
                            className={compareMode === "side" ? "active" : ""}
                            onClick={() => setCompareMode("side")}
                          >
                            并排对照
                          </button>
                          <button
                            className={
                              compareMode === "overlay" ? "active" : ""
                            }
                            onClick={() => setCompareMode("overlay")}
                          >
                            叠加对照
                          </button>
                          <button
                            className={compareMode === "off" ? "active" : ""}
                            onClick={() => setCompareMode("off")}
                          >
                            隐藏
                          </button>
                        </div>
                        {compareMode === "overlay" && (
                          <label className="opacity-control">
                            参考图透明度
                            <Range
                              aria-label="参考图透明度"
                              min={5}
                              max={95}
                              value={opacity}
                              onChange={(e) =>
                                setOpacity(Number(e.target.value))
                              }
                            />
                            <output>{opacity}%</output>
                          </label>
                        )}
                        {referenceError && (
                          <p className="inline-warning">
                            参考图加载失败，请检查文件是否仍然存在。
                          </p>
                        )}
                      </>
                    )}
                  </>
                ) : (
                  <EmptyList>添加参考图片，在此并排或叠加对照建筑。</EmptyList>
                )}
              </>,
              references.length,
              true
            )}
            {auxError && (
              <p className="aux-error">部分项目资料暂不可用：{auxError}</p>
            )}
          </div>
        </aside>
      </div>
      <Message
        text={notice}
        className="toast"
        icon={<Icon name="check" size={17} />}
      />
      {busy && (
        <div className="busy-pill">
          <span className="spinner" />
          正在保存
        </div>
      )}
      <OnboardingModal
        open={onboardingOpen}
        status={onboardingStatus}
        loading={onboardingLoading}
        loadError={onboardingError}
        onClose={() => setOnboardingOpen(false)}
        onRefresh={() => void refreshOnboarding()}
        onStartInstall={handleStartOnboarding}
        onCancelJob={handleCancelOnboarding}
        onImportApk={handleImportApk}
      />
    </div>
  );
}
