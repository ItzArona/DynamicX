import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  RehearsalError,
  RehearsalManager,
  createMockRunner,
  type EmitResult,
  type OpenOptions,
  type ProtocolEvent,
  type RunRequest,
  type RunnerContext,
  type RunSummary,
} from "../../apps/server/src/rehearsal/index.js";
import { createRehearsalFixture, eventually } from "./rehearsal-fixtures.js";

export function requestFor(
  project: Awaited<ReturnType<typeof createRehearsalFixture>>["project"],
  ticks = 2
): RunRequest {
  return {
    profileId: "mock-v1",
    projectId: project.id,
    expectedUpdatedAt: project.updatedAt,
    projectSnapshot: project,
    candidateOperations: [
      {
        type: "block_set",
        pos: [2, 64, 0],
        block: { name: "minecraft:stone", states: {} },
      },
    ],
    scenario: {
      ticks,
      sourceMode: "constructed-project",
      inputs: [{ tick: 1, action: "mock-marker" }],
    },
  };
}

export async function openFixture(
  t: TestContext,
  options: Omit<OpenOptions, "dataRoot"> = {}
) {
  const fixture = await createRehearsalFixture();
  let manager: RehearsalManager;
  try {
    manager = await RehearsalManager.open({
      dataRoot: fixture.dataRoot,
      runner: createMockRunner(),
      ...options,
    });
  } catch (error) {
    await fixture.cleanup();
    throw error;
  }
  t.after(async () => {
    try {
      await manager.close();
      await fixture.assertOriginalUnchanged();
    } finally {
      await fixture.cleanup();
    }
  });
  return { ...fixture, manager, request: requestFor(fixture.project) };
}

export function rehearsalCode(code: string) {
  return (error: unknown): boolean => {
    assert(
      error instanceof RehearsalError,
      "Expected a structured RehearsalError."
    );
    assert.equal(error.code, code);
    return true;
  };
}

export function eventFor(
  context: RunnerContext,
  sequence: number,
  tick = 0,
  phase: ProtocolEvent["phase"] = "initial",
  type: ProtocolEvent["type"] = "keyframe"
): ProtocolEvent {
  return {
    protocolVersion: 1,
    runId: context.runId,
    requestId: "qa-" + sequence,
    sequence,
    tick,
    phase,
    type,
    payload:
      type === "delta"
        ? { changes: [{ key: "mockTick", before: tick - 1, after: tick }] }
        : { kind: "mock-metadata-only", mockTick: tick },
  };
}

export async function completeSyntheticRun(
  context: RunnerContext
): Promise<EmitResult[]> {
  await context.phase("loading");
  await context.phase("running");
  const results = [await context.emit(eventFor(context, 1))];
  await context.phase("collecting");
  results.push(await context.emit(eventFor(context, 2, 0, "final")));
  return results;
}

export async function terminalRun(
  manager: RehearsalManager,
  runId: string
): Promise<RunSummary> {
  await eventually(
    () => manager.inspect(runId),
    (summary) =>
      ["completed", "failed", "cancelled", "interrupted"].includes(
        summary.executionStatus
      ),
    "terminal run " + runId
  );
  // A terminal snapshot can become visible while its small persistence queue is still flushing.
  // Idempotent terminal cancellation waits for that queue without changing the result.
  return manager.cancel(runId);
}

export function runPath(
  dataRoot: string,
  runId: string,
  ...parts: string[]
): string {
  return join(dataRoot, "rehearsals", runId, ...parts);
}

export async function readTask(
  dataRoot: string,
  runId: string
): Promise<RunSummary> {
  return JSON.parse(
    await readFile(runPath(dataRoot, runId, "task.json"), "utf8")
  ) as RunSummary;
}
