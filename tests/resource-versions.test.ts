import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readFile,
  readdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Resources } from "../apps/server/src/resources.js";
import { Addons } from "../apps/server/src/addons.js";
import { LATEST_VERSION, type Project } from "../apps/server/src/types.js";
import { zipSync } from "fflate";
import "./support/environment.js"; // Ignore ambient DYNAMICX_RESOURCES for isolated fixtures.

// Deliberately tiny independent test packs; no official APK is copied or relabelled.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jIjcAAAAASUVORK5CYII=",
  "base64"
);
const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const project = (version: string): Project => ({
  id: randomUUID(),
  name: "Version test",
  version,
  createdAt: "",
  updatedAt: "",
  blocks: [],
  entities: [],
  metadata: {},
});
async function official(
  root: string,
  label: string,
  blocks: Record<string, unknown>
) {
  const source = join(root, label),
    base = join(source, "vanilla");
  await mkdir(join(base, "textures/blocks"), { recursive: true });
  await writeFile(
    join(base, "blocks.json"),
    json({ format_version: [1, 1, 0], ...blocks })
  );
  await writeFile(
    join(base, "textures/terrain_texture.json"),
    json({
      texture_data: {
        stone: { textures: "textures/blocks/stone" },
        texture_only: { textures: "textures/blocks/stone" },
      },
    })
  );
  await writeFile(join(base, "textures/blocks/stone.png"), png);
  return source;
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "dynamicx-version-"));
  const resources = new Resources(join(root, "workspace"), join(root, "data"));
  await resources.init();
  return { root, resources };
}

test("official block IDs and search remain isolated to the explicitly imported release", async () => {
  const f = await fixture();
  try {
    const old = await official(f.root, "old-fixture", {
      air: {},
      stone: { textures: "stone" },
      legacy_only: { textures: "stone" },
      planks: { textures: "stone" },
      untextured: {},
      "workshop:fake": { textures: "stone" },
    });
    const latest = await official(f.root, "new-fixture", {
      air: {},
      stone: { textures: "stone" },
      new_only: { textures: "stone" },
    });
    await mkdir(join(old, "vanilla_1.26.0"), { recursive: true });
    await writeFile(
      join(old, "vanilla_1.26.0/blocks.json"),
      json({ future_layer: { textures: "stone" } })
    );
    await f.resources.import("1.20.12.01", old);
    await f.resources.import(LATEST_VERSION, latest);
    assert.deepEqual(
      await f.resources.availability("1.20.12.01", "minecraft:legacy_only"),
      { available: true }
    );
    assert.equal(
      (await f.resources.availability("1.20.12.01", "minecraft:new_only"))
        .available,
      false
    );
    assert.equal(
      (await f.resources.availability("1.20.12.01", "minecraft:future_layer"))
        .available,
      false
    );
    assert.equal(
      (await f.resources.availability(LATEST_VERSION, "minecraft:legacy_only"))
        .available,
      false
    );
    assert.equal(
      (await f.resources.availability(LATEST_VERSION, "minecraft:new_only"))
        .available,
      true
    );
    assert.equal(
      (await f.resources.availability("1.20.12.01", "minecraft:oak_planks"))
        .available,
      true
    );
    assert.equal(
      (await f.resources.availability(LATEST_VERSION, "minecraft:oak_planks"))
        .available,
      false
    );
    for (const id of [
      "minecraft:texture_only",
      "workshop:fake",
      "workshop:stone",
      "stone",
      "minecraft:constructor",
    ])
      assert.equal(
        (await f.resources.availability("1.20.12.01", id)).available,
        false,
        id
      );
    const unavailable = await f.resources.definition(
      "1.20.12.01",
      "minecraft:new_only"
    );
    assert.equal(unavailable.available, false);
    assert.deepEqual(unavailable.faces, {});
    assert.match(unavailable.warning!, /1\.20\.12\.01/);
    const untextured = await f.resources.definition(
      "1.20.12.01",
      "minecraft:untextured"
    );
    assert.equal(untextured.available, true);
    assert.ok(untextured.warning);
    const list = await f.resources.search("1.20.12.01");
    assert.equal(list.version, "1.20.12.01");
    assert.deepEqual(
      list.blocks.map((b) => b.name),
      [
        "minecraft:legacy_only",
        "minecraft:planks",
        "minecraft:stone",
        "minecraft:untextured",
      ]
    );
    assert.ok(
      list.blocks.every(
        (b) => b.version === "1.20.12.01" && b.available === true
      )
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("missing version resources report unknown and air remains a valid invisible primitive", async () => {
  const f = await fixture();
  try {
    const source = await official(f.root, "latest", {
      stone: { textures: "stone" },
    });
    await f.resources.import(LATEST_VERSION, source);
    const old = f.resources.versions().find((v) => v.version === "1.20.12.01")!;
    assert.equal(old.available, false);
    assert.equal(old.recommended, false);
    assert.equal(
      f.resources.versions().find((v) => v.version === LATEST_VERSION)!
        .recommended,
      true
    );
    assert.equal(
      (await f.resources.availability("1.20.12.01", "minecraft:stone"))
        .available,
      null
    );
    const unknown = await f.resources.definition(
      "1.20.12.01",
      "minecraft:stone"
    );
    assert.equal(unknown.available, null);
    assert.equal(unknown.version, "1.20.12.01");
    assert.deepEqual(unknown.faces, {});
    assert.match(unknown.warning!, /Missing/);
    const air = await f.resources.definition("1.20.12.01", "minecraft:air");
    assert.equal(air.available, true);
    assert.equal(air.warning, undefined);
    assert.equal(air.geometry, "empty");
    assert.deepEqual(air.faces, {});
    await f.resources.definition(LATEST_VERSION, "minecraft:stone");
    await rm(source, { recursive: true });
    assert.equal(
      (await f.resources.definition(LATEST_VERSION, "minecraft:stone"))
        .available,
      null
    );
    assert.equal(
      f.resources.versions().find((v) => v.version === LATEST_VERSION)!
        .available,
      false
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("one official source adapts version layers and shares identical image URLs and cache entries", async () => {
  const f = await fixture();
  try {
    const source = await official(f.root, "shared-source", {
      air: {},
      stone: { textures: "stone" },
      planks: { textures: "stone" },
    });
    await writeFile(
      join(source, "vanilla/manifest.json"),
      json({ header: { min_engine_version: [1, 13, 0] } })
    );
    const layer = async (
      name: string,
      blocks: Record<string, unknown>,
      minimum?: number[]
    ) => {
      await mkdir(join(source, name), { recursive: true });
      await writeFile(join(source, name, "blocks.json"), json(blocks));
      if (minimum)
        await writeFile(
          join(source, name, "manifest.json"),
          json({ header: { min_engine_version: minimum } })
        );
    };
    await layer("vanilla_1.20.0", { cherry_planks: { textures: "stone" } });
    await layer("vanilla_1.20.10", { old_patch: { textures: "stone" } });
    await layer("vanilla_1.20.20", { next_patch: { textures: "stone" } });
    await layer("vanilla_1.21.0", { copper_bulb: { textures: "stone" } });
    await layer(
      "vanilla_1.19.0",
      { manifest_restricted: { textures: "stone" } },
      [1, 21, 0]
    );
    await f.resources.import(LATEST_VERSION, source);
    const info = f.resources
      .versions()
      .find((v) => v.version === "1.20.12.01")!;
    assert.equal(info.available, true);
    assert.equal(info.resourceMode, "shared");
    assert.equal(info.resourceVersion, LATEST_VERSION);
    assert.equal(f.resources.sources().length, 1);
    assert.deepEqual(f.resources.sources()[0].targets, [
      LATEST_VERSION,
      "1.26.60.6",
      "1.26.0.2",
      "1.20.12.01",
    ]);
    const registered = JSON.parse(
      await readFile(join(f.root, "data/resources.json"), "utf8")
    );
    assert.equal(registered.length, 1);
    assert.equal(registered[0].version, LATEST_VERSION);
    const old = await f.resources.search("1.20.12.01");
    assert.deepEqual(
      old.blocks.map((b) => b.name),
      [
        "minecraft:cherry_planks",
        "minecraft:old_patch",
        "minecraft:planks",
        "minecraft:stone",
      ]
    );
    assert.equal(old.resourceVersion, LATEST_VERSION);
    assert.equal(old.resourceMode, "shared");
    for (const name of ["copper_bulb", "next_patch", "manifest_restricted"])
      assert.equal(
        (await f.resources.availability("1.20.12.01", "minecraft:" + name))
          .available,
        false
      );
    const previous = await f.resources.definition(
        "1.20.12.01",
        "minecraft:stone"
      ),
      current = await f.resources.definition(LATEST_VERSION, "minecraft:stone");
    assert.equal(previous.version, "1.20.12.01");
    assert.equal(previous.resourceVersion, LATEST_VERSION);
    assert.equal(previous.faces.up, current.faces.up);
    assert.equal(
      previous.faces.up,
      `/api/textures/${LATEST_VERSION}/vanilla/textures/blocks/stone.png`
    );
    const image = async (url: string) => {
      const [version, ...path] = url.slice("/api/textures/".length).split("/");
      return f.resources.texture(version, path.join("/"));
    };
    const a = await image(previous.faces.up!),
      b = await image(current.faces.up!);
    assert.strictEqual(a, b);
    assert.deepEqual(a, png);
    await assert.rejects(
      f.resources.texture("1.20.12.01", "textures/blocks/stone"),
      /source layer/
    );
    await assert.rejects(
      f.resources.texture(LATEST_VERSION, "vanilla/manifest.json")
    );
    await assert.rejects(
      f.resources.texture(LATEST_VERSION, "vanilla/textures/../../package.json")
    );
    // Refreshing the single source must invalidate every target projection and its image cache.
    await writeFile(
      join(source, "vanilla_1.20.10/blocks.json"),
      json({ changed_patch: { textures: "stone" } })
    );
    const refreshedPng = Buffer.concat([png, Buffer.from("refreshed")]);
    await writeFile(
      join(source, "vanilla/textures/blocks/stone.png"),
      refreshedPng
    );
    await f.resources.import(LATEST_VERSION, source);
    assert.equal(
      (await f.resources.availability("1.20.12.01", "minecraft:old_patch"))
        .available,
      false
    );
    assert.equal(
      (await f.resources.availability("1.20.12.01", "minecraft:changed_patch"))
        .available,
      true
    );
    assert.deepEqual(
      await image(
        (
          await f.resources.definition("1.20.12.01", "minecraft:stone")
        ).faces.up!
      ),
      refreshedPng
    );
    await rm(source, { recursive: true });
    assert.equal(
      f.resources.versions().find((v) => v.version === "1.20.12.01")!.available,
      false
    );
    assert.equal(
      (await f.resources.definition("1.20.12.01", "minecraft:stone")).available,
      null
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a deliberately supplied exact release takes priority without duplicating automatic shared registrations", async () => {
  const f = await fixture();
  try {
    const source = await official(f.root, "shared-source", {
      stone: { textures: "stone" },
    });
    await writeFile(
      join(source, "vanilla/manifest.json"),
      json({ header: { min_engine_version: [1, 13, 0] } })
    );
    await mkdir(join(source, "vanilla_1.21.0"));
    await f.resources.import(LATEST_VERSION, source);
    const exact = await official(f.root, "old-exact", {
      stone: {},
      exact_only: {},
    });
    await f.resources.import("1.20.12.01", exact);
    assert.equal(
      f.resources.versions().find((v) => v.version === "1.20.12.01")!
        .resourceMode,
      "exact"
    );
    assert.equal(
      (await f.resources.availability("1.20.12.01", "minecraft:exact_only"))
        .available,
      true
    );
    await rm(exact, { recursive: true });
    assert.equal(
      f.resources.versions().find((v) => v.version === "1.20.12.01")!
        .resourceMode,
      "shared"
    );
    assert.equal(
      (await f.resources.availability("1.20.12.01", "minecraft:exact_only"))
        .available,
      false
    );
    assert.equal(
      (await f.resources.availability("1.20.12.01", "minecraft:stone"))
        .available,
      true
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("same official directory and explicitly versioned APK cannot be relabelled as another release", async () => {
  const f = await fixture();
  try {
    const source = await official(f.root, "latest", {
      stone: { textures: "stone" },
    });
    await f.resources.import(LATEST_VERSION, source);
    await assert.rejects(
      f.resources.import("1.20.12.01", source),
      /cannot relabel/
    );
    const apk = join(f.root, "Minecraft_1.26.0.2.apk");
    await writeFile(apk, "not needed for filename provenance check");
    await assert.rejects(
      f.resources.import("1.20.12.01", apk),
      /cannot register/
    );
    assert.equal(
      (await f.resources.availability("1.20.12.01", "minecraft:stone"))
        .available,
      null
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("reimporting one source reuses extraction and replaces only superseded managed files", async () => {
  const f = await fixture();
  try {
    const apk = join(f.root, `Minecraft_${LATEST_VERSION}.apk`);
    const archive = (blocks: Record<string, unknown>) =>
      zipSync({
        "assets/resource_packs/vanilla/manifest.json": json({
          header: { min_engine_version: [1, 13, 0] },
        }),
        "assets/resource_packs/vanilla/blocks.json": json(blocks),
        "assets/resource_packs/vanilla/textures/terrain_texture.json": json({
          texture_data: { stone: { textures: "textures/blocks/stone" } },
        }),
        "assets/resource_packs/vanilla/textures/blocks/stone.png": png,
        "assets/resource_packs/vanilla_1.21.0/blocks.json": json({
          copper_bulb: { textures: "stone" },
        }),
      });
    await writeFile(apk, archive({ stone: { textures: "stone" } }));
    await f.resources.import(LATEST_VERSION, apk);
    const directory = join(f.root, "data/resources"),
      first = await readdir(directory);
    assert.equal(first.length, 1);
    await f.resources.import(LATEST_VERSION, apk);
    assert.deepEqual(await readdir(directory), first);
    assert.equal(
      (await f.resources.availability("1.20.12.01", "minecraft:stone"))
        .available,
      true
    );
    await writeFile(
      apk,
      archive({
        stone: { textures: "stone" },
        added_on_refresh: { textures: "stone" },
      })
    );
    await f.resources.import(LATEST_VERSION, apk);
    const second = await readdir(directory);
    assert.equal(second.length, 1);
    assert.notEqual(second[0], first[0]);
    assert.equal(
      (
        await f.resources.availability(
          "1.20.12.01",
          "minecraft:added_on_refresh"
        )
      ).available,
      true
    );
    assert.equal(f.resources.sources().length, 1);
    assert((await readFile(apk)).length > 0);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

async function addon(
  root: string,
  label: string,
  min: number[] | undefined,
  resource = false
) {
  const source = join(root, label);
  await mkdir(source, { recursive: true });
  const uuid = randomUUID();
  await writeFile(
    join(source, "manifest.json"),
    json({
      format_version: 2,
      header: {
        name: label,
        uuid,
        version: [1, 0, 0],
        ...(min ? { min_engine_version: min } : {}),
      },
      modules: [
        {
          type: resource ? "resources" : "data",
          uuid: randomUUID(),
          version: [1, 0, 0],
        },
      ],
    })
  );
  if (resource) {
    await mkdir(join(source, "textures/blocks"), { recursive: true });
    await writeFile(
      join(source, "textures/terrain_texture.json"),
      json({ texture_data: { shared: { textures: "textures/blocks/shared" } } })
    );
    await writeFile(join(source, "textures/blocks/shared.png"), png);
  } else {
    await mkdir(join(source, "blocks"));
    await writeFile(
      join(source, "blocks/test.json"),
      json({
        "minecraft:block": {
          description: { identifier: `workshop:${label}` },
          components: {
            "minecraft:geometry": "geometry.full_block",
            "minecraft:material_instances": { "*": { texture: "shared" } },
          },
        },
      })
    );
  }
  return { source, uuid };
}

test("Addon minimum engine versions reject enabling and preserve explicit reasons for historical projects", async () => {
  const root = await mkdtemp(join(tmpdir(), "dynamicx-addon-version-"));
  try {
    const manager = new Addons(join(root, "data"));
    await manager.init();
    const source = await addon(root, "modern", [1, 26, 0]),
      info = await manager.import(source.source),
      p = project(LATEST_VERSION);
    assert.deepEqual(info.packs[0].minEngineVersion, [1, 26, 0]);
    await manager.setEnabled(p, info.id, true);
    assert.equal(
      (await manager.availability(p, "workshop:modern"))!.available,
      true
    );
    // Existing metadata survives a target-version change but must not activate an incompatible pack.
    p.version = "1.20.12.01";
    const listing = await manager.list(p),
      status = listing.addons[0];
    assert.equal(status.enabled, true);
    assert.equal(status.compatible, false);
    assert.equal(status.active, false);
    assert.match(status.compatibilityWarning!, /1\.26\.0/);
    await assert.rejects(manager.setEnabled(p, info.id, true), /incompatible/);
    assert.deepEqual(p.metadata.enabledAddons, [info.id]);
    const availability = await manager.availability(p, "workshop:modern");
    assert.equal(availability!.available, false);
    assert.match(availability!.reason!, /1\.20\.12\.01/);
    assert.equal(
      await manager.availability(p, "workshop:not_defined"),
      undefined
    );
    const definition = await manager.definition(p, "workshop:modern");
    assert.equal(definition!.available, false);
    assert.deepEqual(definition!.faces, {});
    assert.ok(definition!.warning);
    assert.deepEqual(await manager.search(p), []);
    const output = await manager.exportedFiles(p);
    assert.equal(output["world_behavior_packs.json"], undefined);
    assert.ok(
      !Object.keys(output).some((path) => path.startsWith("behavior_packs/"))
    );
    const report = JSON.parse(
      Buffer.from(output["dynamicx/addon-compatibility.json"]).toString()
    );
    assert.equal(report.version, p.version);
    assert.equal(report.skipped[0].id, info.id);
    await manager.setEnabled(p, info.id, false);
    assert.equal(await manager.availability(p, "workshop:modern"), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Addon compatibility compares numerically and excludes incompatible shared texture providers", async () => {
  const root = await mkdtemp(join(tmpdir(), "dynamicx-addon-texture-version-"));
  try {
    const manager = new Addons(join(root, "data"));
    await manager.init();
    const bp = await addon(root, "legacy", [1, 20, 12]),
      rp = await addon(root, "modern_rp", [1, 26, 0], true),
      unversioned = await addon(root, "no_minimum", undefined);
    const b = await manager.import(bp.source),
      r = await manager.import(rp.source),
      u = await manager.import(unversioned.source),
      p = project(LATEST_VERSION);
    await manager.setEnabled(p, b.id, true);
    await manager.setEnabled(p, r.id, true);
    assert.equal(
      (await manager.definition(p, "workshop:legacy"))!.warning,
      undefined
    );
    p.version = "1.20.12.01";
    assert.equal(
      (await manager.availability(p, "workshop:legacy"))!.available,
      true
    );
    const legacy = await manager.definition(p, "workshop:legacy");
    assert.equal(legacy!.available, true);
    assert.deepEqual(legacy!.faces, {});
    assert.match(legacy!.warning!, /Missing Addon texture/);
    await manager.setEnabled(p, u.id, true);
    const list = await manager.list(p);
    assert.equal(list.addons.find((x) => x.id === b.id)!.compatible, true);
    assert.equal(list.addons.find((x) => x.id === r.id)!.compatible, false);
    assert.equal(list.addons.find((x) => x.id === u.id)!.compatible, true);
    const output = await manager.exportedFiles(p);
    assert.ok(output[`behavior_packs/dynamicx_${bp.uuid}/manifest.json`]);
    assert.equal(output["world_resource_packs.json"], undefined);
    assert.ok(
      !Object.keys(output).some((path) => path.startsWith("resource_packs/"))
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
