import { textureAnimation } from "./texture-animation.js";
import { forEachConcurrent } from "./io-pool.js";
import { createWriteStream, existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";
import yauzl from "yauzl";
import { parse as parseToml } from "smol-toml";
import {
  JAVA_VERSIONS,
  blockKey,
  targetInfo,
  type Block,
  type BlockDefinition,
  type JavaModInfo,
  type Project,
  type State,
} from "./types.js";
import { restorePath, storePath } from "./portable-path.js";

interface Pack {
  id: string;
  version: string;
  kind: "vanilla" | "mod";
  name: string;
  modVersion?: string;
  source: string;
  importedAt: string;
  loader: string;
  modIds: string[];
  dependencies: unknown;
  blockCount: number;
}
interface Loaded {
  pack: Pack;
  files: Set<string>;
  blocks: Map<string, any>;
  reports: Record<string, any>;
  json: Map<string, any>;
}
const ID = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/,
  UUID = /^[a-f0-9-]{36}$/;
const FACES = ["up", "down", "north", "south", "east", "west"] as const;
const accepted = (p: string) =>
  /^(?:assets\/[a-z0-9_.-]+\/(?:blockstates|models|lang)\/[a-z0-9_./-]+\.json|assets\/[a-z0-9_.-]+\/textures\/[a-z0-9_./-]+\.png(?:\.mcmeta)?|reports\/blocks\.json|version\.json|pack\.mcmeta|META-INF\/(?:neoforge\.)?mods\.toml)$/.test(
    p
  );
const safe = (p: string) => {
  if (
    !p ||
    p.includes("\\") ||
    p.includes("\0") ||
    p.startsWith("/") ||
    p.split("/").some((s) => s === ".." || s === ".") ||
    /^[a-z]:/i.test(p)
  )
    throw new Error("Unsafe Java resource path");
  return p;
};
const canonical = (id: string) => (id.includes(":") ? id : "minecraft:" + id);
const location = (id: string, kind: string, suffix: string) => {
  if (!ID.test(canonical(id)) || id.includes(".."))
    throw new Error("Invalid Java resource location");
  const [ns, path] = canonical(id).split(":");
  return `assets/${ns}/${kind}/${path}${suffix}`;
};
async function files(root: string, depth = 0): Promise<string[]> {
  if (depth > 32) throw new Error("Java resource nesting exceeds 32");
  const result: string[] = [];
  for (const e of await readdir(root, { withFileTypes: true })) {
    if (e.isSymbolicLink())
      throw new Error("Java resources must not contain symbolic links");
    const p = join(root, e.name);
    if (e.isDirectory()) result.push(...(await files(p, depth + 1)));
    else if (e.isFile()) result.push(p);
    if (result.length > 50000)
      throw new Error("Java resource file limit exceeded");
  }
  return result;
}
export function matchesVersionRange(version: string, range: string): boolean {
  const compare = (a: string, b: string) => {
    const av = a.split(".").map(Number),
      bv = b.split(".").map(Number);
    if ([...av, ...bv].some((n) => !Number.isInteger(n)))
      throw new Error("Unsupported Minecraft version range");
    for (let i = 0; i < Math.max(av.length, bv.length); i++) {
      const d = (av[i] || 0) - (bv[i] || 0);
      if (d) return d;
    }
    return 0;
  };
  if (/^\[\d+(?:\.\d+)*\]$/.test(range))
    return compare(version, range.slice(1, -1)) === 0;
  const m = range.match(/^([[(])([\d.]*),([\d.]*)([\])])$/);
  if (!m)
    throw new Error(
      `Unsupported Minecraft version range ${range}; use a mod with explicit Maven bounds`
    );
  return (
    (!m[2] ||
      (m[1] === "["
        ? compare(version, m[2]) >= 0
        : compare(version, m[2]) > 0)) &&
    (!m[3] ||
      (m[4] === "]" ? compare(version, m[3]) <= 0 : compare(version, m[3]) < 0))
  );
}
function overlapsLoaderLine(loader: string, range: string): boolean {
  const floor = loader === "forge" ? "47.0.0" : "21.1.0",
    ceiling = loader === "forge" ? "48.0.0" : "21.2.0";
  const exact = range.match(/^\[([\d.]+)\]$/);
  if (exact) return matchesVersionRange(exact[1], `[${floor},${ceiling})`);
  const match = range.match(/^([[(])([\d.]*),([\d.]*)([\])])$/);
  if (!match) throw new Error("Unsupported loader version range: " + range);
  if (matchesVersionRange(floor, range)) return true;
  // A later minimum within the supported line is valid; do not invent a pinned patch version.
  return (
    !!match[2] &&
    matchesVersionRange(match[2], `[${floor},${ceiling})`) &&
    (!match[3] || matchesVersionRange(match[2], `(,${match[3]}${match[4]}`))
  );
}
async function snapshot(source: string, dest: string) {
  let total = 0,
    count = 0;
  const charge = (size: number) => {
    if (
      ++count > 50000 ||
      size > 64 * 1024 * 1024 ||
      (total += size) > 1024 * 1024 * 1024
    )
      throw new Error(
        "Java resources exceed extraction limits (50000 files, 64 MiB/file, 1 GiB total)"
      );
  };
  if ((await stat(source)).isDirectory()) {
    const selected: { file: string; target: string }[] = [],
      dirs = new Set<string>();
    for (const file of await files(source)) {
      const name = safe(relative(source, file).split(sep).join("/"));
      if (!accepted(name)) continue;
      charge((await stat(file)).size);
      const target = join(dest, name);
      dirs.add(dirname(target));
      selected.push({ file, target });
    }
    await forEachConcurrent(
      [...dirs].sort((a, b) => a.length - b.length),
      async (dir) => {
        await mkdir(dir, { recursive: true });
      },
      24
    );
    await forEachConcurrent(
      selected,
      async ({ file, target }) => {
        await copyFile(file, target);
      },
      24
    );
    return;
  }
  if (!/\.(jar|zip)$/i.test(source))
    throw new Error(
      "Select a client/mod JAR, ZIP or extracted Java resource directory"
    );
  await new Promise<void>((ok, bad) =>
    yauzl.open(
      source,
      { lazyEntries: true, strictFileNames: true, validateEntrySizes: true },
      (error, zip) => {
        if (error || !zip) {
          bad(error);
          return;
        }
        let done = false;
        const fail = (e: unknown) => {
          if (!done) {
            done = true;
            zip.close();
            bad(e);
          }
        };
        zip.on("error", fail);
        zip.on("end", () => {
          if (!done) {
            done = true;
            ok();
          }
        });
        zip.on("entry", (entry) => {
          (async () => {
            const name = safe(entry.fileName),
              mode = (entry.externalFileAttributes >>> 16) & 0xf000;
            if (mode === 0xa000 || entry.generalPurposeBitFlag & 1)
              throw new Error(
                "Linked/encrypted Java resources are not supported"
              );
            if (!accepted(name)) {
              zip.readEntry();
              return;
            }
            charge(entry.uncompressedSize);
            const path = resolve(dest, name);
            if (!path.startsWith(resolve(dest) + sep))
              throw new Error("Java extraction path escaped");
            await mkdir(dirname(path), { recursive: true });
            await new Promise<void>((resolve, reject) =>
              zip.openReadStream(entry, (e, stream) => {
                if (e || !stream) {
                  reject(e);
                  return;
                }
                pipeline(stream, createWriteStream(path, { flags: "wx" })).then(
                  resolve,
                  reject
                );
              })
            );
            zip.readEntry();
          })().catch(fail);
        });
        zip.readEntry();
      }
    )
  );
}

export class JavaResources {
  private registry = new Map<string, Pack>();
  private loaded = new Map<string, Loaded>();
  private definitions = new Map<string, BlockDefinition>();
  private mutations: Promise<void> = Promise.resolve();
  constructor(private root: string, private data: string) {}
  private folder(id: string) {
    if (!UUID.test(id)) throw new Error("Invalid Java resource ID");
    return join(this.data, "java-resources", id);
  }
  async init() {
    await this.mutate(async () => {
      await mkdir(join(this.data, "java-resources"), { recursive: true });
      const file = join(this.data, "java-resources.json");
      if (existsSync(file))
        for (const pack of JSON.parse(await readFile(file, "utf8"))) {
          this.folder(pack.id);
          this.registry.set(pack.id, {
            ...pack,
            source: restorePath(pack.source, this.root, this.data),
          });
        }
    });
    const resRoot = process.env.DYNAMICX_RES_ROOT
      ? resolve(this.root, process.env.DYNAMICX_RES_ROOT)
      : join(this.root, ".dynamicx-res");
    const roots = process.env.DYNAMICX_JAVA_RESOURCES
      ? [resolve(this.root, process.env.DYNAMICX_JAVA_RESOURCES)]
      : [
          join(resRoot, "resources", "java"),
          join(this.root, "MinecraftJava-Resources"),
        ];
    for (const version of JAVA_VERSIONS)
      if (!this.base(version)) {
        for (const root of roots) {
          const dir = join(root, version),
            jar = join(root, version + ".jar");
          if (existsSync(join(dir, "version.json"))) {
            await this.import(version, dir);
            break;
          } else if (existsSync(jar)) {
            await this.import(version, jar);
            break;
          }
        }
      }
  }
  private mutate<T>(action: () => Promise<T>): Promise<T> {
    // Hold the queue through save, rollback and snapshot cleanup, not just rename.
    const result = this.mutations.then(action);
    this.mutations = result.then(
      () => {},
      () => {}
    );
    return result;
  }
  private async save() {
    const file = join(this.data, "java-resources.json"),
      tmp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(
        tmp,
        JSON.stringify(
          [...this.registry.values()].map((p) => ({
            ...p,
            source: storePath(p.source, this.root, this.data),
          })),
          null,
          2
        ),
        { flag: "wx" }
      );
      await rename(tmp, file);
    } finally {
      await rm(tmp, { force: true }).catch(() => {});
    }
  }
  private base(version: string) {
    return [...this.registry.values()].find(
      (p) =>
        p.kind === "vanilla" &&
        p.version === version &&
        existsSync(join(this.folder(p.id), "version.json"))
    );
  }
  versions() {
    return JAVA_VERSIONS.map((version) => {
      const p = this.base(version);
      return {
        version,
        ...targetInfo(version),
        recommended: false,
        available: !!p,
        resourceVersion: p ? version : null,
        resourceMode: p ? ("exact" as const) : ("missing" as const),
        source: p?.source || null,
        note: p
          ? "Exact-version Java assets; mod code is never executed. Runtime registry validation still requires the target game."
          : `Import the official Java ${version} client JAR or extracted assets with version.json. Bedrock resources cannot be shared with Java.`,
      };
    });
  }
  sources() {
    return [...this.registry.values()]
      .filter((p) => p.kind === "vanilla")
      .map((p) => ({
        version: p.version,
        source: p.source,
        available: existsSync(this.folder(p.id)),
        targets: [p.version],
      }));
  }
  async import(
    version: string,
    input: string,
    kind: "vanilla" | "mod" = "vanilla"
  ) {
    return this.mutate(() => this.importSnapshot(version, input, kind));
  }
  private async importSnapshot(
    version: string,
    input: string,
    kind: "vanilla" | "mod"
  ) {
    if (!JAVA_VERSIONS.includes(version as any))
      throw new Error("Unsupported Java target");
    const source = await realpath(input),
      id = randomUUID(),
      folder = this.folder(id);
    await mkdir(folder);
    try {
      await snapshot(source, folder);
      let name = basename(source),
        modVersion: string | undefined,
        modIds: string[] = [],
        dependencies: unknown = {};
      const target = targetInfo(version);
      if (kind === "vanilla") {
        const meta = JSON.parse(
          await readFile(join(folder, "version.json"), "utf8")
        );
        if (meta.id !== version || meta.world_version !== target.dataVersion)
          throw new Error(
            `Client version.json does not match Java ${version} / DataVersion ${target.dataVersion}`
          );
      } else {
        const metaPath = join(
          folder,
          "META-INF",
          target.loader === "neoforge" ? "neoforge.mods.toml" : "mods.toml"
        );
        if (!existsSync(metaPath))
          throw new Error(
            `Expected ${target.loader} metadata for Java ${version}; Bedrock Addons and other loaders are incompatible`
          );
        const meta = parseToml(await readFile(metaPath, "utf8")) as any;
        if (
          meta.modLoader !== "javafml" ||
          !Array.isArray(meta.mods) ||
          !meta.mods.length
        )
          throw new Error("Only JavaFML mod resource metadata is supported");
        if (
          !matchesVersionRange(
            target.loader === "forge" ? "47" : "4",
            String(meta.loaderVersion || "")
          )
        )
          throw new Error(
            "Mod JavaFML loader range does not match the target loader line"
          );
        modIds = meta.mods.map((m: any) => m.modId);
        if (
          modIds.some(
            (m) => typeof m !== "string" || !/^[a-z][a-z0-9_]{1,63}$/.test(m)
          )
        )
          throw new Error("Invalid mod ID");
        name = meta.mods.map((m: any) => m.displayName || m.modId).join(", ");
        const rawModVersion = meta.mods[0]?.version;
        if (
          typeof rawModVersion === "string" &&
          rawModVersion.trim() &&
          !rawModVersion.includes("${")
        ) {
          modVersion = rawModVersion.trim();
        }
        dependencies = meta.dependencies || {};
        for (const modId of modIds) {
          const deps = meta.dependencies?.[modId];
          const mc = Array.isArray(deps)
            ? deps.find((d: any) => d.modId === "minecraft")
            : null;
          if (!mc || !matchesVersionRange(version, String(mc.versionRange)))
            throw new Error(
              `Mod ${modId} does not declare compatibility with Minecraft ${version}`
            );
          for (const dep of deps)
            if (
              ["forge", "neoforge"].includes(dep.modId) &&
              (dep.modId !== target.loader ||
                !overlapsLoaderLine(target.loader, String(dep.versionRange)))
            )
              throw new Error(
                `Mod ${modId} requires a different loader version; check its dependency metadata`
              );
        }
      }
      const pack: Pack = {
        id,
        version,
        kind,
        name,
        ...(modVersion ? { modVersion } : {}),
        source,
        importedAt: new Date().toISOString(),
        loader: target.loader,
        modIds,
        dependencies,
        blockCount: 0,
      };
      this.registry.set(id, pack);
      const loaded = await this.load(id);
      pack.blockCount = loaded.blocks.size;
      if (kind === "vanilla" && !pack.blockCount)
        throw new Error("Client contains no Java blockstates");
      const previous =
        kind === "vanilla"
          ? [...this.registry.values()].filter(
              (p) => p.id !== id && p.kind === kind && p.version === version
            )
          : [];
      for (const p of previous) this.registry.delete(p.id);
      try {
        await this.save();
      } catch (error) {
        for (const p of previous) this.registry.set(p.id, p);
        throw error;
      }
      this.definitions.clear();
      for (const old of previous) {
        this.loaded.delete(old.id);
        await rm(this.folder(old.id), { recursive: true, force: true }).catch(
          (error) =>
            process.stderr.write(
              `Could not remove superseded Java snapshot: ${error.message}\n`
            )
        );
      }
      return {
        ...pack,
        available: true,
        targets: [version],
        warnings:
          kind === "mod"
            ? [
                "Assets only: install this mod and its dependencies in the matching game. JAR bytecode is not executed or included in exports.",
              ]
            : [],
      };
    } catch (error) {
      this.registry.delete(id);
      this.loaded.delete(id);
      await rm(folder, { recursive: true, force: true });
      throw error;
    }
  }
  private async load(id: string): Promise<Loaded> {
    if (this.loaded.has(id)) return this.loaded.get(id)!;
    const pack = this.registry.get(id);
    if (!pack) throw new Error("Java resource pack not found");
    const root = this.folder(id),
      all = new Set(
        (await files(root)).map((f) => relative(root, f).split(sep).join("/"))
      ),
      blocks = new Map<string, any>();
    const loaded: Loaded = {
      pack,
      files: all,
      blocks,
      reports: {},
      json: new Map(),
    };
    const blockFiles = [...all].flatMap((file) => {
      const m = file.match(/^assets\/([^/]+)\/blockstates\/(.+)\.json$/);
      return m ? [{ key: `${m[1]}:${m[2]}`, file }] : [];
    });
    await forEachConcurrent(
      blockFiles,
      async ({ key, file }) => {
        blocks.set(key, await this.json(loaded, file));
      },
      24
    );
    if (all.has("reports/blocks.json")) {
      const reports = await this.json(loaded, "reports/blocks.json");
      if (!reports || typeof reports !== "object" || Array.isArray(reports))
        throw new Error("Invalid Java block registry report");
      for (const [name, entry] of Object.entries(reports) as [string, any][]) {
        if (
          !ID.test(name) ||
          !entry ||
          !Array.isArray(entry.states) ||
          !entry.states.length ||
          !entry.states.some((s: any) => s.default === true)
        )
          throw new Error(`Invalid Java registry entry: ${name}`);
        const props = entry.properties || {};
        if (
          typeof props !== "object" ||
          Array.isArray(props) ||
          Object.keys(props).length > 128
        )
          throw new Error(`Invalid Java registry properties: ${name}`);
        for (const [key, values] of Object.entries(props) as [string, any][])
          if (
            !key ||
            key.length > 128 ||
            !Array.isArray(values) ||
            !values.length ||
            values.some((v: any) => typeof v !== "string" || v.length > 256)
          )
            throw new Error(`Invalid Java registry property values: ${name}`);
        for (const state of entry.states) {
          if (
            !state ||
            typeof state !== "object" ||
            (!state.properties && Object.keys(props).length)
          )
            throw new Error(`Missing Java state properties: ${name}`);
          const values = state.properties || {};
          if (
            Object.keys(values).length !== Object.keys(props).length ||
            Object.entries(values).some(
              ([key, value]) =>
                !Object.hasOwn(props, key) || !props[key].includes(value)
            )
          )
            throw new Error(`Invalid Java registry state: ${name}`);
        }
      }
      loaded.reports = reports;
    }
    this.loaded.set(id, loaded);
    return loaded;
  }
  private async json(pack: Loaded, file: string) {
    if (!pack.json.has(file)) {
      const path = join(this.folder(pack.pack.id), safe(file));
      if ((await stat(path)).size > 64 * 1024 * 1024)
        throw new Error("Java JSON exceeds 64 MiB");
      pack.json.set(file, JSON.parse(await readFile(path, "utf8")));
    }
    return pack.json.get(file);
  }
  private enabled(project?: Project): string[] {
    return Array.isArray(project?.metadata.enabledMods)
      ? project.metadata.enabledMods.filter(
          (id): id is string => typeof id === "string" && UUID.test(id)
        )
      : [];
  }
  private async packs(version: string, project?: Project) {
    const base = this.base(version),
      result: Loaded[] = [];
    if (base) result.push(await this.load(base.id));
    for (const id of this.enabled(project)) {
      const p = this.registry.get(id);
      if (p?.kind === "mod" && p.version === version)
        result.push(await this.load(id));
    }
    return result;
  }
  serverModsDir(version: string) {
    const resRoot = process.env.DYNAMICX_RES_ROOT
      ? resolve(this.root, process.env.DYNAMICX_RES_ROOT)
      : join(this.root, ".dynamicx-res");
    const target = targetInfo(version);
    return join(
      resRoot,
      "servers",
      "java",
      `${target.loader}-${version}`,
      "mods"
    );
  }
  private async inspectServerModJar(
    jarPath: string,
    projectVersion: string,
    expectedLoader: "neoforge" | "forge"
  ): Promise<JavaModInfo> {
    const fileName = basename(jarPath);
    const fallbackName = fileName.replace(/\.jar$/i, "");
    let tomlEntryName: string | null = null;
    let tomlText: string | null = null;
    try {
      await new Promise<void>((ok, bad) => {
        yauzl.open(
          jarPath,
          { lazyEntries: true, strictFileNames: true },
          (error, zip) => {
            if (error || !zip) {
              bad(error || new Error("Cannot open JAR"));
              return;
            }
            let settled = false;
            const finish = (err?: unknown) => {
              if (settled) return;
              settled = true;
              try {
                zip.close();
              } catch {}
              if (err) bad(err);
              else ok();
            };
            zip.on("error", finish);
            zip.on("end", () => finish());
            zip.on("entry", (entry) => {
              if (
                entry.fileName === "META-INF/neoforge.mods.toml" ||
                entry.fileName === "META-INF/mods.toml"
              ) {
                if (entry.uncompressedSize > 512 * 1024) {
                  finish(new Error("mods.toml exceeds 512 KiB"));
                  return;
                }
                tomlEntryName = entry.fileName;
                zip.openReadStream(entry, (openErr, stream) => {
                  if (openErr || !stream) {
                    finish(openErr || new Error("Cannot read mods.toml"));
                    return;
                  }
                  const chunks: Buffer[] = [];
                  let size = 0;
                  stream.on("data", (chunk: Buffer) => {
                    size += chunk.length;
                    if (size <= 512 * 1024) chunks.push(chunk);
                  });
                  stream.on("error", finish);
                  stream.on("end", () => {
                    tomlText = Buffer.concat(chunks).toString("utf8");
                    finish();
                  });
                });
                return;
              }
              zip.readEntry();
            });
            zip.readEntry();
          }
        );
      });
    } catch (error) {
      return {
        id: `server-mod:${fileName}`,
        name: fallbackName,
        version: projectVersion,
        loader: expectedLoader,
        modIds: [],
        fileName,
        source: jarPath,
        origin: "server-dir",
        blockCount: 0,
        enabled: true,
        compatible: false,
        active: false,
        reason: `Failed to inspect mod JAR: ${(error as Error).message}`,
        compatibilityWarning: `Failed to inspect mod JAR: ${
          (error as Error).message
        }`,
        description: "Detected in Java server mods/ directory",
        warnings: ["Could not read mod metadata from JAR."],
      };
    }

    if (!tomlText || !tomlEntryName) {
      return {
        id: `server-mod:${fileName}`,
        name: fallbackName,
        version: projectVersion,
        loader: expectedLoader,
        modIds: [],
        fileName,
        source: jarPath,
        origin: "server-dir",
        blockCount: 0,
        enabled: true,
        compatible: false,
        active: false,
        reason: "Missing META-INF/neoforge.mods.toml or META-INF/mods.toml",
        compatibilityWarning:
          "Missing META-INF/neoforge.mods.toml or META-INF/mods.toml",
        description: "Detected in Java server mods/ directory",
        warnings: ["Not a recognized NeoForge/Forge mod JAR."],
      };
    }

    const detectedLoader: "neoforge" | "forge" =
      tomlEntryName === "META-INF/neoforge.mods.toml" ? "neoforge" : "forge";
    let name = fallbackName;
    let modVersion: string | undefined;
    let modIds: string[] = [];
    let compatible = true;
    let reason: string | undefined;
    try {
      const meta = parseToml(tomlText) as any;
      if (Array.isArray(meta.mods) && meta.mods.length) {
        modIds = meta.mods
          .map((m: any) => m?.modId)
          .filter(
            (m: unknown): m is string => typeof m === "string" && m.length > 0
          );
        name =
          meta.mods
            .map((m: any) => m?.displayName || m?.modId)
            .filter(Boolean)
            .join(", ") || fallbackName;
        const rawVer = meta.mods[0]?.version;
        if (
          typeof rawVer === "string" &&
          rawVer.trim() &&
          !rawVer.includes("${")
        ) {
          modVersion = rawVer.trim();
        }
      }
      if (detectedLoader !== expectedLoader) {
        compatible = false;
        reason = `Mod targets ${detectedLoader}, project requires ${expectedLoader}`;
      } else {
        for (const modId of modIds) {
          const deps = meta.dependencies?.[modId];
          if (!Array.isArray(deps)) continue;
          const mc = deps.find((d: any) => d?.modId === "minecraft");
          if (mc?.versionRange) {
            try {
              if (
                !matchesVersionRange(projectVersion, String(mc.versionRange))
              ) {
                compatible = false;
                reason = `Mod ${modId} targets Minecraft ${mc.versionRange}, not ${projectVersion}`;
                break;
              }
            } catch (err) {
              compatible = false;
              reason = (err as Error).message;
              break;
            }
          }
          for (const dep of deps) {
            if (["forge", "neoforge"].includes(dep?.modId)) {
              if (dep.modId !== expectedLoader) {
                compatible = false;
                reason = `Mod ${modId} requires ${dep.modId}, project uses ${expectedLoader}`;
                break;
              }
              if (dep.versionRange) {
                try {
                  if (
                    !overlapsLoaderLine(
                      expectedLoader,
                      String(dep.versionRange)
                    )
                  ) {
                    compatible = false;
                    reason = `Mod ${modId} requires ${expectedLoader} ${dep.versionRange}`;
                    break;
                  }
                } catch (err) {
                  compatible = false;
                  reason = (err as Error).message;
                  break;
                }
              }
            }
          }
          if (!compatible) break;
        }
      }
    } catch (error) {
      compatible = false;
      reason = `Invalid mod TOML metadata: ${(error as Error).message}`;
    }

    return {
      id: `server-mod:${fileName}`,
      name,
      version: projectVersion,
      ...(modVersion ? { modVersion } : {}),
      loader: detectedLoader,
      modIds,
      fileName,
      source: jarPath,
      origin: "server-dir",
      blockCount: 0,
      enabled: true,
      compatible,
      active: compatible,
      ...(reason ? { reason, compatibilityWarning: reason } : {}),
      description:
        "Detected in Java server mods/ directory (import to preview custom blocks)",
      warnings: [
        "Detected in Java server mods/ directory. Import via addon_manage to preview custom blocks.",
      ],
    };
  }
  async list(project: Project) {
    const target = targetInfo(project.version);
    const loader = target.loader as "neoforge" | "forge";
    const enabledIds = this.enabled(project);
    const imported: JavaModInfo[] = [...this.registry.values()]
      .filter((p) => p.kind === "mod")
      .map((p) => {
        const isEnabled = enabledIds.includes(p.id);
        const compatible = p.version === project.version;
        return {
          id: p.id,
          name: p.name,
          version: p.version,
          ...(p.modVersion ? { modVersion: p.modVersion } : {}),
          loader: p.loader,
          modIds: [...p.modIds],
          fileName: basename(p.source),
          source: p.source,
          origin: "imported" as const,
          importedAt: p.importedAt,
          blockCount: p.blockCount,
          enabled: isEnabled,
          compatible,
          active: compatible && isEnabled,
          ...(compatible
            ? {}
            : {
                reason: `Mod targets ${p.loader} ${p.version}, project is ${project.version}`,
                compatibilityWarning: `Mod targets ${p.loader} ${p.version}, project is ${project.version}`,
              }),
          description: "Java mod assets (not executed)",
          warnings: ["Install matching mod JARs and dependencies separately."],
        };
      });

    const modsDir = this.serverModsDir(project.version);
    const discovered: JavaModInfo[] = [];
    if (existsSync(modsDir)) {
      const importedSources = new Set(
        imported
          .filter((m) => m.version === project.version)
          .map((m) => m.source.toLowerCase())
      );
      const importedNames = new Set(
        imported
          .filter((m) => m.version === project.version)
          .map((m) => m.fileName.toLowerCase())
      );
      const entries = (await readdir(modsDir, { withFileTypes: true }))
        .filter((e) => e.isFile() && /\.jar$/i.test(e.name))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b));
      for (const fileName of entries) {
        const fullPath = join(modsDir, fileName);
        const canonicalPath = await realpath(fullPath).catch(() => fullPath);
        if (
          importedSources.has(canonicalPath.toLowerCase()) ||
          importedSources.has(fullPath.toLowerCase()) ||
          importedNames.has(fileName.toLowerCase())
        ) {
          continue;
        }
        discovered.push(
          await this.inspectServerModJar(fullPath, project.version, loader)
        );
      }
    }

    return {
      edition: "java" as const,
      version: project.version,
      loader,
      modsDir,
      mods: [...imported, ...discovered],
    };
  }
  async setEnabled(project: Project, id: string, value: boolean) {
    const p = this.registry.get(id);
    if (!p || p.kind !== "mod") throw new Error("Java mod not found");
    if (value && p.version !== project.version)
      throw new Error(`Mod targets ${p.loader} ${p.version}, not this project`);
    const ids = this.enabled(project).filter((n) => n !== id);
    if (value) {
      for (const other of ids)
        if (this.registry.get(other)?.modIds.some((n) => p.modIds.includes(n)))
          throw new Error(
            "Duplicate enabled mod ID; disable the other version first"
          );
      ids.push(id);
    }
    project.metadata = { ...project.metadata, enabledMods: ids };
    this.definitions.clear();
    return { id, enabled: value };
  }
  async availability(
    version: string,
    name: string,
    project?: Project
  ): Promise<{ available: boolean | null; reason?: string }> {
    if (name === "minecraft:air") return { available: true };
    const packs = await this.packs(version, project);
    if (packs.some((p) => p.blocks.has(name) || Object.hasOwn(p.reports, name)))
      return { available: true };
    if (!this.base(version) && name.startsWith("minecraft:"))
      return {
        available: null,
        reason: `Import official Java ${version} resources first`,
      };
    return {
      available: false,
      reason:
        "ID is absent from the exact-version Java assets and enabled mods; use resource_search with projectId",
    };
  }
  private stateInfo(pack: Loaded, name: string) {
    const report = pack.reports[name];
    if (report)
      return {
        defaultStates:
          report.states?.find((s: any) => s.default)?.properties || {},
        stateValues: report.properties || {},
        authoritative: true,
      };
    const values: Record<string, string[]> = {},
      variants = pack.blocks.get(name)?.variants || {};
    for (const key of Object.keys(variants))
      for (const pair of key.split(",").filter(Boolean)) {
        const [key, value] = pair.split("=");
        if (key && value)
          values[key] = [
            ...new Set([...(values[key] || []), ...value.split("|")]),
          ];
      }
    return { defaultStates: {}, stateValues: values, authoritative: false };
  }
  async normalize(project: Project, block: Block): Promise<void> {
    const packs = await this.packs(project.version, project),
      owner = [...packs]
        .reverse()
        .find(
          (p) =>
            p.blocks.has(block.name) || Object.hasOwn(p.reports, block.name)
        );
    if (!owner) return;
    const info = this.stateInfo(owner, block.name),
      states = Object.fromEntries(
        Object.entries(block.states || {}).map(([k, v]) => [k, String(v)])
      );
    for (const [key, value] of Object.entries(states))
      if (
        (info.authoritative && !Object.hasOwn(info.stateValues, key)) ||
        (info.stateValues[key] && !info.stateValues[key].includes(value))
      )
        throw new Error(
          `Invalid Java state ${block.name}[${key}=${value}]; inspect resource_block.stateValues`
        );
    block.states = { ...info.defaultStates, ...states };
    const report = owner.reports[block.name];
    if (
      report?.states &&
      !report.states.some((entry: any) =>
        Object.entries(block.states).every(
          ([key, value]) => entry.properties?.[key] === value
        )
      )
    )
      throw new Error(
        `Invalid Java state combination for ${block.name}; inspect resource_block`
      );
  }
  async definition(
    version: string,
    name: string,
    states: Record<string, State> = {},
    project?: Project
  ): Promise<BlockDefinition> {
    const status = await this.availability(version, name, project),
      packs = await this.packs(version, project),
      owner = [...packs]
        .reverse()
        .find((p) => p.blocks.has(name) || Object.hasOwn(p.reports, name));
    const result: BlockDefinition = {
      name,
      version,
      available: status.available,
      resourceVersion: this.base(version) ? version : null,
      resourceMode: this.base(version) ? "exact" : "missing",
      source: owner?.pack.source || "",
      faces: {},
      facesResolved: true,
      geometry: name === "minecraft:air" ? "empty" : "cube",
    };
    if (!status.available || !owner)
      return {
        ...result,
        ...(status.reason ? { warning: status.reason } : {}),
      };
    const key =
      packs.map((p) => p.pack.id).join(",") + "|" + blockKey({ name, states });
    if (this.definitions.has(key)) return this.definitions.get(key)!;
    if (this.definitions.size >= 10000) this.definitions.clear();
    const info = this.stateInfo(owner, name);
    result.defaultStates = info.defaultStates;
    result.stateValues = info.stateValues;
    result.stateSchemaSource = info.authoritative ? "reports" : "assets";
    const effective = {
        ...info.defaultStates,
        ...Object.fromEntries(
          Object.entries(states).map(([k, v]) => [k, String(v)])
        ),
      },
      definition = owner.blocks.get(name);
    const fail = (warning: string) => {
      result.faces = {};
      result.warning = warning;
      this.definitions.set(key, result);
      return result;
    };
    if (/^minecraft:(?:(?:powered|detector|activator)_)?rail$/.test(name)) {
      const kind = name.slice(10),
        shape = String(effective.shape || "north_south");
      const texture =
        kind === "rail"
          ? (shape.includes("east") && shape.includes("south")) ||
            (shape.includes("west") && shape.includes("south")) ||
            shape === "north_east" ||
            shape === "north_west"
            ? "rail_corner"
            : "rail"
          : kind + (effective.powered === "true" ? "_on" : "");
      const file = `assets/minecraft/textures/block/${texture}.png`,
        pack = [...packs].reverse().find((p) => p.files.has(file));
      if (!pack) return fail("Missing native rail texture");
      for (const face of FACES)
        result.faces[face] = `/api/java-textures/${pack.pack.id}/${file}`;
      result.geometry = "rail";
      result.facesResolved = false;
      result.transparent = true;
      this.definitions.set(key, result);
      return result;
    }
    if (["minecraft:water", "minecraft:lava"].includes(name)) {
      const fluid = name.slice(10);
      for (const face of FACES) {
        const file = `assets/minecraft/textures/block/${fluid}_${
            face === "up" || face === "down" ? "still" : "flow"
          }.png`,
          pack = [...packs].reverse().find((p) => p.files.has(file));
        if (!pack) return fail("Missing native fluid texture");
        result.faces[face] = `/api/java-textures/${pack.pack.id}/${file}`;
        if (pack.files.has(file + ".mcmeta")) {
          const animation = textureAnimation(
            await this.json(pack, file + ".mcmeta"),
            "java"
          );
          if (animation) {
            result.animations ??= {};
            result.animations[face] = animation;
          }
        }
        if (fluid === "water") {
          result.faceTints ??= {};
          result.faceTints[face] = "#3f76e4";
        }
      }
      result.transparent = fluid === "water";
      this.definitions.set(key, result);
      return result;
    }
    if (!definition || definition.multipart)
      return fail(
        "Multipart or runtime-rendered model is not previewed; block data is preserved for export."
      );
    const variants = Object.entries(definition.variants || {}),
      selected = variants.find(
        ([key]) =>
          key === "" ||
          key.split(",").every((pair) => {
            const [k, v] = pair.split("=");
            return v.split("|").includes(String(effective[k]));
          })
      );
    if (!selected)
      return fail(
        "No matching model variant. Supply explicit states or import generated reports/blocks.json for defaults."
      );
    const variant: any = Array.isArray(selected[1])
      ? selected[1][0]
      : selected[1];
    const lookup = async (file: string) => {
      const pack = [...packs].reverse().find((p) => p.files.has(file));
      return pack ? { pack, json: await this.json(pack, file) } : undefined;
    };
    const model = async (
      id: string,
      seen = new Set<string>()
    ): Promise<any> => {
      if (seen.has(id) || seen.size > 32)
        throw new Error("Cyclic or excessively deep Java model parent");
      seen.add(id);
      const found = await lookup(location(id, "models", ".json"));
      if (!found) throw new Error(`Missing model ${id}`);
      const child = found.json,
        parent = child.parent ? await model(child.parent, seen) : {};
      return {
        ...parent,
        ...child,
        textures: { ...parent.textures, ...child.textures },
        elements: child.elements || parent.elements,
      };
    };
    try {
      if (
        ![0, 90, 180, 270].includes(variant.x || 0) ||
        ![0, 90, 180, 270].includes(variant.y || 0)
      )
        return fail("Unsupported Java model rotation");
      const m = await model(variant.model);
      if (m.loader || !Array.isArray(m.elements) || m.elements.length !== 1)
        return fail(
          "Custom loader or non-cube Java model is not previewed; no substitute geometry is used."
        );
      const element = m.elements[0];
      if (
        element.rotation ||
        JSON.stringify(element.from) !== "[0,0,0]" ||
        JSON.stringify(element.to) !== "[16,16,16]"
      )
        return fail(
          "Non-full-cube Java geometry is not previewed; export preserves the block."
        );
      const dirs: Record<string, number[]> = {
        up: [0, 1, 0],
        down: [0, -1, 0],
        north: [0, 0, -1],
        south: [0, 0, 1],
        east: [1, 0, 0],
        west: [-1, 0, 0],
      };
      for (const face of FACES) {
        const surface = element.faces?.[face];
        if (
          !surface ||
          surface.rotation ||
          (surface.uv && JSON.stringify(surface.uv) !== "[0,0,16,16]")
        )
          return fail(
            "Missing, rotated or cropped face UVs are not supported by the cube preview."
          );
        let texture = surface.texture;
        const seen = new Set<string>();
        while (typeof texture === "string" && texture.startsWith("#")) {
          if (seen.has(texture) || seen.size > 64)
            throw new Error("Cyclic Java texture reference");
          seen.add(texture);
          texture = m.textures[texture.slice(1)];
        }
        if (typeof texture !== "string")
          throw new Error("Unresolved Java texture reference");
        const file = location(texture, "textures", ".png"),
          pack = [...packs].reverse().find((p) => p.files.has(file));
        if (!pack) throw new Error(`Missing Java texture ${texture}`);
        let [x, y, z] = dirs[face];
        for (let i = 0; i < (variant.x || 0) / 90; i++) [y, z] = [z, -y];
        for (let i = 0; i < (variant.y || 0) / 90; i++) [x, z] = [-z, x];
        const dest = FACES.find(
          (f) => dirs[f][0] === x && dirs[f][1] === y && dirs[f][2] === z
        );
        if (!dest) throw new Error("Unsupported model rotation");
        result.faces[dest] = `/api/java-textures/${pack.pack.id}/${file}`;
        if (pack.files.has(file + ".mcmeta")) {
          const animation = textureAnimation(
            await this.json(pack, file + ".mcmeta"),
            "java"
          );
          if (animation) {
            result.animations ??= {};
            result.animations[dest] = animation;
          }
        }
        if (surface.tintindex !== undefined && surface.tintindex >= 0) {
          result.faceTints ??= {};
          result.faceTints[dest] = /water/.test(name) ? "#3f76e4" : "#91bd59";
        }
      }
      result.transparent =
        /glass|leaves|ice|water/.test(name) ||
        (m.render_type && m.render_type !== "minecraft:solid");
      // Registry provenance is separate from missing geometry: renderable assets must not appear missing.
      this.definitions.set(key, result);
      return result;
    } catch (error) {
      return fail((error as Error).message);
    }
  }
  async search(
    version: string,
    q = "",
    offset = 0,
    limit = 100,
    project?: Project
  ) {
    const packs = await this.packs(version, project);
    if (!packs.length)
      throw new Error(
        `Import Java ${version} client resources with resource_import first`
      );
    const names = [
      ...new Set(
        packs.flatMap((p) => [...p.blocks.keys(), ...Object.keys(p.reports)])
      ),
    ]
      .filter(
        (n) =>
          n !== "minecraft:air" && n.toLowerCase().includes(q.toLowerCase())
      )
      .sort();
    return {
      version,
      resourceVersion: this.base(version) ? version : null,
      resourceMode: this.base(version) ? "exact" : "missing",
      blocks: await Promise.all(
        names
          .slice(offset, offset + limit)
          .map((n) => this.definition(version, n, {}, project))
      ),
      total: names.length,
      offset,
      limit,
    };
  }
  async texture(id: string, path: string) {
    if (
      !this.registry.has(id) ||
      !/^assets\/[a-z0-9_.-]+\/textures\/.+\.png$/.test(safe(path))
    )
      throw new Error("Invalid Java texture path");
    const root = await realpath(this.folder(id)),
      file = await realpath(join(root, path));
    if (
      !file.startsWith(root + sep) ||
      (await stat(file)).size > 64 * 1024 * 1024
    )
      throw new Error("Java texture outside resource directory or too large");
    return readFile(file);
  }
}
