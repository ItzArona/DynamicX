import assert from "node:assert/strict";
import test from "node:test";
import {
  cancelRuntimeRun,
  inspectRuntimeRun,
  mergeRuntimePage,
  nextRuntimeCursor,
  redactRuntimeText,
  runtimeTerminal,
  startRuntimeRun,
} from "../apps/web/src/rehearsal-api.js";
import type { Project, RuntimeRun } from "../apps/web/src/types.js";

function page(overrides: Partial<RuntimeRun> = {}): RuntimeRun {
  return {
    runId: "run-1",
    projectId: "project-1",
    status: "running",
    executionStatus: "running",
    fidelity: "runtime",
    authoritative: false,
    ticks: 40,
    trace: [],
    commands: [],
    events: [],
    nextAfterSequence: null,
    hasMore: false,
    logs: {
      offset: 0,
      entries: [],
      nextOffset: null,
      hasMore: false,
      truncated: false,
    },
    ...overrides,
  };
}
const event = (sequence: number) => ({
  sequence,
  tick: 1,
  phase: "running",
  type: "observation",
  payload: {},
});
const command = (eventSequence: number) => ({
  eventSequence,
  tick: 1,
  event: "command",
  command: "data get block 0 64 0",
  output: "{Items:[]}",
});
const log = { at: "2026-12-13T00:00:00Z", text: "real log" };

test("runtime UI merges sequence pages without duplicating overlapping evidence or losing repeated commands", () => {
  const initial = page({
    events: [event(1), event(1)],
    commands: [command(1)],
    trace: [command(1)],
    logs: {
      offset: 0,
      entries: [log],
      nextOffset: null,
      hasMore: false,
      truncated: false,
    },
  });
  const first = mergeRuntimePage(null, initial);
  assert.equal(first.events.length, 1);
  const replayed = mergeRuntimePage(first, initial);
  assert.equal(replayed.commands.length, 1);
  assert.equal(replayed.logs.entries.length, 1);
  const overlap = page({
    events: [event(1), event(2)],
    commands: [command(1), command(2)],
    trace: [command(1), command(2)],
    logs: {
      offset: 0,
      entries: [log, log],
      nextOffset: null,
      hasMore: false,
      truncated: false,
    },
  });
  const merged = mergeRuntimePage(replayed, overlap);
  assert.deepEqual(
    merged.events.map((value) => value.sequence),
    [1, 2]
  );
  assert.deepEqual(
    merged.commands.map((value) => value.eventSequence),
    [1, 2]
  );
  assert.equal(merged.logs.entries.length, 2);
  assert.equal(merged.trace.length, 2);
});

test("runtime UI advances event and log cursors independently and never rewinds empty terminal pages", () => {
  const cursor = { afterSequence: 10, logOffset: 80 };
  const next = nextRuntimeCursor(
    cursor,
    page({
      events: [event(12)],
      nextAfterSequence: 12,
      logs: {
        offset: 80,
        entries: [log, log],
        nextOffset: null,
        hasMore: false,
        truncated: false,
      },
    })
  );
  assert.deepEqual(next, { afterSequence: 12, logOffset: 82 });
  assert.deepEqual(nextRuntimeCursor(next, page()), next);
  assert.deepEqual(
    nextRuntimeCursor(
      next,
      page({
        logs: {
          offset: 82,
          entries: [],
          nextOffset: 100,
          hasMore: true,
          truncated: false,
        },
      })
    ),
    { afterSequence: 12, logOffset: 100 }
  );
});

test("log-only pages do not erase a plugin's terminal game time or block coverage", () => {
  const final = page({
    executionStatus: "completed",
    observedTicks: 42,
    blockObservation: { status: "requested-terminal-samples" },
  });
  const merged = mergeRuntimePage(
    final,
    page({
      executionStatus: "completed",
      observedTicks: 0,
      blockObservation: { status: "pending" },
    })
  );
  assert.equal(merged.observedTicks, 42);
  assert.deepEqual(merged.blockObservation, final.blockObservation);
  assert.equal(
    mergeRuntimePage(merged, page({ runId: "new" })).observedTicks,
    0
  );
});

test("runtime UI bounds initial and appended evidence without inventing power values", () => {
  const entries = Array.from({ length: 1100 }, (_, index) => event(index + 1));
  const result = mergeRuntimePage(
    null,
    page({
      events: entries,
      commands: entries.map((value) => command(value.sequence)),
      trace: entries.map((value) => command(value.sequence)),
      logs: {
        offset: 0,
        entries: entries.map(() => log),
        nextOffset: null,
        hasMore: false,
        truncated: false,
      },
    })
  );
  assert.equal(result.events.length, 1000);
  assert.equal(result.trace.length, 1000);
  assert.equal(result.commands.length, 500);
  assert.equal(result.logs.entries.length, 500);
  assert.equal(result.logs.offset, 600);
  assert.equal(result.logs.truncated, true);
  assert.equal(result.traceTruncated, true);
  assert.ok(result.trace.every((value) => !("power" in value)));
  assert.equal(
    mergeRuntimePage(result, page({ runId: "other", projectId: "other" }))
      .events.length,
    0
  );
});

test("runtime UI terminal states distinguish completion from failed or cancelled execution", () => {
  for (const value of [
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ] as const)
    assert.equal(runtimeTerminal(value), true);
  for (const value of [
    "queued",
    "preparing",
    "starting",
    "loading",
    "running",
    "collecting",
  ] as const)
    assert.equal(runtimeTerminal(value), false);
});

test("runtime UI redacts labelled secrets while retaining raw NBT and ordinary command output", () => {
  const text =
    'token=ui-secret rcon.password=rcon-secret Authorization: Bearer auth-secret https://user:proxy-secret@proxy.test "sessionToken":"json-secret"\nItems: [{id:"minecraft:diamond",count:1}]';
  const redacted = redactRuntimeText(text);
  for (const secret of [
    "ui-secret",
    "rcon-secret",
    "auth-secret",
    "proxy-secret",
    "json-secret",
  ])
    assert.ok(!redacted.includes(secret));
  assert.ok(redacted.includes('Items: [{id:"minecraft:diamond",count:1}]'));
});

test("runtime API starts asynchronously, sends both cursors, cancels, and rejects legacy or foreign results", async () => {
  const requests: {
    path: string;
    body: Record<string, unknown>;
    header: string | null;
  }[] = [];
  let reply = page({ executionStatus: "queued", status: "queued" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    if (String(input) === "/api/session")
      return Response.json({ token: "fixture-session" });
    requests.push({
      path: String(input),
      body: JSON.parse(String(options?.body)),
      header: new Headers(options?.headers).get("X-DynamicX-UI"),
    });
    return Response.json({ result: reply });
  };
  try {
    const project = { id: "project-1", updatedAt: "revision-1" } as Project;
    await startRuntimeRun(project);
    assert.deepEqual(requests[0].body, {
      projectId: project.id,
      expectedUpdatedAt: project.updatedAt,
      ticks: 40,
      inputs: [],
      wait: false,
      includeEntities: false,
      requirePlugin: true,
    });
    const inspected = await inspectRuntimeRun(project.id, reply.runId, {
      afterSequence: 7,
      logOffset: 20,
    });
    assert.equal(inspected.logs.offset, 20);
    assert.deepEqual(requests[1].body, {
      projectId: project.id,
      runId: reply.runId,
      afterSequence: 7,
      logOffset: 20,
      limit: 100,
    });
    reply = page({ executionStatus: "completed", status: "completed" });
    assert.equal(
      (await cancelRuntimeRun(project.id, reply.runId)).executionStatus,
      "completed"
    );
    assert.deepEqual(requests[2].body, {
      projectId: project.id,
      runId: reply.runId,
    });
    assert.ok(
      requests.every((request) => request.header === "fixture-session")
    );
    reply = { ...reply, fidelity: "logic-subset" } as unknown as RuntimeRun;
    await assert.rejects(startRuntimeRun(project), /真实运行时/);
    reply = page({ projectId: "foreign-project" });
    await assert.rejects(
      inspectRuntimeRun(project.id, reply.runId, {
        afterSequence: 0,
        logOffset: 0,
      }),
      /本项目/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
