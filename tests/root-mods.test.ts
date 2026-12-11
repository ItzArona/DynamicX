import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zipSync } from "fflate";
import { Service } from "../apps/server/src/service.js";
import { createHttp } from "../apps/server/src/http.js";
import { targetInfo } from "../apps/server/src/types.js";
import { useNativeTestEngine } from "./support/environment.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1sAAAAASUVORK5CYII=",
  "base64"
);

async function put(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    typeof value === "string" || Buffer.isBuffer(value)
      ? value
      : JSON.stringify(value)
  );
}

async function createModJar(
  path: string,
  options: {
    modId: string;
    displayName: string;
    version: string;
    mcVersion: string;
    loader: "neoforge" | "forge";
    blockName?: string;
  }
) {
  const { modId, displayName, version, mcVersion, loader, blockName } = options;
  const meta =
    `modLoader="javafml"\n` +
    `loaderVersion="[${loader === "forge" ? "47" : "4"},)"\n` +
    `license="MIT"\n` +
    `[[mods]]\n` +
    `modId="${modId}"\n` +
    `version="${version}"\n` +
    `displayName="${displayName}"\n` +
    `[[dependencies.${modId}]]\n` +
    `modId="minecraft"\n` +
    `versionRange="[${mcVersion}]"\n` +
    `[[dependencies.${modId}]]\n` +
    `modId="${loader}"\n` +
    `versionRange="${loader === "forge" ? "[47.3.0,48)" : "[21.1.100,21.2)"}"\n`;
  const entries: Record<string, Uint8Array> = {
    [`META-INF/${loader === "forge" ? "mods.toml" : "neoforge.mods.toml"}`]:
      Buffer.from(meta),
  };
  if (blockName) {
    entries[`assets/${modId}/blockstates/${blockName}.json`] = Buffer.from(
      JSON.stringify({
        variants: { "": { model: `${modId}:block/${blockName}` } },
      })
    );
    entries[`assets/${modId}/models/block/${blockName}.json`] = Buffer.from(
      JSON.stringify({
        parent: "minecraft:block/cube",
        textures: { all: `${modId}:block/${blockName}` },
      })
    );
    entries[`assets/${modId}/textures/block/${blockName}.png`] = png;
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, zipSync(entries));
  return path;
}

async function createBedrockAddon(root: string) {
  const dir = join(root, "bedrock-addon");
  const bpUuid = "11111111-2222-4333-8444-555555555555";
  const rpUuid = "66666666-7777-4888-8999-aaaaaaaaaaaa";
  await put(join(dir, "bp/manifest.json"), {
    format_version: 2,
    header: {
      name: "Bedrock Test Addon",
      description: "Synthetic Bedrock Addon",
      uuid: bpUuid,
      version: [1, 0, 0],
      min_engine_version: [1, 20, 0],
    },
    modules: [{ type: "data", uuid: "11111111-2222-4333-8444-555555555556", version: [1, 0, 0] }],
  });
  await put(join(dir, "bp/blocks/test_block.json"), {
    format_version: "1.20.0",
    "minecraft:block": {
      description: { identifier: "beaddon:custom_stone" },
      components: {
        "minecraft:material_instances": {
          "*": { texture: "be_custom_stone", render_method: "opaque" },
        },
      },
    },
  });
  await put(join(dir, "rp/manifest.json"), {
    format_version: 2,
    header: {
      name: "Bedrock Test RP",
      description: "Synthetic Bedrock RP",
      uuid: rpUuid,
      version: [1, 0, 0],
      min_engine_version: [1, 20, 0],
    },
    modules: [{ type: "resources", uuid: "66666666-7777-4888-8999-aaaaaaaaaaab", version: [1, 0, 0] }],
  });
  await put(join(dir, "rp/textures/terrain_texture.json"), {
    texture_data: {
      be_custom_stone: { textures: "textures/blocks/custom_stone" },
    },
  });
  await put(join(dir, "rp/textures/blocks/custom_stone.png"), png);
  return dir;
}

async function httpFixture(port: number) {
  useNativeTestEngine();
  const root = await mkdtemp(join(tmpdir(), "dynamicx-root-mods-"));
  const dist = join(root, "apps", "web", "dist");
  await put(
    join(dist, "index.html"),
    "<!doctype html><html><body><div id=\"root\">DynamicX Root</div></body></html>"
  );
  await put(join(dist, "assets", "app.js"), "console.log('dynamicx');");
  await put(
    join(dist, "favicon.svg"),
    "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"
  );

  const service = new Service(root, join(root, "data"), port);
  await service.init();
  const server = createHttp(service);
  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve)
  );
  const base = `http://127.0.0.1:${port}`;
  return {
    root,
    service,
    base,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      service.close();
      await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    },
  };
}

test("WebUI is served at root / with static assets, while /api and unknown /api/* return 404 JSON", async () => {
  const f = await httpFixture(19641);
  try {
    const rootRes = await fetch(f.base + "/");
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.headers.get("content-type") || "", /^text\/html/);
    assert.match(await rootRes.text(), /DynamicX Root/);

    const indexRes = await fetch(f.base + "/index.html");
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers.get("content-type") || "", /^text\/html/);

    const assetRes = await fetch(f.base + "/assets/app.js");
    assert.equal(assetRes.status, 200);
    assert.match(assetRes.headers.get("content-type") || "", /^text\/javascript/);
    assert.equal(await assetRes.text(), "console.log('dynamicx');");

    const svgRes = await fetch(f.base + "/favicon.svg");
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers.get("content-type") || "", /^image\/svg\+xml/);

    // SPA fallback for non-/api routes without extension
    const spaRes = await fetch(f.base + "/workspace/overview");
    assert.equal(spaRes.status, 200);
    assert.match(spaRes.headers.get("content-type") || "", /^text\/html/);

    // /api and unknown /api/* must NEVER serve HTML
    for (const badApi of ["/api", "/api/", "/api/nonexistent", "/api/foo/bar"]) {
      const apiRes = await fetch(f.base + badApi);
      assert.equal(apiRes.status, 404, `expected 404 for ${badApi}`);
      assert.match(
        apiRes.headers.get("content-type") || "",
        /^application\/json/,
        `expected JSON for ${badApi}`
      );
      const body = (await apiRes.json()) as { error?: string };
      assert.ok(body.error);
    }
  } finally {
    await f.close();
  }
});

test("Java projects expose edition/loader and recognize Java mods separately from Bedrock addons", async () => {
  const f = await httpFixture(19642);
  try {
    const { service, base, root } = f;
    const java121Id = (
      await service.call("project_create", { name: "NeoForge Build", version: "1.21.1" })
    ).project.id;
    const java120Id = (
      await service.call("project_create", { name: "Forge Build", version: "1.20.1" })
    ).project.id;
    const bedrockId = (
      await service.call("project_create", { name: "Bedrock Build", version: "1.26.62.1" })
    ).project.id;

    // 1. ProjectSummary & Preview.project & GET /api/projects/:id expose explicit edition + loader
    const summaries = (await (await fetch(base + "/api/projects")).json()) as any[];
    const s121 = summaries.find((p) => p.id === java121Id);
    const s120 = summaries.find((p) => p.id === java120Id);
    const sBe = summaries.find((p) => p.id === bedrockId);
    assert.equal(s121.edition, "java");
    assert.equal(s121.loader, "neoforge");
    assert.equal(s120.edition, "java");
    assert.equal(s120.loader, "forge");
    assert.equal(sBe.edition, "bedrock");

    const previewJava = (await (
      await fetch(base + "/api/preview/" + java121Id)
    ).json()) as any;
    assert.equal(previewJava.project.edition, "java");
    assert.equal(previewJava.project.loader, "neoforge");

    const previewBedrock = (await (
      await fetch(base + "/api/preview/" + bedrockId)
    ).json()) as any;
    assert.equal(previewBedrock.project.edition, "bedrock");
    assert.equal(previewBedrock.project.loader, undefined);

    const projectJava = (await (
      await fetch(base + "/api/projects/" + java120Id)
    ).json()) as any;
    assert.equal(projectJava.edition, "java");
    assert.equal(projectJava.loader, "forge");

    // 2. Import a Bedrock addon on the Bedrock project and a Java mod on the Java 1.21.1 project
    const addonDir = await createBedrockAddon(root);
    const importedAddon = (
      await service.call("addon_manage", {
        projectId: bedrockId,
        action: "import",
        path: addonDir,
      })
    ).result.addon;
    assert.ok(importedAddon.id);

    const importedModJar = await createModJar(
      join(root, "imported-create-1.21.1.jar"),
      {
        modId: "create_test",
        displayName: "Create Test",
        version: "6.0.1",
        mcVersion: "1.21.1",
        loader: "neoforge",
        blockName: "cogwheel",
      }
    );
    const importedModRes = await service.call("addon_manage", {
      projectId: java121Id,
      action: "import",
      path: importedModJar,
    });
    assert.ok(importedModRes.result.mod.id);
    assert.equal(importedModRes.result.addon.id, importedModRes.result.mod.id);

    // 3. Also place a server-directory mod JAR and an incompatible Forge JAR in .dynamicx-res/servers/java/neoforge-1.21.1/mods/
    const serverModsDir = join(
      root,
      ".dynamicx-res",
      "servers",
      "java",
      `${targetInfo("1.21.1").loader}-1.21.1`,
      "mods"
    );
    await createModJar(join(serverModsDir, "jei-1.21.1.jar"), {
      modId: "jei_test",
      displayName: "JEI Test",
      version: "19.2.0",
      mcVersion: "1.21.1",
      loader: "neoforge",
    });
    await createModJar(join(serverModsDir, "wrong-loader-1.20.1.jar"), {
      modId: "legacy_forge",
      displayName: "Legacy Forge Mod",
      version: "1.0.0",
      mcVersion: "1.20.1",
      loader: "forge",
    });

    // 4. GET /api/mods/:java121Id returns both imported & server-dir Java mods (no Bedrock addons)
    const javaMods = (await (
      await fetch(base + "/api/mods/" + java121Id)
    ).json()) as any;
    assert.equal(javaMods.edition, "java");
    assert.equal(javaMods.loader, "neoforge");
    assert.equal(javaMods.version, "1.21.1");
    assert.equal(javaMods.mods.length, 3);

    const importedEntry = javaMods.mods.find((m: any) => m.origin === "imported");
    assert.equal(importedEntry.name, "Create Test");
    assert.equal(importedEntry.modVersion, "6.0.1");
    assert.equal(importedEntry.loader, "neoforge");
    assert.equal(importedEntry.fileName, "imported-create-1.21.1.jar");
    assert.equal(importedEntry.blockCount, 1);
    assert.equal(importedEntry.enabled, true);
    assert.equal(importedEntry.compatible, true);

    const jeiEntry = javaMods.mods.find((m: any) => m.fileName === "jei-1.21.1.jar");
    assert.equal(jeiEntry.origin, "server-dir");
    assert.equal(jeiEntry.name, "JEI Test");
    assert.equal(jeiEntry.modVersion, "19.2.0");
    assert.equal(jeiEntry.compatible, true);

    const wrongLoaderEntry = javaMods.mods.find(
      (m: any) => m.fileName === "wrong-loader-1.20.1.jar"
    );
    assert.equal(wrongLoaderEntry.origin, "server-dir");
    assert.equal(wrongLoaderEntry.compatible, false);
    assert.match(wrongLoaderEntry.reason, /forge.*neoforge/i);
    assert.equal(wrongLoaderEntry.compatibilityWarning, wrongLoaderEntry.reason);

    // 5. GET /api/addons/:java121Id NEVER mixes Bedrock addons into Java projects
    const javaAddons = (await (
      await fetch(base + "/api/addons/" + java121Id)
    ).json()) as any;
    assert.equal(javaAddons.edition, "java");
    assert.equal(javaAddons.loader, "neoforge");
    assert.deepEqual(javaAddons.addons, []);
    assert.equal(javaAddons.mods.length, 3);

    // 6. GET /api/addons/:bedrockId returns Bedrock addons, and GET /api/mods/:bedrockId returns empty mods
    const bedrockAddons = (await (
      await fetch(base + "/api/addons/" + bedrockId)
    ).json()) as any;
    assert.equal(bedrockAddons.edition, "bedrock");
    assert.equal(bedrockAddons.addons.length, 1);
    assert.equal(bedrockAddons.addons[0].name, "Bedrock Test Addon");

    const bedrockMods = (await (
      await fetch(base + "/api/mods/" + bedrockId)
    ).json()) as any;
    assert.equal(bedrockMods.edition, "bedrock");
    assert.equal(bedrockMods.loader, "vanilla");
    assert.deepEqual(bedrockMods.mods, []);
  } finally {
    await f.close();
  }
});
