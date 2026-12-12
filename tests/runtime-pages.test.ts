import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { openFixture, terminalRun } from "./support/rehearsal-api.js";
import { writeRuntimeEvidence } from "../apps/server/src/runtime-server/evidence.js";
import { inspectDryRun } from "../apps/server/src/dry-run.js";
import { RehearsalManager } from "../apps/server/src/rehearsal/index.js";
import type {
  JsonObject,
  ProtocolEvent,
  RehearsalRunner,
} from "../apps/server/src/rehearsal/types.js";

test("paginated inspect retains oversized block identity/phase and every raw evidence fragment across restart", async (t) => {
  const raw = {
    dimension: 0,
    x: 0,
    y: 4,
    z: 0,
    tick: 120,
    typeName: "minecraft:chest",
    nbt: "x".repeat(100000),
  };
  const runner: RehearsalRunner = {
    kind: "mock",
    async run(context) {
      let sequence = 0;
      const write = async (
        tick: number,
        phase: ProtocolEvent["phase"],
        type: ProtocolEvent["type"],
        payload: JsonObject
      ) => {
        const result = await context.emit({
          protocolVersion: 1,
          runId: context.runId,
          requestId: `page-${sequence + 1}`,
          sequence: ++sequence,
          tick,
          phase,
          type,
          payload,
        });
        assert.equal(result.accepted, true);
      };
      await context.phase("loading");
      await context.phase("running");
      await writeRuntimeEvidence(write, 0, "initial", "keyframe", {
        source: "bedrock-native",
        runtimeTick: 100,
      });
      await context.phase("collecting");
      await writeRuntimeEvidence(write, 20, "final", "keyframe", {
        source: "bedrock-native",
        startTick: 100,
        endTick: 120,
        observedTicks: 20,
        observations: [
          { tick: 120, tickOffset: 20, actualTickOffset: 20, blocks: [raw] },
        ],
      });
    },
  };
  const f = await openFixture(t, { runner, limits: { maxPageSize: 1 } });
  f.request.scenario = { ticks: 20 };
  const run = await f.manager.start(f.request);
  assert.equal(
    (await terminalRun(f.manager, run.runId)).executionStatus,
    "completed"
  );
  const events: ProtocolEvent[] = [],
    trace: Record<string, unknown>[] = [];
  let afterSequence = 0;
  for (let count = 0; count < 20; count++) {
    const page = await inspectDryRun(f.manager, f.project.id, run.runId, {
      afterSequence,
      limit: 1,
    });
    assert.equal(page.events.length, 1);
    events.push(...page.events);
    trace.push(...page.trace);
    if (!page.hasMore) break;
    assert.ok(page.nextAfterSequence! > afterSequence);
    afterSequence = page.nextAfterSequence!;
  }
  assert.equal(events[0].phase, "initial");
  assert.equal(events.at(-1)!.phase, "final");
  assert.equal(
    events.length,
    (await f.manager.inspect(run.runId)).recording.eventCount
  );
  const block = trace.find((item) => item.event === "block_observation")!;
  assert.ok(block);
  assert.deepEqual(block.pos, [0, 4, 0]);
  assert.equal(block.block, "minecraft:chest");
  assert.equal(block.phase, "final");
  assert.equal(block.runtimeTick, 120);
  assert.equal(block.tick, 20);
  assert.equal(block.rawEvidenceStatus, "fragmented");
  assert.equal(block.nbt, undefined);
  const fragments = events
    .map((event) => (event.payload as any).evidenceFragment)
    .filter(Boolean)
    .sort((a, b) => a.index - b.index);
  const bytes = Buffer.concat(
    fragments.map((item) => Buffer.from(item.data, "base64"))
  );
  assert.deepEqual(JSON.parse(bytes.toString()).observations[0].blocks[0], raw);
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    (block.evidenceReference as any).sha256
  );
  await f.manager.close();
  const restarted = await RehearsalManager.open({
    dataRoot: f.dataRoot,
    runner,
    limits: { maxPageSize: 1 },
  });
  try {
    const retained = await inspectDryRun(restarted, f.project.id, run.runId, {
      afterSequence: Number(block.eventSequence) - 1,
      limit: 1,
    });
    assert.deepEqual(retained.trace[0], block);
  } finally {
    await restarted.close();
  }
});
