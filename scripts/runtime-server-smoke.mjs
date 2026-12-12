// Opt-in real BDS acceptance: DYNAMICX_RUNTIME_SMOKE=1, DYNAMICX_RUNTIME_SMOKE_SOURCE,
// DYNAMICX_RUNTIME_SMOKE_DLL, DYNAMICX_ENGINE. Run: node scripts/runtime-server-smoke.mjs.
// The source installation is read-only; the DLL is replaced only in a disposable source fixture.
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tsImport } from "tsx/esm/api";

if (process.env.DYNAMICX_RUNTIME_SMOKE !== "1") {
  console.log("SKIP real dedicated-server smoke; set DYNAMICX_RUNTIME_SMOKE=1 and explicit source/DLL/engine paths.");
  process.exit(0);
}
const required = name => {
  if (!process.env[name]) throw new Error(`Required opt-in environment: ${name}`);
  return realpath(process.env[name]);
};
const source = await required("DYNAMICX_RUNTIME_SMOKE_SOURCE");
const dll = await required("DYNAMICX_RUNTIME_SMOKE_DLL");
const engine = await required("DYNAMICX_ENGINE");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = resolve(process.env.DYNAMICX_RUNTIME_SMOKE_OUTPUT ?? join(root, "target/delivery/bedrock"));
const version = process.env.DYNAMICX_RUNTIME_SMOKE_VERSION ?? "1.26.60.6";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const sourceFiles = ["dynamicx-bedrock-runtime.json", "server.properties", "mods/LeviLamina/config/Config.json"];
const originals = new Map(await Promise.all(sourceFiles.map(async name => [name, await readFile(join(source, name))])));
const nativeSha256 = hash(await readFile(dll));
if (process.env.DYNAMICX_RUNTIME_SMOKE_DLL_SHA256)
  assert.equal(nativeSha256, process.env.DYNAMICX_RUNTIME_SMOKE_DLL_SHA256.toLowerCase(), "exact native observer digest");
const scratch = await mkdtemp(join(tmpdir(), "dynamicx-backend-smoke-"));
const copiedSource = join(scratch, "source");
const data = join(scratch, "data");
let service;
let final;
let accepted = false;
let summary;
await mkdir(output, { recursive: true });
try {
  const omit = new Set(["worlds", "world", "logs", "crashdumps", "backups", ".cache", ".git"]);
  await cp(source, copiedSource, { recursive: true, filter: path => path === source || !omit.has(basename(path).toLowerCase()) });
  await cp(dll, join(copiedSource, "mods/DynamicXBedrockRehearsal/DynamicXBedrockRehearsal.dll"));
  process.env.DYNAMICX_ENGINE = engine;
  process.env.DYNAMICX_RES_ROOT = join(scratch, "res");
  const { Service } = await tsImport("../apps/server/src/service.ts", import.meta.url);
  service = new Service(root, data, 0, { sources: [copiedSource], startupTimeoutMs: 90000 });
  await service.init();
  const project = (await service.call("project_create", { name: "Real runtime world import", version })).project;
  const before = structuredClone(project);
  project.blocks = [
    ...[0, 1, 2].map(x => ({ pos: [x, 4, 0], name: "minecraft:stone", states: {} })),
    { pos: [3, 4, 0], name: "minecraft:repeating_command_block", states: { facing_direction: 1, conditional_bit: false }, nbt: {
      id: { type: "string", value: "CommandBlock" }, Command: { type: "string", value: "setblock 2 4 0 gold_block" },
      auto: { type: "byte", value: 1 }, TrackOutput: { type: "byte", value: 1 }, TickDelay: { type: "int", value: 0 },
      ExecuteOnFirstTick: { type: "byte", value: 1 }, powered: { type: "byte", value: 0 }, conditionMet: { type: "byte", value: 0 },
      SuccessCount: { type: "int", value: 0 }, Version: { type: "int", value: 1 },
    } },
  ];
  await service.store.commit(before, project);
  const snapshot = await service.store.get(project.id);
  const start = Date.now();
  const run = (await service.call("dry_run", { projectId: project.id, expectedUpdatedAt: snapshot.updatedAt,
    ticks: 20, wait: false, commands: [
      { tick: 1, command: "setblock 1 4 0 diamond_block" }, { tick: 19, command: "setblock 0 4 0 emerald_block" },
    ], observe: [0, 1, 2, 3].map(x => [x, 4, 0]),
  })).result;
  const promptReturnMs = Date.now() - start;
  assert.ok(promptReturnMs < 10000, "wait=false returns before real server execution completes");
  assert.equal(typeof run.runId, "string");
  assert.equal((await service.call("project_stats", { projectId: project.id })).result.blockCount, 4);
  let previous;
  const deadline = Date.now() + 180000;
  do {
    final = (await service.call("dry_run_inspect", { projectId: project.id, runId: run.runId, limit: 100 })).result;
    if (previous !== final.executionStatus) { console.log("runtime phase", final.executionStatus); previous = final.executionStatus; }
    if (Date.now() >= deadline) throw new Error("Real server acceptance deadline reached");
    if (!["completed", "failed", "cancelled", "interrupted"].includes(final.executionStatus))
      await new Promise(done => setTimeout(done, 250));
  } while (!["completed", "failed", "cancelled", "interrupted"].includes(final.executionStatus));
  await service.rehearsal.wait(run.runId);
  final = (await service.call("dry_run_inspect", { projectId: project.id, runId: run.runId, limit: 100 })).result;
  await writeFile(join(output, "result.json"), JSON.stringify({ promptReturnMs, ...final }, null, 2));
  assert.equal(final.executionStatus, "completed", JSON.stringify(final.error));
  assert.equal(final.fidelity, "runtime");
  assert.equal(final.authoritative, false);
  assert.equal(final.simulatedTicks, 0);
  assert.ok(final.observedTicks >= 20);
  assert.equal(final.verdict, "inconclusive");
  assert.equal(final.commands.length, 2);
  assert.ok(final.commands.every(command => command.success === true));
  const terminal = final.trace.filter(event => event.event === "block_observation" && event.phase === "final");
  for (const [x, name] of [[0, "emerald_block"], [1, "diamond_block"], [2, "gold_block"]])
    assert.ok(terminal.some(block => block.pos.join(",") === `${x},4,0` && block.block === `minecraft:${name}`), `terminal ${name}: injected command or imported NBT actually executed`);
  assert.ok(final.trace.some(event => event.event === "block_observation" && event.tickOffset === 0 && event.phase === "initial"));
  assert.ok(!terminal.some(event => event.tickOffset === 0), "start samples never masquerade as final samples");
  assert.ok(final.trace.every(event => event.power === undefined));
  assert.ok(final.trace.filter(event => event.event === "block_observation").every(event => Number.isSafeInteger(event.runtimeTick) && Number.isFinite(Date.parse(event.receivedAt))));
  const finalEvent = final.events.find(event => event.phase === "final");
  const cleanup = finalEvent.payload.cleanup;
  assert.equal(cleanup.cleaned, true);
  assert.equal(cleanup.exitCode, 0);
  assert.equal(cleanup.forced, false);
  assert.equal(finalEvent.payload.isolation.networkSandbox, false);
  assert.equal(finalEvent.payload.isolation.hostSecuritySandbox, false);
  assert.deepEqual(await service.store.get(project.id), snapshot);
  await service.close();
  const restarted = new Service(root, data, 0, { sources: [] });
  try {
    await restarted.init();
    const retained = (await restarted.call("dry_run_inspect", { projectId: project.id, runId: run.runId })).result;
    assert.equal(retained.executionStatus, "completed");
    assert.deepEqual(retained.events, final.events);
    assert.equal(retained.observedTicks, final.observedTicks);
  } finally { await restarted.close(); }
  summary = { acceptance: "real-service-world-import-command-natural-ticks-cleanup-retained-evidence", runId: run.runId,
    version, nativeSha256, observedTicks: final.observedTicks, commands: final.commands.length, commandsSucceeded: final.summary.commandsSucceeded,
    terminalSamples: terminal.length, initialSampleCorrectlyLabeled: true, worldNbtNaturalExecution: true,
    projectUnchanged: true, restartEvidenceRetained: true, promptReturnMs, cleanup,
    networkSandbox: false, hostSecuritySandbox: false, evidence: output,
  };
  accepted = true;
} finally {
  await service?.close();
  try {
    for (const [name, bytes] of originals) assert.deepEqual(await readFile(join(source, name)), bytes, `source must remain byte-identical: ${name}`);
  } finally { await rm(scratch, { recursive: true, force: true, maxRetries: 3 }); }
}
if (accepted) {
  summary.sourceUnchanged = true;
  summary.sourceSha256 = Object.fromEntries([...originals].map(([name, bytes]) => [name, hash(bytes)]));
  summary.resultSha256 = hash(await readFile(join(output, "result.json")));
  await writeFile(join(output, "acceptance.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify(summary));
}
