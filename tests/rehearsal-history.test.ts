import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  RehearsalManager,
  createMockRunner,
  type RunnerContext,
  type RunSummary,
} from "../apps/server/src/rehearsal/index.js";
import { RehearsalStorage } from "../apps/server/src/rehearsal/storage.js";
import {
  createRehearsalFixture,
  gate,
  snapshotDirectory,
  within,
} from "./support/rehearsal-fixtures.js";
import {
  completeSyntheticRun,
  rehearsalCode,
  requestFor,
  runPath,
} from "./support/rehearsal-api.js";

// Mock metadata runs exercise persistence/admission only, never game acceptance.
async function allRuns(manager: RehearsalManager): Promise<RunSummary[]> {
  const runs: RunSummary[] = [];
  let offset = 0;
  while (true) {
    const page = await manager.list({ offset, limit: 2 });
    runs.push(...page.runs);
    if (!page.hasMore) return runs;
    assert.notEqual(page.nextOffset, null);
    assert(
      page.nextOffset! > offset,
      "Pagination must advance across evicted history."
    );
    offset = page.nextOffset!;
  }
}

test("completed history exceeds admission/cache bound, stays queryable byte-for-byte, and permits creation after reopen", async (t) => {
  const f = await createRehearsalFixture();
  const options = {
    dataRoot: f.dataRoot,
    limits: { maxRuns: 2 },
    runner: createMockRunner(),
  };
  let manager = await RehearsalManager.open(options);
  t.after(async () => {
    await manager.close();
    await f.cleanup();
  });
  const summaries: RunSummary[] = [];
  for (let i = 0; i < 7; i++) {
    const queued = await manager.start(requestFor(f.project, 0));
    const completed = await manager.wait(queued.runId);
    assert.equal(completed.executionStatus, "completed");
    summaries.push(completed);
    assert(
      (manager as any).runs.size <= 2,
      "Idle terminal objects have a bounded cache, not a lifetime limit."
    );
  }
  const expected = [...summaries].sort(
    (a, b) =>
      a.createdAt.localeCompare(b.createdAt) || a.runId.localeCompare(b.runId)
  );
  assert.deepEqual(await allRuns(manager), expected);
  const first = summaries[0];
  assert.deepEqual(await manager.inspect(first.runId), first);
  assert.equal(
    (await manager.readInput(first.runId)).inputHash,
    first.inputHash
  );
  const events = await manager.readEvents(first.runId, { limit: 1 });
  assert.equal(events.events[0].phase, "initial");
  assert.equal(events.hasMore, true);
  assert.equal(
    (
      await manager.readEvents(first.runId, {
        afterSequence: events.nextAfterSequence!,
        limit: 100,
      })
    ).events.at(-1)!.phase,
    "final"
  );
  await manager.readLogs(first.runId);
  assert.deepEqual(await manager.cancel(first.runId), first);
  await manager.close();
  const preserved = new Map<string, Record<string, string>>();
  for (const summary of summaries)
    preserved.set(
      summary.runId,
      await snapshotDirectory(runPath(f.dataRoot, summary.runId))
    );
  // Recovery must not call the legacy lifetime-bounded array listing helper.
  t.mock.method(RehearsalStorage.prototype, "listRunIds", async () => {
    throw new Error("legacy total-count listing is forbidden");
  });
  manager = await RehearsalManager.open(options);
  assert((manager as any).runs.size <= 2);
  assert.deepEqual(await allRuns(manager), expected);
  const next = await manager.start(requestFor(f.project, 0));
  assert.equal((await manager.wait(next.runId)).executionStatus, "completed");
  for (const summary of summaries)
    assert.deepEqual(
      await snapshotDirectory(runPath(f.dataRoot, summary.runId)),
      preserved.get(summary.runId)
    );
  await f.assertOriginalUnchanged();
});

test("admission counts only live queued/active owners, including terminal runners that have not settled", async (t) => {
  const f = await createRehearsalFixture();
  const entered = gate<RunnerContext>(),
    release = gate<void>();
  let calls = 0;
  const manager = await RehearsalManager.open({
    dataRoot: f.dataRoot,
    limits: { maxRuns: 2, maxQueuedRuns: 10 },
    runner: {
      kind: "mock",
      async run(context) {
        if (++calls === 1) {
          entered.resolve(context);
          await release.promise;
          return;
        }
        await completeSyntheticRun(context);
      },
    },
  });
  t.after(async () => {
    release.resolve();
    await manager.close();
    await f.cleanup();
  });
  const active = await manager.start(requestFor(f.project, 0));
  await within(entered.promise, "active owner");
  const queued = await manager.start(requestFor(f.project, 0));
  await assert.rejects(
    manager.start(requestFor(f.project, 0)),
    rehearsalCode("run_limit")
  );
  assert.equal(
    (await manager.cancel(queued.runId)).executionStatus,
    "cancelled"
  );
  const replacement = await manager.start(requestFor(f.project, 0));
  await manager.cancel(active.runId);
  await assert.rejects(
    manager.start(requestFor(f.project, 0)),
    rehearsalCode("run_limit")
  );
  assert.equal(
    calls,
    1,
    "Cancelled unsettled work retains ownership and queue serialization."
  );
  assert.equal(
    (await manager.inspect(replacement.runId)).executionStatus,
    "queued"
  );
  release.resolve();
  await manager.wait(active.runId);
  assert.equal(
    (await manager.wait(replacement.runId)).executionStatus,
    "completed"
  );
  for (let i = 0; i < 4; i++) {
    const run = await manager.start(requestFor(f.project, 0));
    await manager.wait(run.runId);
  }
  assert.equal(
    (await manager.inspect(queued.runId)).executionStatus,
    "cancelled"
  );
  assert.equal((await allRuns(manager)).length, 7);
  await f.assertOriginalUnchanged();
});

test("history cache leases share a single historical task while evidence checks write completeness", async (t) => {
  const f = await createRehearsalFixture();
  const manager = await RehearsalManager.open({
    dataRoot: f.dataRoot,
    limits: { maxRuns: 1 },
    runner: createMockRunner(),
  });
  t.after(async () => {
    await manager.close();
    await f.cleanup();
  });
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const run = await manager.start(requestFor(f.project, 0));
    await manager.wait(run.runId);
    ids.push(run.runId);
  }
  const entered = gate<void>(),
    release = gate<void>();
  const readTask = RehearsalStorage.prototype.readTask;
  let loads = 0;
  t.mock.method(
    RehearsalStorage.prototype,
    "readTask",
    async function (this: RehearsalStorage, id: string) {
      if (id === ids[0]) {
        loads++;
        entered.resolve();
        await release.promise;
      }
      return readTask.call(this, id);
    }
  );
  const first = manager.inspect(ids[0]);
  await within(entered.promise, "lazy history read");
  const second = manager.readInput(ids[0]);
  await manager.inspect(ids[2]);
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(
    loads,
    1,
    "Concurrent historical readers share one managed task and write tail."
  );
  await rm(runPath(f.dataRoot, ids[0], "records", "000000000001.json"));
  assert.equal(
    (await manager.readEvents(ids[0])).observationCompleteness.status,
    "incomplete"
  );
  await manager.inspect(ids[2]);
  await manager.inspect(ids[1]);
  assert(
    (await manager.inspect(ids[0])).observationCompleteness.reasons.includes(
      "record-segment-missing"
    )
  );
  assert((manager as any).runs.size <= 1);
});

test("recovery above the admission cap preserves legacy unfinished/unpublished records and interrupts only committed work", async (t) => {
  const f = await createRehearsalFixture();
  let manager = await RehearsalManager.open({
    dataRoot: f.dataRoot,
    limits: { maxRuns: 1 },
    runner: createMockRunner(),
  });
  t.after(async () => {
    await manager.close();
    await f.cleanup();
  });
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const run = await manager.start(requestFor(f.project, 0));
    await manager.wait(run.runId);
    ids.push(run.runId);
  }
  await manager.close();
  const taskPath = runPath(f.dataRoot, ids[0], "task.json");
  const task = JSON.parse(await readFile(taskPath, "utf8"));
  task.executionStatus = "running";
  task.observationCompleteness.status = "pending";
  await writeFile(taskPath, JSON.stringify(task));
  const orphan = runPath(f.dataRoot, randomUUID());
  await mkdir(orphan);
  await writeFile(join(orphan, "input.json"), "legacy unpublished input bytes");
  const original = await snapshotDirectory(orphan);
  manager = await RehearsalManager.open({
    dataRoot: f.dataRoot,
    limits: { maxRuns: 1 },
    runner: createMockRunner(),
  });
  assert.equal((await manager.inspect(ids[0])).executionStatus, "interrupted");
  assert(
    (await manager.inspect(ids[0])).observationCompleteness.reasons.includes(
      "process-restarted"
    )
  );
  const next = await manager.start(requestFor(f.project, 0));
  await manager.wait(next.runId);
  assert.deepEqual(await snapshotDirectory(orphan), original);
  assert.equal((await allRuns(manager)).length, 4);
});

test("repeated queued cancellation while an active runner is gated does not grow queue tombstones", async (t) => {
  const f = await createRehearsalFixture(),
    entered = gate<void>(),
    release = gate<void>();
  const manager = await RehearsalManager.open({
    dataRoot: f.dataRoot,
    limits: { maxRuns: 2 },
    runner: {
      kind: "mock",
      async run() {
        entered.resolve();
        await release.promise;
      },
    },
  });
  t.after(async () => {
    release.resolve();
    await manager.close();
    await f.cleanup();
  });
  const active = await manager.start(requestFor(f.project, 0));
  await entered.promise;
  const cancelled: string[] = [];
  for (let i = 0; i < 8; i++) {
    const queued = await manager.start(requestFor(f.project, 0));
    await manager.cancel(queued.runId);
    cancelled.push(queued.runId);
    assert.equal((manager as any).queue.length, 0);
    assert(
      (manager as any).runs.size <= 3,
      "At most one active owner and two idle history objects."
    );
  }
  for (const id of cancelled)
    assert.equal((await manager.inspect(id)).executionStatus, "cancelled");
  assert.equal(
    (await manager.inspect(active.runId)).executionStatus,
    "starting"
  );
});

test("unsaved terminal evidence is never evicted; transient disk failure recovers without permanent capacity exhaustion", async (t) => {
  const f = await createRehearsalFixture();
  const manager = await RehearsalManager.open({
    dataRoot: f.dataRoot,
    limits: { maxRuns: 1 },
    runner: createMockRunner(),
  });
  t.after(async () => {
    await manager.close();
    await f.cleanup();
  });
  const writeTask = RehearsalStorage.prototype.writeTask;
  let broken = true;
  t.mock.method(
    RehearsalStorage.prototype,
    "writeTask",
    async function (this: RehearsalStorage, summary: RunSummary) {
      if (broken) throw new Error("controlled disk outage");
      return writeTask.call(this, summary);
    }
  );
  const queued = await manager.start(requestFor(f.project, 0));
  const failed = await manager.wait(queued.runId);
  assert.equal(failed.executionStatus, "failed");
  assert.equal(failed.persistence, "failed");
  await assert.rejects(
    manager.start(requestFor(f.project, 0)),
    rehearsalCode("run_limit")
  );
  assert.equal((await manager.inspect(queued.runId)).executionStatus, "failed");
  broken = false;
  const next = await manager.start(requestFor(f.project, 0));
  await manager.wait(next.runId);
  const disk = JSON.parse(
    await readFile(runPath(f.dataRoot, queued.runId, "task.json"), "utf8")
  );
  assert.equal(disk.executionStatus, "failed");
  assert.equal(disk.persistence, "failed");
  for (let i = 0; i < 2; i++) {
    const run = await manager.start(requestFor(f.project, 0));
    await manager.wait(run.runId);
  }
  assert(
    (manager as any).runs.size <= 1,
    "Persisted failure evidence can leave cache, not disk."
  );
  assert.equal((await manager.inspect(queued.runId)).executionStatus, "failed");
});
