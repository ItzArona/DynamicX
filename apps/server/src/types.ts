export type Vec3 = [number, number, number];
export type State = string | number | boolean;
export interface Tag {
  type: string;
  value: any;
}
export interface Block {
  pos: Vec3;
  name: string;
  states: Record<string, State>;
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
  loader?: "neoforge" | "forge" | "vanilla";
  createdAt: string;
  updatedAt: string;
  blocks: Block[];
  entities: Entity[];
  metadata: Record<string, unknown>;
}
export interface JavaModInfo {
  id: string;
  name: string;
  version: string;
  modVersion?: string;
  loader: "neoforge" | "forge" | string;
  modIds: string[];
  fileName: string;
  source: string;
  origin: "imported" | "server-dir";
  importedAt?: string;
  blockCount: number;
  enabled: boolean;
  compatible: boolean;
  active: boolean;
  reason?: string;
  compatibilityWarning?: string;
  description: string;
  warnings: string[];
}
export interface TextureAnimation {
  ticksPerFrame: number;
  width?: number;
  height?: number;
  frames?: { index: number; time: number }[];
}
export interface BlockDefinition {
  animations?: Record<string, TextureAnimation>;
  textureReuse?: { edition: string; version: string; name: string };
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
  warning?: string;
  defaultStates?: Record<string, State>;
  stateValues?: Record<string, string[]>;
  facesResolved?: boolean;
  stateSchemaSource?: "reports" | "assets";
  available?: boolean | null;
  version?: string;
  resourceVersion?: string | null;
  resourceMode?: "exact" | "shared" | "java-shared" | "missing";
  resourceEdition?: "bedrock" | "java";
}
export const BEDROCK_VERSIONS = [
  "1.26.62.1",
  "1.26.60.6",
  "1.26.0.2",
  "1.20.12.01",
] as const;
export const JAVA_VERSIONS = ["1.21.1", "1.20.1"] as const;
export const VERSIONS = [...BEDROCK_VERSIONS, ...JAVA_VERSIONS] as const;
export const isJava = (version: string) =>
  JAVA_VERSIONS.includes(version as any);
export function targetInfo(version: string) {
  if (version === "1.21.1")
    return {
      edition: "java" as const,
      loader: "neoforge" as const,
      loaderLine: "21.1",
      dataVersion: 3955,
      javaVersion: 21,
    };
  if (version === "1.20.1")
    return {
      edition: "java" as const,
      loader: "forge" as const,
      loaderLine: "47",
      dataVersion: 3465,
      javaVersion: 17,
    };
  return {
    edition: "bedrock" as const,
    loader: "vanilla" as const,
    loaderLine: null,
    dataVersion: null,
    javaVersion: null,
  };
}
export const LATEST_VERSION = VERSIONS[0];
export const keyOf = (p: Vec3) => p.join(",");
export const blockKey = (b: Pick<Block, "name" | "states">) =>
  b.name +
  "|" +
  JSON.stringify(
    Object.fromEntries(
      Object.entries(b.states || {}).sort(([a], [c]) => a.localeCompare(c))
    )
  );
