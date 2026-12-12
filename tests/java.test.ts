import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inflateSync, gunzipSync } from "node:zlib";
import { zipSync, unzipSync } from "fflate";
import { Service } from "../apps/server/src/service.js";
import { encodeJavaNbt, decodeJavaNbt } from "../apps/server/src/java-nbt.js";
import {
  exportJavaStructure,
  importJavaStructure,
} from "../apps/server/src/java-structure.js";
import { exportJavaWorld, packedLongs } from "../apps/server/src/java-world.js";
import { matchesVersionRange } from "../apps/server/src/java-resources.js";
import { tag } from "../apps/server/src/world.js";
import {
  targetInfo,
  type Project,
  type Tag,
} from "../apps/server/src/types.js";
import { catalog } from "../apps/server/src/catalog.js";
import {
  agentInstructions,
  buildingGuide,
  ENTITY_WARNING,
} from "../apps/server/src/mcp.js";
import { useNativeTestEngine } from "./support/environment.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1sAAAAASUVORK5CYII=",
  "base64"
);
const project = (version = "1.21.1"): Project => ({
  id: "909efc64-65a4-4b7e-a1ca-144da40889a8",
  name: "Java test",
  version,
  createdAt: "",
  updatedAt: "",
  metadata: {},
  blocks: [],
  entities: [],
});
async function put(path: string, value: any) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    typeof value === "string" || Buffer.isBuffer(value)
      ? value
      : JSON.stringify(value)
  );
}
async function client(root: string, version: string) {
  const dir = join(root, "client-" + version);
  await put(join(dir, "version.json"), {
    id: version,
    world_version: targetInfo(version).dataVersion,
  });
  await put(join(dir, "assets/minecraft/models/block/cube.json"), {
    elements: [
      {
        from: [0, 0, 0],
        to: [16, 16, 16],
        faces: Object.fromEntries(
          ["up", "down", "north", "south", "east", "west"].map((f) => [
            f,
            { texture: "#all" },
          ])
        ),
      },
    ],
  });
  await put(join(dir, "assets/minecraft/models/block/stone.json"), {
    parent: "minecraft:block/cube",
    textures: { all: "minecraft:block/stone" },
  });
  await put(join(dir, "assets/minecraft/textures/block/stone.png"), png);
  const blocks = [
    "stone",
    "oak_log",
    "oak_sign",
    "white_banner",
    "red_banner",
    "chest",
    "command_block",
    ...(version === "1.21.1" ? ["copper_bulb"] : []),
  ];
  const reports: Record<string, any> = {};
  for (const name of blocks) {
    await put(join(dir, `assets/minecraft/blockstates/${name}.json`), {
      variants: { "": { model: "minecraft:block/stone" } },
    });
    const properties =
      name === "oak_log"
        ? { axis: ["x", "y", "z"] }
        : name === "command_block"
        ? {
            facing: ["down", "up", "north", "south", "west", "east"],
            conditional: ["false", "true"],
          }
        : {};
    const defaults =
      name === "oak_log"
        ? { axis: "y" }
        : name === "command_block"
        ? { facing: "north", conditional: "false" }
        : {};
    const entries: any[] =
      name === "oak_log"
        ? ["x", "y", "z"].map((axis) => ({
            default: axis === "y",
            properties: { axis },
          }))
        : name === "command_block"
        ? ["down", "up", "north", "south", "west", "east"].flatMap((facing) =>
            ["true", "false"].map((conditional) => ({
              default: facing === "north" && conditional === "false",
              properties: { facing, conditional },
            }))
          )
        : [{ default: true, properties: defaults }];
    reports["minecraft:" + name] = { properties, states: entries };
  }
  await put(join(dir, "reports/blocks.json"), reports);
  return dir;
}
async function mod(
  root: string,
  version: string,
  loader = targetInfo(version).loader,
  minimum = version
) {
  const path = join(root, `${loader}-${version}-${minimum}.jar`),
    meta = `modLoader="javafml"\nloaderVersion="[${
      loader === "forge" ? "47" : "4"
    },)"\nlicense="MIT"\n[[mods]]\nmodId="testmod"\nversion="1.0.0"\ndisplayName="Synthetic Mod"\n[[dependencies.testmod]]\nmodId="minecraft"\nversionRange="[${minimum}]"\n[[dependencies.testmod]]\nmodId="${loader}"\nversionRange="${
      loader === "forge" ? "[47.3.0,48)" : "[21.1.100,21.2)"
    }"\n`;
  await writeFile(
    path,
    zipSync({
      [`META-INF/${loader === "forge" ? "mods.toml" : "neoforge.mods.toml"}`]:
        Buffer.from(meta),
      "assets/testmod/blockstates/machine.json": Buffer.from(
        JSON.stringify({ variants: { "": { model: "testmod:block/machine" } } })
      ),
      "assets/testmod/models/block/machine.json": Buffer.from(
        JSON.stringify({
          parent: "minecraft:block/cube",
          textures: { all: "testmod:block/machine" },
        })
      ),
      "assets/testmod/textures/block/machine.png": png,
      "ignored/Executable.class": Buffer.from("must not be copied or run"),
    })
  );
  return path;
}
async function fixture() {
  useNativeTestEngine();
  const root = await mkdtemp(join(tmpdir(), "dynamicx-java-")),
    s = new Service(root, join(root, "data"), 19592);
  await s.init();
  return {
    root,
    s,
    close: async () => {
      await s.close();
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 4,
        retryDelay: 100,
      });
    },
  };
}

test("Java NBT uses gzip, big-endian numbers, modified UTF-8 and exact signed longs", () => {
  const root = {
    value: tag("int", 3465),
    text: tag("string", "A\0\ud83d\ude03"),
    min: tag("long", "-9223372036854775808"),
    max: tag("long", "9223372036854775807"),
    bytes: tag("byteArray", [-128, 0, 127]),
    ints: tag("intArray", [-1, 1]),
    longs: tag("longArray", ["-1", "1"]),
    list: tag("list", [tag("string", "a"), tag("string", "b")]),
  };
  const bytes = encodeJavaNbt(root),
    raw = gunzipSync(bytes);
  assert.equal(bytes.readUInt16BE(), 0x1f8b);
  assert(raw.includes(Buffer.from([0, 0, 13, 137])));
  assert(raw.includes(Buffer.from([0xc0, 0x80])));
  assert.deepEqual(JSON.parse(JSON.stringify(decodeJavaNbt(bytes))), root);
  assert.throws(
    () => decodeJavaNbt(Buffer.concat([raw, Buffer.from([0])])),
    /Trailing/
  );
  assert.throws(
    () => decodeJavaNbt(raw.subarray(0, raw.length - 1)),
    /Truncated/
  );
  assert.throws(
    () => encodeJavaNbt({ a: tag("long", Number.MAX_SAFE_INTEGER + 1) }),
    /safe/
  );
  assert.throws(
    () =>
      encodeJavaNbt({ a: tag("list", [tag("int", 1), tag("string", "bad")]) }),
    /homogeneous/
  );
  assert.throws(
    () =>
      decodeJavaNbt(
        Buffer.from([10, 0, 0, 9, 0, 1, 97, 1, 127, 255, 255, 255])
      ),
    /length/
  );
});

test("Java structure round-trip preserves states, relative coordinates, entities, air and target DataVersion", () => {
  const p = project();
  p.blocks = [
    { pos: [-4, 2, 10], name: "minecraft:oak_log", states: { axis: "x" } },
    {
      pos: [-2, 2, 10],
      name: "minecraft:chest",
      states: {},
      nbt: { id: tag("string", "minecraft:chest"), x: tag("int", -2) },
    },
  ];
  p.entities = [
    {
      id: "pig",
      identifier: "minecraft:pig",
      pos: [-3.5, 2, 10.5],
      nbt: { CustomName: tag("string", '{"text":"pig"}') },
    },
  ];
  const exported = exportJavaStructure(p, { includeEntities: true }),
    root = decodeJavaNbt(Buffer.from(exported.base64, "base64"));
  assert.equal(root.DataVersion.value, 3955);
  assert.equal(root.blocks.value.length, 3);
  assert.equal(root.entities.value.length, 1);
  assert.equal(root.blocks.value[2].value.nbt.value.x, undefined);
  const target = project();
  target.blocks = [{ pos: [6, 4, 7], name: "minecraft:stone", states: {} }];
  const imported = importJavaStructure(target, {
    base64: exported.base64,
    origin: [5, 4, 7],
    includeEntities: true,
  }).project;
  assert.deepEqual(
    imported.blocks.map((b) => b.pos),
    [
      [5, 4, 7],
      [7, 4, 7],
    ]
  );
  assert.deepEqual(imported.entities[0].pos, [5.5, 4, 7.5]);
  assert.equal(imported.blocks[1].nbt!.x.value, 7);
  assert.equal(imported.blocks[0].states.axis, "x");
  assert.equal(
    decodeJavaNbt(
      Buffer.from(
        exportJavaStructure(p, { includeAir: false }).base64,
        "base64"
      )
    ).blocks.value.length,
    2
  );
  assert.throws(
    () => importJavaStructure(project("1.20.1"), { base64: exported.base64 }),
    /newer/
  );
  root.blocks.value[0].value.state.value = 999;
  assert.throws(
    () =>
      importJavaStructure(target, {
        base64: encodeJavaNbt(root).toString("base64"),
      }),
    /Palette/
  );
  assert.equal(target.blocks.length, 1);
});

for (const version of ["1.20.1", "1.21.1"])
  test(`Java ${version}: resources, edits, typed NBT, assets, import/export, validation and history`, async () => {
    const f = await fixture();
    try {
      const { s } = f,
        id = (await s.call("project_create", { name: "Java", version })).project
          .id,
        args = { projectId: id };
      assert.equal(
        (await s.call("resource_block", { ...args, name: "minecraft:stone" }))
          .result.available,
        null
      );
      await assert.rejects(
        s.call("block_set", {
          ...args,
          pos: [0, 0, 0],
          block: { name: "minecraft:stone" },
        }),
        /unverified/
      );
      const source = await client(f.root, version);
      await s.call("resource_import", { version, path: source });
      const versions = (await s.call("resource_versions", {})).result,
        target = versions.find((v: any) => v.version === version);
      assert.equal(target.edition, "java");
      assert.equal(target.loader, version === "1.20.1" ? "forge" : "neoforge");
      assert.equal(target.resourceMode, "exact");
      const definition = (
        await s.call("resource_block", {
          ...args,
          version: "1.26.0.2",
          name: "minecraft:oak_log",
        })
      ).result;
      assert.equal(definition.version, version);
      assert.deepEqual(definition.defaultStates, { axis: "y" });
      assert.deepEqual(definition.stateValues.axis, ["x", "y", "z"]);
      assert.equal(Object.keys(definition.faces).length, 6);
      const url = definition.faces.up.split("/");
      assert.deepEqual(
        await s.resources.java.texture(url[3], url.slice(4).join("/")),
        png
      );
      await assert.rejects(
        s.resources.java.texture(url[3], "../version.json"),
        /path/
      );
      await s.call("block_set", {
        ...args,
        pos: [0, 0, 0],
        block: { name: "minecraft:oak_log" },
      });
      assert.equal((await s.store.get(id)).blocks[0].states.axis, "y");
      const before = await s.store.get(id);
      await assert.rejects(
        s.call("block_batch", {
          ...args,
          blocks: [
            { pos: [1, 0, 0], name: "minecraft:stone" },
            {
              pos: [2, 0, 0],
              name: "minecraft:oak_log",
              states: { axis: "bad" },
            },
          ],
        }),
        /Invalid Java state/
      );
      assert.deepEqual(await s.store.get(id), before);
      await s.call("block_states", {
        ...args,
        pos: [0, 0, 0],
        states: { axis: "x" },
      });
      await s.call("region_rotate", {
        ...args,
        from: [0, 0, 0],
        to: [0, 0, 0],
        degrees: 90,
      });
      assert.equal((await s.store.get(id)).blocks[0].states.axis, "z");
      await s.call("project_undo", args);
      assert.equal((await s.store.get(id)).blocks[0].states.axis, "x");
      await s.call("project_redo", args);
      await s.call("block_batch", {
        ...args,
        blocks: [
          { pos: [1, 0, 0], name: "minecraft:oak_sign" },
          { pos: [2, 0, 0], name: "minecraft:chest" },
          { pos: [3, 0, 0], name: "minecraft:white_banner" },
        ],
      });
      await s.call("nbt_sign", {
        ...args,
        pos: [1, 0, 0],
        text: ["hello", 'quote "'],
      });
      const sign = (await s.call("nbt_get", { ...args, pos: [1, 0, 0] }))
        .result;
      assert(JSON.stringify(sign).includes("front_text"));
      assert(!JSON.stringify(sign).includes("FrontText"));
      const item: any = {
        slot: 0,
        name: "minecraft:stone",
        count: 2,
        damage: 1,
      };
      if (version === "1.21.1")
        item.components = {
          "minecraft:custom_name": tag("string", '{"text":"named"}'),
        };
      else item.tag = { custom: tag("string", "test") };
      await s.call("nbt_container", { ...args, pos: [2, 0, 0], items: [item] });
      const inventory = (await s.store.get(id)).blocks.find(
        (b) => b.pos[0] === 2
      )!.nbt!.Items.value[0].value;
      assert.equal(inventory.id.value, "minecraft:stone");
      assert.equal(
        inventory[version === "1.21.1" ? "count" : "Count"].value,
        2
      );
      await assert.rejects(
        s.call("nbt_container", {
          ...args,
          pos: [2, 0, 0],
          items: [{ ...item, slot: 27 }],
        }),
        /capacity/
      );
      await s.call("nbt_banner", {
        ...args,
        pos: [3, 0, 0],
        base: 14,
        patterns: [{ pattern: "bs", color: 0 }],
      });
      const banner = (await s.store.get(id)).blocks.find(
        (b) => b.pos[0] === 3
      )!;
      assert.equal(banner.name, "minecraft:red_banner");
      assert(banner.nbt![version === "1.21.1" ? "patterns" : "Patterns"]);
      await s.call("command_set", {
        ...args,
        pos: [4, 0, 0],
        command: "say hello",
        facing: 5,
      });
      assert.equal(
        (await s.store.get(id)).blocks.find((b) => b.pos[0] === 4)!.states
          .facing,
        "east"
      );
      await assert.rejects(
        s.call("command_set", {
          ...args,
          pos: [4, 0, 0],
          command: "say hello",
          tickDelay: 2,
        }),
        /tickDelay/
      );
      await assert.rejects(s.call("dry_run", args), /RUNTIME_UNAVAILABLE/);
      const asset = (
        await s.call("asset_library", {
          ...args,
          action: "save",
          scope: "global",
          name: "module",
          from: [0, 0, 0],
          to: [2, 0, 0],
        })
      ).result.asset;
      await s.call("asset_library", {
        ...args,
        action: "instantiate",
        scope: "global",
        id: asset.id,
        origin: [10, 0, 0],
        rotation: 90,
      });
      assert.equal((await s.call("project_validate", args)).result.valid, true);
      const structure = (await s.call("export_structure", args)).result;
      assert(structure.filename.endsWith(".nbt"));
      assert.equal(
        decodeJavaNbt(await readFile(structure.path)).DataVersion.value,
        target.dataVersion
      );
      const other = (
        await s.call("project_create", { name: "roundtrip", version })
      ).project.id;
      await s.call("import_structure", {
        projectId: other,
        base64: (await readFile(structure.path)).toString("base64"),
      });
      assert.equal(
        (await s.store.get(other)).blocks.length,
        (await s.store.get(id)).blocks.length
      );
      const world = (await s.call("export_world", args)).result;
      assert(world.filename.endsWith(".zip"));
      const files = unzipSync(await readFile(world.path));
      assert(files["region/r.0.0.mca"]);
      assert(!files["db/CURRENT"]);
      assert(files["generated/dynamicx/structures/building.nbt"]);
      const level = decodeJavaNbt(Buffer.from(files["level.dat"])).Data.value;
      assert.equal(level.DataVersion.value, target.dataVersion);
      assert.equal(level.version.value, 19133);
      const persisted = await s.store.get(id);
      persisted.blocks[0].states.invalid = "bad";
      await s.store.save(persisted);
      assert.equal(
        (await s.call("project_validate", args)).result.valid,
        false
      );
      await assert.rejects(s.call("export_world", args), /Invalid Java state/);
      await s.call("asset_library", {
        action: "remove",
        scope: "global",
        id: asset.id,
      });
    } finally {
      await f.close();
    }
  });

test("Java version isolation and loader-specific mod JAR assets survive restart", async () => {
  const f = await fixture();
  try {
    const s = f.s;
    await s.resources.import("1.21.1", await client(f.root, "1.21.1"));
    await s.resources.import("1.20.1", await client(f.root, "1.20.1"));
    await assert.rejects(
      s.resources.import("1.20.1", join(f.root, "client-1.21.1")),
      /version.json/
    );
    assert.equal(
      (await s.resources.availability("1.20.1", "minecraft:copper_bulb"))
        .available,
      false
    );
    const id = (
        await s.call("project_create", { name: "modded", version: "1.21.1" })
      ).project.id,
      args = { projectId: id };
    const jar = await mod(f.root, "1.21.1"),
      addon = (
        await s.call("addon_manage", { ...args, action: "import", path: jar })
      ).result.addon;
    assert.equal(
      (await s.call("resource_search", { ...args, q: "testmod:" })).result
        .total,
      1
    );
    const d = (
      await s.call("resource_block", { ...args, name: "testmod:machine" })
    ).result;
    assert.equal(Object.keys(d.faces).length, 6);
    await s.call("block_set", {
      ...args,
      pos: [0, 0, 0],
      block: { name: "testmod:machine" },
    });
    const world = (await s.call("export_world", args)).result,
      files = unzipSync(await readFile(world.path));
    assert(
      Object.keys(files).every((n) => !/\.jar$|\.class$|^assets\//.test(n))
    );
    await s.call("addon_manage", { ...args, action: "disable", id: addon.id });
    await assert.rejects(s.call("export_structure", args), /unavailable/);
    await s.call("addon_manage", { ...args, action: "enable", id: addon.id });
    const oldId = (
      await s.call("project_create", { name: "forge", version: "1.20.1" })
    ).project.id;
    await assert.rejects(
      s.call("addon_manage", {
        projectId: oldId,
        action: "enable",
        id: addon.id,
      }),
      /not this project/
    );
    await assert.rejects(
      s.call("addon_manage", {
        ...args,
        action: "import",
        path: await mod(f.root, "1.21.1", "forge"),
      }),
      /metadata/
    );
    await assert.rejects(
      s.call("addon_manage", {
        ...args,
        action: "import",
        path: await mod(f.root, "1.21.1", "neoforge", "1.22.0"),
      }),
      /compatibility/
    );
    const forged = await mod(f.root, "1.20.1");
    const forgeAddon = (
      await s.call("addon_manage", {
        projectId: oldId,
        action: "import",
        path: forged,
      })
    ).result.addon;
    assert.equal(forgeAddon.loader, "forge");
    assert(matchesVersionRange("1.21.1", "[1.21,1.22)"));
    assert(!matchesVersionRange("1.20.1", "[1.21,)"));
    // Services now own a persistent runtime lock: restart only after async shutdown releases it.
    await s.close();
    const restarted = new Service(f.root, s.data, 19593);
    try {
      await restarted.init();
      const p = await restarted.store.get(id);
      assert.equal(
        (await restarted.definition(p, "testmod:machine")).available,
        true
      );
    } finally {
      await restarted.close();
    }
  } finally {
    await f.close();
  }
});

test("Anvil region uses negative-coordinate slots, YZX block storage and separate entity regions", () => {
  const p = project("1.20.1");
  p.blocks = [
    { pos: [-1, -64, -17], name: "minecraft:stone", states: {} },
    { pos: [-2, -63, -17], name: "minecraft:oak_log", states: { axis: "z" } },
  ];
  p.entities = [
    { id: "pig", identifier: "minecraft:pig", pos: [-1.5, -63, -17.5] },
  ];
  const files = unzipSync(exportJavaWorld(p, null, true, [-1, -60, -17]).bytes),
    region = Buffer.from(files["region/r.-1.-1.mca"]);
  const at = (31 + 30 * 32) * 4,
    sector = region.readUIntBE(at, 3),
    count = region[at + 3];
  assert.equal(sector, 2);
  assert(count > 0);
  assert.equal(region[sector * 4096 + 4], 2);
  const length = region.readInt32BE(sector * 4096),
    root = decodeJavaNbt(
      inflateSync(
        region.subarray(sector * 4096 + 5, sector * 4096 + 4 + length)
      )
    );
  assert.equal(root.xPos.value, -1);
  assert.equal(root.zPos.value, -2);
  assert.equal(root.DataVersion.value, 3465);
  assert.equal(root.sections.value.length, 24);
  const state = root.sections.value[0].value.block_states.value,
    longs = state.data.value.map((n: string) => BigInt.asUintN(64, BigInt(n)));
  const index = (y: number, z: number, x: number) => {
    const i = (y << 8) | (z << 4) | x;
    return Number((longs[Math.floor(i / 16)] >> BigInt((i % 16) * 4)) & 15n);
  };
  assert.equal(
    state.palette.value[index(0, 15, 15)].value.Name.value,
    "minecraft:stone"
  );
  assert.equal(
    state.palette.value[index(1, 15, 14)].value.Properties.value.axis.value,
    "z"
  );
  assert(files["entities/r.-1.-1.mca"]);
  assert(!root.entities);
  assert.equal(packedLongs([31, 31, 31], 5).value[0], "32767");
});

test("All MCP descriptions, instructions and guide are English with accurate destructive hints", () => {
  assert.equal(catalog.length, 58);
  for (const tool of catalog) {
    assert(!/\p{Script=Han}/u.test(tool.description), tool.name);
    assert(tool.description.length > 40);
  }
  for (const text of [
    agentInstructions(4173),
    buildingGuide(4173),
    ENTITY_WARNING,
  ])
    assert(!/\p{Script=Han}/u.test(text));
  assert(catalog.find((t) => t.name === "block_set")!.destructive);
  assert(!catalog.find((t) => t.name === "export_world")!.destructive);
  assert(!catalog.find((t) => t.name === "dry_run")!.idempotent);
  assert(
    catalog
      .find((t) => t.name === "project_create")!
      .schema.safeParse({ name: "Java", version: "1.21.1" }).success
  );
  assert(
    !catalog
      .find((t) => t.name === "project_create")!
      .schema.safeParse({ name: "Java", version: "1.22" }).success
  );
});

test("Java rejects cross-version imports and oversized dense backups but exports sparse worlds", async () => {
  const newer = project(),
    older = project("1.20.1");
  older.blocks = [{ pos: [0, 0, 0], name: "minecraft:stone", states: {} }];
  assert.throws(
    () =>
      importJavaStructure(newer, {
        base64: exportJavaStructure(older, {}).base64,
      }),
    /DataVersion differs/
  );
  assert.throws(
    () => exportJavaStructure(newer, { from: [0, 0, 0], to: [1000, 0, 1000] }),
    /1000000 serialized/
  );
  newer.entities = [
    {
      id: "passenger",
      identifier: "minecraft:pig",
      pos: [0, 0, 0],
      nbt: { Passengers: tag("list", []) },
    },
  ];
  assert.throws(
    () => exportJavaStructure(newer, { includeEntities: true }),
    /Passenger/
  );
  const f = await fixture();
  try {
    await f.s.resources.import("1.21.1", await client(f.root, "1.21.1"));
    const id = (
      await f.s.call("project_create", { name: "sparse", version: "1.21.1" })
    ).project.id;
    await f.s.call("block_batch", {
      projectId: id,
      blocks: [
        { pos: [0, 0, 0], name: "minecraft:stone" },
        { pos: [2000, 0, 2000], name: "minecraft:stone" },
      ],
    });
    const output = (await f.s.call("export_world", { projectId: id })).result,
      archive = unzipSync(await readFile(output.path));
    assert(!archive["dynamicx/structure.nbt"]);
    assert.equal(
      Object.keys(archive).filter((p) => p.startsWith("region/")).length,
      2
    );
  } finally {
    await f.close();
  }
});

test("Java resource imports reject archive traversal, replace only owned snapshots and preserve previous registration on failure", async () => {
  const f = await fixture();
  try {
    const source = await client(f.root, "1.21.1");
    const first = await f.s.resources.java.import("1.21.1", source);
    const archive = join(f.root, "traversal.jar");
    await writeFile(archive, zipSync({ "../escaped.json": Buffer.from("{}") }));
    await assert.rejects(
      f.s.resources.java.import("1.21.1", archive),
      /relative path|Unsafe|invalid/
    );
    assert.equal(
      (await f.s.resources.availability("1.21.1", "minecraft:stone")).available,
      true
    );
    const second = await f.s.resources.java.import("1.21.1", source);
    assert.notEqual(first.id, second.id);
    await assert.rejects(
      readFile(join(f.s.data, "java-resources", first.id, "version.json")),
      /ENOENT/
    );
    assert.equal(
      JSON.parse(await readFile(join(source, "version.json"), "utf8")).id,
      "1.21.1"
    );
    await put(join(source, "version.json"), {
      id: "1.20.1",
      world_version: 3465,
    });
    await assert.rejects(
      f.s.resources.java.import("1.21.1", source),
      /version.json/
    );
    assert.equal(f.s.resources.java.sources().length, 1);
    assert.equal(
      (await f.s.resources.availability("1.21.1", "minecraft:stone")).available,
      true
    );
  } finally {
    await f.close();
  }
});
