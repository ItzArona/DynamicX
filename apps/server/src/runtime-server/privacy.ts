import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runtimeError } from "./types.js";

export const runtimeIsolation = {
  process: "owned-child",
  world: "owned-temporary-copy",
  networkSandbox: false,
  hostSecuritySandbox: false,
  limitation: "Loopback listeners do not prevent outbound connections or host access by installed server code.",
} as const;

export function redactRuntimeText(text: string, secret?: string): string {
  if (secret) text = text.split(secret).join("[REDACTED]");
  return text.replace(
    /((?:DYNAMICX_REHEARSAL_IPC_TOKEN|rcon\.password|ipc[_-]?token|rcon[_-]?password)["']?\s*[:=]\s*)[^\s,;}]+/gi,
    "$1[REDACTED]",
  );
}

export function redactRuntimeValue(value: unknown, secret: string): any {
  if (typeof value === "string") return redactRuntimeText(value, secret);
  if (Array.isArray(value)) return value.map(item => redactRuntimeValue(item, secret));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    /^(?:token|password|ipc[_-]?token|rcon[._-]?password)$/i.test(key)
      ? "[REDACTED]" : redactRuntimeValue(item, secret),
  ]));
}

export async function disableBedrockUploads(root: string): Promise<void> {
  const path = join(root, "mods", "LeviLamina", "config", "Config.json");
  let config: Record<string, any>;
  try {
    config = JSON.parse(await readFile(path, "utf8"));
  } catch (error: any) {
    if (error.code !== "ENOENT") throw runtimeError("RUNTIME_CONFIG_INVALID", "Cannot safely configure copied LeviLamina privacy settings");
    config = {};
  }
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw runtimeError("RUNTIME_CONFIG_INVALID", "Copied LeviLamina configuration must be an object");
  const object = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
  config.modules = object(config.modules);
  config.modules.crashLogger = object(config.modules.crashLogger);
  config.modules.crashLogger.uploadToSentry = false;
  config.targeted = object(config.targeted);
  config.targeted.enableStatistics = false;
  config.targeted.preserveInputLine = false;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(config, null, 2) + "\n");
}
