import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { JavaResources } from "../apps/server/src/java-resources.js";
import { Resources } from "../apps/server/src/resources.js";
import { OnboardingManager } from "../apps/server/src/onboarding.js";
import { targetInfo } from "../apps/server/src/types.js";
import { zipSync } from "fflate";
import { createHash } from "node:crypto";

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "dynamicx-java-transaction-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const data = join(root, "data");
  const resources = new Resources(root, data);
  await resources.init();
  return { root, data, resources, java: resources.java };
}

async function client(root: string, name: string, version = "1.21.1") {
  const source = join(root, name);
  await mkdir(join(source, "assets/minecraft/blockstates"), { recursive: true });
  await writeFile(join(source, "version.json"), JSON.stringify({
    id: version, world_version: targetInfo(version).dataVersion,
  }));
  await writeFile(join(source, `assets/minecraft/blockstates/${name}.json`),
    JSON.stringify({ variants: { "": { model: "minecraft:block/stone" } } }));
  return source;
}

async function mod(root: string, name: string) {
  const source = join(root, name);
  await mkdir(join(source, "META-INF"), { recursive: true });
  await writeFile(join(source, "META-INF/neoforge.mods.toml"), `
modLoader="javafml"
loaderVersion="[4,)"
[[mods]]
modId="${name}"
version="1.0"
[[dependencies.${name}]]
modId="minecraft"
versionRange="[1.21.1]"
`);
  return source;
}

type Internals = { save(): Promise<void>; registry: Map<string, { id: string; source: string }> };
const internal = (java: JavaResources) => java as unknown as Internals;

async function assertRegistry(data: string, java: JavaResources) {
  const packs = JSON.parse(await readFile(join(data, "java-resources.json"), "utf8"));
  assert.deepEqual(packs.map((p: any) => p.id).sort(), [...internal(java).registry.keys()].sort());
  for (const pack of packs) assert.ok(existsSync(join(data, "java-resources", pack.id)), pack.id);
  assert.deepEqual((await readdir(data)).filter((name) => name.endsWith(".tmp")), []);
  assert.deepEqual((await readdir(join(data, "java-resources"))).sort(), packs.map((p: any) => p.id).sort());
  return packs;
}

test("direct concurrent imports serialize the entire registry mutation and save", async (t) => {
  const { root, data, java } = await fixture(t);
  const first = await client(root, "first");
  const second = await client(root, "second");
  const otherVersion = await client(root, "other", "1.20.1");
  const modSource = await mod(root, "fixturemod");
  const entered = gate(), release = gate();
  const target = internal(java), save = target.save.bind(java);
  let calls = 0;
  t.mock.method(target, "save", async () => {
    calls++;
    if (calls === 1) { entered.release(); await release.promise; }
    await save();
  });
  const pending = java.import("1.21.1", first);
  await entered.promise;
  const followers = [java.import("1.21.1", second), java.import("1.20.1", otherVersion), java.import("1.21.1", modSource, "mod")];
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1, "followers must not mutate/save while the first transaction is suspended");
    assert.equal(target.registry.size, 1);
  } finally { release.release(); }
  await Promise.all([pending, ...followers]);
  const packs = await assertRegistry(data, java);
  assert.equal(packs.length, 3);
  assert.equal((await java.availability("1.21.1", "minecraft:second")).available, true);
  assert.equal((await java.availability("1.21.1", "minecraft:first")).available, false);
  const restarted = new JavaResources(root, data);
  await restarted.init();
  assert.equal((await restarted.availability("1.21.1", "minecraft:second")).available, true);
});

test("failed save rolls back before a queued direct replacement can commit", async (t) => {
  const { root, data, java } = await fixture(t);
  const old = await java.import("1.21.1", await client(root, "original"));
  const rejected = await client(root, "rejected");
  const replacement = await client(root, "replacement");
  const target = internal(java), save = target.save.bind(java);
  const entered = gate(), release = gate();
  let calls = 0;
  t.mock.method(target, "save", async () => {
    if (++calls === 1) {
      entered.release(); await release.promise;
      throw new Error("injected registry publication failure");
    }
    assert.ok(target.registry.has(old.id) || target.registry.size === 1);
    await save();
  });
  const failure = assert.rejects(java.import("1.21.1", rejected), /injected registry/);
  await entered.promise;
  const follower = java.import("1.21.1", replacement);
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1);
    const onDisk = JSON.parse(await readFile(join(data, "java-resources.json"), "utf8"));
    assert.equal(onDisk[0].id, old.id);
    assert.ok(existsSync(join(data, "java-resources", old.id)));
  } finally { release.release(); }
  await failure;
  const committed = await follower;
  const packs = await assertRegistry(data, java);
  assert.deepEqual(packs.map((p: any) => p.id), [committed.id]);
  assert.equal((await java.availability("1.21.1", "minecraft:replacement")).available, true);
});

test("onboarding direct Java import shares the registry transaction queue with other callers", async (t) => {
  const { root, data, resources, java } = await fixture(t);
  const entered = gate(), release = gate(), onboardingQueued = gate();
  const target = internal(java), save = target.save.bind(java);
  let calls = 0;
  t.mock.method(target, "save", async () => {
    if (++calls === 1) { entered.release(); await release.promise; }
    await save();
  });
  const direct = java.import("1.21.1", await client(root, "direct"));
  await entered.promise;
  const jar = Buffer.from(zipSync({
    "version.json": Buffer.from(JSON.stringify({ id: "1.20.1", world_version: targetInfo("1.20.1").dataVersion })),
    "assets/minecraft/blockstates/onboarded.json": Buffer.from('{"variants":{"":{"model":"minecraft:block/stone"}}}'),
  }));
  const importJava = java.import.bind(java);
  t.mock.method(java, "import", (...args: Parameters<JavaResources["import"]>) => {
    onboardingQueued.release();
    return importJava(...args);
  });
  const manager = new OnboardingManager(root, resources, () => {}, {
    proxy: "",
    transport: {
      async fetchJson(url) {
        return url.includes("version_manifest")
          ? { versions: [{ id: "1.20.1", url: "https://fixture.invalid/meta" }] }
          : { downloads: { client: { url: "https://fixture.invalid/client.jar" } } };
      },
      async downloadFile(_url, destination) {
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, jar);
        return { bytes: jar.length, sha1: createHash("sha1").update(jar).digest("hex"), sha256: createHash("sha256").update(jar).digest("hex") };
      },
    },
  });
  t.after(() => manager.close());
  const job = manager.startInstall({ version: "1.20.1" });
  try {
    await onboardingQueued.promise;
    assert.equal(calls, 1);
  } finally { release.release(); }
  await direct;
  await new Promise<void>((resolve, reject) => {
    const timer = setInterval(() => {
      const status = manager.getJob(job.id)!;
      if (status.status === "running") return;
      clearInterval(timer);
      if (status.status === "completed") resolve(); else reject(new Error(status.error));
    }, 5);
    timer.unref();
  });
  await manager.close();
  assert.equal((await assertRegistry(data, java)).length, 2);
});
