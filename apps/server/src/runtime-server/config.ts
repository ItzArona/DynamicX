import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { deepFreeze } from "../rehearsal/validation.js";
import { isJava, targetInfo } from "../types.js";
import { JAVA_OBSERVER, JAVA_OBSERVER_VERSION } from "./java-plugin.js";
import {
  BDS_OBSERVER, BDS_VERSION, bedrockBundle, javaPluginBytes, javaPluginName,
  pluginFile, validateBedrockPlugin, type PluginFile,
} from "./plugins.js";
import type { RuntimeProfile } from "../rehearsal/types.js";
import {
  checkAborted,
  runtimeError,
  type InstalledRuntime,
  type RuntimeServerOptions,
} from "./types.js";

// Only these root entries are disposable, never executable installation inputs.
// Keep libraries (including loader-generated jars), mods, config, defaultconfigs,
// scripts and datapacks: a generated file can still determine server behavior.
// Original worlds, caches, diagnostics and ownership state are not copied or hashed.
export const runtimeExcludedRootEntries = Object.freeze([
  "world",
  "worlds",
  "world_nether",
  "world_the_end",
  "logs",
  "crash-reports",
  "crashdumps",
  "backups",
  "cache",
  "caches",
  ".cache",
  "debug",
  ".git",
  ".dynamicx-rehearsal-owned.json",
  ".dynamicx-runtime-owner.json",
]);

export async function runtimeContentSnapshot(
  root: string,
  excludedRootEntries: readonly string[] = runtimeExcludedRootEntries,
  signal?: AbortSignal
): Promise<{
  artifacts: InstalledRuntime["artifacts"];
  directories: string[];
}> {
  const excluded = new Set(
    excludedRootEntries.map((name) => name.toLowerCase())
  );
  const artifacts: InstalledRuntime["artifacts"] = [],
    directories: string[] = [];
  const budget = { entries: 0, bytes: 0 };
  async function visit(
    path: string,
    name: string,
    depth: number
  ): Promise<void> {
    if (signal) checkAborted(signal);
    if (++budget.entries > 150000 || depth > 40)
      throw runtimeError(
        "RUNTIME_COPY_LIMIT",
        "Installation exceeds inventory budget"
      );
    const info = await lstat(path);
    if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()))
      throw runtimeError(
        "UNSAFE_RUNTIME_PATH",
        "Runtime distribution contains a link or non-regular entry"
      );
    // Even an excluded root entry cannot be a link/reparse point.
    if (depth === 1 && excluded.has(name.toLowerCase())) return;
    if (info.isDirectory()) {
      if (name) directories.push(name);
      for (const entry of (await readdir(path)).sort())
        await visit(
          join(path, entry),
          name ? `${name}/${entry}` : entry,
          depth + 1
        );
    } else {
      budget.bytes += info.size;
      if (budget.bytes > 8 * 1024 ** 3)
        throw runtimeError(
          "RUNTIME_COPY_LIMIT",
          "Installation exceeds inventory byte budget"
        );
      const sha256 = await fileDigest(path);
      const after = await lstat(path);
      if (
        !after.isFile() ||
        after.isSymbolicLink() ||
        info.dev !== after.dev ||
        info.ino !== after.ino ||
        info.size !== after.size ||
        info.mtimeMs !== after.mtimeMs ||
        info.ctimeMs !== after.ctimeMs
      )
        throw runtimeError(
          "RUNTIME_CHANGED",
          `Runtime changed during inventory: ${name}`
        );
      artifacts.push({ path: name, sha256 });
    }
  }
  await visit(root, "", 0);
  artifacts.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  directories.sort();
  return { artifacts, directories };
}

export async function verifyRuntimeContent(
  installed: InstalledRuntime,
  root: string,
  signal: AbortSignal
): Promise<void> {
  if (!installed.content) return;
  let actual: Awaited<ReturnType<typeof runtimeContentSnapshot>>;
  try {
    actual = await runtimeContentSnapshot(
      root,
      installed.content.excludedRootEntries,
      signal
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw runtimeError(
        "RUNTIME_CHANGED",
        "Runtime content disappeared during preparation"
      );
    throw error;
  }
  if (
    JSON.stringify(actual.artifacts) !== JSON.stringify(installed.artifacts) ||
    JSON.stringify(actual.directories) !==
      JSON.stringify(installed.content.directories)
  )
    throw runtimeError(
      "RUNTIME_CHANGED",
      "Runtime content changed, was added, or is missing since discovery"
    );
}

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
  if (isAbsolute(command)) return await realpath(command);
  if (command !== "java" && command !== "java.exe")
    return childPath(source, command);
  const names = process.platform === "win32" ? ["java.exe"] : ["java"];
  for (const directory of (process.env.PATH ?? process.env.Path ?? "")
    .split(delimiter)
    .filter(Boolean)) {
    for (const name of names) {
      const path = resolve(directory.replace(/^"|"$/g, ""), name);
      try {
        // System launchers commonly use alternatives links. Pin the resolved
        // regular file; copied installation paths still reject all links.
        const executable = await realpath(path);
        await regularFile(executable);
        return executable;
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
async function installed(source: string, root: string): Promise<InstalledRuntime> {
  source = resolve(source);
  const info = await lstat(source);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw runtimeError(
      "UNSAFE_RUNTIME_PATH",
      "Runtime source must be a real directory, not a link"
    );
  source = await realpath(source);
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
  const pluginFiles: PluginFile[] = [];
  let javaMod = false;
  let observerSha = runtimeSha,
    identitySha = runtimeSha,
    content: InstalledRuntime["content"],
    loader: RuntimeProfile["loader"] = null;
  if (commandRelative)
    artifacts.push({ path: relative(source, command), sha256: runtimeSha });
  if (!java) {
    const base = 'mods/' + BDS_OBSERVER + '/';
    const dll = base + BDS_OBSERVER + '.dll';
    const manifest = base + 'manifest.json';
    if (meta.plugin && childPath(source, meta.plugin) !== join(source, dll))
      throw runtimeError('INVALID_PLUGIN', 'Expected the LeviLamina DynamicX rehearsal mod layout');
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
    if (loaderMeta.name !== loader.name || loaderMeta.version !== loader.version)
      throw runtimeError('INVALID_PLUGIN', 'LeviLamina version differs from the installation manifest');
    artifacts.push({ path: relative(source, loaderFile), sha256: loader.sha256 });
    const bundle = bedrockBundle(root);
    if (bundle) {
      validateBedrockPlugin(bundle.descriptor, version, loader.version);
      pluginFiles.push(pluginFile(dll, bundle.binary), pluginFile(manifest, bundle.descriptor));
      observerSha = pluginFiles[0].sha256;
    } else {
      const plugin = childPath(source, dll);
      const descriptor = childPath(source, manifest);
      await regularFile(plugin);
      await regularFile(descriptor);
      const bytes = await readFile(descriptor);
      validateBedrockPlugin(bytes, version, loader.version);
      observerSha = await fileDigest(plugin);
      artifacts.push({ path: dll, sha256: observerSha },
        { path: manifest, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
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
    const excludedRootEntries = [...runtimeExcludedRootEntries];
    // server.properties is retained as an input identity, then replaced in the owned
    // copy. Its custom level-name directory is original world data, not a runtime.
    try {
      const properties = join(source, "server.properties");
      await regularFile(properties);
      if ((await lstat(properties)).size > 65536)
        throw runtimeError(
          "RUNTIME_MANIFEST_INVALID",
          "server.properties exceeds 64 KiB"
        );
      const level = /^\s*level-name\s*[=:]\s*(.*?)\s*$/m.exec(
        await readFile(properties, "utf8")
      )?.[1];
      if (level) {
        if (
          /[\\/\0:]/.test(level) ||
          level === "." ||
          level === ".." ||
          [
            "mods",
            "libraries",
            "config",
            "defaultconfigs",
            "scripts",
            "datapacks",
            "plugins",
            "bin",
            "runtime",
          ].includes(level.toLowerCase())
        )
          throw runtimeError(
            "UNSAFE_RUNTIME_PATH",
            "Custom level-name must not hide executable installation content"
          );
        // Only a recognizable existing save may expand the world exclusion; an
        // arbitrary directory name must never turn installed code into a cache.
        try {
          await regularFile(join(source, level, "level.dat"));
          excludedRootEntries.push(level.toLowerCase());
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const snapshot = await runtimeContentSnapshot(source, excludedRootEntries);
    for (const required of artifacts)
      if (
        !snapshot.artifacts.some(
          (file) =>
            file.path === required.path.split(sep).join("/") &&
            file.sha256 === required.sha256
        )
      )
        throw runtimeError(
          "RUNTIME_CHANGED",
          `Required launch input is excluded or changed: ${required.path}`
        );
    artifacts.splice(0, artifacts.length, ...snapshot.artifacts);
    content = { directories: snapshot.directories, excludedRootEntries };
    // This is a copied-installation identity, not a full JRE or hermetic dependency
    // identity. External JRE libraries/environment/network resources are out of scope.
    // Hash paths as well as bytes so additions, removals and renames change identity.
    const distributionSha = createHash("sha256")
      .update(
        JSON.stringify({
          scope: "copied-installation-tree-v1",
          ...snapshot,
          excludedRootEntries,
        })
      )
      .digest("hex");
    identitySha = createHash("sha256")
      .update(
        JSON.stringify({
          scope: "java-launcher-and-installation-v1",
          javaExecutableSha256: runtimeSha,
          command: commandRelative
            ? relative(source, command).split(sep).join("/")
            : "external-java",
          args,
          distributionSha,
        })
      )
      .digest("hex");
    observerSha = createHash("sha256")
      .update("DynamicX Java RCON command observations v1")
      .digest("hex");
    loader = {
      name: target.loader,
      version: String(meta.loaderVersion ?? "installed"),
      // Loader identity covers its entire retained distribution, not just @argfiles.
      sha256: distributionSha,
    };
    if (loader.version.startsWith(target.loaderLine + '.')) {
      const path = 'mods/' + javaPluginName(version);
      const existing = snapshot.artifacts.find(item => item.path === path);
      const bytes = javaPluginBytes(root, version, existing ? source : undefined);
      if (bytes) {
        const jar = pluginFile(path, bytes);
        if (existing && jar.sha256 !== existing.sha256)
          throw runtimeError('RUNTIME_CHANGED', 'Java rehearsal plugin changed during discovery');
        if (!existing) pluginFiles.push(jar);
        observerSha = jar.sha256;
        javaMod = true;
      }
    }
  }
  const profile: RuntimeProfile = deepFreeze({
    id: `${kind}-${version}-${identitySha.slice(0, 12)}-${observerSha.slice(
      0,
      12
    )}`,
    kind,
    gameVersion: version,
    digestScope: "installed-artifacts",
    runtime: {
      name: java
        ? "Java launcher + copied installation tree (not full JRE)"
        : "Bedrock Dedicated Server",
      version,
      sha256: identitySha,
    },
    loader,
    observer: {
      name: java ? (javaMod ? JAVA_OBSERVER : 'Java RCON command observations') : BDS_OBSERVER,
      version: java ? (javaMod ? JAVA_OBSERVER_VERSION : '1') : BDS_VERSION,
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
    commandSha256: runtimeSha,
    args: [...args],
    profile,
    artifacts,
    pluginFiles,
    content,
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
      const local = join(root, '.local', 'runtimes', 'bedrock-bds-1.26.60.6-ll-26.60.13');
      if (await lstat(join(local, 'dynamicx-bedrock-runtime.json')).then(s => s.isFile(), () => false))
        sources.push(local);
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
      const runtime = await installed(resolve(root, source), root);
      if (!runtimes.some((item) => item.profile.id === runtime.profile.id))
        runtimes.push(runtime);
    } catch (error) {
      diagnostics.push(`${source}: ${(error as Error).message}`);
    }
  }
  return { runtimes, diagnostics };
}
