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
  defaultSource?: DownloadSource;
  javaResources: OnboardingComponentStatus;
  bedrockResources: OnboardingComponentStatus & {
    sharedFromJava?: boolean;
    nativeApkImported?: boolean;
  };
  servers: {
    java: OnboardingComponentStatus & { pluginsReady?: boolean };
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
  fileName?: string;
  base64?: string;
}
