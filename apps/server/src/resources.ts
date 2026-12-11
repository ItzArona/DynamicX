import { brarchive } from "./brarchive.js";
import { embeddedAsset } from "./runtime.js";
import { unpackResources } from "./bundled-resources.js";
import { textureAnimation } from "./texture-animation.js";
import { existsSync } from "node:fs";
import {
  readFile,
  writeFile,
  mkdir,
  readdir,
  stat,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { join, resolve, relative, sep, basename } from "node:path";
import { pipeline } from "node:stream/promises";
import { parse, type ParseError } from "jsonc-parser";
import yauzl from "yauzl";
import { randomUUID } from "node:crypto";
import {
  BEDROCK_VERSIONS as VERSIONS,
  LATEST_VERSION,
  isJava,
  targetInfo,
  blockKey,
  type BlockDefinition,
} from "./types.js";
import { tgaToPng } from "./png.js";
import { storePath, restorePath } from "./portable-path.js";
import { JavaResources } from "./java-resources.js";

interface Registration {
  version: string;
  path: string;
  source: string;
  importedAt: string;
  sourceSize?: number;
  sourceMtime?: number;
  extractionFormat?: number;
}
interface Layer {
  name: string;
  minimum: string;
}
interface SourceLayout {
  baseMinimum: string | null;
  layers: Layer[];
}
interface Pack {
  registration: Registration;
  layers: string[];
  blocks: Record<string, any>;
  terrain: Record<string, any>;
  flipbooks: Record<string, any>;
}
const versionNumber = (s: string) =>
  s
    .replace(/^vanilla_?/, "")
    .split(".")
    .map((x) => Number(x) || 0);
const compare = (a: string, b: string) => {
  const av = versionNumber(a),
    bv = versionNumber(b);
  for (let i = 0; i < Math.max(av.length, bv.length); i++) {
    const d = (av[i] || 0) - (bv[i] || 0);
    if (d) return d;
  }
  return 0;
};
const LEGACY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  grass_block: "grass",
  oak_planks: "planks",
  oak_log: "log",
  oak_leaves: "leaves",
  stone_bricks: "stonebrick",
  oak_sign: "standing_sign",
});
// Mojang's renderer dictionary retains these camelCase keys after game IDs became snake_case.
const LEGACY_RESOURCE_KEYS: Readonly<Record<string, string>> = Object.freeze({
  pistonArmCollision: "piston_arm_collision",
  stickyPistonArmCollision: "sticky_piston_arm_collision",
  invisibleBedrock: "invisible_bedrock",
  tripWire: "trip_wire",
  movingBlock: "moving_block",
  seaLantern: "sea_lantern",
  concretePowder: "concrete_powder",
});
const VANILLA_ID = /^minecraft:[a-z0-9_./-]+$/;
const own = (value: object, key: string) =>
  Object.prototype.hasOwnProperty.call(value, key);
const WOODS = ["oak", "spruce", "birch", "jungle", "acacia", "dark_oak"];
const COLORS = [
  "white",
  "orange",
  "magenta",
  "light_blue",
  "yellow",
  "lime",
  "pink",
  "gray",
  "silver",
  "cyan",
  "purple",
  "blue",
  "brown",
  "green",
  "red",
  "black",
];
const BEDROCK_TO_JAVA_IDS: Readonly<Record<string, string[]>> = Object.freeze({
  grass: ["grass_block"],
  standing_sign: ["oak_sign"],
  wall_sign: ["oak_wall_sign"],
  hardened_clay: ["terracotta"],
  tallgrass: ["short_grass", "grass"],
  red_flower: ["poppy"],
  yellow_flower: ["dandelion"],
  lit_redstone_lamp: ["redstone_lamp"],
  unlit_redstone_torch: ["redstone_torch"],
  powered_repeater: ["repeater"],
  unpowered_repeater: ["repeater"],
  powered_comparator: ["comparator"],
  unpowered_comparator: ["comparator"],
  golden_rail: ["powered_rail"],
  waterlily: ["lily_pad"],
  snow_layer: ["snow"],
  snow: ["snow_block"],
  brick_block: ["bricks"],
  quartz_ore: ["nether_quartz_ore"],
  netherbrick: ["nether_bricks"],
  end_bricks: ["end_stone_bricks"],
  web: ["cobweb"],
  slime: ["slime_block"],
  noteblock: ["note_block"],
  mob_spawner: ["spawner"],
  flowing_water: ["water"],
  flowing_lava: ["lava"],
  lit_furnace: ["furnace"],
  lit_blast_furnace: ["blast_furnace"],
  lit_smoker: ["smoker"],
  lit_redstone_ore: ["redstone_ore"],
  double_stone_slab: ["smooth_stone_slab", "stone_slab"],
  stone_slab: ["smooth_stone_slab", "stone_slab"],
});
function mapBedrockToJavaIds(
  short: string,
  states: Record<string, any> = {}
): string[] {
  const out: string[] = [];
  const push = (id: string) => {
    const full = "minecraft:" + id;
    if (!out.includes(full)) out.push(full);
  };
  const wood = String(
    states.wood_type ??
      states.old_log_type ??
      states.old_leaf_type ??
      states.new_log_type ??
      states.new_leaf_type ??
      ""
  );
  const rawColor = states.color !== undefined ? String(states.color) : "";
  const color = rawColor === "silver" ? "light_gray" : rawColor;
  if (short === "planks") push((wood || "oak") + "_planks");
  else if (short === "log") push((wood || "oak") + "_log");
  else if (short === "log2") push((wood || "acacia") + "_log");
  else if (short === "leaves") push((wood || "oak") + "_leaves");
  else if (short === "leaves2") push((wood || "acacia") + "_leaves");
  else if (short === "wooden_slab" || short === "double_wooden_slab")
    push((wood || "oak") + "_slab");
  else if (short === "wool") push((color || "white") + "_wool");
  else if (short === "concrete") push((color || "white") + "_concrete");
  else if (short === "concrete_powder")
    push((color || "white") + "_concrete_powder");
  else if (short === "stained_glass")
    push((color || "white") + "_stained_glass");
  else if (short === "stained_glass_pane")
    push((color || "white") + "_stained_glass_pane");
  else if (short === "stained_hardened_clay")
    push((color || "white") + "_terracotta");
  else if (short === "carpet") push((color || "white") + "_carpet");
  else if (short === "stonebrick") {
    const t = String(states.stone_brick_type || "default");
    push(
      t === "mossy"
        ? "mossy_stone_bricks"
        : t === "cracked"
        ? "cracked_stone_bricks"
        : t === "chiseled"
        ? "chiseled_stone_bricks"
        : "stone_bricks"
    );
  } else if (short === "stone" && states.stone_type) {
    const s = String(states.stone_type);
    const map: Record<string, string> = {
      granite: "granite",
      granite_smooth: "polished_granite",
      diorite: "diorite",
      diorite_smooth: "polished_diorite",
      andesite: "andesite",
      andesite_smooth: "polished_andesite",
    };
    if (map[s]) push(map[s]);
  } else if (short === "sand" && states.sand_type === "red") push("red_sand");
  else if (short === "dirt" && states.dirt_type === "coarse")
    push("coarse_dirt");
  if (own(BEDROCK_TO_JAVA_IDS, short))
    for (const mapped of BEDROCK_TO_JAVA_IDS[short]) push(mapped);
  push(short);
  return out;
}

export class Resources {
  private registry = new Map<string, Registration>();
  private layouts = new Map<string, SourceLayout>();
  private layerData = new Map<string, Promise<any>>();
  private packs = new Map<string, Pack>();
  private definitions = new Map<string, BlockDefinition>();
  private images = new Map<string, Buffer>();
  private imageBytes = 0;
  readonly java: JavaResources;
  constructor(private root: string, private data: string) {
    this.java = new JavaResources(root, data);
  }
  async init() {
    await this.java.init();
    await mkdir(this.data, { recursive: true });
    const saved = join(this.data, "resources.json");
    if (existsSync(saved))
      for (const r of JSON.parse(await readFile(saved, "utf8")))
        this.registry.set(r.version, {
          ...r,
          path: restorePath(r.path, this.root, this.data),
          source: restorePath(r.source, this.root, this.data),
        });
    const resRoot = process.env.DYNAMICX_RES_ROOT
      ? resolve(this.root, process.env.DYNAMICX_RES_ROOT)
      : join(this.root, ".dynamicx-res");
    const bedrockRoots = process.env.DYNAMICX_RESOURCES
      ? [resolve(this.root, process.env.DYNAMICX_RESOURCES)]
      : [
          join(resRoot, "resources", "bedrock"),
          join(this.root, "MinecraftBE-Resources"),
        ];
    for (const defaultRoot of bedrockRoots) {
      const packRoot = join(defaultRoot, "resource_packs");
      const detected = existsSync(join(packRoot, "vanilla_1.26.62"))
        ? "1.26.62.1"
        : "1.26.0.2";
      if (
        !this.registry.has(detected) &&
        existsSync(join(defaultRoot, "resource_packs/vanilla/blocks.json"))
      ) {
        const apk = join(defaultRoot, `Minecraft_${detected}.apk`),
          info = await stat(apk).catch(() => null);
        this.registry.set(detected, {
          version: detected,
          path: join(defaultRoot, "resource_packs"),
          source: info ? apk : join(defaultRoot, "resource_packs"),
          importedAt: new Date().toISOString(),
          ...(info ? { sourceSize: info.size, sourceMtime: info.mtimeMs } : {}),
        });
      }
    }
    for (const registration of this.registry.values())
      if (this.exists(registration)) await this.indexSource(registration);
    for (const v of VERSIONS) {
      const supplied = join(this.root, `${v}_v8a.apk`);
      if (
        !process.env.DYNAMICX_RESOURCES &&
        !process.env.DYNAMICX_TEST_ROOT &&
        existsSync(supplied) &&
        !this.registry.has(v)
      ) {
        await this.import(v, supplied);
        continue;
      }
      if (this.sourceFor(v)) continue;
      for (const defaultRoot of bedrockRoots) {
        const candidate = join(defaultRoot, `Minecraft_${v}.apk`);
        if (existsSync(candidate)) {
          await this.import(v, candidate);
          break;
        }
      }
    }
    const bundle = embeddedAsset("resources/bundle.zip");
    if (bundle)
      for (const pack of await unpackResources(bundle, this.data))
        if (!this.versions().find((v) => v.version === pack.version)?.available)
          await this.import(pack.version, pack.path);
    await this.save();
  }
  private async save() {
    await writeFile(
      join(this.data, "resources.json.tmp"),
      JSON.stringify(
        [...this.registry.values()].map((r) => ({
          ...r,
          path: storePath(r.path, this.root, this.data),
          source: storePath(r.source, this.root, this.data),
        })),
        null,
        2
      )
    );
    await rename(
      join(this.data, "resources.json.tmp"),
      join(this.data, "resources.json")
    );
  }
  private exists(registration: Registration) {
    return (
      existsSync(join(registration.path, "vanilla/blocks.json")) &&
      existsSync(
        join(registration.path, "vanilla/textures/terrain_texture.json")
      )
    );
  }
  private async indexSource(registration: Registration) {
    const names = (await readdir(registration.path))
        .filter((name) => /^vanilla(?:_[\d.]+)?$/.test(name))
        .sort(compare),
      layers: Layer[] = [];
    let baseMinimum: string | null = null;
    for (const name of names) {
      const file = join(registration.path, name, "manifest.json");
      const manifest = existsSync(file) ? await this.json(file) : undefined,
        minimum = manifest?.header?.min_engine_version;
      const declared =
        Array.isArray(minimum) &&
        minimum.length >= 3 &&
        minimum.every((n: unknown) => Number.isInteger(n) && Number(n) >= 0)
          ? minimum.join(".")
          : null;
      if (name === "vanilla") baseMinimum = declared;
      const named =
          name === "vanilla" ? "0.0.0" : name.replace(/^vanilla_/, ""),
        effective = declared && compare(declared, named) > 0 ? declared : named;
      layers.push({ name, minimum: effective });
    }
    this.layouts.set(registration.path, { baseMinimum, layers });
  }
  private covers(registration: Registration, target: string) {
    if (!this.exists(registration) || compare(registration.version, target) < 0)
      return false;
    if (registration.version === target) return true;
    const layout = this.layouts.get(registration.path);
    // A newer flat pack cannot establish which blocks existed in an older release.
    // Mojang's versioned vanilla layers and base manifest provide that boundary.
    return (
      !!layout?.baseMinimum &&
      compare(layout.baseMinimum, target) <= 0 &&
      layout.layers.some((layer) => layer.name !== "vanilla")
    );
  }
  private sourceFor(target: string) {
    return [...this.registry.values()]
      .filter((registration) => this.covers(registration, target))
      .sort((a, b) => compare(a.version, b.version))[0];
  }
  private javaFallback() {
    return this.java.versions().find((v) => v.available) || null;
  }
  versions() {
    return VERSIONS.map((version) => {
      const registration = this.sourceFor(version);
      if (registration) {
        const resourceMode =
          registration.version === version ? "exact" : "shared";
        return {
          version,
          ...targetInfo(version),
          recommended: version === LATEST_VERSION,
          available: true,
          resourceVersion: registration.version,
          resourceMode: resourceMode as
            | "exact"
            | "shared"
            | "java-shared"
            | "missing",
          resourceEdition: "bedrock" as const,
          source: registration.source,
          note:
            resourceMode === "shared"
              ? `Shared official ${registration.version} resources; selects vanilla layers for project ${version} without copying another pack`
              : "Read local official resource layers for the project version",
        };
      }
      const java = this.javaFallback();
      if (java) {
        return {
          version,
          ...targetInfo(version),
          recommended: version === LATEST_VERSION,
          available: true,
          resourceVersion: java.version,
          resourceMode: "java-shared" as const,
          resourceEdition: "java" as const,
          source: java.source,
          note: `Shared from Java ${java.version} resources (maps common minecraft:* blocks & textures); import a Bedrock APK to override with native Bedrock layers`,
        };
      }
      return {
        version,
        ...targetInfo(version),
        recommended: version === LATEST_VERSION,
        available: false,
        resourceVersion: null,
        resourceMode: "missing" as const,
        resourceEdition: undefined,
        source: null,
        note: `Missing official resources covering ${version}; download Java resources or import a Bedrock APK/directory`,
      };
    }).concat(this.java.versions() as any);
  }
  sources() {
    return [...this.registry.values()]
      .map((registration) => ({
        version: registration.version,
        source: registration.source,
        available: this.exists(registration),
        targets: VERSIONS.filter(
          (target) => this.sourceFor(target) === registration
        ),
      }))
      .concat(this.java.sources() as any);
  }
  private identifier(p: Pack, name: string): string | undefined {
    if (!VANILLA_ID.test(name)) return undefined;
    const short = name.slice("minecraft:".length);
    if (own(p.blocks, short)) return short;
    const alias = LEGACY_ALIASES[short];
    return alias && own(p.blocks, alias) ? alias : undefined;
  }
  async availability(
    version: string,
    name: string
  ): Promise<{ available: boolean | null; reason?: string }> {
    if (isJava(version)) return this.java.availability(version, name);
    if (!VERSIONS.includes(version as any))
      return {
        available: false,
        reason: `Unsupported target version ${version}`,
      };
    if (!VANILLA_ID.test(name))
      return {
        available: false,
        reason: `${name} is not a vanilla Minecraft ID; enable the corresponding Addon for custom namespaces`,
      };
    if (name === "minecraft:air") return { available: true };
    if (!this.sourceFor(version)) {
      const java = this.javaFallback();
      if (java) {
        const short = name.slice("minecraft:".length);
        for (const candidate of mapBedrockToJavaIds(short)) {
          const check = await this.java.availability(java.version, candidate);
          if (check.available === true) return { available: true };
        }
        return {
          available: false,
          reason: `Java ${java.version} shared resources do not define ${name}`,
        };
      }
    }
    let p: Pack;
    try {
      p = await this.load(version);
    } catch (error) {
      return { available: null, reason: (error as Error).message };
    }
    return this.identifier(p, name) !== undefined
      ? { available: true }
      : {
          available: false,
          reason: `Official layers for ${version} do not define ${name}`,
        };
  }
  async import(version: string, inputPath: string) {
    if (isJava(version)) return this.java.import(version, inputPath);
    if (!VERSIONS.includes(version as any))
      throw new Error("Unsupported target version");
    const source = await realpath(inputPath);
    let p = source;
    const namedVersion = basename(source).match(
      /^(?:Minecraft_)?([\d.]+)(?:_v8a)?\.apk$/i
    )?.[1];
    if (namedVersion && namedVersion !== version)
      throw new Error(
        `Resource declares version ${namedVersion}; cannot register as ${version}`
      );
    const info = await stat(source),
      existing = this.registry.get(version);
    let extracted: string | undefined;
    if (info.isFile()) {
      if (!/\.(apk|zip)$/i.test(source))
        throw new Error(
          "Select an official APK/ZIP or extracted resource directory"
        );
      if (
        existing &&
        existing.source === source &&
        existing.sourceSize === info.size &&
        existing.sourceMtime === info.mtimeMs &&
        existing.extractionFormat === 2 &&
        this.exists(existing)
      )
        p = existing.path;
      else {
        const dest = join(this.data, "resources", version + "-" + randomUUID());
        await mkdir(dest, { recursive: true });
        extracted = dest;
        try {
          await this.extract(source, dest);
          p = join(dest, "resource_packs");
        } catch (e) {
          await rm(dest, { recursive: true, force: true });
          throw e;
        }
      }
    } else if (existsSync(join(source, "resource_packs")))
      p = join(source, "resource_packs");
    else if (basename(source) === "vanilla") p = resolve(source, "..");
    if (
      !existsSync(join(p, "vanilla/blocks.json")) ||
      !existsSync(join(p, "vanilla/textures/terrain_texture.json"))
    ) {
      if (extracted) await rm(extracted, { recursive: true, force: true });
      throw new Error(
        "Missing vanilla/blocks.json or textures/terrain_texture.json"
      );
    }
    for (const existing of this.registry.values())
      if (
        existing.version !== version &&
        (await realpath(existing.path).catch(() => existing.path)) ===
          (await realpath(p))
      )
        throw new Error(
          `Resource directory already registered as ${existing.version}; cannot relabel as ${version}`
        );
    const reg: Registration = {
      version,
      path: p,
      source,
      extractionFormat: 2,
      importedAt: new Date().toISOString(),
      ...(info.isFile()
        ? { sourceSize: info.size, sourceMtime: info.mtimeMs }
        : {}),
    };
    const old = this.registry.get(version);
    this.registry.set(version, reg);
    this.packs.clear();
    this.layerData.clear();
    this.definitions.clear();
    this.images.clear();
    this.imageBytes = 0;
    try {
      await this.indexSource(reg);
      await this.load(version);
      await this.save();
    } catch (e) {
      this.packs.clear();
      this.layerData.clear();
      if (old) {
        this.registry.set(version, old);
        await this.indexSource(old);
      } else this.registry.delete(version);
      if (extracted) await rm(extracted, { recursive: true, force: true });
      throw e;
    }
    // Only remove superseded extraction directories owned by this service; user source folders stay untouched.
    if (old && old.path !== p && !this.registryHasPath(old.path)) {
      const parent = resolve(old.path, ".."),
        ownedRoot = resolve(this.data, "resources");
      if (
        basename(old.path) === "resource_packs" &&
        resolve(parent, "..") === ownedRoot &&
        /^[\d.]+-[a-f0-9-]{36}$/.test(basename(parent))
      )
        await rm(parent, { recursive: true, force: true });
    }
    return {
      version,
      available: true,
      source,
      targets: VERSIONS.filter((target) => this.sourceFor(target) === reg),
    };
  }
  private registryHasPath(path: string) {
    return [...this.registry.values()].some(
      (registration) => registration.path === path
    );
  }
  private extract(file: string, dest: string): Promise<void> {
    return new Promise((resolvePromise, reject) =>
      yauzl.open(file, { lazyEntries: true }, (err, zip) => {
        if (err || !zip) {
          reject(err);
          return;
        }
        let total = 0,
          entries = 0,
          closed = false;
        const archived = new Set<string>(),
          loose = new Set<string>();
        const fail = (e: unknown) => {
          if (closed) return;
          closed = true;
          zip.close();
          reject(e);
        };
        zip.on("error", fail);
        zip.on("end", () => {
          if (!closed) {
            closed = true;
            resolvePromise();
          }
        });
        zip.on("entry", (entry) => {
          if (
            ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000 ||
            entry.generalPurposeBitFlag & 1
          ) {
            fail(
              new Error("Linked or encrypted resource entries are unsupported")
            );
            return;
          }
          const match = entry.fileName.match(
            /(?:^|\/)resource_packs\/(vanilla(?:_[\d.]+)?\/.*)$/
          );
          if (!match || !/\.(json|png|tga|brarchive)$/i.test(match[1])) {
            zip.readEntry();
            return;
          }
          if (
            entry.uncompressedSize > 64 * 1024 * 1024 ||
            (total += entry.uncompressedSize) > 1024 * 1024 * 1024 ||
            ++entries > 50000
          ) {
            fail(new Error("Resource extraction limit exceeded"));
            return;
          }
          if (match[1].endsWith(".brarchive")) {
            const archive = match[1].match(
              /^(vanilla(?:_[\d.]+)?)\/__brarchive\/(.+)\.brarchive$/
            );
            if (!archive || !archive[2].startsWith("textures")) {
              zip.readEntry();
              return;
            }
            zip.openReadStream(entry, (error, stream) => {
              if (error || !stream) {
                fail(error);
                return;
              }
              (async () => {
                const chunks: Buffer[] = [];
                let size = 0;
                for await (const chunk of stream) {
                  size += chunk.length;
                  if (size > 64 * 1024 * 1024)
                    throw new Error("brarchive too large");
                  chunks.push(chunk);
                }
                for (const item of brarchive(Buffer.concat(chunks))) {
                  if (!/\.(json|png|tga)$/i.test(item.name)) continue;
                  if (
                    ++entries > 50000 ||
                    (total += item.bytes.length) > 1024 * 1024 * 1024
                  )
                    throw new Error("Expanded resource budget exceeded");
                  const target = resolve(
                    dest,
                    "resource_packs",
                    archive[1],
                    archive[2],
                    item.name
                  );
                  if (!target.startsWith(resolve(dest, "resource_packs") + sep))
                    throw new Error("brarchive path escaped");
                  if (archived.has(target))
                    throw new Error("Duplicate archived resource");
                  archived.add(target);
                  await mkdir(resolve(target, ".."), { recursive: true });
                  await writeFile(target, item.bytes, {
                    flag: loose.has(target) ? "w" : "wx",
                  });
                }
                zip.readEntry();
              })().catch(fail);
            });
            return;
          }
          const target = resolve(dest, "resource_packs", match[1]);
          if (loose.has(target)) {
            fail(new Error("Duplicate resource entry"));
            return;
          }
          loose.add(target);
          if (archived.has(target)) {
            zip.readEntry();
            return;
          }
          if (!target.startsWith(resolve(dest) + sep)) {
            fail(new Error("Invalid resource path"));
            return;
          }
          mkdir(resolve(target, ".."), { recursive: true }).then(
            () =>
              zip.openReadStream(entry, (e, stream) => {
                if (e || !stream) {
                  fail(e);
                  return;
                }
                pipeline(
                  stream,
                  createWriteStream(target, { flags: "wx" })
                ).then(() => zip.readEntry(), fail);
              }),
            fail
          );
        });
        zip.readEntry();
      })
    );
  }
  private async json(file: string) {
    const errors: ParseError[] = [];
    const result = parse(await readFile(file, "utf8"), errors, {
      allowTrailingComma: true,
    });
    if (errors.length) throw new Error(`Cannot parse resource JSON: ${file}`);
    return result;
  }
  private layerJson(file: string) {
    let data = this.layerData.get(file);
    if (!data) {
      data = this.json(file);
      this.layerData.set(file, data);
    }
    return data;
  }
  private async load(version: string): Promise<Pack> {
    if (!VERSIONS.includes(version as any))
      throw new Error(`Unsupported target version ${version}`);
    const registration = this.sourceFor(version);
    if (!registration)
      throw new Error(
        `Missing official resources covering ${version}; use resource_import with a source containing matching vanilla layers`
      );
    if (this.packs.get(version)?.registration === registration)
      return this.packs.get(version)!;
    const names = this.layouts
      .get(registration.path)!
      .layers.filter((layer) => compare(layer.minimum, version) <= 0)
      .map((layer) => layer.name);
    const layers = names.map((n) => join(registration.path, n)),
      blocks: Record<string, any> = Object.create(null),
      terrain: Record<string, any> = Object.create(null),
      flipbooks: Record<string, any> = Object.create(null);
    for (const layer of layers) {
      const bp = join(layer, "blocks.json"),
        tp = join(layer, "textures/terrain_texture.json");
      if (existsSync(bp)) {
        const b = await this.layerJson(bp);
        for (const [name, entry] of Object.entries(b)) {
          if (name === "format_version") continue;
          const short = name.replace(/^minecraft:/, ""),
            normalized = LEGACY_RESOURCE_KEYS[short] || short,
            identifier = normalized.includes(":")
              ? normalized
              : "minecraft:" + normalized;
          if (VANILLA_ID.test(identifier))
            blocks[identifier.slice("minecraft:".length)] = entry;
        }
      }
      if (existsSync(tp))
        Object.assign(terrain, (await this.layerJson(tp)).texture_data || {});
      const fp = join(layer, "textures/flipbook_textures.json");
      if (existsSync(fp))
        for (const animation of await this.layerJson(fp))
          if (typeof animation.atlas_tile === "string")
            flipbooks[animation.atlas_tile] = animation;
    }
    if (!Object.keys(blocks).length)
      throw new Error("Official resources contain no block definitions");
    const p = { registration, layers, blocks, terrain, flipbooks };
    this.packs.set(version, p);
    return p;
  }
  private variant(name: string, states: Record<string, any>): number {
    const wood =
      states.wood_type ??
      states.old_log_type ??
      states.old_leaf_type ??
      states.new_log_type ??
      states.new_leaf_type;
    if (wood !== undefined)
      return Math.max(
        0,
        (name === "log2" || name === "leaves2"
          ? ["acacia", "dark_oak"]
          : WOODS
        ).indexOf(String(wood))
      );
    if (states.color !== undefined)
      return Math.max(0, COLORS.indexOf(String(states.color)));
    if (states.stone_type !== undefined)
      return Math.max(
        0,
        [
          "stone",
          "granite",
          "granite_smooth",
          "diorite",
          "diorite_smooth",
          "andesite",
          "andesite_smooth",
        ].indexOf(String(states.stone_type))
      );
    if (states.sand_type === "red") return 1;
    if (states.dirt_type === "coarse") return 1;
    if (states.stone_brick_type !== undefined)
      return Math.max(
        0,
        ["default", "mossy", "cracked", "chiseled"].indexOf(
          String(states.stone_brick_type)
        )
      );
    return 0;
  }
  private texturePath(value: any, index: number): string | undefined {
    if (Array.isArray(value))
      return this.texturePath(value[index] ?? value[0], index);
    if (typeof value === "string") return value;
    if (value && typeof value === "object")
      return this.texturePath(value.path ?? value.textures, index);
    return undefined;
  }
  private textureTint(value: any, index: number): string | undefined {
    if (Array.isArray(value))
      return this.textureTint(value[index] ?? value[0], index);
    const color = value?.overlay_color ?? value?.tint_color;
    return typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)
      ? color
      : undefined;
  }
  private locate(p: Pack, path: string): string | undefined {
    if (path.includes("..") || path.includes("\\") || path.startsWith("/"))
      return undefined;
    for (const layer of [...p.layers].reverse())
      for (const ext of /\.(png|tga)$/i.test(path) ? [""] : [".png", ".tga"]) {
        const f = join(layer, path + ext);
        if (existsSync(f)) return f;
      }
    return undefined;
  }
  async definition(
    version: string,
    name: string,
    states: Record<string, any> = {}
  ): Promise<BlockDefinition> {
    return this.adapt(
      await this.nativeDefinition(version, name, states),
      states
    );
  }
  async adapt(
    definition: BlockDefinition,
    states: Record<string, any> = {}
  ): Promise<BlockDefinition> {
    // Reuse only known, state-free full cubes. Availability, NBT and target registries never cross editions.
    const safe = new Set([
      "stone",
      "cobblestone",
      "dirt",
      "bedrock",
      "glass",
      "obsidian",
      "gold_block",
      "iron_block",
      "diamond_block",
      "emerald_block",
      "coal_block",
      "lapis_block",
      "netherite_block",
      "bricks",
    ]);
    if (
      definition.available !== true ||
      !definition.name.startsWith("minecraft:") ||
      !safe.has(definition.name.slice(10)) ||
      Object.keys(states).length ||
      Object.keys(definition.faces).length === 6 ||
      (definition.geometry && definition.geometry !== "cube")
    )
      return definition;
    if (
      definition.warning &&
      !/^Missing Java texture|^No complete supported block surfaces/.test(
        definition.warning
      )
    )
      return definition;
    if (
      definition.source !==
      this.versions().find((v) => v.version === definition.version)?.source
    )
      return definition;
    for (const version of this.versions()
      .filter(
        (v) =>
          v.available &&
          v.edition !== (isJava(definition.version!) ? "java" : "bedrock")
      )
      .map((v) => v.version)) {
      const donor = await this.nativeDefinition(version, definition.name, {});
      if (
        donor.available === true &&
        !donor.warning &&
        donor.geometry === "cube" &&
        Object.keys(donor.faces).length === 6
      )
        return {
          ...definition,
          faces: { ...donor.faces },
          faceTints: donor.faceTints,
          animations: donor.animations,
          transparent: donor.transparent,
          warning: undefined,
          textureReuse: {
            edition: isJava(version) ? "java" : "bedrock",
            version,
            name: donor.name,
          },
        };
    }
    return definition;
  }
  private async nativeDefinition(
    version: string,
    name: string,
    states: Record<string, any> = {}
  ): Promise<BlockDefinition> {
    if (isJava(version)) return this.java.definition(version, name, states);
    const availability = await this.availability(version, name);
    const info = this.versions().find((info) => info.version === version),
      provenance = {
        resourceVersion: info?.resourceVersion || null,
        resourceMode: info?.resourceMode || ("missing" as const),
      };
    if (availability.available !== true)
      return {
        name,
        version,
        ...provenance,
        available: availability.available,
        faces: {},
        source: info?.source || "",
        warning: availability.reason,
      };
    if (name === "minecraft:air")
      return {
        name,
        version,
        ...provenance,
        available: true,
        faces: {},
        source: info?.source || "Minecraft built-in air block",
        geometry: "empty",
        transparent: true,
      };
    if (!this.sourceFor(version)) {
      const java = this.javaFallback();
      if (java) {
        const short = name.slice("minecraft:".length);
        const candidates = [
          ...new Set([
            ...mapBedrockToJavaIds(short, states),
            ...mapBedrockToJavaIds(short),
          ]),
        ];
        for (const candidate of candidates) {
          const check = await this.java.availability(java.version, candidate);
          if (check.available === true) {
            const donor = await this.java.definition(
              java.version,
              candidate,
              {}
            );
            return {
              ...donor,
              name,
              version,
              available: true,
              resourceVersion: java.version,
              resourceMode: "java-shared",
              resourceEdition: "java",
              textureReuse: {
                edition: "java",
                version: java.version,
                name: candidate,
              },
            };
          }
        }
        return {
          name,
          version,
          resourceVersion: java.version,
          resourceMode: "java-shared",
          resourceEdition: "java",
          available: false,
          faces: {},
          source: java.source || "",
          warning: `Java ${java.version} shared resources do not define ${name}`,
        };
      }
    }
    const p = await this.load(version),
      short = name.slice("minecraft:".length),
      identifier = this.identifier(p, name)!;
    const b = p.blocks[identifier];
    const cache =
      version + "|" + p.registration.path + "|" + blockKey({ name, states });
    if (this.definitions.has(cache)) return this.definitions.get(cache)!;
    const animations: NonNullable<BlockDefinition["animations"]> = {};
    const faces: BlockDefinition["faces"] = {},
      faceTints: NonNullable<BlockDefinition["faceTints"]> = {},
      texture = b?.textures,
      index = this.variant(short, states);
    for (const face of [
      "up",
      "down",
      "north",
      "south",
      "east",
      "west",
    ] as const) {
      let reference =
        typeof texture === "string"
          ? texture
          : texture?.[face] ?? texture?.side;
      if (short === "rail")
        reference =
          Number(states.rail_direction ?? 0) >= 6
            ? "rail_normal_turned"
            : "rail_normal";
      if (!reference && own(p.terrain, identifier)) reference = identifier;
      const flipbook = p.flipbooks[reference];
      let path =
        flipbook?.flipbook_texture ||
        this.texturePath(p.terrain[reference]?.textures, index);
      // Bedrock grass-side TGA alpha is a biome tint mask, not transparency.
      // Use Mojang's supplied pre-tinted carried images for the fixed default-biome preview.
      let carried = false;
      if (["grass", "grass_block"].includes(short) && face !== "down") {
        const official =
          face === "up"
            ? "textures/blocks/grass_carried"
            : "textures/blocks/grass_side_carried";
        if (this.locate(p, official)) {
          path = official;
          carried = true;
        }
      }
      const file = path ? this.locate(p, path) : undefined;
      if (file)
        faces[face] = `/api/textures/${p.registration.version}/${relative(
          p.registration.path,
          file
        )
          .split(sep)
          .map(encodeURIComponent)
          .join("/")}`;
      const animation = textureAnimation(flipbook, "bedrock");
      if (file && animation) animations[face] = animation;
      const tint = this.textureTint(p.terrain[reference]?.textures, index);
      if (tint && !carried) faceTints[face] = tint;
      if (/water/.test(short) && path?.includes("_grey") && !tint)
        faceTints[face] = "#3f76e4";
      // Grass top is grayscale; the official grass_side variant supplies its biome overlay color.
      if (
        face === "up" &&
        ["grass", "grass_block"].includes(short) &&
        !tint &&
        !carried
      ) {
        const grassTint = this.textureTint(
          p.terrain.grass_side?.textures,
          index
        );
        if (grassTint) faceTints[face] = grassTint;
      }
    }
    const geometry = /stairs/.test(short)
      ? "stairs"
      : /slab/.test(short)
      ? "slab"
      : /(wall_sign|standing_sign|_sign)$/.test(short)
      ? "sign"
      : /(_torch|^torch$)/.test(short)
      ? "torch"
      : /redstone_wire/.test(short)
      ? "wire"
      : /(?:^|_)rail$/.test(short)
      ? "rail"
      : "cube";
    const unsupported =
      /banner|chest|shulker|bed$/.test(short) && Object.keys(faces).length < 6;
    const result: BlockDefinition = {
      name,
      version,
      ...provenance,
      available: true,
      faces,
      faceTints,
      animations,
      source: p.registration.source,
      geometry,
      transparent: /glass|leaves|water|ice|torch|sign|wire/.test(short),
      ...(Object.keys(faces).length !== 6 || unsupported
        ? {
            warning:
              "No complete supported block surfaces; skipped in preview, but export data is preserved",
          }
        : {}),
    };
    this.definitions.set(cache, result);
    return result;
  }
  async search(
    version: string,
    q = "",
    offset = 0,
    limit = 120,
    exclude: ReadonlySet<string> = new Set()
  ) {
    if (isJava(version)) {
      const result = await this.java.search(version, q, offset, limit);
      return {
        ...result,
        blocks: await Promise.all(
          result.blocks.map((block) => this.adapt(block))
        ),
      };
    }
    if (!this.sourceFor(version)) {
      const java = this.javaFallback();
      if (java) {
        const result = await this.java.search(java.version, q, offset, limit);
        const blocks = result.blocks
          .filter((b) => !exclude.has(b.name))
          .map((b) => ({
            ...b,
            version,
            resourceVersion: java.version,
            resourceMode: "java-shared" as const,
            resourceEdition: "java" as const,
            textureReuse: {
              edition: "java",
              version: java.version,
              name: b.name,
            },
          }));
        return {
          version,
          resourceVersion: java.version,
          resourceMode: "java-shared" as const,
          blocks,
          total: result.total,
          offset,
          limit,
        };
      }
    }
    const p = await this.load(version),
      names = Object.keys(p.blocks)
        .filter(
          (n) =>
            n !== "air" &&
            !exclude.has("minecraft:" + n) &&
            n.toLowerCase().includes(q.toLowerCase())
        )
        .sort();
    const blocks = await Promise.all(
      names
        .slice(offset, offset + limit)
        .map((n) => this.definition(version, "minecraft:" + n))
    );
    return {
      version,
      resourceVersion: p.registration.version,
      resourceMode: p.registration.version === version ? "exact" : "shared",
      blocks,
      total: names.length,
      offset,
      limit,
    };
  }
  async preview(project: import("./types.js").Project) {
    const definitions: Record<string, BlockDefinition> = {},
      missing: string[] = [];
    for (const block of project.blocks) {
      const key = blockKey(block);
      if (definitions[key]) continue;
      try {
        const d = await this.definition(
          project.version,
          block.name,
          block.states
        );
        definitions[key] = d;
        if (d.warning) missing.push(block.name);
      } catch {
        definitions[key] = {
          name: block.name,
          version: project.version,
          available: null,
          faces: {},
          source: "",
          warning: "Missing official resources for this version",
        };
        missing.push(block.name);
      }
    }
    return { project, definitions, missing: [...new Set(missing)] };
  }
  async texture(version: string, path: string) {
    if (
      path.includes("..") ||
      path.includes("\\") ||
      !/^vanilla(?:_[\d.]+)?\/textures\/.+\.(png|tga)$/i.test(path)
    )
      throw new Error(
        "Texture path must include the source layer and file extension"
      );
    const registration = this.registry.get(version);
    if (!registration || !this.exists(registration))
      throw new Error("Official texture source not found");
    const file = join(registration.path, path);
    const actual = await realpath(file);
    if (!actual.startsWith((await realpath(registration.path)) + sep))
      throw new Error("Resource file escapes the registered directory");
    if (this.images.has(actual)) return this.images.get(actual)!;
    const data = await readFile(actual),
      png = /\.tga$/i.test(actual) ? tgaToPng(data) : data;
    if (this.imageBytes + png.length > 64 * 1024 * 1024) {
      this.images.clear();
      this.imageBytes = 0;
    }
    this.images.set(actual, png);
    this.imageBytes += png.length;
    return png;
  }
}
