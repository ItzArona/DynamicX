import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { writeRuntimeEvidence } from "../apps/server/src/runtime-server/evidence.js";
import { planRuntimeScenario } from "../apps/server/src/runtime-server/runner.js";
import { RehearsalRecorder } from "../apps/server/src/rehearsal/recording.js";
import { DEFAULT_LIMITS } from "../apps/server/src/rehearsal/validation.js";
import type { ProtocolEvent, JsonObject } from "../apps/server/src/rehearsal/types.js";

function recorder() {
  const runId = randomUUID(), events: ProtocolEvent[] = [];
  const summary: any = { runId, recording: { eventCount: 0, storedBytes: 0, droppedEvents: 0 }, observationCompleteness: { status: "pending", reasons: [] } };
  const recorder = new RehearsalRecorder({ writeEvent: async (event: ProtocolEvent) => { events.push(event); } } as any, summary, DEFAULT_LIMITS);
  let sequence = 0;
  const write = async (tick: number, phase: ProtocolEvent["phase"], type: ProtocolEvent["type"], payload: JsonObject) => {
    const result = await recorder.emit({ protocolVersion: 1, runId, requestId: `request-${sequence + 1}`, sequence: ++sequence, tick, phase, type, payload });
    assert.equal(result.accepted, true, `recording accepted event ${sequence}`);
  };
  return { events, summary, recorder, write };
}

test("256 real-style command results and 128 position samples stay below each recorder event limit", async () => {
  const f = recorder();
  await writeRuntimeEvidence(f.write, 0, "initial", "keyframe", { source: "bedrock-native", runtimeTick: 100 });
  const commands = Array.from({ length: 256 }, (_, index) => ({ command: `setblock ${index} 4 0 stone`, tick: 100 + Math.floor(index / 16), index, succeeded: true, successCount: 1, messages: [{ messageId: "commands.setblock.success", params: ["x".repeat(256)] }] }));
  for (const command of commands) await writeRuntimeEvidence(f.write, command.tick - 100, "tick-boundary", "observation", command);
  const blocks = Array.from({ length: 64 }, (_, x) => ({ x, y: 4, z: 0, tick: 120, typeName: "minecraft:stone", states: {} }));
  const payload = { source: "bedrock-native", startTick: 100, endTick: 120, observedTicks: 20, commandResults: commands, observations: [0, 20].map(tickOffset => ({ tickOffset, actualTickOffset: tickOffset, tick: 100 + tickOffset, blocks })) };
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) > DEFAULT_LIMITS.maxEventBytes);
  await writeRuntimeEvidence(f.write, 20, "final", "keyframe", payload);
  f.recorder.finish();
  assert.equal(f.summary.recording.droppedEvents, 0);
  assert.equal(f.summary.observationCompleteness.status, "complete");
  assert.equal(f.events.filter(event => Array.isArray((event.payload as JsonObject).observations)).length, 128);
  assert.equal((f.events.at(-1)!.payload as JsonObject).commandResults, undefined);
  assert.equal((f.events.at(-1)!.payload as JsonObject).commandResultsCount, 256);
  assert.ok(f.events.every(event => Buffer.byteLength(JSON.stringify(event)) <= DEFAULT_LIMITS.maxEventBytes));
});

test("large individual raw output is retained losslessly in bounded fragments", async () => {
  const f = recorder();
  const raw = { source: "java-rcon", command: "data get block 0 4 0", output: "x".repeat(250000), success: null };
  await writeRuntimeEvidence(f.write, 0, "initial", "keyframe", { source: "java-rcon" });
  await writeRuntimeEvidence(f.write, 1, "tick-boundary", "observation", raw);
  await writeRuntimeEvidence(f.write, 2, "final", "keyframe", { source: "java-rcon", observedTicks: 2 });
  f.recorder.finish();
  const fragments = f.events.map(event => (event.payload as any).evidenceFragment).filter(Boolean).sort((a, b) => a.index - b.index);
  const bytes = Buffer.concat(fragments.map(item => Buffer.from(item.data, "base64")));
  assert.deepEqual(JSON.parse(bytes.toString("utf8")), raw);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), fragments[0].sha256);
  assert.equal(f.summary.recording.droppedEvents, 0);
});

test("native command UTF-8 and complete request limits are checked before world preparation", () => {
  const project: any = { blocks: [] };
  const context = (kind: string, commands: unknown[]) => ({ profile: { kind }, input: { candidateOperations: [], scenario: { ticks: 20, commands, observe: [] } } }) as any;
  assert.throws(() => planRuntimeScenario(context("bedrock-ll", [{ command: "say " + "\u4e00".repeat(1400) }]), project), /4096/);
  assert.throws(() => planRuntimeScenario(context("bedrock-ll", Array.from({ length: 256 }, () => ({ command: "say " + "x".repeat(300) }))), project), /64 KiB/);
  assert.equal(planRuntimeScenario(context("bedrock-ll", Array.from({ length: 256 }, (_, x) => ({ command: `setblock ${x} 4 0 stone` }))), project).commands.length, 256);
  assert.equal(planRuntimeScenario(context("java", [{ command: "say " + "x".repeat(5000) }]), project).commands.length, 1);
});
