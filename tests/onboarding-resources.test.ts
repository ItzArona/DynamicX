import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zipSync } from "fflate";
import { Resources } from "../apps/server/src/resources.js";
import { Service } from "../apps/server/src/service.js";
import { createHttp } from "../apps/server/src/http.js";
import {
  DEFAULT_PROXY_URL,
  OnboardingManager,
  type OnboardingTransport,
} from "../apps/server/src/onboarding.js";
import { LATEST_VERSION, targetInfo } from "../apps/server/src/types.js";
import { useNativeTestEngine } from "./support/environment.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jIjcAAAAASUVORK5CYII=",
  "base64"
);

async function put(filePath: string, value: unknown) {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(
    filePath,
    typeof value === "string" || Buffer.isBuffer(value)
      ? value
      : JSON.stringify(value)
  );
}

function buildSyntheticJavaClientJar(version = "1.21.1"): Buffer {
  const cubeModel = {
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
  };
  const blocks = [
    "stone",
    "grass_block",
    "oak_planks",
    "spruce_planks",
    "white_wool",
    "light_gray_wool",
    "oak_log",
  ];
  const entries: Record<string, Uint8Array> = {
    "version.json": Buffer.from(
      JSON.stringify({
        id: version,
        world_version: targetInfo(version).dataVersion,
      })
    ),
    "pack.mcmeta": Buffer.from(JSON.stringify({ pack: { pack_format: 34 } })),
    "assets/minecraft/lang/en_us.json": Buffer.from(
      JSON.stringify({ "block.minecraft.stone": "Stone" })
    ),
    "assets/minecraft/models/block/cube.json": Buffer.from(
      JSON.stringify(cubeModel)
    ),
    "assets/minecraft/textures/block/stone.png": PNG,
  };
  for (const name of blocks) {
    entries[`assets/minecraft/blockstates/${name}.json`] = Buffer.from(
      JSON.stringify({ variants: { "": { model: `minecraft:block/${name}` } } })
    );
    entries[`assets/minecraft/models/block/${name}.json`] = Buffer.from(
      JSON.stringify({
        parent: "minecraft:block/cube",
        textures: { all: "minecraft:block/stone" },
      })
    );
  }
  return Buffer.from(zipSync(entries));
}

function buildSyntheticBedrockApk(): Buffer {
  const prefix = "assets/assets/resource_packs/vanilla/";
  return Buffer.from(
    zipSync({
      [prefix + "manifest.json"]: Buffer.from(
        JSON.stringify({ header: { min_engine_version: [1, 13, 0] } })
      ),
      [prefix + "blocks.json"]: Buffer.from(
        JSON.stringify({
          format_version: [1, 1, 0],
          stone: { textures: "stone" },
          bedrock_only_block: { textures: "stone" },
        })
      ),
      [prefix + "textures/terrain_texture.json"]: Buffer.from(
        JSON.stringify({
          texture_data: {
            stone: { textures: "textures/blocks/stone" },
          },
        })
      ),
      [prefix + "textures/blocks/stone.png"]: PNG,
    })
  );
}

async function createBedrockPackDir(root: string, label: string) {
  const base = join(root, label, "resource_packs", "vanilla");
  await put(join(base, "blocks.json"), {
    format_version: [1, 1, 0],
    stone: { textures: "stone" },
    native_bedrock_block: { textures: "stone" },
  });
  await put(join(base, "textures/terrain_texture.json"), {
    texture_data: { stone: { textures: "textures/blocks/stone" } },
  });
  await put(join(base, "textures/blocks/stone.png"), PNG);
  return join(root, label);
}

test(".dynamicx-res convergence discovers Java & Bedrock resources while keeping legacy paths compatible", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "dynamicx-res-conv-"));
  try {
    // 1. Converged .dynamicx-res/resources/java/1.21.1.jar
    const ws1 = join(sandbox, "ws-converged");
    await put(
      join(ws1, ".dynamicx-res/resources/java/1.21.1.jar"),
      buildSyntheticJavaClientJar("1.21.1")
    );
    const r1 = new Resources(ws1, join(ws1, ".dynamicx"));
    await r1.init();
    assert.equal(
      r1.versions().find((v) => v.version === "1.21.1")?.available,
      true
    );
    // Bedrock automatically inherits Java resources when no native Bedrock pack exists
    const beShared = r1.versions().find((v) => v.version === LATEST_VERSION)!;
    assert.equal(beShared.available, true);
    assert.equal(beShared.resourceMode, "java-shared");
    assert.equal(beShared.resourceVersion, "1.21.1");

    // 2. Converged .dynamicx-res/resources/bedrock/resource_packs
    const ws2 = join(sandbox, "ws-bedrock-converged");
    await createBedrockPackDir(ws2, ".dynamicx-res/resources/bedrock");
    const r2 = new Resources(ws2, join(ws2, ".dynamicx"));
    await r2.init();
    assert.equal(
      (await r2.availability("1.26.0.2", "minecraft:native_bedrock_block"))
        .available,
      true
    );
    // Java still does NOT fall back to Bedrock
    assert.equal(
      (await r2.availability("1.21.1", "minecraft:stone")).available,
      null
    );

    // 3. Legacy MinecraftJava-Resources still works
    const ws3 = join(sandbox, "ws-legacy");
    await put(
      join(ws3, "MinecraftJava-Resources/1.21.1.jar"),
      buildSyntheticJavaClientJar("1.21.1")
    );
    const r3 = new Resources(ws3, join(ws3, ".dynamicx"));
    await r3.init();
    assert.equal(
      r3.versions().find((v) => v.version === "1.21.1")?.available,
      true
    );
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("Java-to-Bedrock shared adapter maps common & legacy Bedrock IDs/states and yields to native Bedrock import", async () => {
  useNativeTestEngine();
  const sandbox = await mkdtemp(join(tmpdir(), "dynamicx-j2b-"));
  const s = new Service(sandbox, join(sandbox, ".dynamicx"), 0);
  try {
    await s.init();
    const jarPath = join(sandbox, "client-1.21.1.jar");
    await writeFile(jarPath, buildSyntheticJavaClientJar("1.21.1"));
    await s.resources.import("1.21.1", jarPath);

    // Bedrock availability & definitions via Java fallback
    assert.equal(
      (await s.resources.availability(LATEST_VERSION, "minecraft:stone"))
        .available,
      true
    );
    assert.equal(
      (await s.resources.availability(LATEST_VERSION, "minecraft:grass"))
        .available,
      true
    );
    assert.equal(
      (await s.resources.availability(LATEST_VERSION, "minecraft:planks"))
        .available,
      true
    );
    assert.equal(
      (await s.resources.availability(LATEST_VERSION, "minecraft:wool"))
        .available,
      true
    );

    const grassDef = await s.resources.definition(
      LATEST_VERSION,
      "minecraft:grass"
    );
    assert.equal(grassDef.available, true);
    assert.equal(grassDef.resourceMode, "java-shared");
    assert.equal(grassDef.textureReuse?.edition, "java");
    assert.equal(grassDef.textureReuse?.name, "minecraft:grass_block");
    assert.equal(Object.keys(grassDef.faces).length, 6);
    assert.match(grassDef.faces.up!, /^\/api\/java-textures\//);

    const spruceDef = await s.resources.definition(
      LATEST_VERSION,
      "minecraft:planks",
      { wood_type: "spruce" }
    );
    assert.equal(spruceDef.textureReuse?.name, "minecraft:spruce_planks");

    const silverWool = await s.resources.definition(
      LATEST_VERSION,
      "minecraft:wool",
      { color: "silver" }
    );
    assert.equal(silverWool.textureReuse?.name, "minecraft:light_gray_wool");

    // Search on Bedrock returns Java-shared blocks
    const search = await s.resources.search(LATEST_VERSION, "stone");
    assert.equal(search.resourceMode, "java-shared");
    assert.ok(search.blocks.some((b) => b.name === "minecraft:stone"));

    // Creating a Bedrock project and placing blocks succeeds using shared Java resources
    const created = await s.call("project_create", {
      name: "Shared Bedrock",
      version: LATEST_VERSION,
    });
    assert.equal(created.versionInfo.available, true);
    assert.equal(created.versionInfo.resourceMode, "java-shared");
    if (s.engineReady) {
      await s.call("block_set", {
        projectId: created.project.id,
        pos: [0, 0, 0],
        block: { name: "minecraft:grass" },
      });
    } else {
      const preview = await s.preview({
        ...created.project,
        blocks: [{ pos: [0, 0, 0], name: "minecraft:grass", states: {} }],
      });
      assert.equal(preview.missing.length, 0);
    }

    // Importing native Bedrock resources overrides java-shared with native exact mode
    const nativeDir = await createBedrockPackDir(sandbox, "native-be");
    await s.resources.import(LATEST_VERSION, nativeDir);
    const versionAfter = s.resources
      .versions()
      .find((v) => v.version === LATEST_VERSION)!;
    assert.equal(versionAfter.resourceMode, "exact");
    const nativeDef = await s.resources.definition(
      LATEST_VERSION,
      "minecraft:native_bedrock_block"
    );
    assert.equal(nativeDef.available, true);
    assert.equal(nativeDef.resourceMode, "exact");
    assert.match(nativeDef.faces.up!, /^\/api\/textures\//);
  } finally {
    s.close();
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("Onboarding HTTP API provisions BMCLAPI/Official Java resources & servers via proxy 127.0.0.1:7890, supports cancel and APK import", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "dynamicx-onboard-http-"));
  const clientJar = buildSyntheticJavaClientJar("1.21.1");
  const clientSha1 = createHash("sha1").update(clientJar).digest("hex");
  const installerJar = Buffer.from(
    zipSync({ "META-INF/MANIFEST.MF": Buffer.from("Manifest-Version: 1.0\n") })
  );

  const requestedUrls: string[] = [];
  const usedProxies: string[] = [];
  let slowDownload = false;

  const mockTransport: OnboardingTransport = {
    async fetchJson(url, { proxy, signal }) {
      if (signal?.aborted) throw new Error("Download cancelled");
      requestedUrls.push(url);
      usedProxies.push(proxy);
      if (url.includes("version_manifest_v2.json")) {
        return {
          versions: [
            {
              id: "1.21.1",
              url: "https://piston-meta.mojang.com/v1/packages/meta-1.21.1.json",
            },
          ],
        };
      }
      if (url.includes("meta-1.21.1.json")) {
        return {
          downloads: {
            client: {
              url: "https://piston-data.mojang.com/v1/objects/client-1.21.1.jar",
              sha1: clientSha1,
            },
          },
        };
      }
      if (url.includes("neoforge/list/1.21.1")) {
        return [{ version: "21.1.119" }];
      }
      if (url.includes("maven.neoforged.net/api/maven/versions")) {
        return { versions: ["21.1.100", "21.1.119"] };
      }
      throw new Error(`Unexpected mock fetchJson URL: ${url}`);
    },
    async downloadFile(url, destPath, { proxy, signal, onProgress }) {
      requestedUrls.push(url);
      usedProxies.push(proxy);
      if (slowDownload) {
        await new Promise<void>((res, rej) => {
          const timer = setTimeout(res, 5000);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              rej(new Error("Download cancelled"));
            },
            { once: true }
          );
        });
      }
      const data = url.includes("installer") ? installerJar : clientJar;
      await mkdir(dirname(destPath), { recursive: true });
      await writeFile(destPath, data);
      onProgress?.(data.length, data.length);
      return {
        bytes: data.length,
        sha1: createHash("sha1").update(data).digest("hex"),
        sha256: createHash("sha256").update(data).digest("hex"),
      };
    },
  };

  const service = new Service(sandbox, join(sandbox, ".dynamicx"), 0);
  // Swap onboarding manager with offline mock transport
  (service as any).onboarding = new OnboardingManager(
    sandbox,
    service.resources,
    (event) => service.emit("change", event),
    { transport: mockTransport }
  );
  const events: any[] = [];
  service.on("change", (e) => events.push(e));
  await service.init();

  const server = createHttp(service);
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  const address = server.address() as { port: number };
  (service as any).port = address.port;
  const base = `http://127.0.0.1:${address.port}`;

  try {
    // 1. Initial status needs onboarding
    const initial = (await (
      await fetch(`${base}/api/onboarding/status`)
    ).json()) as any;
    assert.equal(initial.ready, false);
    assert.equal(initial.needsOnboarding, true);
    assert.equal(initial.proxy, DEFAULT_PROXY_URL);
    assert.equal(initial.javaResources.state, "missing");
    assert.equal(initial.bedrockResources.state, "missing");

    // 2. POST without X-DynamicX-UI token is rejected with 403
    const unauth = await fetch(`${base}/api/onboarding/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "bmclapi" }),
    });
    assert.equal(unauth.status, 403);

    const { token } = (await (await fetch(`${base}/api/session`)).json()) as {
      token: string;
    };
    const authHeaders = {
      "Content-Type": "application/json",
      "X-DynamicX-UI": token,
    };

    // 3. Start BMCLAPI install (Java resources + Java server + Bedrock server + plugins)
    const startRes = await fetch(`${base}/api/onboarding/install`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        source: "bmclapi",
        javaVersion: "1.21.1",
        installJavaResources: true,
        installJavaServer: true,
        installBedrockServer: true,
        installPlugins: true,
      }),
    });
    assert.equal(startRes.status, 200);
    const { job: startedJob } = (await startRes.json()) as any;
    assert.ok(startedJob.id);

    // Wait for completion via polling GET /api/onboarding/jobs/:id
    let finalJob: any = null;
    for (let i = 0; i < 60; i++) {
      const poll = (await (
        await fetch(`${base}/api/onboarding/jobs/${startedJob.id}`)
      ).json()) as any;
      finalJob = poll.job;
      if (finalJob.status !== "running") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(finalJob.status, "completed");
    assert.equal(finalJob.progress, 100);
    assert.ok(finalJob.steps.every((st: any) => st.status === "done"));

    // Verify all network calls used proxy http://127.0.0.1:7890 and BMCLAPI host
    assert.ok(usedProxies.length >= 4);
    assert.ok(usedProxies.every((p) => p === DEFAULT_PROXY_URL));
    assert.ok(
      requestedUrls.some((u) =>
        u.startsWith("https://bmclapi2.bangbang93.com/")
      )
    );

    // Verify files converged inside .dynamicx-res/
    assert.ok(
      existsSync(
        join(sandbox, ".dynamicx-res/resources/java/1.21.1/version.json")
      )
    );
    assert.ok(
      existsSync(
        join(
          sandbox,
          ".dynamicx-res/servers/java/neoforge-1.21.1/dynamicx-server.json"
        )
      )
    );
    assert.ok(
      existsSync(
        join(
          sandbox,
          ".dynamicx-res/servers/bedrock/bds-ll/mods/DynamicXBedrockRehearsal/manifest.json"
        )
      )
    );

    // Verify status is now ready & Bedrock is java-shared
    const afterInstall = (await (
      await fetch(`${base}/api/onboarding/status`)
    ).json()) as any;
    assert.equal(afterInstall.ready, true);
    assert.equal(afterInstall.needsOnboarding, false);
    assert.equal(afterInstall.javaResources.state, "ready");
    assert.equal(afterInstall.bedrockResources.state, "shared");
    assert.equal(afterInstall.bedrockResources.sharedFromJava, true);
    assert.equal(afterInstall.bedrockResources.nativeApkImported, false);
    assert.equal(afterInstall.servers.java.ready, true);
    assert.equal(afterInstall.servers.java.pluginsReady, true);
    assert.equal(afterInstall.servers.bedrock.installed, false);
    assert.equal(afterInstall.servers.bedrock.pluginsReady, false);
    assert.ok(events.some((e) => e.type === "onboarding"));
    assert.ok(events.some((e) => e.type === "resources"));

    // 4. Test Official source + cancellation while downloading
    slowDownload = true;
    requestedUrls.length = 0;
    const officialStart = await fetch(`${base}/api/onboarding/install`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        source: "official",
        javaVersion: "1.21.1",
        installJavaResources: true,
      }),
    });
    assert.equal(officialStart.status, 200);
    const { job: slowJob } = (await officialStart.json()) as any;
    // Wait briefly so fetchJson runs and enters downloadFile
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(
      requestedUrls.some((u) => u.startsWith("https://piston-meta.mojang.com/"))
    );

    const cancelRes = await fetch(`${base}/api/onboarding/cancel`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ jobId: slowJob.id }),
    });
    assert.equal(cancelRes.status, 200);
    const cancelled = (await cancelRes.json()) as any;
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.job.status, "cancelled");
    slowDownload = false;

    // 5. Test optional Bedrock APK import (via apkPath)
    const apkFile = join(sandbox, `Minecraft_${LATEST_VERSION}.apk`);
    await writeFile(apkFile, buildSyntheticBedrockApk());
    const importRes = await fetch(`${base}/api/onboarding/import-apk`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ apkPath: apkFile }),
    });
    assert.equal(importRes.status, 200);
    const imported = (await importRes.json()) as any;
    assert.equal(imported.ok, true);
    assert.equal(imported.status.bedrockResources.state, "ready");
    assert.equal(imported.status.bedrockResources.nativeApkImported, true);
    assert.equal(imported.status.bedrockResources.sharedFromJava, false);
  } finally {
    server.close();
    server.closeAllConnections();
    service.close();
    await rm(sandbox, { recursive: true, force: true });
  }
});
test("Bedrock LeviLamina onboarding aligns executable, runtime files, and DynamicXBedrockRehearsal plugin staging order", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "dynamicx-ll-layout-"));
  const mockTransport: OnboardingTransport = {
    async fetchJson(url) {
      throw new Error(`Unexpected network call: ${url}`);
    },
    async downloadFile(url) {
      throw new Error(`Unexpected download call: ${url}`);
    },
  };
  try {
    const resources = new Resources(sandbox, join(sandbox, ".dynamicx"));
    await resources.init();
    const onboarding = new OnboardingManager(sandbox, resources, () => {}, {
      transport: mockTransport,
    });

    const bdsDir = join(sandbox, ".dynamicx-res/servers/bedrock/bds-ll");
    const targetPluginDir = join(bdsDir, "mods/DynamicXBedrockRehearsal");

    // 1. Place real LeviLamina runtime files + bedrock_server_mod.exe, and stage plugin from (b) .local/runtimes fallback
    await put(join(bdsDir, "bedrock_server_mod.exe"), "MZ-bds-mod");
    await put(join(bdsDir, "PreLoader.dll"), "MZ-preloader");
    await put(join(bdsDir, "mods/LeviLamina/LeviLamina.dll"), "MZ-ll");
    await put(join(bdsDir, "bedrock_runtime_data/placeholder.txt"), "data");

    const runtimeModDir = join(
      sandbox,
      ".local/runtimes/bedrock-bds-1.26.60.6-ll-26.60.13/mods/DynamicXBedrockRehearsal"
    );
    await put(
      join(runtimeModDir, "DynamicXBedrockRehearsal.dll"),
      "DLL-FROM-RUNTIME"
    );
    await put(join(runtimeModDir, "manifest.json"), {
      name: "DynamicXBedrockRehearsal",
      entry: "DynamicXBedrockRehearsal.dll",
      version: "0.1.0-runtime",
      type: "native",
    });

    const job1 = onboarding.startInstall({
      installJavaResources: false,
      installJavaServer: false,
      installBedrockServer: true,
      installPlugins: true,
    });
    for (let i = 0; i < 40; i++) {
      if (onboarding.getJob(job1.id)?.status !== "running") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(onboarding.getJob(job1.id)?.status, "completed");
    assert.equal(
      await readFile(
        join(targetPluginDir, "DynamicXBedrockRehearsal.dll"),
        "utf8"
      ),
      "DLL-FROM-RUNTIME"
    );
    const stagedManifest1 = JSON.parse(
      await readFile(join(targetPluginDir, "manifest.json"), "utf8")
    );
    assert.equal(stagedManifest1.version, "0.1.0-runtime");

    const status1 = onboarding.getStatus();
    assert.equal(status1.servers.bedrock.installed, true);
    assert.equal(status1.servers.bedrock.ready, true);
    assert.equal(status1.servers.bedrock.pluginsReady, true);
    assert.equal(status1.servers.bedrock.state, "ready");

    // 2. Compiled artifact in (a) native/bedrock-rehearsal/bin/DynamicXBedrockRehearsal takes priority over (b)
    const binModDir = join(
      sandbox,
      "native/bedrock-rehearsal/bin/DynamicXBedrockRehearsal"
    );
    await put(join(binModDir, "DynamicXBedrockRehearsal.dll"), "DLL-FROM-BIN");
    await put(join(binModDir, "manifest.json"), {
      name: "DynamicXBedrockRehearsal",
      entry: "DynamicXBedrockRehearsal.dll",
      version: "0.1.0-bin",
      type: "native",
    });

    const job2 = onboarding.startInstall({
      installJavaResources: false,
      installJavaServer: false,
      installBedrockServer: false,
      installPlugins: true,
    });
    for (let i = 0; i < 40; i++) {
      if (onboarding.getJob(job2.id)?.status !== "running") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(onboarding.getJob(job2.id)?.status, "completed");
    assert.equal(
      await readFile(
        join(targetPluginDir, "DynamicXBedrockRehearsal.dll"),
        "utf8"
      ),
      "DLL-FROM-BIN"
    );
    const stagedManifest2 = JSON.parse(
      await readFile(join(targetPluginDir, "manifest.json"), "utf8")
    );
    assert.equal(stagedManifest2.version, "0.1.0-bin");
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
