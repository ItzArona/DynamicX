import { createWriteStream, existsSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { parse, type ParseError } from "jsonc-parser";
import yauzl from "yauzl";
import { tgaToPng } from "./png.js";
import {
  blockKey,
  type BlockDefinition,
  type Project,
  type State,
} from "./types.js";

export interface AddonPackInfo {
  uuid: string;
  version: number[];
  type: "resources" | "data";
  name: string;
  minEngineVersion?: number[];
}
export interface AddonCompatibility {
  compatible: boolean;
  compatibilityWarning?: string;
}
export interface AddonInfo {
  id: string;
  name: string;
  description: string;
  source: string;
  importedAt: string;
  blockCount: number;
  packs: AddonPackInfo[];
  warnings: string[];
}
interface StoredPack extends AddonPackInfo {
  folder: string;
  dependencies: { uuid: string; version: number[] | string }[];
  minEngineVersion?: number[];
}
interface Registration extends AddonInfo {
  packs: StoredPack[];
}
interface SourceBlock {
  definition: any;
  pack: number;
  kind: "behavior" | "resource";
}
interface Loaded {
  registration: Registration;
  blocks: Map<string, SourceBlock>;
  resourceBlocks: Map<string, SourceBlock>;
  terrain: Map<string, { value: any; pack: number }>;
  definitions: Map<string, BlockDefinition>;
}
interface Budget {
  files: number;
  bytes: number;
}
const MAX_BYTES = 512 * 1024 * 1024,
  MAX_FILE = 64 * 1024 * 1024,
  MAX_FILES = 25000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;
const FACES = ["up", "down", "north", "south", "east", "west"] as const;
const own = (value: any, key: string) =>
  Object.prototype.hasOwnProperty.call(value, key);
const object = (value: any): value is Record<string, any> =>
  !!value && typeof value === "object" && !Array.isArray(value);
function safePath(name: string): string {
  if (
    !name ||
    name.includes("\0") ||
    name.includes("\\") ||
    name.startsWith("/") ||
    /^[a-z]:/i.test(name) ||
    name.split("/").some((p) => p === ".." || p === ".")
  )
    throw new Error("Invalid Addon path");
  return name;
}
function charge(budget: Budget, size: number) {
  if (
    size < 0 ||
    size > MAX_FILE ||
    ++budget.files > MAX_FILES ||
    (budget.bytes += size) > MAX_BYTES
  )
    throw new Error(
      "Addon exceeds limits: 25000 files, 64 MiB/file, 512 MiB total"
    );
}
async function json(file: string): Promise<any> {
  const info = await stat(file);
  if (info.size > 8 * 1024 * 1024) throw new Error("Addon JSON exceeds 8 MiB");
  const errors: ParseError[] = [];
  const v = parse(await readFile(file, "utf8"), errors, {
    allowTrailingComma: true,
  });
  if (errors.length || !object(v))
    throw new Error(`Cannot parse Addon JSON: ${basename(file)}`);
  return v;
}
async function files(root: string, depth = 0): Promise<string[]> {
  if (depth > 32) throw new Error("Addon directory nesting too deep");
  const found: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const p = join(root, entry.name);
    if (entry.isSymbolicLink())
      throw new Error("Addon symbolic links are not allowed");
    if (entry.isDirectory()) found.push(...(await files(p, depth + 1)));
    else if (entry.isFile()) found.push(p);
    else throw new Error("Addon contains unsupported file types");
    if (found.length > MAX_FILES)
      throw new Error("Addon file count limit exceeded");
  }
  return found;
}
async function copyDirectory(source: string, dest: string, budget: Budget) {
  await mkdir(dest, { recursive: true });
  for (const file of await files(source)) {
    const rel = relative(source, file).split(sep).join("/");
    safePath(rel);
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink())
      throw new Error("Addon file type changed during import");
    charge(budget, info.size);
    const target = join(dest, rel);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(file, target);
  }
}
function extract(archive: string, dest: string, budget: Budget): Promise<void> {
  return new Promise((resolvePromise, reject) =>
    yauzl.open(
      archive,
      { lazyEntries: true, validateEntrySizes: true, strictFileNames: true },
      (err, zip) => {
        if (err || !zip) {
          reject(err || new Error("Cannot open Addon archive"));
          return;
        }
        let settled = false;
        const fail = (error: unknown) => {
          if (settled) return;
          settled = true;
          zip.close();
          reject(error);
        };
        zip.on("error", fail);
        zip.on("end", () => {
          if (!settled) {
            settled = true;
            resolvePromise();
          }
        });
        zip.on("entry", (entry) => {
          (async () => {
            const name = safePath(entry.fileName);
            const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
            if (mode === 0xa000 || (mode && mode !== 0x8000 && mode !== 0x4000))
              throw new Error(
                "Addon archives cannot contain links or device files"
              );
            if (entry.generalPurposeBitFlag & 1)
              throw new Error("Encrypted Addons are unsupported");
            const target = resolve(dest, name);
            if (!target.startsWith(resolve(dest) + sep))
              throw new Error("Addon path escaped its directory");
            if (name.endsWith("/")) {
              charge(budget, 0);
              await mkdir(target, { recursive: true });
              zip.readEntry();
              return;
            }
            charge(budget, entry.uncompressedSize);
            await mkdir(dirname(target), { recursive: true });
            await new Promise<void>((ok, bad) =>
              zip.openReadStream(entry, (error, stream) => {
                if (error || !stream) {
                  bad(error);
                  return;
                }
                pipeline(
                  stream,
                  createWriteStream(target, { flags: "wx" })
                ).then(ok, bad);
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
async function expandNested(
  root: string,
  budget: Budget,
  depth = 0
): Promise<void> {
  if (depth > 4) throw new Error("Addon archive nesting exceeds four levels");
  for (const file of await files(root)) {
    if (!/\.(mcpack|mcaddon)$/i.test(file)) continue;
    const dest = file + ".unpacked";
    await mkdir(dest, { recursive: false });
    await extract(file, dest, budget);
    await expandNested(dest, budget, depth + 1);
  }
}
async function manifests(root: string, depth = 0): Promise<string[]> {
  if (depth > 12) throw new Error("Addon pack nesting too deep");
  if (existsSync(join(root, "manifest.json"))) return [root];
  const found: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true }))
    if (entry.isDirectory())
      found.push(...(await manifests(join(root, entry.name), depth + 1)));
  return found;
}
const canonical = (name: string) =>
  name.includes(":") ? name : "minecraft:" + name;
function publicInfo(r: Registration): AddonInfo {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    source: r.source,
    importedAt: r.importedAt,
    blockCount: r.blockCount,
    packs: r.packs.map(({ uuid, version, type, name, minEngineVersion }) => ({
      uuid,
      version,
      type,
      name,
      ...(minEngineVersion ? { minEngineVersion } : {}),
    })),
    warnings: [...r.warnings],
  };
}
function enabled(project: Project): string[] {
  const ids = project.metadata?.enabledAddons;
  return Array.isArray(ids)
    ? ids.filter((x): x is string => typeof x === "string" && UUID.test(x))
    : [];
}
function version(v: any): number[] {
  if (
    !Array.isArray(v) ||
    v.length !== 3 ||
    v.some((x) => !Number.isInteger(x) || x < 0 || x > 65535)
  )
    throw new Error(
      "Addon manifest version must contain three nonnegative integers"
    );
  return v;
}

function compatibility(
  registration: Registration,
  targetVersion: string
): AddonCompatibility {
  const target = targetVersion.split(".").map(Number);
  if (target.length < 3 || target.some((n) => !Number.isInteger(n) || n < 0))
    return {
      compatible: false,
      compatibilityWarning: `Cannot determine Addon compatibility for ${targetVersion}`,
    };
  const incompatible = registration.packs.filter((pack) => {
    const minimum = pack.minEngineVersion;
    if (!minimum) return false;
    for (let i = 0; i < Math.max(target.length, minimum.length); i++) {
      const difference = (target[i] || 0) - (minimum[i] || 0);
      if (difference) return difference < 0;
    }
    return false;
  });
  return incompatible.length
    ? {
        compatible: false,
        compatibilityWarning: `Addon ${
          registration.name
        } is incompatible with project ${targetVersion}: ${incompatible
          .map(
            (pack) =>
              `${pack.name} requires Minecraft ${pack.minEngineVersion!.join(
                "."
              )} or later`
          )
          .join("; ")}`,
      }
    : { compatible: true };
}

/** Addon expressions are untrusted: unsupported Molang must fail, never reach eval. */
function condition(expression: string, states: Record<string, State>): boolean {
  if (expression.length > 4096) throw new Error("Molang condition too long");
  let nesting = 0;
  for (const char of expression) {
    if (char === "(" && ++nesting > 64)
      throw new Error("Molang condition nesting too deep");
    if (char === ")") nesting--;
  }
  const tokens: string[] = [];
  const regex =
    /\s*(query\.block_state|q\.block_state|&&|\|\||==|!=|[()!]|-?(?:\d+(?:\.\d*)?|\.\d+)|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|true\b|false\b)/gy;
  let cursor = 0;
  while (cursor < expression.length) {
    if (!expression.slice(cursor).trim()) break;
    regex.lastIndex = cursor;
    const match = regex.exec(expression);
    if (!match) throw new Error("Unsupported Molang condition");
    tokens.push(match[1]);
    cursor = regex.lastIndex;
  }
  let at = 0;
  function primary(): State {
    const token = tokens[at++];
    if (token === undefined) throw new Error("Incomplete Molang condition");
    if (token === "!") return !Boolean(primary());
    if (token === "(") {
      const value = or();
      if (tokens[at++] !== ")")
        throw new Error("Molang parentheses do not match");
      return value;
    }
    if (token === "q.block_state" || token === "query.block_state") {
      if (tokens[at++] !== "(") throw new Error("Invalid block_state");
      const key = primary();
      if (typeof key !== "string" || tokens[at++] !== ")" || !own(states, key))
        throw new Error("Missing Molang block state");
      return states[key];
    }
    if (token[0] === '"' || token[0] === "'")
      return token.slice(1, -1).replace(/\\(['"\\])/g, "$1");
    if (token === "true") return true;
    if (token === "false") return false;
    const n = Number(token);
    if (Number.isFinite(n)) return n;
    throw new Error("Unsupported Molang token");
  }
  function equality(): State {
    let left = primary();
    while (tokens[at] === "==" || tokens[at] === "!=") {
      const operator = tokens[at++],
        right = primary();
      const equal =
        typeof left === typeof right
          ? left === right
          : typeof left === "boolean" && typeof right === "number"
          ? Number(left) === right
          : typeof right === "boolean" && typeof left === "number"
          ? left === Number(right)
          : false;
      left = operator === "==" ? equal : !equal;
    }
    return left;
  }
  function and(): State {
    let left = equality();
    while (tokens[at] === "&&") {
      at++;
      const right = equality();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  }
  function or(): State {
    let left = and();
    while (tokens[at] === "||") {
      at++;
      const right = and();
      left = Boolean(left) || Boolean(right);
    }
    return left;
  }
  const value = or();
  if (at !== tokens.length) throw new Error("Unsupported Molang condition");
  return Boolean(value);
}

export class Addons {
  private registry = new Map<string, Registration>();
  private loaded = new Map<string, Loaded>();
  private readonly root: string;
  constructor(private data: string) {
    this.root = join(data, "addons");
  }
  async init() {
    await mkdir(this.root, { recursive: true });
    const file = join(this.root, "registry.json");
    if (existsSync(file)) {
      const saved = JSON.parse(await readFile(file, "utf8"));
      if (!Array.isArray(saved)) throw new Error("Invalid Addon registry");
      for (const r of saved) {
        if (
          !UUID.test(r.id) ||
          !Array.isArray(r.packs) ||
          r.packs.some((p: StoredPack) => !/^packs\/\d+$/.test(p.folder))
        )
          throw new Error("Invalid Addon registry path");
        this.registry.set(r.id, r);
      }
    }
  }
  private async save() {
    const path = join(this.root, "registry.json"),
      temp = path + "." + randomUUID() + ".tmp";
    await writeFile(temp, JSON.stringify([...this.registry.values()], null, 2));
    await rename(temp, path);
  }
  async import(inputPath: string): Promise<AddonInfo> {
    const source = await realpath(inputPath),
      info = await stat(source),
      id = randomUUID(),
      stage = join(this.root, ".import-" + id),
      dest = join(this.root, id),
      budget = { files: 0, bytes: 0 };
    await mkdir(stage, { recursive: true });
    try {
      const unpacked = join(stage, "unpacked");
      await mkdir(unpacked);
      if (info.isDirectory()) await copyDirectory(source, unpacked, budget);
      else if (info.isFile() && /\.(mcpack|mcaddon|zip)$/i.test(source)) {
        if (info.size > MAX_BYTES)
          throw new Error("Addon archive exceeds 512 MiB");
        await extract(source, unpacked, budget);
      } else
        throw new Error("Select an Addon directory, .mcpack, .mcaddon or .zip");
      await expandNested(unpacked, budget);
      const roots = await manifests(unpacked);
      if (!roots.length) throw new Error("Addon manifest.json not found");
      if (roots.length > 32)
        throw new Error("At most 32 resource/behavior packs per Addon");
      const packs: StoredPack[] = [],
        seen = new Set<string>(),
        warnings: string[] = [];
      let title = "",
        description = "";
      for (const root of roots) {
        const manifest = await json(join(root, "manifest.json")),
          header = manifest.header,
          modules = manifest.modules;
        if (
          !object(header) ||
          !UUID.test(header.uuid) ||
          !Array.isArray(modules) ||
          !modules.length
        )
          throw new Error("Addon manifest requires valid header.uuid/modules");
        if (seen.has(header.uuid.toLowerCase()))
          throw new Error("Addon contains duplicate pack UUIDs");
        seen.add(header.uuid.toLowerCase());
        const resource = modules.some((m: any) => m.type === "resources"),
          behavior = modules.some(
            (m: any) => m.type === "data" || m.type === "script"
          );
        if (resource === behavior)
          throw new Error("Each pack must be either resources or data/script");
        if (![1, 2].includes(manifest.format_version))
          throw new Error("Unsupported manifest format");
        if (modules.some((m: any) => m.type === "script"))
          warnings.push(
            "Contains scripts: Minecraft executes the pack scripts when enabled; preview does not execute them."
          );
        const packName =
            typeof header.name === "string" ? header.name : basename(root),
          folder = "packs/" + packs.length;
        const dependencies = Array.isArray(manifest.dependencies)
          ? manifest.dependencies
              .filter((d: any) => UUID.test(d.uuid))
              .map((d: any) => ({ uuid: d.uuid, version: d.version }))
          : [];
        const pack: StoredPack = {
          uuid: header.uuid,
          version: version(header.version),
          type: resource ? "resources" : "data",
          name: packName,
          folder,
          dependencies,
        };
        if (header.min_engine_version)
          pack.minEngineVersion = version(header.min_engine_version);
        packs.push(pack);
        if (!title || behavior) {
          title = packName;
          description = String(header.description || "");
        }
        await mkdir(join(stage, "packs"), { recursive: true });
        await rename(root, join(stage, folder));
      }
      for (const pack of packs)
        for (const dependency of pack.dependencies)
          if (!seen.has(dependency.uuid.toLowerCase()))
            warnings.push(
              `Requires external pack ${dependency.uuid}; import and enable it separately.`
            );
      await rm(unpacked, { recursive: true, force: true });
      await rename(stage, dest);
      const registration: Registration = {
        id,
        name: title,
        description,
        source,
        importedAt: new Date().toISOString(),
        blockCount: 0,
        packs,
        warnings: [...new Set(warnings)],
      };
      this.registry.set(id, registration);
      try {
        const loaded = await this.load(id);
        registration.blockCount = loaded.blocks.size;
        await this.save();
        return publicInfo(registration);
      } catch (error) {
        this.registry.delete(id);
        this.loaded.delete(id);
        await rm(dest, { recursive: true, force: true });
        throw error;
      }
    } catch (error) {
      await rm(stage, { recursive: true, force: true });
      throw error;
    }
  }
  async list(
    project: Project
  ): Promise<{
    edition: "bedrock";
    version: string;
    addons: (AddonInfo &
      AddonCompatibility & { enabled: boolean; active: boolean })[];
  }> {
    const ids = new Set(enabled(project));
    return {
      edition: "bedrock",
      version: project.version,
      addons: [...this.registry.values()].map((r) => {
        const status = compatibility(r, project.version);
        return {
          ...publicInfo(r),
          ...status,
          enabled: ids.has(r.id),
          active: ids.has(r.id) && status.compatible,
        };
      }),
    };
  }
  async setEnabled(
    project: Project,
    id: string,
    value: boolean
  ): Promise<{ id: string; enabled: boolean }> {
    const registration = this.registry.get(id);
    if (!registration) throw new Error("Addon not found");
    const status = compatibility(registration, project.version);
    if (value && !status.compatible)
      throw new Error(status.compatibilityWarning);
    const ids = enabled(project).filter((x) => x !== id);
    if (value) ids.push(id);
    project.metadata = { ...project.metadata, enabledAddons: ids };
    return { id, enabled: value };
  }
  async remove(project: Project, id: string) {
    return this.setEnabled(project, id, false);
  }
  private async load(id: string): Promise<Loaded> {
    if (this.loaded.has(id)) return this.loaded.get(id)!;
    const registration = this.registry.get(id);
    if (!registration) throw new Error("Addon not found");
    const loaded: Loaded = {
      registration,
      blocks: new Map(),
      resourceBlocks: new Map(),
      terrain: new Map(),
      definitions: new Map(),
    };
    for (let index = 0; index < registration.packs.length; index++) {
      const pack = registration.packs[index],
        root = join(this.root, id, pack.folder);
      if (pack.type === "resources") {
        const blocks = join(root, "blocks.json");
        if (existsSync(blocks))
          for (const [name, value] of Object.entries(await json(blocks))) {
            if (name === "format_version") continue;
            const id = canonical(name);
            if (NAME.test(id))
              loaded.resourceBlocks.set(id, {
                definition: value,
                pack: index,
                kind: "resource",
              });
          }
        const terrain = join(root, "textures/terrain_texture.json");
        if (existsSync(terrain)) {
          const data = (await json(terrain)).texture_data;
          if (object(data))
            for (const [name, value] of Object.entries(data))
              loaded.terrain.set(name, { value, pack: index });
        }
      } else {
        const directory = join(root, "blocks");
        if (existsSync(directory))
          for (const file of await files(directory)) {
            if (extname(file).toLowerCase() !== ".json") continue;
            const raw = await json(file),
              block = raw["minecraft:block"],
              name = block?.description?.identifier;
            if (!object(block) || typeof name !== "string" || !NAME.test(name))
              throw new Error(
                `Addon block definition has no valid identifier: ${basename(
                  file
                )}`
              );
            loaded.blocks.set(name, {
              definition: block,
              pack: index,
              kind: "behavior",
            });
          }
      }
    }
    for (const [name, block] of loaded.resourceBlocks)
      if (!loaded.blocks.has(name)) loaded.blocks.set(name, block);
    this.loaded.set(id, loaded);
    return loaded;
  }
  private async locate(
    loaded: Loaded,
    path: string,
    preferred?: number
  ): Promise<{ path: string; index: number } | undefined> {
    try {
      safePath(path);
    } catch {
      return undefined;
    }
    const indexes = loaded.registration.packs
      .map((p, i) => (p.type === "resources" ? i : -1))
      .filter((i) => i >= 0)
      .reverse();
    if (preferred !== undefined) {
      const at = indexes.indexOf(preferred);
      if (at >= 0) indexes.splice(at, 1);
      indexes.unshift(preferred);
    }
    for (const index of indexes)
      for (const suffix of /\.(png|tga)$/i.test(path)
        ? [""]
        : [".png", ".tga"]) {
        const file = join(
          this.root,
          loaded.registration.id,
          loaded.registration.packs[index].folder,
          path + suffix
        );
        if (existsSync(file) && (await stat(file).then((s) => s.isFile())))
          return { path: path + suffix, index };
      }
    return undefined;
  }
  private async block(
    loaded: Loaded,
    name: string,
    states: Record<string, State>,
    resources: Loaded[],
    targetVersion: string
  ): Promise<BlockDefinition> {
    const key =
      targetVersion +
      "|" +
      resources.map((p) => p.registration.id).join(",") +
      "|" +
      blockKey({ name, states });
    if (loaded.definitions.has(key)) return loaded.definitions.get(key)!;
    const source = loaded.blocks.get(name)!;
    const result: BlockDefinition = {
      name,
      version: targetVersion,
      available: true,
      faces: {},
      source: `Addon: ${loaded.registration.name}`,
      geometry: "cube",
    };
    let warning = "";
    const fail = (message: string) => {
      result.faces = {};
      result.warning = message;
      loaded.definitions.set(key, result);
      return result;
    };
    let components: Record<string, any> = {},
      effective: Record<string, State> = {};
    if (source.kind === "behavior") {
      const declared =
        source.definition.description?.states ||
        source.definition.description?.properties ||
        {};
      for (const [name, values] of Object.entries(declared)) {
        if (Array.isArray(values) && values.length)
          effective[name] = values[0] as State;
        else if (
          object(values) &&
          object(values.values) &&
          Number.isInteger(values.values.min)
        )
          effective[name] = values.values.min;
      }
      Object.assign(effective, states);
      components = { ...source.definition.components };
      for (const permutation of source.definition.permutations || []) {
        try {
          if (typeof permutation.condition !== "string")
            return fail(
              "Addon permutation has no parseable Molang condition; preview skipped"
            );
          if (condition(permutation.condition, effective))
            Object.assign(components, permutation.components);
        } catch {
          return fail(
            "Unsupported Addon Molang permutation; preview skipped, original pack still exported"
          );
        }
      }
      const geometry = components["minecraft:geometry"];
      const identifier =
        typeof geometry === "string" ? geometry : geometry?.identifier;
      if (
        identifier &&
        identifier !== "geometry.full_block" &&
        identifier !== "minecraft:geometry.full_block"
      )
        return fail(
          `Custom Addon geometry ${identifier} is unsupported; preview skipped without substituting a cube`
        );
      const transform = components["minecraft:transformation"];
      if (
        transform &&
        (JSON.stringify(transform.rotation || [0, 0, 0]) !== "[0,0,0]" ||
          JSON.stringify(transform.translation || [0, 0, 0]) !== "[0,0,0]" ||
          JSON.stringify(transform.scale || [1, 1, 1]) !== "[1,1,1]")
      )
        return fail("Unsupported Addon geometry transform; preview skipped");
    }
    const legacy = loaded.resourceBlocks.get(name)?.definition?.textures;
    const instances = components["minecraft:material_instances"];
    for (const face of FACES) {
      let material = object(instances)
        ? instances[face] ?? instances["*"]
        : undefined;
      const visited = new Set<string>();
      while (
        typeof material === "string" &&
        object(instances) &&
        own(instances, material) &&
        !visited.has(material)
      ) {
        visited.add(material);
        material = instances[material];
      }
      let reference =
        typeof material === "string" ? material : material?.texture;
      if (!reference)
        reference =
          typeof legacy === "string"
            ? legacy
            : legacy?.[face] ?? legacy?.side ?? legacy?.all;
      if (typeof reference !== "string") {
        warning = "Addon block textures are incomplete; preview skipped";
        break;
      }
      let textureOwner = loaded,
        entry = loaded.terrain.get(reference);
      for (const candidate of [...resources].reverse()) {
        const found = candidate.terrain.get(reference);
        if (found) {
          entry = found;
          textureOwner = candidate;
          break;
        }
      }
      let texture =
        entry?.value?.textures ??
        (reference.startsWith("textures/") ? reference : undefined);
      if (Array.isArray(texture)) {
        if (texture.length !== 1) {
          warning =
            "Addon has unresolved multiple texture variants; preview skipped";
          break;
        }
        texture = texture[0];
      }
      const path = typeof texture === "string" ? texture : texture?.path;
      let found =
        typeof path === "string"
          ? await this.locate(textureOwner, path, entry?.pack)
          : undefined;
      if (!found && typeof path === "string")
        for (const candidate of [...resources].reverse()) {
          found = await this.locate(candidate, path);
          if (found) {
            textureOwner = candidate;
            break;
          }
        }
      if (!found) {
        warning = `Missing Addon texture: ${reference}; preview skipped`;
        break;
      }
      result.faces[face] = `/api/addon-textures/${
        textureOwner.registration.id
      }/${found.index}/${found.path
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`;
      const tint = texture?.overlay_color ?? texture?.tint_color;
      if (typeof tint === "string" && /^#[0-9a-f]{6}$/i.test(tint)) {
        result.faceTints ??= {};
        result.faceTints[face] = tint;
      }
      if (material?.render_method && material.render_method !== "opaque")
        result.transparent = true;
    }
    if (warning) return fail(warning);
    loaded.definitions.set(key, result);
    return result;
  }
  async availability(
    project: Project,
    name: string
  ): Promise<{ available: boolean; reason?: string } | undefined> {
    let incompatible: { available: false; reason?: string } | undefined;
    for (const id of enabled(project).reverse()) {
      const registration = this.registry.get(id);
      if (!registration) continue;
      const loaded = await this.load(id);
      if (!loaded.blocks.has(name)) continue;
      const status = compatibility(registration, project.version);
      if (status.compatible) return { available: true };
      incompatible ??= {
        available: false,
        reason: status.compatibilityWarning,
      };
    }
    return incompatible;
  }
  async definition(
    project: Project,
    name: string,
    states: Record<string, State> = {}
  ): Promise<BlockDefinition | undefined> {
    const resources: Loaded[] = [];
    let rejected: BlockDefinition | undefined;
    for (const id of enabled(project)) {
      const registration = this.registry.get(id);
      if (!registration) continue;
      const loaded = await this.load(id),
        status = compatibility(registration, project.version);
      if (status.compatible) resources.push(loaded);
      else if (loaded.blocks.has(name))
        rejected = {
          name,
          version: project.version,
          available: false,
          faces: {},
          source: `Addon: ${registration.name}`,
          warning: status.compatibilityWarning,
        };
    }
    for (const loaded of [...resources].reverse())
      if (loaded.blocks.has(name))
        return this.block(loaded, name, states, resources, project.version);
    return rejected;
  }
  async search(project: Project, q = ""): Promise<BlockDefinition[]> {
    const names = new Set<string>();
    for (const id of enabled(project)) {
      const registration = this.registry.get(id);
      if (
        !registration ||
        !compatibility(registration, project.version).compatible
      )
        continue;
      for (const name of (await this.load(id)).blocks.keys())
        if (name.toLowerCase().includes(q.toLowerCase())) names.add(name);
    }
    const results: BlockDefinition[] = [];
    for (const name of [...names].sort()) {
      const definition = await this.definition(project, name);
      if (definition?.available) results.push(definition);
    }
    return results;
  }
  async texture(id: string, path: string): Promise<Buffer> {
    const registration = this.registry.get(id);
    if (!registration) throw new Error("Addon not found");
    safePath(path);
    const match = path.match(/^(\d+)\/(textures\/.*\.(?:png|tga))$/i);
    if (!match) throw new Error("Invalid Addon texture path");
    const pack = registration.packs[Number(match[1])];
    if (!pack || pack.type !== "resources")
      throw new Error("Addon resource pack not found");
    const root = await realpath(join(this.root, id, pack.folder)),
      file = await realpath(join(root, match[2]));
    if (!file.startsWith(root + sep))
      throw new Error("Addon texture path escaped its directory");
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_FILE)
      throw new Error("Invalid Addon texture size");
    const data = await readFile(file);
    return /\.tga$/i.test(file) ? tgaToPng(data) : data;
  }
  async exportedFiles(project: Project): Promise<Record<string, Uint8Array>> {
    const output: Record<string, Uint8Array> = {},
      bindings: {
        resources: { pack_id: string; version: number[] }[];
        data: { pack_id: string; version: number[] }[];
      } = { resources: [], data: [] };
    const seen = new Map<string, StoredPack>(),
      budget = { files: 0, bytes: 0 },
      skipped: { id: string; name: string; reason: string }[] = [];
    for (const id of enabled(project)) {
      const registration = this.registry.get(id);
      if (!registration) throw new Error(`Enabled Addon not found: ${id}`);
      const status = compatibility(registration, project.version);
      if (!status.compatible) {
        skipped.push({
          id,
          name: registration.name,
          reason: status.compatibilityWarning!,
        });
        continue;
      }
      for (const pack of registration.packs) {
        const previous = seen.get(pack.uuid.toLowerCase());
        if (previous) {
          throw new Error(
            `Enabled Addons contain duplicate pack UUID ${pack.uuid}; disable one`
          );
        }
        seen.set(pack.uuid.toLowerCase(), pack);
        const source = join(this.root, id, pack.folder),
          prefix =
            (pack.type === "resources" ? "resource_packs" : "behavior_packs") +
            "/dynamicx_" +
            pack.uuid;
        for (const file of await files(source)) {
          const path = relative(source, file).split(sep).join("/");
          safePath(path);
          const info = await stat(file);
          charge(budget, info.size);
          output[prefix + "/" + path] = await readFile(file);
        }
        bindings[pack.type].push({ pack_id: pack.uuid, version: pack.version });
      }
    }
    if (skipped.length)
      output["dynamicx/addon-compatibility.json"] = Buffer.from(
        JSON.stringify({ version: project.version, skipped }, null, 2)
      );
    if (bindings.resources.length)
      output["world_resource_packs.json"] = Buffer.from(
        JSON.stringify(bindings.resources)
      );
    if (bindings.data.length)
      output["world_behavior_packs.json"] = Buffer.from(
        JSON.stringify(bindings.data)
      );
    return output;
  }
}
