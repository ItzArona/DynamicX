import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { deepFreeze } from "../rehearsal/validation.js";
import { isJava, targetInfo } from "../types.js";
import type { RuntimeProfile } from "../rehearsal/types.js";
import {
  runtimeError,
  type InstalledRuntime,
  type RuntimeServerOptions,
} from "./types.js";

export async function fileDigest(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
export function childPath(root: string, name: string): string {
  if (
    !name ||
    name.includes("\0") ||
    isAbsolute(name) ||
    name.split(/[\\/]/).some((p) => p === "..")
  )
    throw runtimeError(
      "UNSAFE_RUNTIME_PATH",
      "Runtime manifest paths must stay inside its installation"
    );
  const path = resolve(root, name),
    rel = relative(root, path);
  if (!rel || rel.startsWith(".." + sep) || rel === ".." || isAbsolute(rel))
    throw runtimeError(
      "UNSAFE_RUNTIME_PATH",
      "Runtime path escapes its installation"
    );
  return path;
}
async function regularFile(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink())
    throw runtimeError("UNSAFE_RUNTIME_PATH", `Expected regular file: ${path}`);
}
async function jsonFile(path: string): Promise<Record<string, any>> {
  await regularFile(path);
  const info = await lstat(path);
  if (info.size > 65536)
    throw runtimeError(
      "RUNTIME_MANIFEST_INVALID",
      "Runtime manifest exceeds 64 KiB"
    );
  const value = JSON.parse(await readFile(path, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw runtimeError("RUNTIME_MANIFEST_INVALID", "Invalid manifest object");
  return value;
}
async function resolveJavaCommand(
  command: string,
  source: string
): Promise<string> {
  if (isAbsolute(command)) return command;
  if (command !== "java" && command !== "java.exe")
    return childPath(source, command);
  const names = process.platform === "win32" ? ["java.exe"] : ["java"];
  for (const directory of (process.env.PATH ?? process.env.Path ?? "")
    .split(delimiter)
    .filter(Boolean)) {
    for (const name of names) {
      const path = resolve(directory.replace(/^"|"$/g, ""), name);
      try {
        await regularFile(path);
        return await realpath(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  throw runtimeError(
    "RUNTIME_NOT_INSTALLED",
    "Java executable was not found in PATH; configure an absolute launch.command"
  );
}
async function installed(source: string): Promise<InstalledRuntime> {
  source = await realpath(resolve(source));
  const info = await lstat(source);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw runtimeError(
      "UNSAFE_RUNTIME_PATH",
      "Runtime source must be a directory"
    );
  let meta: Record<string, any> | undefined;
  for (const name of [
    "dynamicx-runtime.json",
    "dynamicx-server.json",
    "dynamicx-bedrock-runtime.json",
  ]) {
    try {
      meta = await jsonFile(join(source, name));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (!meta)
    throw runtimeError(
      "RUNTIME_MANIFEST_MISSING",
      "Installation has no supported DynamicX runtime manifest"
    );
  if (
    meta.installed === false ||
    (meta.installationStatus && meta.installationStatus !== "installed")
  )
    throw runtimeError(
      "RUNTIME_NOT_INSTALLED",
      "Runtime installation has not completed"
    );
  const version =
    meta.gameVersion ??
    meta.bdsVersion ??
    meta.serverVersion ??
    meta.minecraftVersion ??
    meta.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version))
    throw runtimeError(
      "RUNTIME_MANIFEST_INVALID",
      "Manifest must identify an exact game/server version"
    );
  const java = isJava(version),
    target = targetInfo(version),
    kind = java ? "java" : "bedrock-ll";
  if (meta.kind && meta.kind !== kind)
    throw runtimeError(
      "RUNTIME_MANIFEST_INVALID",
      "Runtime kind/version mismatch"
    );
  const launch = meta.launch;
  let command =
    launch?.command ??
    meta.executable ??
    meta.entry ??
    (java ? undefined : "bedrock_server_mod.exe");
  const args = launch?.args ?? meta.args ?? [];
  if (
    typeof command !== "string" ||
    !command ||
    command.includes("\0") ||
    !Array.isArray(args) ||
    args.length > 128 ||
    args.some((a) => typeof a !== "string" || /[\r\n\0]/.test(a))
  )
    throw runtimeError(
      "RUNTIME_MANIFEST_INVALID",
      "Manifest must provide an executable and bounded argument array"
    );
  if (launch?.cwd !== undefined && launch.cwd !== ".")
    throw runtimeError(
      "RUNTIME_MANIFEST_INVALID",
      "Only installation-root launch.cwd is supported"
    );
  if (java && (!launch || meta.launchReady === false))
    throw runtimeError(
      "RUNTIME_NOT_INSTALLED",
      "Java requires an installed direct launch configuration"
    );
  const commandRelative =
    !java ||
    (!isAbsolute(command) && command !== "java" && command !== "java.exe");
  if (!java && isAbsolute(command))
    throw runtimeError(
      "UNSAFE_RUNTIME_PATH",
      "Bedrock executable must be inside the copied distribution"
    );
  command = java
    ? await resolveJavaCommand(command, source)
    : childPath(source, command);
  // Shell wrappers hide ownership of the actual server process and are deliberately rejected.
  if (/\.(?:cmd|bat|ps1|sh)$/i.test(command))
    throw runtimeError(
      "UNSAFE_RUNTIME_LAUNCH",
      "Use a direct executable, not a shell launcher"
    );
  await regularFile(command);
  const runtimeSha = await fileDigest(command);
  const artifacts: { path: string; sha256: string }[] = [];
  let observerSha = runtimeSha,
    loader: RuntimeProfile["loader"] = null;
  if (commandRelative)
    artifacts.push({ path: relative(source, command), sha256: runtimeSha });
  if (!java) {
    const plugin = childPath(
      source,
      meta.plugin ??
        "mods/DynamicXBedrockRehearsal/DynamicXBedrockRehearsal.dll"
    );
    await regularFile(plugin);
    observerSha = await fileDigest(plugin);
    const loaderFile = childPath(source, "mods/LeviLamina/LeviLamina.dll");
    await regularFile(loaderFile);
    const loaderMeta = await jsonFile(
      join(source, "mods", "LeviLamina", "manifest.json")
    );
    loader = {
      name: "LeviLamina",
      version: String(
        meta.loaderVersion ?? meta.loader?.version ?? loaderMeta.version
      ),
      sha256: await fileDigest(loaderFile),
    };
    artifacts.push(
      { path: relative(source, plugin), sha256: observerSha },
      { path: relative(source, loaderFile), sha256: loader.sha256 }
    );
  } else {
    const declaredLoader =
      typeof meta.loader === "string" ? meta.loader : meta.loader?.name;
    if (declaredLoader && declaredLoader !== target.loader)
      throw runtimeError(
        "RUNTIME_MANIFEST_INVALID",
        "Java loader does not match target edition"
      );
    const argfiles = args.filter((a: string) => a.startsWith("@")) as string[];
    if (!argfiles.some((a) => /^@libraries[\\/]/.test(a)))
      throw runtimeError(
        "RUNTIME_NOT_INSTALLED",
        "Java installer argument file is missing"
      );
    for (const argfile of argfiles) {
      const path = childPath(source, argfile.slice(1));
      await regularFile(path);
      const sha256 = await fileDigest(path);
      artifacts.push({ path: relative(source, path), sha256 });
    }
    observerSha = createHash("sha256")
      .update(JSON.stringify(artifacts))
      .digest("hex");
    loader = {
      name: target.loader,
      version: String(meta.loaderVersion ?? "installed"),
      sha256: observerSha,
    };
  }
  const profile: RuntimeProfile = deepFreeze({
    id: `${kind}-${version}-${runtimeSha.slice(0, 12)}-${observerSha.slice(
      0,
      12
    )}`,
    kind,
    gameVersion: version,
    digestScope: "installed-artifacts",
    runtime: {
      name: java
        ? "Minecraft Java dedicated server"
        : "Bedrock Dedicated Server",
      version,
      sha256: runtimeSha,
    },
    loader,
    observer: {
      name: java
        ? "Java RCON command observations"
        : "DynamicXBedrockRehearsal",
      version: "1",
      sha256: observerSha,
    },
    capabilities: {
      recording: true,
      replay: false,
      realTime: true,
      step: false,
    },
    installed: true,
    authoritative: false,
  });
  return {
    source,
    command: commandRelative ? relative(source, command) : command,
    commandRelative,
    args: [...args],
    profile,
    artifacts,
  };
}

export async function discoverRuntimes(
  options: RuntimeServerOptions
): Promise<{ runtimes: InstalledRuntime[]; diagnostics: string[] }> {
  const root = resolve(options.root ?? process.cwd());
  const resRoot = process.env.DYNAMICX_RES_ROOT
    ? resolve(root, process.env.DYNAMICX_RES_ROOT)
    : join(root, ".dynamicx-res");
  let sources = options.sources;
  if (!sources) {
    const env =
      process.env.DYNAMICX_RUNTIME_SOURCES ??
      process.env.DYNAMICX_RUNTIME_SOURCE;
    if (env) {
      if (env.trim().startsWith("[")) {
        const parsed: unknown = JSON.parse(env);
        if (
          !Array.isArray(parsed) ||
          parsed.some((p) => typeof p !== "string" || !p)
        )
          throw runtimeError(
            "RUNTIME_CONFIGURATION_INVALID",
            "DYNAMICX_RUNTIME_SOURCES must be a JSON array of paths"
          );
        sources = parsed as string[];
      } else sources = env.split(delimiter).filter(Boolean);
    } else {
      sources = [join(resRoot, "servers", "bedrock", "bds-ll")];
      try {
        for (const entry of await readdir(join(resRoot, "servers", "java"), {
          withFileTypes: true,
        }))
          if (entry.isDirectory() && !entry.name.startsWith("."))
            sources.push(join(resRoot, "servers", "java", entry.name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  const runtimes: InstalledRuntime[] = [],
    diagnostics: string[] = [];
  for (const source of [...new Set(sources)]) {
    try {
      const runtime = await installed(resolve(root, source));
      if (!runtimes.some((item) => item.profile.id === runtime.profile.id))
        runtimes.push(runtime);
    } catch (error) {
      diagnostics.push(`${source}: ${(error as Error).message}`);
    }
  }
  return { runtimes, diagnostics };
}
