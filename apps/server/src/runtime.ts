import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, realpathSync } from "node:fs";
import { isSea } from "node:sea";

export const embedded = isSea();
export const applicationVersion = "0.1.0";
type Payload = { get: (key: string) => Buffer | undefined };
const payload = (
  globalThis as typeof globalThis & { [key: symbol]: Payload | undefined }
)[Symbol.for("dynamicx.payload")];
if (embedded && !payload)
  throw new Error("Protected payload was not initialized");

export function applicationRoot() {
  return embedded
    ? dirname(realpathSync(process.execPath))
    : resolve(fileURLToPath(new URL("../../../", import.meta.url)));
}
export function localPath(root: string, value: string) {
  return isAbsolute(value) ? value : resolve(root, value);
}
export function runtimeOptions(
  args = process.argv.slice(2),
  env = process.env
) {
  let port = env.DYNAMICX_PORT || "4173",
    data = env.DYNAMICX_DATA || ".dynamicx",
    resources = env.DYNAMICX_RESOURCES,
    resRoot = env.DYNAMICX_RES_ROOT || ".dynamicx-res";
  let mode: "http" | "stdio" = "http";
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === "--http" || flag === "--stdio") {
      mode = flag === "--stdio" ? "stdio" : "http";
      continue;
    }
    if (
      [
        "--help",
        "-h",
        "--version",
        "--licenses",
        "--print-config",
        "--print-paths",
      ].includes(flag)
    )
      continue;
    if (!["--port", "--data-dir", "--resources"].includes(flag))
      throw new Error(`未知参数 ${flag}；使用 --help 查看用法`);
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new Error(`${flag} 需要一个值`);
    if (flag === "--port") port = value;
    else if (flag === "--data-dir") data = value;
    else resources = value;
  }
  const root = applicationRoot(),
    number = Number(port);
  if (!Number.isInteger(number) || number < 1024 || number > 65535)
    throw new Error("端口必须在 1024..65535");
  return {
    root,
    data: localPath(root, data),
    resRoot: localPath(root, resRoot),
    port: number,
    mode,
    resources: resources
      ? localPath(root, resources)
      : join(root, "MinecraftBE-Resources"),
  };
}
export function embeddedAsset(key: string): Buffer | undefined {
  return embedded ? payload!.get(key) : undefined;
}
export function licenseText() {
  if (embedded)
    return ["legal/LICENSE", "legal/THIRD-PARTY-NOTICES.txt"]
      .map((key) => embeddedAsset(key)!.toString("utf8"))
      .join("\n\n");
  return (
    readFileSync(join(applicationRoot(), "LICENSE"), "utf8") +
    "\n源码依赖保留各自的 LICENSE / NOTICE；完整发行声明由 npm run build:binary 收集。\n"
  );
}
export function mcpConfiguration(options = runtimeOptions([])) {
  const command = embedded ? realpathSync(process.execPath) : process.execPath;
  const args = embedded
    ? ["--stdio"]
    : [join(applicationRoot(), "apps/server/dist/index.js"), "--stdio"];
  const defaults = runtimeOptions([], {});
  if (options.port !== defaults.port) args.push("--port", String(options.port));
  if (options.data !== defaults.data) args.push("--data-dir", options.data);
  if (options.resources !== defaults.resources)
    args.push("--resources", options.resources);
  return { mcpServers: { dynamicx: { command, args } } };
}
