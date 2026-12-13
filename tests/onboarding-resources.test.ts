import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import fs, { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawn } from "node:child_process";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zipSync } from "fflate";
import { Resources } from "../apps/server/src/resources.js";
import { Service } from "../apps/server/src/service.js";
import { createHttp } from "../apps/server/src/http.js";
import {
  DEFAULT_PROXY_URL,
  defaultOnboardingTransport,
  resolveOnboardingProxy,
  createInstallerNetworking,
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

async function waitForJob(manager: OnboardingManager, id: string) {
  for (let index = 0; index < 400; index++) {
    const job = manager.getJob(id)!;
    if (job.status !== "running") return job;
    await new Promise((ok) => setTimeout(ok, 20));
  }
  throw new Error("Onboarding fixture timed out");
}

// These fixtures exercise installation orchestration, not a real Minecraft server.
async function fakeJava(root: string, mode = "success") {
  const script = join(root, `fake-java-${mode}.cjs`);
  await writeFile(
    script,
    `
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const rawArgs = process.argv.slice(2);
const args = rawArgs.filter(arg => !arg.startsWith('-D'));
if (args[0] !== '-jar' || !args.includes('--installServer')) process.exit(12);
const root = process.cwd();
fs.writeFileSync(path.join(root, 'installer-invocation.json'), JSON.stringify({ args, cwd: root, pid: process.pid }));
const mode = ${JSON.stringify(mode)};
if (mode === 'fail') process.exit(7);
if (mode === 'empty') process.exit(0);
if (mode === 'hang') {
  const child = cp.spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(root, 'child-pid.txt'), String(child.pid));
  setInterval(()=>{}, 1000);
} else {
  const forge = args[1].startsWith('forge-');
  const library = forge ? 'libraries/net/minecraftforge/forge/1.20.1-47.3.0' : 'libraries/net/neoforged/neoforge/21.1.119';
  fs.mkdirSync(path.join(root, library), { recursive: true });
  fs.writeFileSync(path.join(root, library, 'win_args.txt'), '-cp libraries/fixture.jar net.fixture.Server');
  fs.writeFileSync(path.join(root, library, 'unix_args.txt'), '-cp libraries/fixture.jar net.fixture.Server');
  fs.writeFileSync(path.join(root, 'libraries/fixture.jar'), 'synthetic library, not Minecraft');
  fs.writeFileSync(path.join(root, 'run.bat'), '@echo synthetic fixture');
  fs.writeFileSync(path.join(root, 'run.sh'), '#!/bin/sh\\necho synthetic fixture');
  fs.writeFileSync(path.join(root, 'user_jvm_args.txt'), '# fixture JVM options');
}
`
  );
  return { javaCommand: process.execPath, javaArgs: [script] };
}

function installerTransport(
  onDownload?: (path: string) => void
): OnboardingTransport {
  const jar = Buffer.from(
    zipSync({ "META-INF/MANIFEST.MF": Buffer.from("Manifest-Version: 1.0\n") })
  );
  return {
    async fetchJson(url) {
      if (url.includes("forge/minecraft")) return [{ version: "47.3.0" }];
      return [{ version: "21.1.119" }];
    },
    async downloadFile(_url, path) {
      await put(path, jar);
      onDownload?.(path);
      return {
        bytes: jar.length,
        sha1: createHash("sha1").update(jar).digest("hex"),
        sha256: createHash("sha256").update(jar).digest("hex"),
      };
    },
  };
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

test("Onboarding HTTP API provisions resources and executes a fake Java installer without claiming real-runtime verification", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "dynamicx-onboard-http-"));
  const clientJar = buildSyntheticJavaClientJar("1.21.1");
  const clientSha1 = createHash("sha1").update(clientJar).digest("hex");
  const installerJar = Buffer.from(
    zipSync({ "META-INF/MANIFEST.MF": Buffer.from("Manifest-Version: 1.0\n") })
  );

  const requestedUrls: string[] = [];
  const usedProxies: Array<string | undefined> = [];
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
    {
      transport: mockTransport,
      proxy: DEFAULT_PROXY_URL,
      ...(await fakeJava(sandbox)),
    }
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
    assert.equal(initial.proxy, "direct");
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

    // Explicit direct mode must never inject a loopback proxy.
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
    assert.equal(afterInstall.servers.java.installed, true);
    assert.equal(afterInstall.servers.java.launchReady, true);
    assert.equal(afterInstall.servers.java.runtimeReady, false);
    assert.equal(afterInstall.servers.java.pluginsReady, false);
    const javaDir = join(sandbox, ".dynamicx-res/servers/java/neoforge-1.21.1");
    assert.equal(
      await readFile(join(javaDir, "eula.txt"), "utf8"),
      "eula=true\n"
    );
    assert.equal(
      existsSync(join(javaDir, "mods/dynamicx-rehearsal.json")),
      false
    );
    const installedManifest = JSON.parse(
      await readFile(join(javaDir, "dynamicx-server.json"), "utf8")
    );
    assert.equal(installedManifest.minecraftVersion, "1.21.1");
    assert.equal(installedManifest.launch.cwd, ".");
    assert.ok(
      installedManifest.launch.args.some(
        (arg: string) =>
          arg.includes("win_args.txt") || arg.includes("unix_args.txt")
      )
    );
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

    // Explicit older APK versions must not be silently relabeled as latest.
    const apkVersion = "1.20.12.01";
    assert.ok(initial.availableBedrockVersions.includes(apkVersion));
    assert.equal(initial.defaultBedrockVersion, LATEST_VERSION);
    const apkFile = join(sandbox, `Minecraft_${apkVersion}.apk`);
    await writeFile(apkFile, buildSyntheticBedrockApk());
    const importRes = await fetch(`${base}/api/onboarding/import-apk`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ apkPath: apkFile, version: apkVersion }),
    });
    assert.equal(importRes.status, 200);
    const imported = (await importRes.json()) as any;
    assert.equal(imported.ok, true);
    assert.equal(imported.status.bedrockResources.state, "ready");
    assert.equal(imported.status.bedrockResources.nativeApkImported, true);
    assert.equal(imported.status.bedrockResources.sharedFromJava, false);
    assert.match(imported.message, /1\.20\.12\.01/);
    assert.ok(
      imported.status.bedrockResources.nativeVersions.includes(apkVersion)
    );
    const invalidApk = await fetch(`${base}/api/onboarding/import-apk`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ apkPath: apkFile, version: "not-a-version" }),
    });
    assert.equal(invalidApk.ok, false);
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
    await put(join(bdsDir, ".dynamicx-onboarding.json"), {
      managedBy: "dynamicx-onboarding",
      jobId: "synthetic-fixture",
    });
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

test("Bedrock plugin sources honor explicit and build outputs without trusting manifest-only or linked artifacts", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "dynamicx-plugin-sources-"));
  const previousOverride = process.env.DYNAMICX_REHEARSAL_PLUGIN_DIR;
  const pluginName = "DynamicXBedrockRehearsal";
  const dllName = `${pluginName}.dll`;
  const manifest = {
    name: pluginName,
    entry: dllName,
    type: "native",
    version: "0.1.0-test",
  };
  try {
    delete process.env.DYNAMICX_REHEARSAL_PLUGIN_DIR;
    const resources = new Resources(sandbox, join(sandbox, ".dynamicx"));
    await resources.init();
    const manager = new OnboardingManager(sandbox, resources, () => {});
    const bds = join(sandbox, ".dynamicx-res/servers/bedrock/bds-ll");
    await put(join(bds, ".dynamicx-onboarding.json"), {
      managedBy: "dynamicx-onboarding",
      jobId: "fixture",
    });
    await put(join(bds, "bedrock_server_mod.exe"), "MZ-owned-fixture");
    const target = join(bds, "mods", pluginName);
    const build = join(
      sandbox,
      "native/bedrock-rehearsal/.build/windows/x64/release"
    );
    await put(join(build, dllName), "DLL-FROM-NEW-BUILD");
    await put(join(build, "manifest.json"), manifest);
    const legacy = join(
      sandbox,
      ".local/runtimes/bedrock-bds-1.26.60.6-ll-26.60.13/mods",
      pluginName
    );
    await put(join(legacy, dllName), "OLD-DLL-READ-ONLY");
    const install = () =>
      manager.startInstall({
        installJavaResources: false,
        installJavaServer: false,
        installBedrockServer: false,
        installPlugins: true,
      });
    assert.equal((await waitForJob(manager, install().id)).status, "completed");
    assert.equal(
      await readFile(join(target, dllName), "utf8"),
      "DLL-FROM-NEW-BUILD"
    );
    const explicit = join(sandbox, "explicit-plugin");
    await put(join(explicit, dllName), "DLL-FROM-OVERRIDE");
    await put(join(explicit, "manifest.json"), manifest);
    process.env.DYNAMICX_REHEARSAL_PLUGIN_DIR = explicit;
    assert.equal((await waitForJob(manager, install().id)).status, "completed");
    assert.equal(
      await readFile(join(target, dllName), "utf8"),
      "DLL-FROM-OVERRIDE"
    );
    assert.equal(
      await readFile(join(legacy, dllName), "utf8"),
      "OLD-DLL-READ-ONLY"
    );
    await rm(join(explicit, dllName));
    await rm(join(target, dllName));
    const manifestOnly = await waitForJob(manager, install().id);
    assert.equal(manifestOnly.status, "failed");
    assert.match(manifestOnly.error || "", /must contain.*DLL/);
    assert.equal(manager.getStatus().servers.bedrock.pluginsReady, false);
    await mkdir(join(explicit, dllName));
    const nonFile = await waitForJob(manager, install().id);
    assert.equal(nonFile.status, "failed");
    assert.match(nonFile.error || "", /regular onboarding artifact/);
    await rm(join(explicit, dllName), { recursive: true });
    await put(join(explicit, dllName), "");
    assert.equal((await waitForJob(manager, install().id)).status, "failed");
    await rm(join(explicit, dllName));
    const linked = join(sandbox, "linked-plugin");
    await symlink(
      build,
      linked,
      process.platform === "win32" ? "junction" : "dir"
    );
    process.env.DYNAMICX_REHEARSAL_PLUGIN_DIR = linked;
    const symlinked = await waitForJob(manager, install().id);
    assert.equal(symlinked.status, "failed");
    assert.match(symlinked.error || "", /linked onboarding/);
    assert.equal(manager.getStatus().servers.bedrock.pluginsReady, false);
    assert.equal(
      await readFile(join(legacy, dllName), "utf8"),
      "OLD-DLL-READ-ONLY"
    );
  } finally {
    if (previousOverride === undefined)
      delete process.env.DYNAMICX_REHEARSAL_PLUGIN_DIR;
    else process.env.DYNAMICX_REHEARSAL_PLUGIN_DIR = previousOverride;
    await rm(sandbox, { recursive: true, force: true });
  }
});

async function loopback(server: http.Server | https.Server) {
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    url: `${
      server instanceof https.Server ? "https" : "http"
    }://127.0.0.1:${port}`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };
}

async function withProxyEnvironment(
  values: NodeJS.ProcessEnv,
  action: () => Promise<void>
) {
  const keys = [
    "DYNAMICX_PROXY_URL",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
  ];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    Object.assign(process.env, values);
    await action();
  } finally {
    for (const key of keys) delete process.env[key];
    for (const [key, value] of Object.entries(saved))
      if (value !== undefined) process.env[key] = value;
  }
}

test("transport resolves direct, explicit and standard environment proxies with NO_PROXY", async () => {
  const httpProxy = "http://proxy.invalid:3210";
  const httpsProxy = "http://secure-proxy.invalid:3211";
  assert.equal(DEFAULT_PROXY_URL, "");
  assert.equal(
    resolveOnboardingProxy("https://example.test", undefined, {}),
    ""
  );
  const env = {
    HTTP_PROXY: httpProxy,
    HTTPS_PROXY: httpsProxy,
    ALL_PROXY: "http://fallback.invalid",
    NO_PROXY: ".example.test:8443,[::1]",
  };
  assert.equal(
    resolveOnboardingProxy("http://outside.test", undefined, env),
    httpProxy
  );
  assert.equal(
    resolveOnboardingProxy("https://outside.test", undefined, env),
    httpsProxy
  );
  assert.equal(
    resolveOnboardingProxy("https://child.example.test:8443", undefined, env),
    ""
  );
  assert.equal(
    resolveOnboardingProxy("https://child.example.test", undefined, env),
    httpsProxy
  );
  assert.equal(resolveOnboardingProxy("https://[::1]", undefined, env), "");
  assert.equal(resolveOnboardingProxy("https://example.test", "", env), "");
  assert.equal(
    resolveOnboardingProxy("https://outside.test", undefined, {
      ALL_PROXY: httpProxy,
    }),
    httpProxy
  );
  assert.equal(
    resolveOnboardingProxy("https://outside.test", undefined, {
      NO_PROXY: "*",
      HTTPS_PROXY: httpsProxy,
    }),
    ""
  );
  assert.equal(
    resolveOnboardingProxy("https://outside.test", undefined, {
      DYNAMICX_PROXY_URL: httpProxy,
      NO_PROXY: "*",
    }),
    httpProxy
  );

  const origin = await loopback(
    http.createServer((_req, res) => res.end('{"direct":true}'))
  );
  let proxied = 0;
  const proxy = await loopback(
    http.createServer((req, res) => {
      proxied++;
      assert.equal(
        req.headers["proxy-authorization"],
        `Basic ${Buffer.from("user:p@ss").toString("base64")}`
      );
      assert.match(req.url!, /^http:\/\/remote\.invalid/);
      if (req.url!.endsWith("/start"))
        res.writeHead(302, { location: `${origin.url}/final` }).end();
      else res.end('{"proxied":true}');
    })
  );
  try {
    await withProxyEnvironment({}, async () => {
      assert.deepEqual(
        await defaultOnboardingTransport.fetchJson(origin.url, {}),
        { direct: true }
      );
    });
    await withProxyEnvironment(
      {
        HTTP_PROXY: proxy.url.replace("//", "//user:p%40ss@"),
        NO_PROXY: "127.0.0.1",
      },
      async () => {
        assert.deepEqual(
          await defaultOnboardingTransport.fetchJson(
            "http://remote.invalid/start",
            {}
          ),
          { direct: true }
        );
        assert.equal(proxied, 1, "redirect must re-evaluate NO_PROXY");
        assert.deepEqual(
          await defaultOnboardingTransport.fetchJson(
            "http://remote.invalid/proxied",
            {}
          ),
          { proxied: true }
        );
        assert.deepEqual(
          await defaultOnboardingTransport.fetchJson(origin.url, { proxy: "" }),
          { direct: true }
        );
      }
    );
    await assert.rejects(
      defaultOnboardingTransport.fetchJson(origin.url, {
        proxy: "socks5://127.0.0.1:1",
      }),
      /Unsupported proxy protocol/
    );
  } finally {
    await proxy.close();
    await origin.close();
  }
});

test("transport rejects malformed redirects and keeps body cancellation, timeout and stream errors in scope", async () => {
  const root = await mkdtemp(join(tmpdir(), "dynamicx-transfer-"));
  const endpoint = await loopback(
    http.createServer((req, res) => {
      if (req.url === "/bad-redirect")
        return void res.writeHead(302, { location: "http://[" }).end();
      if (req.url === "/loop")
        return void res.writeHead(302, { location: "/loop" }).end();
      if (req.url === "/broken") {
        res.writeHead(200, { "content-length": "1000" });
        res.write("partial");
        setTimeout(() => res.destroy(), 20);
      } else if (req.url === "/stall") {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"value":');
      } else res.end('{"ok":true}');
    })
  );
  try {
    for (const [path, message] of [
      ["/bad-redirect", /Invalid URL/],
      ["/loop", /Too many redirects/],
    ] as const) {
      await assert.rejects(
        defaultOnboardingTransport.fetchJson(endpoint.url + path, {
          proxy: "",
        }),
        message
      );
    }
    await assert.rejects(
      defaultOnboardingTransport.fetchJson(endpoint.url + "/stall", {
        proxy: "",
        timeoutMs: 80,
      }),
      /timed out/
    );
    const controller = new AbortController();
    const pending = defaultOnboardingTransport.fetchJson(
      endpoint.url + "/stall",
      { proxy: "", signal: controller.signal }
    );
    const cancellation = assert.rejects(pending, /cancelled/i);
    setTimeout(() => controller.abort(), 40);
    await cancellation;
    await assert.rejects(
      defaultOnboardingTransport.fetchJson(endpoint.url + "/broken", {
        proxy: "",
      }),
      /aborted|reset|premature|terminated/i
    );

    const destination = join(root, "download.jar");
    for (const path of ["/stall", "/broken"]) {
      await assert.rejects(
        defaultOnboardingTransport.downloadFile(
          endpoint.url + path,
          destination,
          { proxy: "", timeoutMs: 80 }
        )
      );
      assert.equal(existsSync(destination), false);
      assert.deepEqual(
        await readdir(root),
        [],
        "partial files must be removed"
      );
    }
    const abort = new AbortController();
    await assert.rejects(
      defaultOnboardingTransport.downloadFile(endpoint.url, destination, {
        proxy: "",
        signal: abort.signal,
        onProgress: () => abort.abort(),
      }),
      /cancelled/i
    );
    assert.equal(
      existsSync(destination),
      false,
      "cancelled completed body must not be published"
    );
    assert.deepEqual(await readdir(root), []);
    const result = await defaultOnboardingTransport.downloadFile(
      endpoint.url,
      destination,
      { proxy: "" }
    );
    assert.equal(result.bytes, 11);
    assert.equal(
      result.sha1,
      createHash("sha1").update('{"ok":true}').digest("hex")
    );
    await rm(destination);
    await mkdir(destination);
    await assert.rejects(
      defaultOnboardingTransport.downloadFile(endpoint.url, destination, {
        proxy: "",
      })
    );
    assert.deepEqual(
      await readdir(root),
      ["download.jar"],
      "publication errors must not leave temp files or delete destination"
    );
    const unwritableParent = join(root, "not-a-directory");
    await writeFile(unwritableParent, "sentinel");
    await assert.rejects(
      defaultOnboardingTransport.downloadFile(
        endpoint.url,
        join(unwritableParent, "file"),
        { proxy: "" }
      )
    );
    assert.equal(await readFile(unwritableParent, "utf8"), "sentinel");
  } finally {
    await endpoint.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("fake Java installation executes --installServer for both loaders and rejects partial or failed installs", async () => {
  for (const version of ["1.21.1", "1.20.1"]) {
    for (const mode of ["success", "empty", "fail"]) {
      const root = await mkdtemp(join(tmpdir(), "dynamicx-java-fixture-"));
      try {
        const resources = new Resources(root, join(root, ".dynamicx"));
        await resources.init();
        const manager = new OnboardingManager(root, resources, () => {}, {
          transport: installerTransport(),
          proxy: "",
          ...(await fakeJava(root, mode)),
        });
        const job = manager.startInstall({
          version,
          installJavaResources: false,
          installJavaServer: true,
        });
        const finished = await waitForJob(manager, job.id);
        assert.equal(
          finished.status,
          mode === "success" ? "completed" : "failed",
          finished.error
        );
        const status = manager.getStatus().servers.java;
        assert.equal(status.launchReady, mode === "success");
        assert.equal(status.runtimeReady, false);
        assert.equal(status.pluginsReady, false);
        const serverDir = join(
          root,
          ".dynamicx-res/servers/java",
          `${targetInfo(version).loader}-${version}`
        );
        if (mode === "success") {
          const invocation = JSON.parse(
            await readFile(join(serverDir, "installer-invocation.json"), "utf8")
          );
          assert.equal(invocation.args[0], "-jar");
          assert.equal(invocation.args.at(-1), "--installServer");
          assert.match(invocation.cwd, /\.install-/);
          assert.equal(
            await readFile(join(serverDir, "eula.txt"), "utf8"),
            "eula=true\n"
          );
          const manifest = JSON.parse(
            await readFile(join(serverDir, "dynamicx-server.json"), "utf8")
          );
          assert.equal(manifest.minecraftVersion, version);
          assert.equal(manifest.launch.cwd, ".");
          assert.equal(manifest.pluginsInstalled, false);
          await rm(join(serverDir, "libraries"), { recursive: true });
          assert.equal(
            manager.getStatus().servers.java.launchReady,
            false,
            "manifest alone cannot preserve readiness"
          );
        } else {
          assert.equal(existsSync(serverDir), false);
          assert.match(
            finished.error!,
            mode === "empty" ? /generated launch scripts/ : /code 7/
          );
        }
        assert.equal(
          (await readdir(join(root, ".dynamicx-res/servers/java"))).some(
            (entry) => entry.includes(".install-")
          ),
          false
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  }
});

async function until(check: () => boolean | Promise<boolean>, message: string) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (await check()) return;
    await new Promise((ok) => setTimeout(ok, 20));
  }
  throw new Error(message);
}

function isRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("fake Java cancellation and timeout kill only job-owned installer trees without publishing", async () => {
  for (const mode of ["cancel", "timeout"]) {
    const root = await mkdtemp(join(tmpdir(), "dynamicx-java-lifecycle-"));
    try {
      const resources = new Resources(root, join(root, ".dynamicx"));
      await resources.init();
      const manager = new OnboardingManager(root, resources, () => {}, {
        transport: installerTransport(),
        proxy: "",
        ...(await fakeJava(root, "hang")),
        installerTimeoutMs: mode === "timeout" ? 1500 : 60000,
      });
      const job = manager.startInstall({
        installJavaResources: false,
        installJavaServer: true,
      });
      const parent = join(root, ".dynamicx-res/servers/java");
      const staging = join(parent, `.neoforge-1.21.1.install-${job.id}`);
      await until(
        () => existsSync(join(staging, "child-pid.txt")),
        "fake installer did not start"
      );
      const invocation = JSON.parse(
        await readFile(join(staging, "installer-invocation.json"), "utf8")
      );
      const childPid = Number(
        await readFile(join(staging, "child-pid.txt"), "utf8")
      );
      assert.notEqual(invocation.pid, process.pid);
      assert.notEqual(childPid, process.pid);
      if (mode === "cancel") manager.cancelJob(job.id);
      const finished = await waitForJob(manager, job.id);
      assert.equal(finished.status, mode === "cancel" ? "cancelled" : "failed");
      if (mode === "timeout") assert.match(finished.error!, /timed out/);
      await until(
        () => !isRunning(invocation.pid) && !isRunning(childPid),
        "job-owned installer tree was not terminated"
      );
      await until(
        () => !existsSync(staging),
        "job-owned staging was not removed"
      );
      assert.equal(existsSync(join(parent, "neoforge-1.21.1")), false);
      assert.equal(manager.getStatus().servers.java.launchReady, false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("onboarding refuses to alter or execute existing user Java and Bedrock server directories", async () => {
  for (const edition of ["java", "bedrock"]) {
    const root = await mkdtemp(join(tmpdir(), "dynamicx-existing-server-"));
    try {
      const resources = new Resources(root, join(root, ".dynamicx"));
      await resources.init();
      const manager = new OnboardingManager(root, resources, () => {}, {
        transport: installerTransport(),
        proxy: "",
        ...(await fakeJava(root)),
      });
      const serverDir = join(
        root,
        ".dynamicx-res/servers",
        edition,
        edition === "java" ? "neoforge-1.21.1" : "bds-ll"
      );
      await put(join(serverDir, "eula.txt"), "user-owned-eula\r\n");
      await put(join(serverDir, "dynamicx-server.json"), {
        ready: true,
        pluginsInstalled: true,
      });
      const before = await readdir(serverDir);
      const job = manager.startInstall({
        installJavaResources: false,
        installJavaServer: edition === "java",
        installBedrockServer: edition === "bedrock",
        installPlugins: edition === "bedrock",
      });
      const finished = await waitForJob(manager, job.id);
      assert.equal(finished.status, "failed");
      assert.match(
        finished.error!,
        /Refusing to (overwrite or execute|modify)/
      );
      assert.deepEqual(await readdir(serverDir), before);
      assert.equal(
        await readFile(join(serverDir, "eula.txt"), "utf8"),
        "user-owned-eula\r\n"
      );
      assert.equal(manager.getStatus().servers.java.launchReady, false);
      assert.equal(manager.getStatus().servers.java.pluginsReady, false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("cancellation after installer download cannot publish or execute the staged installer", async () => {
  const root = await mkdtemp(join(tmpdir(), "dynamicx-java-pre-cancel-"));
  try {
    const resources = new Resources(root, join(root, ".dynamicx"));
    await resources.init();
    const manager = new OnboardingManager(root, resources, () => {}, {
      transport: installerTransport(() => manager.cancelJob()),
      proxy: "",
      ...(await fakeJava(root)),
    });
    const job = manager.startInstall({
      installJavaResources: false,
      installJavaServer: true,
    });
    assert.equal((await waitForJob(manager, job.id)).status, "cancelled");
    const parent = join(root, ".dynamicx-res/servers/java");
    await until(
      async () => (await readdir(parent)).length === 0,
      "cancelled install was published or not removed"
    );
    assert.equal(manager.getStatus().servers.java.installed, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Public, loopback-only test credentials. Never use this key outside this fixture.
const LOOPBACK_CERT = `-----BEGIN CERTIFICATE-----
MIIDJTCCAg2gAwIBAgIUIcdymtnqlOExEXdu0dNpsvvlAmUwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIxMjE4MTUyOVoXDTM2MTIw
OTE4MTUyOVowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEA123QKbM5ycEsbh8y5jCsVlGMo5F1k6cbSpEGVRILrOKu
WzIv7pntKddZeVWZgbA8IJ+ZiVUFuPb1wx7paknsBGmWNX1KhqHGFQVlWakJ0MTZ
/oQs4+8qp6bh/VLoDq5XLNS/kfpaw3jCKPUGPSG2G9n2jsZWfNkFs2ACpeiIxv9R
UMh8hW8uEO0NCKlXW8T0PP0PTUuSOj5gbHZh+SAyuGZOP5LIm1dWJMJ2XemRSJwp
ARws83q9cp33xDndgFO0e1El9LtueL9/zolZTGDXKvZ1omipJoopdkp0e9U0mY51
Dt8MiWycfnBD2wuaxbd3a1rdMfyUxW6+E9fKp4YbUQIDAQABo28wbTAdBgNVHQ4E
FgQUXCoEVBfw3C2MQkCYNPEYGLxcrKwwHwYDVR0jBBgwFoAUXCoEVBfw3C2MQkCY
NPEYGLxcrKwwDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhvc3SH
BH8AAAEwDQYJKoZIhvcNAQELBQADggEBAMcF7ezwasl1lIR633gnCrqEL1MueoLJ
tvPPjr17kC80UVZVxE13Ge/8L7dBNQveFOv7Mwa8ePXArYfwNpQaTwnmV3qbwTH7
RgCq0laXn89oChm9B3/V2QlbLMdPuej//ue9ATF7XQSmMNBVHJVIu73mC8HADtq2
cWmovxCb4Tyj8FIsA4YasyfijOv0LIBZ971sw18MNWuoBUJQ9wQEj2xWEmnl+c36
Z1IenWQA4I25wyKlabH6+MeAqUWtlp3bFaOKCYCMZ9iz46WFaCPVMsKuYVgC5y/a
Ig3M69zcdi/dhCx5EQhG1TZdyMKhxynh1IEsB4so8KKxOCQm6DvXzV0=
-----END CERTIFICATE-----`;
const LOOPBACK_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDXbdApsznJwSxu
HzLmMKxWUYyjkXWTpxtKkQZVEgus4q5bMi/ume0p11l5VZmBsDwgn5mJVQW49vXD
HulqSewEaZY1fUqGocYVBWVZqQnQxNn+hCzj7yqnpuH9UugOrlcs1L+R+lrDeMIo
9QY9IbYb2faOxlZ82QWzYAKl6IjG/1FQyHyFby4Q7Q0IqVdbxPQ8/Q9NS5I6PmBs
dmH5IDK4Zk4/ksibV1YkwnZd6ZFInCkBHCzzer1ynffEOd2AU7R7USX0u254v3/O
iVlMYNcq9nWiaKkmiil2SnR71TSZjnUO3wyJbJx+cEPbC5rFt3drWt0x/JTFbr4T
18qnhhtRAgMBAAECggEADHGpx5mJv1oVlfA0FtCS8+gsBpAddD+qjOkfA4T9AFSW
cRV6Eqn45XosufHe4dCV+JB05FZGnq5Co1htb+1V4SoJj4zC5E9YoNg58tmX2TkL
GppJ+Yn+3cZUYYy2Hjr7NXoTQtHCXRjkUPdZD+jwRbWWeh2CMMix0psQ1sKS5rkM
9drvrQaGWHhFuSwzz2yRBfW5hXGcHxD8l+v6//nqesaliQ/z5jZSDT+y68P2Ex63
oJF5LZSgPZC18ePZ31oTAb3MqwvolRqUq+AgMpFV6SIJFfxsz1jxglC92hp4qXaX
3CluWWUWdV3eq6SxGBJttdkyJlI+Zv+JdtM2c2CXkQKBgQD/XJo9peHB6lizYo7G
2J+jVQoojmNfP+h4UtbbsJS5vrreWves7IxWeRkvRULcItONYAWo65nAdNBm9vyP
vf7yu/GESvtWKEzarwwaScJ1uj+qWExEQQ/zfISegHUF6VTYq3twmNB8xqBLIzi3
1og/xOfDmm0djI+DxAuBM3xopQKBgQDX96iyyFJLYE+Kn4yfuvRqoo/HIbIyhsJ8
5odSFLp2bSl9Hy4OfCxWDgw40aHIKrYvtJRKQQ53Q6lOtym1gJrKXukVFZIi1xM+
U7VS2DpPgsuyj3VD45P8L2dgh8kJhb1/+vs1gIc3Mp3zQD2uhQC1ByhUwApPqyjn
94avB2i8PQKBgQDr8RrORRufeTC1piW3kmWFm0hEirNESZ84tYmx+KiiKpksY66e
Rv2v1Dox0/PfxAnlgUgZeH5aNVRtHl3jTjBnBMI1crZhN+Ey2TP8ghQ7hHfYo7bs
BZWAapd6f8QgTyPHAkKOmZNhBoEKi6OXMJA5I2zk7SVOfRYJMDVVDkYvxQKBgQC0
xQ/n1dVMUmlB1xqV+J7tQvSl8YZ+1F2mvi82fTM2PVkk6hxa84UI4ulIBfAs49Nr
SvN008+P9Iqa4KWAzwzBp3/hrhSMJQpueRKlLWhhdVGbPIkjMjKEPAmDuySDW/aq
USJEPjjv8uZS3crDcYCOBlez2KrI1LOAtqd9ie4Y4QKBgD7tnklCy0hXhpoOtk3J
vqOdOQ9tQymbdDATDP8F40F0bIrKehAtNXp4nBgyEf9Ugiz7GyykqsyLgu93S7rR
slJ6rPCgIjMtH/dIh2/LTzh5itfePuqNlEwgwDiVsYKpGi74R44f+TTUCYtMiAqA
o01BNclUnwag6RgzRKJ8X+Ow
-----END PRIVATE KEY-----`;

test("transport validates HTTPS directly and through authenticated HTTP(S) CONNECT proxies", async () => {
  const savedCAs = tls.getCACertificates("default");
  tls.setDefaultCACertificates([...savedCAs, LOOPBACK_CERT]);
  const credentials = { key: LOOPBACK_KEY, cert: LOOPBACK_CERT };
  const origin = await loopback(
    https.createServer(credentials, (req, res) => {
      assert.equal(
        req.headers["proxy-authorization"],
        undefined,
        "proxy credentials must not reach the origin"
      );
      if (req.url === "/redirect")
        res.writeHead(302, { location: "/final" }).end();
      else res.end('{"secure":true}');
    })
  );
  try {
    assert.deepEqual(
      await defaultOnboardingTransport.fetchJson(origin.url, { proxy: "" }),
      { secure: true }
    );
    for (const secureProxy of [false, true]) {
      const server = secureProxy
        ? https.createServer(credentials)
        : http.createServer();
      let connections = 0;
      server.on("request", (_req, res) => res.end('{"httpsProxy":true}'));
      server.on("connect", (req, client, head) => {
        connections++;
        assert.equal(
          req.headers["proxy-authorization"],
          `Basic ${Buffer.from("alice:secret").toString("base64")}`
        );
        assert.equal(req.url, `127.0.0.1:${origin.port}`);
        const upstream = net.connect(origin.port, "127.0.0.1", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          client.pipe(upstream).pipe(client);
        });
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
        client.on("close", () => upstream.destroy());
      });
      const proxy = await loopback(server);
      try {
        const proxyUrl = proxy.url.replace("//", "//alice:secret@");
        await withProxyEnvironment({ HTTPS_PROXY: proxyUrl }, async () => {
          assert.deepEqual(
            await defaultOnboardingTransport.fetchJson(
              origin.url + "/redirect",
              {}
            ),
            { secure: true }
          );
        });
        assert.equal(
          connections,
          2,
          "HTTPS redirects must recreate authenticated tunnels"
        );
        if (secureProxy)
          assert.deepEqual(
            await defaultOnboardingTransport.fetchJson(
              "http://remote.invalid/",
              { proxy: proxyUrl }
            ),
            { httpsProxy: true }
          );
      } finally {
        await proxy.close();
      }
    }
    const deniedServer = http.createServer();
    deniedServer.on("connect", (_req, socket) =>
      socket.end(
        "HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n"
      )
    );
    const denied = await loopback(deniedServer);
    try {
      await assert.rejects(
        defaultOnboardingTransport.fetchJson(origin.url, {
          proxy: denied.url,
          timeoutMs: 1000,
        }),
        /CONNECT failed with HTTP 407/
      );
    } finally {
      await denied.close();
    }
  } finally {
    await origin.close();
    tls.setDefaultCACertificates(savedCAs);
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((ok) => {
    resolve = ok;
  });
  return { promise, resolve };
}

for (const failure of ["cancel", "rename", "success"] as const)
  test(`client extraction publication preserves prior resources on ${failure}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "dynamicx-client-publication-"));
    const resources = new Resources(root, join(root, "data"));
    await resources.init();
    const destination = join(root, ".dynamicx-res/resources/java/1.21.1");
    const jar = buildSyntheticJavaClientJar();
    const manager = new OnboardingManager(root, resources, () => {}, {
      proxy: "",
      transport: {
        async fetchJson(url) {
          return url.includes("version_manifest")
            ? {
                versions: [
                  { id: "1.21.1", url: "https://fixture.invalid/meta" },
                ],
              }
            : {
                downloads: {
                  client: { url: "https://fixture.invalid/client.jar" },
                },
              };
        },
        async downloadFile(_url, path) {
          await put(path, jar);
          return {
            bytes: jar.length,
            sha1: createHash("sha1").update(jar).digest("hex"),
            sha256: createHash("sha256").update(jar).digest("hex"),
          };
        },
      },
    });
    await put(join(destination, "old-sentinel.txt"), "keep original bytes");
    const rename = fs.renameSync;
    let backedUp = false,
      injected = false;
    const mock = t.mock.method(fs, "renameSync", (from, to) => {
      if (String(from) === destination) {
        rename(from, to);
        backedUp = true;
        if (failure === "cancel") {
          injected = true;
          manager.cancelJob();
        }
        return;
      }
      if (
        String(from).includes(".staging-") &&
        String(to) === destination &&
        failure === "rename"
      ) {
        injected = true;
        throw new Error("injected client publication failure");
      }
      return rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      const job = manager.startInstall();
      const finished = await waitForJob(manager, job.id);
      await manager.close();
      assert.ok(backedUp);
      if (failure === "success") {
        assert.equal(finished.status, "completed", finished.error);
        assert.equal(existsSync(join(destination, "old-sentinel.txt")), false);
        assert.ok(existsSync(join(destination, "version.json")));
      } else {
        assert.ok(injected);
        assert.equal(
          finished.status,
          failure === "cancel" ? "cancelled" : "failed"
        );
        assert.equal(
          await readFile(join(destination, "old-sentinel.txt"), "utf8"),
          "keep original bytes"
        );
        assert.deepEqual(await readdir(destination), ["old-sentinel.txt"]);
      }
      assert.deepEqual(await readdir(dirname(destination)), ["1.21.1"]);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
      await manager.close();
      await rm(root, { recursive: true, force: true });
    }
  });

test("manager close aborts downloads and awaits just-cancelled work and current work", async () => {
  const root = await mkdtemp(join(tmpdir(), "dynamicx-onboarding-close-"));
  const resources = new Resources(root, join(root, "data"));
  await resources.init();
  const releases = [deferred(), deferred()],
    entered = [deferred(), deferred()];
  const signals: AbortSignal[] = [];
  const manager = new OnboardingManager(root, resources, () => {}, {
    proxy: "",
    transport: {
      async fetchJson(_url, { signal }) {
        const index = signals.length;
        signals.push(signal!);
        entered[index].resolve();
        await releases[index].promise;
        if (signal?.aborted) throw new Error("fixture cancelled after cleanup");
        throw new Error("fixture unexpectedly not cancelled");
      },
      async downloadFile() {
        throw new Error("unexpected download");
      },
    },
  });
  try {
    const first = manager.startInstall();
    await entered[0].promise;
    manager.cancelJob(first.id);
    const second = manager.startInstall();
    await entered[1].promise;
    const closing = manager.close();
    assert.equal(manager.close(), closing);
    assert.ok(signals.every((signal) => signal.aborted));
    assert.throws(() => manager.startInstall(), /closed/);
    await assert.rejects(manager.importApk({ path: root }), /closed/);
    let closed = false;
    void closing.then(() => {
      closed = true;
    });
    releases[1].resolve();
    await new Promise((ok) => setImmediate(ok));
    assert.equal(closed, false, "cancelled predecessor is still cleaning up");
    releases[0].resolve();
    await closing;
    assert.equal(manager.getJob(second.id)?.status, "cancelled");
    assert.equal(closed, true);
  } finally {
    for (const release of releases) release.resolve();
    await manager.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Service.close cancels onboarding immediately before waiting for runtime shutdown", async (t) => {
  const root = await mkdtemp(
    join(tmpdir(), "dynamicx-service-onboarding-close-")
  );
  const service = new Service(root, join(root, "data"), 0);
  const entered = deferred(),
    release = deferred(),
    runtime = deferred();
  let signal: AbortSignal | undefined;
  const manager = new OnboardingManager(root, service.resources, () => {}, {
    proxy: "",
    transport: {
      async fetchJson(_url, options) {
        signal = options.signal;
        entered.resolve();
        await release.promise;
        throw new Error("cancelled fixture");
      },
      async downloadFile() {
        throw new Error("unexpected download");
      },
    },
  });
  (service as any).onboarding = manager;
  (service as any).rehearsalOpening = runtime.promise.then(() => ({
    close: async () => {},
  }));
  t.mock.method(service.engine, "close", async () => {});
  try {
    manager.startInstall();
    await entered.promise;
    const closing = service.close();
    assert.ok(
      signal?.aborted,
      "must not wait for unrelated runtime before aborting"
    );
    runtime.resolve();
    let closed = false;
    void closing.then(() => {
      closed = true;
    });
    await new Promise((ok) => setImmediate(ok));
    assert.equal(closed, false, "service must await onboarding cleanup");
    release.resolve();
    await closing;
    assert.equal(closed, true);
  } finally {
    release.resolve();
    runtime.resolve();
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

for (const cancelledFirst of [false, true])
  test(`manager close waits for owned installer tree (already cancelled: ${cancelledFirst})`, async () => {
    const root = await mkdtemp(join(tmpdir(), "dynamicx-installer-close-"));
    const resources = new Resources(root, join(root, "data"));
    await resources.init();
    const manager = new OnboardingManager(root, resources, () => {}, {
      proxy: "",
      transport: installerTransport(),
      ...(await fakeJava(root, "hang")),
    });
    try {
      const job = manager.startInstall({
        installJavaResources: false,
        installJavaServer: true,
      });
      const parent = join(root, ".dynamicx-res/servers/java");
      const staging = join(parent, `.neoforge-1.21.1.install-${job.id}`);
      await until(
        () => existsSync(join(staging, "child-pid.txt")),
        "installer did not start"
      );
      const invocation = JSON.parse(
        await readFile(join(staging, "installer-invocation.json"), "utf8")
      );
      const childPid = Number(
        await readFile(join(staging, "child-pid.txt"), "utf8")
      );
      if (cancelledFirst) manager.cancelJob(job.id);
      await manager.close();
      assert.equal(isRunning(invocation.pid), false);
      assert.equal(isRunning(childPid), false);
      assert.equal(existsSync(staging), false);
      assert.equal(existsSync(join(parent, "neoforge-1.21.1")), false);
    } finally {
      await manager.close();
      await rm(root, { recursive: true, force: true });
    }
  });

function bridgeUrl(
  network: Awaited<ReturnType<typeof createInstallerNetworking>>
) {
  const port = network.args
    .filter((arg) => arg.startsWith("-Dhttp.proxyPort="))
    .at(-1)
    ?.split("=")[1];
  assert.ok(port, "bridge must supply JVM proxy properties");
  return `http://127.0.0.1:${port}`;
}

test("installer networking preserves explicit/env/direct overrides without leaking credentials to JVM", async () => {
  for (const [override, env] of [
    ["", { HTTPS_PROXY: "socks5://secret:password@invalid:1234" }],
    [
      undefined,
      {
        DYNAMICX_PROXY_URL: "",
        ALL_PROXY: "socks5://secret:password@invalid:1234",
      },
    ],
    [
      undefined,
      { NO_PROXY: "*", ALL_PROXY: "socks5://secret:password@invalid:1234" },
    ],
    [undefined, {}],
  ] as Array<[string | undefined, NodeJS.ProcessEnv]>) {
    const network = await createInstallerNetworking(override, undefined, env);
    try {
      assert.ok(network.args.includes("-Dhttp.proxyHost="));
      assert.ok(
        !network.args.some((arg) => arg.startsWith("-Dhttp.proxyPort="))
      );
      assert.deepEqual(network.env, {});
    } finally {
      await network.close();
    }
  }
  for (const value of [
    "socks5://alice:secret@invalid:3210",
    "https://alice:secret@[",
  ])
    await assert.rejects(
      createInstallerNetworking(value, undefined, {}),
      (error: Error) => {
        assert.doesNotMatch(error.message, /alice|secret/);
        assert.match(
          error.message,
          /Unsupported proxy protocol|Invalid onboarding proxy/
        );
        return true;
      }
    );
});

test("installer bridge applies authenticated protocol proxy and port-scoped NO_PROXY per request", async () => {
  const direct = await loopback(
    http.createServer((_req, res) => res.end('{"direct":true}'))
  );
  let requests = 0;
  const proxy = await loopback(
    http.createServer((request, response) => {
      requests++;
      assert.equal(
        request.headers["proxy-authorization"],
        `Basic ${Buffer.from("alice:p@ss").toString("base64")}`
      );
      response.end('{"proxied":true}');
    })
  );
  const credentials = proxy.url.replace("//", "//alice:p%40ss@");
  const network = await createInstallerNetworking(undefined, undefined, {
    HTTP_PROXY: credentials,
    HTTPS_PROXY: "http://unused.invalid:1",
    NO_PROXY: `127.0.0.1:${direct.port}`,
  });
  try {
    const proxyUrl = bridgeUrl(network);
    assert.deepEqual(
      await defaultOnboardingTransport.fetchJson(direct.url, {
        proxy: proxyUrl,
      }),
      { direct: true }
    );
    assert.deepEqual(
      await defaultOnboardingTransport.fetchJson("http://remote.invalid/data", {
        proxy: proxyUrl,
      }),
      { proxied: true }
    );
    assert.equal(requests, 1);
    assert.doesNotMatch(JSON.stringify(network), /alice|p%40ss|p@ss/);
  } finally {
    await network.close();
    await direct.close();
    await proxy.close();
  }
});

test("installer HTTPS tunnels preserve authentication, TLS validation, override precedence and bypass", async () => {
  const savedCAs = tls.getCACertificates("default");
  tls.setDefaultCACertificates([...savedCAs, LOOPBACK_CERT]);
  const credentials = { key: LOOPBACK_KEY, cert: LOOPBACK_CERT };
  const origin = await loopback(
    https.createServer(credentials, (req, res) => {
      assert.equal(req.headers["proxy-authorization"], undefined);
      res.end('{"secure":true}');
    })
  );
  try {
    for (const secureProxy of [false, true]) {
      let connections = 0;
      const server = secureProxy
        ? https.createServer(credentials)
        : http.createServer();
      server.on("connect", (req, client, head) => {
        connections++;
        assert.equal(
          req.headers["proxy-authorization"],
          `Basic ${Buffer.from("alice:secret").toString("base64")}`
        );
        const upstream = net.connect(origin.port, "127.0.0.1", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          client.pipe(upstream).pipe(client);
        });
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
        client.on("close", () => upstream.destroy());
      });
      const proxy = await loopback(server);
      const proxyValue = proxy.url.replace("//", "//alice:secret@");
      const modes: Array<[string | undefined, NodeJS.ProcessEnv, boolean]> = [
        [
          undefined,
          { HTTPS_PROXY: proxyValue, HTTP_PROXY: "http://unused.invalid:1" },
          true,
        ],
        [undefined, { ALL_PROXY: proxyValue }, true],
        [undefined, { DYNAMICX_PROXY_URL: proxyValue, NO_PROXY: "*" }, true],
        [
          proxyValue,
          { DYNAMICX_PROXY_URL: "socks5://ignored.invalid", NO_PROXY: "*" },
          true,
        ],
        [
          undefined,
          { HTTPS_PROXY: proxyValue, NO_PROXY: `127.0.0.1:${origin.port}` },
          false,
        ],
      ];
      try {
        for (const [override, env, proxied] of modes) {
          const before = connections;
          const logs: string[] = [];
          const network = await createInstallerNetworking(
            override,
            undefined,
            env,
            (line) => logs.push(line)
          );
          try {
            assert.deepEqual(
              await defaultOnboardingTransport.fetchJson(origin.url, {
                proxy: bridgeUrl(network),
              }),
              { secure: true }
            );
            assert.equal(connections, before + (proxied ? 1 : 0));
            assert.doesNotMatch(
              JSON.stringify({ args: network.args, env: network.env, logs }),
              /alice|secret/
            );
          } finally {
            await network.close();
          }
        }
      } finally {
        await proxy.close();
      }
    }
  } finally {
    await origin.close();
    tls.setDefaultCACertificates(savedCAs);
  }
});

test("installer networking abort closes the bridge and active CONNECT sockets", async () => {
  const connected = deferred();
  const server = http.createServer();
  server.on("connect", (_request, socket) => {
    socket.on("error", () => {});
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    connected.resolve();
  });
  const upstream = await loopback(server);
  const controller = new AbortController();
  const network = await createInstallerNetworking(
    upstream.url,
    controller.signal,
    {}
  );
  const url = bridgeUrl(network);
  const request = http.request(url, {
    method: "CONNECT",
    path: "fixture.invalid:443",
  });
  request.on("error", () => {});
  request.once("connect", (_res, socket) => {
    socket.on("error", () => {});
  });
  request.end();
  try {
    await connected.promise;
    controller.abort();
    await network.close();
    await assert.rejects(
      defaultOnboardingTransport.fetchJson("http://fixture.invalid", {
        proxy: url,
        timeoutMs: 1000,
      })
    );
  } finally {
    request.destroy();
    await network.close();
    await upstream.close();
  }
});

async function runJava(args: string[], env: NodeJS.ProcessEnv) {
  const command = process.env.JAVA_HOME
    ? join(
        process.env.JAVA_HOME,
        "bin",
        process.platform === "win32" ? "java.exe" : "java"
      )
    : "java";
  const child = spawn(command, args, {
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const timer = setTimeout(() => child.kill(), 15000);
  try {
    const code = await new Promise<number | null>((ok, bad) => {
      child.once("error", bad);
      child.once("close", ok);
    });
    assert.equal(code, 0, stderr);
    return stdout;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill();
  }
}

test("real JVM environment-only proxy is DIRECT while installer networking makes actual HTTP requests via the bridge", async (t) => {
  try {
    await runJava(["-version"], process.env);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return t.skip("Java runtime is not installed");
    throw error;
  }
  const root = await mkdtemp(join(tmpdir(), "dynamicx-jvm-proxy-"));
  const source = join(root, "InstallerProxyProbe.java");
  await writeFile(
    source,
    `
import java.net.*;
import java.nio.charset.StandardCharsets;
public class InstallerProxyProbe {
  public static void main(String[] args) throws Exception {
    URI uri = URI.create(args[0]);
    System.out.println("SELECTED=" + ProxySelector.getDefault().select(uri).get(0).type());
    if (args.length > 1) {
      URLConnection connection = uri.toURL().openConnection();
      connection.setConnectTimeout(3000); connection.setReadTimeout(3000);
      try (var input = connection.getInputStream()) {
        System.out.println(new String(input.readAllBytes(), StandardCharsets.UTF_8));
      }
    }
  }
}
`
  );
  let requests = 0;
  const proxy = await loopback(
    http.createServer((request, response) => {
      requests++;
      assert.equal(
        request.headers["proxy-authorization"],
        `Basic ${Buffer.from("jvm:secret").toString("base64")}`
      );
      response.end("JVM_PROXY_OK");
    })
  );
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (
      /^(?:dynamicx_proxy_url|https?_proxy|all_proxy|no_proxy|java_tool_options|jdk_java_options|_java_options)$/i.test(
        key
      )
    )
      delete env[key];
  env.HTTP_PROXY = proxy.url.replace("//", "//jvm:secret@");
  env.HTTPS_PROXY = env.HTTP_PROXY;
  const network = await createInstallerNetworking(undefined, undefined, env);
  try {
    const onlyEnv = await runJava([source, "http://fixture.invalid"], env);
    assert.match(onlyEnv, /SELECTED=DIRECT/);
    assert.equal(requests, 0);
    const mapped = await runJava(
      [...network.args, source, "http://fixture.invalid", "download"],
      network.env
    );
    assert.match(mapped, /SELECTED=HTTP/);
    assert.match(mapped, /JVM_PROXY_OK/);
    assert.equal(requests, 1);
    assert.doesNotMatch(JSON.stringify(network.args), /jvm:|secret/);
  } finally {
    await network.close();
    await proxy.close();
    await rm(root, { recursive: true, force: true });
  }
});
