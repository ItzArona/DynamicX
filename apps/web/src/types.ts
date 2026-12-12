export type Vec3 = [number, number, number];
export type States = Record<string, string | number | boolean>;
export interface Tag {
  type: string;
  value: unknown;
}
export interface Block {
  pos: Vec3;
  name: string;
  states: States;
  nbt?: Record<string, Tag>;
}
export interface Entity {
  id: string;
  identifier: string;
  pos: Vec3;
  nbt?: Record<string, Tag>;
}
export interface Project {
  id: string;
  name: string;
  version: string;
  edition?: "java" | "bedrock";
  loader?: string;
  createdAt: string;
  updatedAt: string;
  blocks: Block[];
  entities: Entity[];
  metadata: Record<string, unknown>;
}
export interface ProjectSummary {
  constructionStatus?: "IDLE" | "WORKING" | "INACTIVE";
  edition?: "java" | "bedrock";
  loader?: string;
  id: string;
  name: string;
  version: string;
  blockCount: number;
  entityCount: number;
}
export interface Addon {
  id: string;
  name: string;
  path?: string;
  enabled: boolean;
  active?: boolean;
  compatible?: boolean;
  compatibilityWarning?: string;
  blockCount?: number;
  description?: string;
  warnings?: string[];
}
export interface JavaMod {
  id: string;
  name: string;
  version?: string;
  modVersion?: string;
  loader?: string;
  modIds?: string[];
  source?: string;
  fileName?: string;
  path?: string;
  enabled: boolean;
  active?: boolean;
  compatible?: boolean;
  compatibilityWarning?: string;
  blockCount?: number;
  description?: string;
  warnings?: string[];
  importedAt?: string;
}
export function resolveProjectEdition(
  project?: { edition?: "java" | "bedrock"; version?: string } | null
): "java" | "bedrock" {
  if (project?.edition === "java" || project?.edition === "bedrock") {
    return project.edition;
  }
  if (project?.version && /^1\.(?:20|21)(?:\.\d+)?$/.test(project.version)) {
    return "java";
  }
  return "bedrock";
}
export function formatLoaderName(loader?: string | null): string {
  if (!loader) return "";
  const lower = loader.toLowerCase();
  if (lower === "neoforge") return "NeoForge";
  if (lower === "forge") return "Forge";
  if (lower === "fabric") return "Fabric";
  if (lower === "quilt") return "Quilt";
  return loader;
}
export function formatEditionLabel(project: {
  edition?: "java" | "bedrock";
  loader?: string;
  version?: string;
}): string {
  const edition = resolveProjectEdition(project);
  if (edition === "java") {
    const loader = formatLoaderName(
      project.loader ||
        (project.version === "1.21.1"
          ? "neoforge"
          : project.version === "1.20.1"
          ? "forge"
          : "")
    );
    return loader ? `Java · ${loader}` : "Java";
  }
  return "Bedrock";
}
export interface TextureAnimation {
  ticksPerFrame: number;
  width?: number;
  height?: number;
  frames?: { index: number; time: number }[];
}
export interface LogicRun {
  ticks: number;
  trace: { tick: number; pos: Vec3; power?: number }[];
  status: string;
  unsupported: string[];
}

export type RuntimeExecutionStatus =
  | "queued"
  | "preparing"
  | "starting"
  | "loading"
  | "running"
  | "collecting"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";
export interface RuntimeTraceEntry {
  eventSequence?: number;
  tick: number;
  runtimeTick?: number;
  pos?: Vec3;
  block?: string;
  states?: unknown;
  event?: string;
  command?: string;
  output?: unknown;
  message?: unknown;
  success?: boolean;
  [key: string]: unknown;
}
export interface RuntimeEvent {
  sequence: number;
  tick: number;
  phase: string;
  type: string;
  payload: unknown;
}
export interface RuntimeRun {
  runId: string;
  projectId: string;
  status: RuntimeExecutionStatus;
  executionStatus: RuntimeExecutionStatus;
  fidelity: "runtime";
  authoritative: false;
  ticks: number;
  sourceRevision?: string;
  observedTicks?: number;
  verdict?: "not-evaluated" | "inconclusive";
  trace: RuntimeTraceEntry[];
  commands: RuntimeTraceEntry[];
  events: RuntimeEvent[];
  nextAfterSequence: number | null;
  hasMore: boolean;
  logs: {
    offset?: number;
    entries: { at: string; text: string }[];
    nextOffset: number | null;
    hasMore: boolean;
    truncated: boolean;
  };
  traceTruncated?: boolean;
  warnings?: string[];
  error?: string;
  blockObservation?: Record<string, unknown>;
  observationCompleteness?: {
    status: "pending" | "complete" | "incomplete";
    scope: string;
    reasons: string[];
  };
  engineProvenance?: {
    kind: string;
    gameVersion: string;
    runtime: { name: string; version: string; sha256: string };
    loader?: { name: string; version: string; sha256: string } | null;
    observer?: { name: string; version: string; sha256: string };
  };
}
export interface BlockDefinition {
  animations?: Record<string, TextureAnimation>;
  name: string;
  faces: Partial<
    Record<"up" | "down" | "north" | "south" | "east" | "west", string>
  >;
  faceTints?: Partial<
    Record<"up" | "down" | "north" | "south" | "east" | "west", string>
  >;
  transparent?: boolean;
  source: string;
  geometry?: string;
  facesResolved?: boolean;
  warning?: string;
}
export interface Preview {
  project: Project;
  definitions: Record<string, BlockDefinition>;
  missing: string[];
}
export interface VersionInfo {
  edition?: "java" | "bedrock";
  loader?: string;
  version: string;
  available: boolean;
  recommended?: boolean;
  resourceVersion?: string | null;
  resourceMode?: "exact" | "shared" | "missing";
  source?: string;
  note?: string;
}
export interface Status {
  recommendedVersion?: string;
  versionPolicy?: "latest-unless-explicit";
  engineReady: boolean;
  versions: VersionInfo[];
  tools: {
    name: string;
    description: string;
    group: string;
    readOnly: boolean;
  }[];
}
export const blockKey = (b: Pick<Block, "name" | "states">) =>
  b.name +
  "|" +
  JSON.stringify(
    Object.fromEntries(
      Object.entries(b.states || {}).sort(([a], [c]) => a.localeCompare(c))
    )
  );
export const shortName = (name: string) => name.replace(/^minecraft:/, "");
export type DownloadSource = "official" | "bmclapi";
export type OnboardingItemState = "ready" | "shared" | "partial" | "missing";
export interface OnboardingComponentStatus {
  state: OnboardingItemState;
  label: string;
  detail?: string;
  versions?: string[];
  path?: string;
}
export interface OnboardingStep {
  id: string;
  label: string;
  status: "pending" | "running" | "done" | "error" | "skipped";
  detail?: string;
  progress?: number;
}
export interface OnboardingJob {
  id: string;
  status: "idle" | "running" | "completed" | "failed" | "cancelled";
  source: DownloadSource;
  progress: number;
  currentStep?: string;
  steps: OnboardingStep[];
  logs: string[];
  error?: string;
  startedAt?: string;
  finishedAt?: string;
}
export interface OnboardingStatus {
  resRoot: string;
  needsOnboarding: boolean;
  ready: boolean;
  recommendedJavaVersion: string;
  availableJavaVersions?: string[];
  availableBedrockVersions?: string[];
  defaultBedrockVersion?: string;
  defaultSource?: DownloadSource;
  proxy?: string;
  javaResources: OnboardingComponentStatus;
  bedrockResources: OnboardingComponentStatus & {
    sharedFromJava?: boolean;
    nativeApkImported?: boolean;
  };
  servers: {
    java: OnboardingComponentStatus & {
      installed?: boolean;
      launchReady?: boolean;
      runtimeReady?: boolean;
      pluginsReady?: boolean;
    };
    bedrock: OnboardingComponentStatus & { pluginsReady?: boolean };
  };
  job?: OnboardingJob | null;
}
export interface OnboardingInstallRequest {
  source: DownloadSource;
  javaVersion?: string;
  installJavaResources: boolean;
  installJavaServer?: boolean;
  installBedrockServer?: boolean;
  installPlugins?: boolean;
}
export interface ApkImportRequest {
  apkPath?: string;
  version?: string;
  filename?: string;
  base64?: string;
}
