import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { zipSync } from "fflate";
import { encodeJavaNbt } from "./java-nbt.js";
import { compound, javaPalette } from "./java-structure.js";
import { tag } from "./world.js";
import {
  blockKey,
  targetInfo,
  type Block,
  type Entity,
  type Project,
  type Tag,
  type Vec3,
} from "./types.js";

const local = (n: number, size: number) => ((n % size) + size) % size;
export function packedLongs(values: number[], bits: number): Tag {
  const perLong = Math.floor(64 / bits),
    words = Array<bigint>(Math.ceil(values.length / perLong)).fill(0n);
  values.forEach(
    (n, i) =>
      (words[Math.floor(i / perLong)] |=
        BigInt(n) << BigInt((i % perLong) * bits))
  );
  return tag(
    "longArray",
    words.map((n) => BigInt.asIntN(64, n).toString())
  );
}
function section(blocks: Block[], y: number): Tag {
  const air = { name: "minecraft:air", states: {} },
    palette = [javaPalette(air)],
    lookup = new Map([[blockKey(air), 0]]),
    indices = Array<number>(4096).fill(0);
  for (const b of blocks) {
    const key = blockKey(b);
    let id = lookup.get(key);
    if (id === undefined) {
      id = palette.length;
      lookup.set(key, id);
      palette.push(javaPalette(b));
    }
    const [x, y, z] = b.pos.map((n) => local(n, 16));
    indices[(y << 8) | (z << 4) | x] = id;
  }
  return compound({
    Y: tag("byte", y),
    block_states: compound({
      palette: tag("list", palette),
      ...(palette.length > 1
        ? {
            data: packedLongs(
              indices,
              Math.max(4, Math.ceil(Math.log2(palette.length)))
            ),
          }
        : {}),
    }),
    biomes: compound({
      palette: tag("list", [tag("string", "minecraft:plains")]),
    }),
  });
}
function entity(e: Entity): Tag {
  if (e.nbt?.Passengers || e.nbt?.Leash)
    throw new Error(
      "Passenger trees and leash references require target-game handling; cannot safely regenerate their UUIDs"
    );
  const uuid = randomBytes(16);
  uuid[6] = (uuid[6] & 15) | 64;
  uuid[8] = (uuid[8] & 63) | 128;
  return compound({
    ...e.nbt,
    id: tag("string", e.identifier),
    UUID: tag(
      "intArray",
      [0, 4, 8, 12].map((i) => uuid.readInt32BE(i))
    ),
    Pos: tag(
      "list",
      e.pos.map((n) => tag("double", n))
    ),
    Motion:
      e.nbt?.Motion ||
      tag(
        "list",
        [0, 0, 0].map((n) => tag("double", n))
      ),
    Rotation:
      e.nbt?.Rotation ||
      tag(
        "list",
        [0, 0].map((n) => tag("float", n))
      ),
  });
}
// Region entries are zlib-compressed big-endian NBT, padded to 4 KiB sectors.
export function javaRegion(
  entries: { x: number; z: number; root: Record<string, Tag> }[]
): Buffer {
  const header = Buffer.alloc(8192),
    chunks: Buffer[] = [];
  let sector = 2;
  for (const entry of entries) {
    const compressed = deflateSync(encodeJavaNbt(entry.root, false)),
      length = compressed.length + 1,
      count = Math.ceil((length + 4) / 4096);
    if (count > 255)
      throw new Error(
        "Java chunk exceeds 255 sectors; reduce block/entity NBT"
      );
    const index = local(entry.x, 32) + local(entry.z, 32) * 32;
    header.writeUIntBE(sector, index * 4, 3);
    header[index * 4 + 3] = count;
    header.writeUInt32BE(Math.floor(Date.now() / 1000), 4096 + index * 4);
    const bytes = Buffer.alloc(count * 4096);
    bytes.writeInt32BE(length);
    bytes[4] = 2;
    compressed.copy(bytes, 5);
    chunks.push(bytes);
    sector += count;
  }
  return Buffer.concat([header, ...chunks]);
}
function initialCommandTicks(blocks: Block[]): Tag[] {
  // Chunk NBT loads block entities without the placement callback that starts an
  // automatic repeater. Seed its first vanilla SavedTick; the game owns all later ticks.
  return blocks
    .filter(
      (block) =>
        block.name === "minecraft:repeating_command_block" &&
        block.nbt?.auto?.type === "byte" &&
        Number(block.nbt.auto.value) !== 0
    )
    .map((block) =>
      compound({
        i: tag("string", block.name),
        x: tag("int", block.pos[0]),
        y: tag("int", block.pos[1]),
        z: tag("int", block.pos[2]),
        t: tag("int", 1),
        p: tag("int", 0),
      })
    );
}
export function exportJavaWorld(
  project: Project,
  structure: Buffer | null,
  includeEntities: boolean,
  spawn: Vec3,
  mods: unknown[] = []
) {
  const target = targetInfo(project.version),
    dataVersion = tag("int", target.dataVersion);
  if (
    project.blocks.some((b) => b.pos[1] < -64 || b.pos[1] > 319) ||
    (includeEntities &&
      project.entities.some((e) => e.pos[1] < -64 || e.pos[1] > 319))
  )
    throw new Error("Java Overworld exports require Y in -64..319");
  if (spawn[1] < -64 || spawn[1] > 319)
    throw new Error("Spawn Y must be in -64..319");
  const chunks = new Map<
    string,
    { x: number; z: number; blocks: Block[]; entities: Entity[] }
  >();
  const ensure = (pos: Vec3) => {
    const x = Math.floor(pos[0] / 16),
      z = Math.floor(pos[2] / 16),
      key = `${x},${z}`;
    if (!chunks.has(key)) chunks.set(key, { x, z, blocks: [], entities: [] });
    return chunks.get(key)!;
  };
  for (const b of project.blocks) ensure(b.pos).blocks.push(b);
  if (includeEntities)
    for (const e of project.entities) ensure(e.pos).entities.push(e);
  ensure(spawn);
  if (chunks.size > 4096)
    throw new Error("World export supports at most 4096 occupied chunks");
  const regions = new Map<string, Parameters<typeof javaRegion>[0]>(),
    entityRegions = new Map<string, Parameters<typeof javaRegion>[0]>();
  const add = (
    map: typeof regions,
    x: number,
    z: number,
    root: Record<string, Tag>
  ) => {
    const key = `r.${Math.floor(x / 32)}.${Math.floor(z / 32)}.mca`;
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push({ x, z, root });
  };
  for (const { x, z, blocks, entities } of chunks.values()) {
    const sections = new Map<number, Block[]>();
    for (const b of blocks) {
      const y = Math.floor(b.pos[1] / 16);
      if (!sections.has(y)) sections.set(y, []);
      sections.get(y)!.push(b);
    }
    // Omit heightmaps and mark lighting invalid: Minecraft recomputes both from actual block registries.
    add(regions, x, z, {
      DataVersion: dataVersion,
      xPos: tag("int", x),
      zPos: tag("int", z),
      yPos: tag("int", -4),
      Status: tag("string", "minecraft:full"),
      LastUpdate: tag("long", "0"),
      InhabitedTime: tag("long", "0"),
      isLightOn: tag("byte", 0),
      sections: tag(
        "list",
        Array.from({ length: 24 }, (_, i) =>
          section(sections.get(i - 4) || [], i - 4)
        )
      ),
      block_entities: tag(
        "list",
        blocks
          .filter((b) => b.nbt && Object.keys(b.nbt).length)
          .map((b) =>
            compound({
              ...b.nbt,
              x: tag("int", b.pos[0]),
              y: tag("int", b.pos[1]),
              z: tag("int", b.pos[2]),
              keepPacked: tag("byte", 0),
            })
          )
      ),
      block_ticks: tag("list", initialCommandTicks(blocks)),
      fluid_ticks: tag("list", []),
      PostProcessing: tag(
        "list",
        Array.from({ length: 24 }, () => tag("list", []))
      ),
      structures: compound({ starts: compound({}), References: compound({}) }),
    });
    if (entities.length)
      add(entityRegions, x, z, {
        DataVersion: dataVersion,
        Position: tag("intArray", [x, z]),
        Entities: tag("list", entities.map(entity)),
      });
  }
  const noise = (type: string, settings: string, biome: Record<string, Tag>) =>
    compound({
      type: tag("string", type),
      generator: compound({
        type: tag("string", "minecraft:noise"),
        settings: tag("string", settings),
        biome_source: compound(biome),
      }),
    });
  const level = encodeJavaNbt({
    Data: compound({
      DataVersion: dataVersion,
      version: tag("int", 19133),
      Version: compound({
        Id: dataVersion,
        Name: tag("string", project.version),
        Series: tag("string", "main"),
        Snapshot: tag("byte", 0),
      }),
      LevelName: tag("string", project.name),
      GameType: tag("int", 1),
      allowCommands: tag("byte", 1),
      hardcore: tag("byte", 0),
      Difficulty: tag("byte", 2),
      initialized: tag("byte", 1),
      WasModded: tag("byte", 1),
      SpawnX: tag("int", spawn[0]),
      SpawnY: tag("int", spawn[1]),
      SpawnZ: tag("int", spawn[2]),
      SpawnAngle: tag("float", 0),
      Time: tag("long", "0"),
      DayTime: tag("long", "6000"),
      LastPlayed: tag("long", Date.now().toString()),
      DataPacks: compound({
        Enabled: tag("list", [tag("string", "vanilla")]),
        Disabled: tag("list", []),
      }),
      GameRules: compound({
        doMobSpawning: tag("string", "false"),
        doDaylightCycle: tag("string", "false"),
      }),
      WorldGenSettings: compound({
        seed: tag("long", "0"),
        generate_features: tag("byte", 0),
        bonus_chest: tag("byte", 0),
        dimensions: compound({
          "minecraft:overworld": compound({
            type: tag("string", "minecraft:overworld"),
            generator: compound({
              type: tag("string", "minecraft:flat"),
              settings: compound({
                biome: tag("string", "minecraft:plains"),
                lakes: tag("byte", 0),
                features: tag("byte", 0),
                layers: tag("list", [
                  compound({
                    height: tag("int", 1),
                    block: tag("string", "minecraft:air"),
                  }),
                ]),
                structure_overrides: tag("list", []),
              }),
            }),
          }),
          "minecraft:the_nether": noise(
            "minecraft:the_nether",
            "minecraft:nether",
            {
              type: tag("string", "minecraft:multi_noise"),
              preset: tag("string", "minecraft:nether"),
            }
          ),
          "minecraft:the_end": noise("minecraft:the_end", "minecraft:end", {
            type: tag("string", "minecraft:the_end"),
          }),
        }),
      }),
    }),
  });
  const notes = [
    "Extract this ZIP into a folder under .minecraft/saves; open with the specified loader and the same mods.",
    "Mod JARs and copyrighted textures are not redistributed. Runtime mod dependencies must be installed separately.",
    "Automatic repeating command blocks include their initial scheduled tick; all command execution remains target-game behavior.",
    "Custom dimensions, dynamic registries, other scheduled ticks and mod runtime behavior are not simulated. Validate in the target game.",
  ];
  const files: Record<string, Uint8Array> = {
    "level.dat": level,
    "dynamicx/project.json": Buffer.from(
      JSON.stringify({
        ...project,
        entities: includeEntities ? project.entities : [],
      })
    ),
    "dynamicx/target.json": Buffer.from(
      JSON.stringify({ version: project.version, ...target, mods }, null, 2)
    ),
    "dynamicx/README.txt": Buffer.from(notes.join("\n")),
  };
  for (const [name, entries] of regions)
    files["region/" + name] = javaRegion(entries);
  for (const [name, entries] of entityRegions)
    files["entities/" + name] = javaRegion(entries);
  if (structure) {
    files["dynamicx/structure.nbt"] = structure;
    files["generated/dynamicx/structures/building.nbt"] = structure;
  }
  return {
    bytes: Buffer.from(zipSync(files, { level: 6 })),
    chunkCount: chunks.size,
    notes,
    target,
  };
}
