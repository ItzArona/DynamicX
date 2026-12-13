import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zipSync } from "fflate";
import { toolsByName } from "../apps/server/src/catalog.js";
import { dryRun } from "../apps/server/src/dry-run.js";
import type { RehearsalManager } from "../apps/server/src/rehearsal/manager.js";
import type { RuntimeProfile, RunnerContext } from "../apps/server/src/rehearsal/types.js";
import type { Project } from "../apps/server/src/types.js";
import { discoverRuntimes } from "../apps/server/src/runtime-server/config.js";
import { RuntimeInstance } from "../apps/server/src/runtime-server/instance.js";
import { JavaPlugin } from "../apps/server/src/runtime-server/java-plugin.js";
import { javaPluginName, validateBedrockPlugin } from "../apps/server/src/runtime-server/plugins.js";
import { planRuntimeScenario } from "../apps/server/src/runtime-server/runner.js";

// Protocol and metadata tests only. The opt-in acceptance scripts use real dedicated servers.
const signal = new AbortController().signal;
const session = "a".repeat(48);
const profile = {
  kind: "java", gameVersion: "1.21.1", loader: { name: "neoforge", version: "21.1.268" },
  observer: { name: "DynamicXJavaRehearsal", version: "1.0.0" },
} as RuntimeProfile;
const hello = {
  protocolVersion: 1, processId: 42, pluginName: profile.observer.name, pluginVersion: profile.observer.version,
  loader: "neoforge", loaderVersion: "21.1.268", gameVersion: "1.21.1", op: "hello",
  capabilities: { blockObservation: true, tickObservation: true, blockEntityNbt: true, stepping: false },
};
const encode = (data: object) => "DX1:" + Buffer.from(JSON.stringify({ sessionId: session, tick: 70, ...data })).toString("base64");

test("strict playback cannot start with only a Java RCON profile, including an explicitly selected profile", async () => {
  const schema = toolsByName.get("dry_run")!.schema;
  const args = { projectId: "ac37d133-f646-4dc7-85a4-4455e74b4724", ticks: 40, inputs: [], requirePlugin: true, wait: false };
  assert.equal(schema.parse(args).requirePlugin, true);
  assert.equal(schema.safeParse({ ...args, requirePlugin: "true" }).success, false);
  const legacy = { ...profile, id: "legacy", observer: { ...profile.observer, name: "Java RCON command observations" } };
  const project = { id: args.projectId, version: profile.gameVersion, blocks: [] } as unknown as Project;
  for (const profileId of [undefined, legacy.id]) {
    const manager = { profiles: [legacy] } as unknown as RehearsalManager;
    await assert.rejects(dryRun(project, { ...args, profileId }, manager), { code: "RUNTIME_PLUGIN_REQUIRED" });
  }
  const context = { profile: legacy, input: { candidateOperations: [], scenario: { requirePlugin: true } } } as unknown as RunnerContext;
  assert.throws(() => planRuntimeScenario(context, project), { code: "RUNTIME_PLUGIN_REQUIRED" });
});

test("Java mod handshake rejects vanilla output and mismatched process, session, loader, version and capabilities", async () => {
  for (const reply of ["The time is 70", "DX1:!!!!", encode({ ...hello, sessionId: "b".repeat(48) }),
    ...[{ processId: 41 }, { loader: "forge" }, { loaderVersion: "21.1.1" }, { gameVersion: "1.20.1" },
      { pluginName: "wrong" }, { pluginVersion: "0.0.0" }, { protocolVersion: 2 }, { capabilities: {} },
      { tick: -1 }, { op: "tick" }].map(overrides => encode({ ...hello, ...overrides }))]) {
    const plugin = new JavaPlugin({ command: async () => reply }, session);
    await assert.rejects(plugin.hello(profile, 42, signal), { code: "RUNTIME_IDENTITY_MISMATCH" });
  }
});

test("observations use the returned registry id, properties, SNBT and monotonic world time", async () => {
  const pos = { x: 2, y: 4, z: 0, dimension: 0 };
  const block = { ...pos, op: "block", tick: 72, typeName: "minecraft:chest", states: { facing: "north" }, nbt: '{id:"minecraft:chest"}' };
  const replies = [hello, { op: "tick", tick: 71 }, block, { ...block, x: 4 }, { op: "tick", tick: 69 }];
  const commands: string[] = [];
  const plugin = new JavaPlugin({ command: async cmd => { commands.push(cmd); return encode(replies.shift()!); } }, session);
  await plugin.hello(profile, 42, signal);
  assert.equal((await plugin.tick(signal)).tick, 71);
  const sample = await plugin.block(pos, signal);
  assert.equal(sample.typeName, block.typeName);
  assert.deepEqual(sample.states, block.states);
  assert.deepEqual(sample.blockEntity, { nbtPresent: true, output: block.nbt });
  assert.deepEqual(commands, ["dxrehearsal hello", "dxrehearsal tick", "dxrehearsal block 2 4 0"]);
  await assert.rejects(plugin.block(pos, signal), { code: "RUNTIME_IDENTITY_MISMATCH" });
  await assert.rejects(plugin.tick(signal), { code: "RUNTIME_IDENTITY_MISMATCH" });
});

test("Bedrock observer descriptor must match the installed loader and exact BDS build", () => {
  const meta = { name: "DynamicXBedrockRehearsal", entry: "DynamicXBedrockRehearsal.dll", version: "0.2.0", type: "native",
    extraInfo: { dynamicxLoaderVersion: "26.60.13", dynamicxProfile: "bedrock-bds-1.26.60.6-ll-26.60.13" } };
  const bytes = Buffer.from(JSON.stringify(meta));
  validateBedrockPlugin(bytes, "1.26.60.6", "26.60.13");
  assert.throws(() => validateBedrockPlugin(bytes, "1.26.62.1", "26.60.13"));
  assert.throws(() => validateBedrockPlugin(bytes, "1.26.60.6", "26.60.12"));
});

for (const [version, loader, loaderVersion] of [["1.21.1", "neoforge", "21.1.268"], ["1.20.1", "forge", "47.4.0"]]) {
  test(`metadata only: ${loader} stages a pinned matching JAR only in the private copy`, async t => {
    const root = await mkdtemp(join(tmpdir(), "dynamicx-plugin-test-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const source = join(root, "server"), lib = join(root, "native/java-rehearsal/build/libs");
    await mkdir(join(source, "libraries"), { recursive: true });
    await mkdir(lib, { recursive: true });
    await writeFile(join(source, "launcher"), "inert");
    await writeFile(join(source, "libraries/args.txt"), "fixture");
    await writeFile(join(source, "dynamicx-runtime.json"), JSON.stringify({ kind: "java", gameVersion: version, loader, loaderVersion,
      launch: { command: "launcher", args: ["@libraries/args.txt"] } }));
    const discover = () => discoverRuntimes({ root, sources: [source] });
    const fallback = (await discover()).runtimes[0];
    assert.equal(fallback.profile.observer.name, "Java RCON command observations");
    const name = javaPluginName(version);
    await writeFile(join(lib, name), "not a JAR");
    assert.match((await discover()).diagnostics.join(""), /INVALID_PLUGIN/);
    const neo = loader === "neoforge";
    const inert = Buffer.from("cafebabe00000000", "hex");
    const jar = zipSync({
      [neo ? "META-INF/neoforge.mods.toml" : "META-INF/mods.toml"]: Buffer.from('modLoader="javafml"\n[[mods]]\nmodId="dynamicx_rehearsal"\nversion="1.0.0"'),
      "dev/dynamicx/rehearsal/Observer.class": inert,
      [`dev/dynamicx/rehearsal/${neo ? "NeoForge" : "Forge"}Plugin.class`]: inert,
    });
    await writeFile(join(lib, name), jar);
    const discovered = await discover();
    assert.deepEqual(discovered.diagnostics, []);
    const runtime = discovered.runtimes[0];
    assert.equal(runtime.profile.observer.sha256, createHash("sha256").update(jar).digest("hex"));
    assert.notEqual(runtime.profile.id, fallback.profile.id);
    const instance = await RuntimeInstance.prepare(runtime, "metadata", { bytes: zipSync({ "level.dat": inert }) }, {}, signal, async () => {});
    try {
      assert.deepEqual(await readFile(join(instance.root, "mods", name)), Buffer.from(jar));
      await assert.rejects(readFile(join(source, "mods", name)), { code: "ENOENT" });
    } finally { await instance.stop(); }
  });
}
