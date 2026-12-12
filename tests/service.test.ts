import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Service } from "../apps/server/src/service.js";
import { createHttp } from "../apps/server/src/http.js";
import { unzipSync } from "fflate";
import {
  testRoot,
  resourceFile,
  resourceDescription,
  useNativeTestEngine,
} from "./support/environment.js";

async function fixture() {
  useNativeTestEngine();
  const dir = await mkdtemp(join(tmpdir(), "dynamicx-test-"));
  const service = new Service(testRoot, dir, 19473);
  await service.init();
  return {
    service,
    dir,
    close: async () => {
      await service.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test(
  "project edits serialize, persist, undo, export and import with NBT",
  { timeout: 120000 },
  async () => {
    const f = await fixture();
    try {
      const s = f.service,
        p = (
          await s.call("project_create", {
            name: "集成测试",
            version: "1.26.0.2",
          })
        ).project,
        projectId = p.id;
      await Promise.all([
        s.call("block_set", {
          projectId,
          pos: [0, 0, 0],
          block: { name: "minecraft:stone" },
        }),
        s.call("block_set", {
          projectId,
          pos: [2, 0, 0],
          block: { name: "minecraft:chest", states: { facing_direction: 2 } },
        }),
      ]);
      assert.equal((await s.store.get(projectId)).blocks.length, 2);
      await s.call("nbt_container", {
        projectId,
        pos: [2, 0, 0],
        items: [{ slot: 0, name: "minecraft:diamond", count: 16 }],
      });
      const before = await s.store.get(projectId);
      assert.equal(
        before.blocks.find((b) => b.name === "minecraft:chest")!.nbt!.Items
          .type,
        "list"
      );
      await s.call("block_remove", { projectId, pos: [0, 0, 0] });
      await s.call("project_undo", { projectId });
      assert.equal((await s.store.get(projectId)).blocks.length, 2);
      await s.call("project_redo", { projectId });
      assert.equal((await s.store.get(projectId)).blocks.length, 1);
      await s.call("project_undo", { projectId });
      const ex = (await s.call("export_structure", { projectId })).result,
        bytes = await readFile(ex.path);
      assert.equal(bytes[0], 10);
      const dest = (
        await s.call("project_create", { name: "导入", version: "1.26.0.2" })
      ).project.id;
      await s.call("import_structure", {
        projectId: dest,
        base64: bytes.toString("base64"),
        origin: [10, 20, 30],
      });
      const imported = await s.store.get(dest);
      assert.equal(
        imported.blocks.filter((b) => b.name !== "minecraft:air").length,
        2
      );
      assert(
        imported.blocks.some(
          (b) => b.pos.join(",") === "12,20,30" && b.nbt?.Items
        )
      );
      const world = (await s.call("export_world", { projectId })).result,
        archive = unzipSync(await readFile(world.path));
      assert(archive["db/CURRENT"]);
      assert.equal(
        Buffer.from(archive["level.dat"]).readInt32LE(4),
        archive["level.dat"].length - 8
      );
      await assert.rejects(
        s.call("block_fill", {
          projectId,
          from: [0, 0, 0],
          to: [1000, 1000, 1000],
          block: { name: "minecraft:stone" },
        })
      );
      assert.equal((await s.store.get(projectId)).blocks.length, 2);
    } finally {
      await f.close();
    }
  }
);

test(
  "entity workflow uses prompt policy without UI gates; default export excludes entities",
  { timeout: 120000 },
  async () => {
    const f = await fixture();
    try {
      const s = f.service,
        projectId = (
          await s.call("project_create", {
            name: "实体流程测试",
            version: "1.26.0.2",
          })
        ).project.id;
      const entity = { id: "pig", identifier: "minecraft:pig", pos: [0, 1, 0] };
      await s.call("entity_add", { projectId, entity });
      assert.equal((await s.store.get(projectId)).entities.length, 1);
      await s.call("command_set", {
        projectId,
        pos: [0, 0, 0],
        command: "summon pig ~ ~ ~",
      });
      const exported = (
        await s.call("export_structure", {
          projectId,
          from: [0, 0, 0],
          to: [2, 2, 2],
          includeEntities: true,
        })
      ).result;
      const other = (
        await s.call("project_create", {
          name: "实体导入",
          version: "1.26.0.2",
        })
      ).project.id;
      await s.call("import_structure", {
        projectId: other,
        base64: (await readFile(exported.path)).toString("base64"),
        includeEntities: true,
      });
      assert.equal((await s.store.get(other)).entities.length, 1);
      await s.call("entity_remove", { projectId, id: "pig" });
      assert.equal((await s.store.get(projectId)).entities.length, 0);
      assert.equal(s.status().entityPolicy.mode, "prompt");
    } finally {
      await f.close();
    }
  }
);

test(
  "sparse world export is not restricted by the optional dense structure backup",
  { timeout: 120000 },
  async () => {
    const f = await fixture();
    try {
      const s = f.service,
        projectId = (
          await s.call("project_create", {
            name: "远距离建筑群",
            version: "1.26.0.2",
          })
        ).project.id;
      await s.call("block_batch", {
        projectId,
        blocks: [
          { pos: [0, 0, 0], name: "minecraft:stone" },
          { pos: [4096, 0, 4096], name: "minecraft:gold_block" },
        ],
      });
      await assert.rejects(
        s.call("export_structure", { projectId }),
        /4,000,000/
      );
      const output = (await s.call("export_world", { projectId })).result,
        files = unzipSync(await readFile(output.path));
      assert.equal(output.chunkCount, 2);
      assert(files["db/000002.log"]);
      assert(!files["dynamicx/structure.mcstructure"]);
      assert.equal(
        JSON.parse(Buffer.from(files["dynamicx/project.json"]).toString())
          .blocks.length,
        2
      );
      assert(
        output.notes.some((n: string) =>
          n.includes("dense structure backup omitted")
        )
      );
    } finally {
      await f.close();
    }
  }
);

test(
  "HTTP rejects foreign sites and mutations without session token",
  { timeout: 120000 },
  async () => {
    const f = await fixture(),
      server = createHttp(f.service);
    try {
      await new Promise<void>((resolve) =>
        server.listen(19473, "127.0.0.1", resolve)
      );
      const base = "http://127.0.0.1:19473";
      assert.equal(
        (
          await fetch(base + "/api/status", {
            headers: { Origin: "https://evil.example" },
          })
        ).status,
        403
      );
      assert.equal(
        (
          await fetch(base + "/api/tools/project_create", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          })
        ).status,
        403
      );
      const session = (await (await fetch(base + "/api/session")).json()) as {
        token: string;
      };
      const response = await fetch(base + "/api/tools/project_create", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-DynamicX-UI": session.token,
        },
        body: JSON.stringify({ name: "HTTP测试", version: "1.26.0.2" }),
      });
      assert.equal(response.status, 200);
      const p = (await response.json()) as any;
      assert(p.project.id);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await f.close();
    }
  }
);

test(
  `${resourceDescription}: exact and shared source layers preserve bytes without copies`,
  { timeout: 120000 },
  async () => {
    const f = await fixture();
    try {
      const r = f.service.resources;
      assert(r.versions().find((x) => x.version === "1.26.0.2")!.available);
      const d = await r.definition("1.26.0.2", "minecraft:stone");
      assert.equal(Object.keys(d.faces).length, 6);
      const texture = await r.texture(
        "1.26.62.1",
        "vanilla_1.21.90/textures/blocks/stone.png"
      );
      const original = await readFile(
        resourceFile("vanilla_1.21.90/textures/blocks/stone.png")
      );
      assert.deepEqual(texture, original);
      const old = await r.definition("1.20.12.01", "minecraft:stone");
      assert.equal(old.available, true);
      assert.equal(Object.keys(old.faces).length, 6);
      assert.equal(old.resourceMode, "shared");
      assert.equal(old.resourceVersion, "1.26.62.1");
      const oldBytes = await r.texture(
        "1.26.62.1",
        "vanilla/textures/blocks/stone.png"
      );
      assert.deepEqual(
        oldBytes,
        await readFile(resourceFile("vanilla/textures/blocks/stone.png"))
      );
      for (const definition of [d, old]) {
        const url = definition.faces.up!,
          parts = url.slice("/api/textures/".length).split("/"),
          sourceVersion = parts.shift()!,
          layerPath = parts.join("/");
        assert.equal(sourceVersion, "1.26.62.1");
        assert.match(
          layerPath,
          /^vanilla(?:_[\d.]+)?\/textures\/blocks\/stone\.png$/
        );
        assert.deepEqual(
          await r.texture(sourceVersion, layerPath),
          await readFile(resourceFile(layerPath))
        );
      }
      const oldCherry = await r.definition(
        "1.20.12.01",
        "minecraft:cherry_planks"
      );
      assert.match(
        oldCherry.faces.up!,
        /^\/api\/textures\/1\.26\.62\.1\/vanilla_1\.20\.0\//
      );
      assert.equal(
        (await r.availability("1.20.12.01", "minecraft:copper_bulb")).available,
        false
      );
      await assert.rejects(r.texture("1.26.62.1", "../../package.json"));
      const absent = await r.definition(
        "1.26.0.2",
        "minecraft:nonexistent_block"
      );
      assert(absent.warning);
      assert.deepEqual(absent.faces, {});
      // Official blocks.json still spells some renderer keys in camelCase (e.g. seaLantern).
      const lantern = await r.definition("1.26.0.2", "minecraft:sea_lantern");
      assert.equal(lantern.available, true);
      assert.equal(Object.keys(lantern.faces).length, 6);
      const matches = await r.search("1.26.0.2", "sea_lantern");
      assert(matches.blocks.some((b) => b.name === "minecraft:sea_lantern"));
    } finally {
      await f.close();
    }
  }
);
