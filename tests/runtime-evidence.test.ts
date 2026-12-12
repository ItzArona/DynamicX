import test from "node:test";
import assert from "node:assert/strict";
import { inspectDryRun } from "../apps/server/src/dry-run.js";

test("nested native samples retain initial, intermediate and final phases and actual engine ticks", async () => {
  const receivedAt = "2026-12-12T18:00:00.000Z";
  const manager = {
    inspect: async () => ({
      projectId: "p",
      executionStatus: "completed",
      recording: { droppedEvents: 0 },
      observationCompleteness: { reasons: [] },
    }),
    readInput: async () => ({
      expectedUpdatedAt: receivedAt,
      scenario: { ticks: 20 },
    }),
    readLogs: async () => ({ entries: [] }),
    readEvents: async () => ({
      hasMore: false,
      nextAfterSequence: 1,
      events: [
        {
          phase: "final",
          tick: 20,
          sequence: 1,
          payload: {
            source: "bedrock-native",
            startTick: 100,
            receivedAt,
            observations: [0, 10, 20].map((offset) => ({
              tickOffset: offset,
              actualTickOffset: offset,
              tick: 100 + offset,
              blocks: [
                {
                  x: 0,
                  y: 4,
                  z: 0,
                  tick: 100 + offset,
                  typeName: "minecraft:stone",
                },
              ],
            })),
          },
        },
      ],
    }),
  };
  const result = await inspectDryRun(manager as any, "p", "run");
  assert.deepEqual(
    result.trace.map((item) => item.phase),
    ["initial", "intermediate", "final"]
  );
  assert.deepEqual(
    result.trace.map((item) => item.tick),
    [0, 10, 20]
  );
  assert.deepEqual(
    result.trace.map((item) => item.runtimeTick),
    [100, 110, 120]
  );
  assert.ok(
    result.trace.every(
      (item) => item.receivedAt === receivedAt && item.timestamp === undefined
    )
  );
  assert.match(
    result.warnings.join(" "),
    /not an OS security or outbound-network sandbox/
  );
});
