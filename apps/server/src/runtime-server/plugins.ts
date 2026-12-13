import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { unzipSync } from "fflate";
import { parse as parseToml } from "smol-toml";
import { embeddedAsset } from "../runtime.js";
import { targetInfo } from "../types.js";
import type { RuntimeProfile } from "../rehearsal/types.js";
import { JAVA_OBSERVER, JAVA_OBSERVER_VERSION } from "./java-plugin.js";
import { runtimeError } from "./types.js";

export const BDS_OBSERVER = "DynamicXBedrockRehearsal";
export const BDS_VERSION = "0.2.0";
const dll = `${BDS_OBSERVER}.dll`;
const manifest = "manifest.json";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export function pluginProfile(profile: RuntimeProfile) {
  return (profile.kind === "java" && profile.observer.name === JAVA_OBSERVER) ||
    (profile.kind === "bedrock-ll" && profile.observer.name === BDS_OBSERVER);
}

export function javaPluginName(version: string) {
  return `dynamicx-rehearsal-${targetInfo(version).loader}-${version}.jar`;
}

// Asset paths are not taken from a runtime manifest. Reject linked parents, including junctions.
function readAsset(path: string, limit: number): Buffer | undefined {
  try {
    for (let p = resolve(path); ; p = dirname(p)) {
      const info = lstatSync(p);
      if (info.isSymbolicLink() || (p === resolve(path) && (!info.isFile() || !info.size || info.size > limit)))
        throw runtimeError("INVALID_PLUGIN", `Invalid plugin file or linked path: ${p}`);
      if (dirname(p) === p) break;
    }
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

export function javaPluginBytes(root: string, version: string, installedDir?: string) {
  const name = javaPluginName(version);
  const override = process.env.DYNAMICX_JAVA_PLUGIN_DIR?.trim();
  const bytes = installedDir ? readAsset(join(installedDir, "mods", name), 1024 * 1024)
    : override ? readAsset(resolve(root, override, name), 1024 * 1024)
    : embeddedAsset(`plugins/${name}`) ?? readAsset(join(root, "native/java-rehearsal/build/libs", name), 1024 * 1024);
  if (!bytes) return;
  const neo = targetInfo(version).loader === "neoforge";
  const descriptor = neo ? "META-INF/neoforge.mods.toml" : "META-INF/mods.toml";
  const entry = `dev/dynamicx/rehearsal/${neo ? "NeoForge" : "Forge"}Plugin.class`;
  const common = "dev/dynamicx/rehearsal/Observer.class";
  const required = new Set([entry, common, descriptor]);
  try {
    const files = unzipSync(bytes, { filter(file) {
      return required.delete(file.name) && file.originalSize <= 128 * 1024;
    } });
    const meta = parseToml(Buffer.from(files[descriptor]).toString("utf8"));
    if (meta.modLoader !== "javafml" || !Array.isArray(meta.mods) || !meta.mods.some(mod =>
        mod && typeof mod === "object" && "modId" in mod && mod.modId === "dynamicx_rehearsal" &&
        "version" in mod && mod.version === JAVA_OBSERVER_VERSION)) throw new Error();
    for (const key of [entry, common])
      if (Buffer.from(files[key]).readUInt32BE() !== 0xcafebabe) throw new Error();
  } catch {
    throw runtimeError("INVALID_PLUGIN", `Invalid Java rehearsal JAR for ${version}: ${name}`);
  }
  return bytes;
}

export function bedrockBundle(root: string) {
  const override = process.env.DYNAMICX_REHEARSAL_PLUGIN_DIR?.trim();
  const dir = override ? resolve(root, override) : join(root, "native/bedrock-rehearsal/bin", BDS_OBSERVER);
  const get = (name: string, limit: number) => (!override ? embeddedAsset(`plugins/${BDS_OBSERVER}/${name}`) : undefined)
    ?? readAsset(join(dir, name), limit);
  const binary = get(dll, 64 * 1024 * 1024);
  if (!binary && !override) return;
  const descriptor = get(manifest, 65536);
  if (!binary || !descriptor) throw runtimeError("INVALID_PLUGIN", "Bedrock requires a paired DLL and manifest");
  return { binary, descriptor };
}

export function validateBedrockPlugin(bytes: Buffer, version: string, loader: string) {
  const meta = JSON.parse(bytes.toString("utf8"));
  if (meta.name !== BDS_OBSERVER || meta.entry !== dll || meta.type !== "native" ||
      meta.version !== BDS_VERSION || meta.extraInfo?.dynamicxLoaderVersion !== loader ||
      meta.extraInfo?.dynamicxProfile !== `bedrock-bds-${version}-ll-${loader}`)
    throw runtimeError("INVALID_PLUGIN", "Bedrock plugin must match the exact BDS and LeviLamina versions");
}

// Capture the actual bytes selected at discovery. Only the private copy may receive an overlay.
export function pluginFile(path: string, bytes: Buffer) {
  return { path, bytes, sha256: digest(bytes) };
}
export type PluginFile = ReturnType<typeof pluginFile>;
export async function stagePlugins(root: string, files: PluginFile[]) {
  for (const file of files) {
    if (digest(file.bytes) !== file.sha256) throw runtimeError("RUNTIME_CHANGED", "Rehearsal plugin changed");
    const path = join(root, file.path);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file.bytes);
  }
}
