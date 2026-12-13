import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  RehearsalManager,
  createMockRunner,
  type RehearsalRunner,
  type RunnerContext,
  type RunSummary,
} from "../apps/server/src/rehearsal/index.js";
import { RehearsalStorage } from "../apps/server/src/rehearsal/storage.js";
import {
  createRehearsalFixture,
  eventually,
  gate,
  snapshotDirectory,
  within,
} from "./support/rehearsal-fixtures.js";
import {
  completeSyntheticRun,
  eventFor,
  openFixture,
  readTask,
  rehearsalCode,
  requestFor,
  runPath,
  terminalRun,
} from "./support/rehearsal-api.js";

test('rehearsal starts promptly, permits queries and never runs more than one controlled runner', async t => {
  const entered = gate<RunnerContext>();
  const release = gate<void>();
  const ids: string[] = [];
  let active = 0, maxActive = 0;
  const runner: RehearsalRunner = {
    kind: 'mock',
    async run(context) {
      active++; maxActive = Math.max(maxActive, active); ids.push(context.runId);
      try {
        if (ids.length === 1) {
          await context.phase('loading'); await context.phase('running');
          await context.emit(eventFor(context, 1));
          entered.resolve(context);
          await release.promise;
          await context.phase('collecting'); await context.emit(eventFor(context, 2, 0, 'final'));
        } else await completeSyntheticRun(context);
      } finally { active--; }
    },
  };
  const f = await openFixture(t, { runner });
  try {
    const first = await within(f.manager.start(f.request), 'start without releasing runner');
    assert.equal(first.executionStatus, 'queued');
    await within(entered.promise, 'first runner active');
    const second = await within(f.manager.start(f.request), 'enqueue while first runner active');
    assert.equal(second.executionStatus, 'queued');
    assert.equal((await within(f.manager.inspect(first.runId), 'inspect during runner gate')).executionStatus, 'running');
    assert.equal((await within(f.manager.inspect(second.runId), 'inspect queued run')).executionStatus, 'queued');
    assert.equal((await within(f.manager.list(), 'list during runner gate')).runs.length, 2);
    assert.equal((await within(f.manager.readEvents(first.runId), 'read active records')).observationCompleteness.status, 'pending');
    assert.deepEqual(ids, [first.runId]);
    assert.equal(active, 1);
    release.resolve();
    assert.equal((await terminalRun(f.manager, first.runId)).executionStatus, 'completed');
    assert.equal((await terminalRun(f.manager, second.runId)).executionStatus, 'completed');
    assert.deepEqual(ids, [first.runId, second.runId]);
    assert.equal(maxActive, 1);
    await f.assertOriginalUnchanged();
  } finally { release.resolve(); }
});

test('rehearsal persists every legal state in order and terminal cancellation cannot rewrite completion', async t => {
  const states: string[] = ['queued'];
  const writeTask = RehearsalStorage.prototype.writeTask;
  t.mock.method(RehearsalStorage.prototype, 'writeTask', async function(this: RehearsalStorage, summary: RunSummary) {
    if (states.at(-1) !== summary.executionStatus) states.push(summary.executionStatus);
    return writeTask.call(this, summary);
  });
  const f = await openFixture(t);
  const run = await f.manager.start(f.request);
  const done = await terminalRun(f.manager, run.runId);
  assert.deepEqual(states, ['queued', 'preparing', 'starting', 'loading', 'running', 'collecting', 'completed']);
  assert.deepEqual(await f.manager.cancel(run.runId), done);
  assert.deepEqual(await f.manager.cancel(run.runId), done);
  assert.equal((await readTask(f.dataRoot, run.runId)).executionStatus, 'completed');
});

test('rehearsal repeated cancel works for both queued and active tasks without waiting for uncooperative work', async t => {
  const entered = gate<RunnerContext>();
  const release = gate<void>();
  const ids: string[] = [];
  const runner: RehearsalRunner = {
    kind: 'mock',
    async run(context) {
      ids.push(context.runId);
      if (ids.length === 1) {
        await context.phase('loading'); await context.phase('running');
        entered.resolve(context); await release.promise;
      } else await completeSyntheticRun(context);
    },
  };
  const f = await openFixture(t, { runner });
  try {
    const first = await f.manager.start(f.request);
    const context = await entered.promise;
    const queued = await f.manager.start(f.request);
    const [cancelledQueued, againQueued] = await Promise.all([f.manager.cancel(queued.runId), f.manager.cancel(queued.runId)]);
    assert.equal(cancelledQueued.executionStatus, 'cancelled');
    assert.equal(againQueued.executionStatus, 'cancelled');
    const [cancelled, again] = await within(Promise.all([f.manager.cancel(first.runId), f.manager.cancel(first.runId)]), 'repeat active cancellation');
    assert.equal(cancelled.executionStatus, 'cancelled');
    assert.equal(again.executionStatus, 'cancelled');
    assert.equal(context.signal.aborted, true);
    assert(cancelled.observationCompleteness.reasons.includes('run-cancelled'));
    assert.equal(cancelled.verdict, 'inconclusive');
    await assert.rejects(context.emit(eventFor(context, 1)), rehearsalCode('run_closed'));
    const third = await f.manager.start(f.request);
    assert.equal((await f.manager.inspect(third.runId)).executionStatus, 'queued');
    assert.deepEqual(ids, [first.runId], 'Cancelled but unsettled work must retain the single-concurrency slot.');
    release.resolve();
    assert.equal((await terminalRun(f.manager, third.runId)).executionStatus, 'completed');
    assert.deepEqual(ids, [first.runId, third.runId]);
    assert.equal((await readTask(f.dataRoot, queued.runId)).executionStatus, 'cancelled');
    assert.equal((await readTask(f.dataRoot, first.runId)).executionStatus, 'cancelled');
    await f.assertOriginalUnchanged();
  } finally { release.resolve(); }
});

test('rehearsal runner throws and illegal state transitions fail explicitly, then the next task still executes', async t => {
  for (const mode of ['throw', 'skip-loading', 'return-before-collecting', 'fake-completed'] as const) {
    await t.test(mode, async t => {
      let calls = 0;
      const runner: RehearsalRunner = {
        kind: 'mock',
        async run(context) {
          calls++;
          if (calls > 1) { await completeSyntheticRun(context); return; }
          if (mode === 'throw') throw new Error('QA injected runner failure');
          if (mode === 'skip-loading') { await context.phase('running'); return; }
          if (mode === 'fake-completed') { await context.phase('completed' as 'loading'); return; }
          await context.phase('loading'); await context.phase('running');
        },
      };
      const f = await openFixture(t, { runner });
      const failed = await f.manager.start(f.request);
      const done = await terminalRun(f.manager, failed.runId);
      assert.equal(done.executionStatus, 'failed');
      assert.equal(done.verdict, 'inconclusive');
      assert.equal(done.observationCompleteness.status, 'incomplete');
      assert.match(done.error!, mode === 'throw' ? /QA injected runner failure/ : /state|phase|collecting/i);
      assert.equal((await readTask(f.dataRoot, failed.runId)).executionStatus, 'failed');
      const next = await f.manager.start(f.request);
      assert.equal((await terminalRun(f.manager, next.runId)).executionStatus, 'completed');
      await f.assertOriginalUnchanged();
    });
  }
});

test("rehearsal execution budget exposes failure promptly but retains concurrency until an uncooperative runner settles", async (t) => {
  const entered = gate<RunnerContext>(),
    release = gate<void>();
  const budgetMs = 100;
  const scheduledBudgets: (() => void)[] = [];
  const realSetTimeout = globalThis.setTimeout;
  // Fire the actual budget callback after the gate, independent of parallel CI disk latency.
  // Helper deadlines stay real; this does not claim a native watchdog or wall-clock precision.
  t.mock.method(
    globalThis,
    "setTimeout",
    (
      callback: (...args: unknown[]) => void,
      timeout?: number,
      ...args: unknown[]
    ) => {
      if (timeout === budgetMs) {
        scheduledBudgets.push(() => callback(...args));
        return realSetTimeout(callback, 60_000, ...args);
      }
      return realSetTimeout(callback, timeout, ...args);
    }
  );
  let calls = 0;
  const runner: RehearsalRunner = {
    kind: "mock",
    async run(context) {
      calls++;
      if (calls === 1) {
        await context.phase("loading");
        await context.phase("running");
        entered.resolve(context);
        await release.promise;
      } else await completeSyntheticRun(context);
    },
  };
  const f = await openFixture(t, { runner, limits: { maxRunMs: budgetMs } });
  try {
    const first = await f.manager.start(f.request);
    const context = await within(
      entered.promise,
      "runner before controlled timeout",
      15_000
    );
    assert.equal(scheduledBudgets.length, 1);
    scheduledBudgets[0]();
    const failed = await terminalRun(f.manager, first.runId);
    assert.equal(failed.executionStatus, "failed");
    assert(
      failed.observationCompleteness.reasons.includes(
        "execution-budget-exceeded"
      )
    );
    assert.equal(context.signal.aborted, true);
    const queued = await f.manager.start(f.request);
    assert.equal(
      (await f.manager.inspect(queued.runId)).executionStatus,
      "queued"
    );
    assert.equal(calls, 1);
    release.resolve();
    assert.equal(
      (await terminalRun(f.manager, queued.runId)).executionStatus,
      "completed"
    );
    assert.equal(scheduledBudgets.length, 2);
  } finally {
    release.resolve();
  }
});

test('rehearsal bounded queue rejects excess without affecting existing tasks or originals', async t => {
  const entered = gate<void>(), release = gate<void>();
  let calls = 0;
  const f = await openFixture(t, {
    limits: { maxQueuedRuns: 1, maxRuns: 3 },
    runner: { kind: 'mock', async run(context) { calls++; if (calls === 1) { entered.resolve(); await release.promise; } await completeSyntheticRun(context); } },
  });
  try {
    const first = await f.manager.start(f.request); await entered.promise;
    const queued = await f.manager.start(f.request);
    await assert.rejects(f.manager.start(f.request), rehearsalCode('queue_full'));
    assert.equal((await f.manager.list()).runs.length, 2);
    await f.manager.cancel(queued.runId);
    release.resolve();
    await terminalRun(f.manager, first.runId);
    const last = await f.manager.start(f.request); await terminalRun(f.manager, last.runId);
    const next = await f.manager.start(f.request);
    assert.equal((await terminalRun(f.manager, next.runId)).executionStatus, 'completed');
    assert.equal((await f.manager.list()).runs.length, 4, 'Terminal history remains queryable without exhausting admission.');
    await f.assertOriginalUnchanged();
  } finally { release.resolve(); }
});

test('rehearsal root locking prevents two managers and close is idempotent with persisted interrupted tasks', async t => {
  const f = await createRehearsalFixture();
  const entered = gate<void>(), release = gate<void>();
  const manager = await RehearsalManager.open({ dataRoot: f.dataRoot, limits: { shutdownGraceMs: 20 }, runner: { kind: 'mock', async run() { entered.resolve(); await release.promise; } } });
  t.after(async () => { release.resolve(); await manager.close(); await f.cleanup(); });
  await assert.rejects(RehearsalManager.open({ dataRoot: f.dataRoot, runner: createMockRunner() }), rehearsalCode('root_locked'));
  const active = await manager.start(requestFor(f.project)); await entered.promise;
  const queued = await manager.start(requestFor(f.project));
  const closing = manager.close();
  assert.equal(manager.close(), closing);
  await within(closing, 'bounded close with stalled runner');
  assert.equal((await manager.inspect(active.runId)).executionStatus, 'interrupted');
  assert.equal((await manager.inspect(queued.runId)).executionStatus, 'interrupted');
  assert.equal((await readTask(f.dataRoot, active.runId)).executionStatus, 'interrupted');
  await assert.rejects(manager.start(requestFor(f.project)), rehearsalCode('manager_closed'));
  await assert.rejects(RehearsalManager.open({ dataRoot: f.dataRoot, runner: createMockRunner() }), rehearsalCode('root_locked'));
  release.resolve();
  await eventually(async () => {
    try { return await RehearsalManager.open({ dataRoot: f.dataRoot, runner: createMockRunner() }); }
    catch (error) { if ((error as { code?: string }).code === 'root_locked') return null; throw error; }
  }, Boolean, 'root unlock after runner settles').then(async reopened => {
    assert(reopened);
    try { assert.equal((await reopened.inspect(active.runId)).executionStatus, 'interrupted'); }
    finally { await reopened.close(); }
  });
  await f.assertOriginalUnchanged();
});

test('rehearsal actual child exit recovers stale lock and marks persisted queued/running jobs interrupted', { timeout: 15000 }, async t => {
  const f = await createRehearsalFixture();
  t.after(() => f.cleanup());
  const childFile = fileURLToPath(new URL('./support/rehearsal-crash-child.ts', import.meta.url));
  const child = spawn(process.execPath, ['--import', 'tsx', childFile, f.dataRoot], { cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', bytes => { stdout += bytes.toString(); });
  child.stderr.on('data', bytes => { stderr += bytes.toString(); });
  const code = await within(new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); }), 'isolated crash child', 10000);
  assert.equal(code, 0, stderr);
  const ids = JSON.parse(stdout.trim()) as { active: string; queued: string };
  assert.equal((await readTask(f.dataRoot, ids.active)).executionStatus, 'running');
  assert.equal((await readTask(f.dataRoot, ids.queued)).executionStatus, 'queued');
  const manager = await RehearsalManager.open({ dataRoot: f.dataRoot, runner: createMockRunner() });
  try {
    for (const id of [ids.active, ids.queued]) {
      const recovered = await manager.inspect(id);
      assert.equal(recovered.executionStatus, 'interrupted');
      assert.equal(recovered.verdict, 'inconclusive');
      assert(recovered.observationCompleteness.reasons.includes('process-restarted'));
      assert.equal((await readTask(f.dataRoot, id)).executionStatus, 'interrupted');
      await manager.readInput(id);
    }
    const next = await manager.start(requestFor(f.project));
    assert.equal((await terminalRun(manager, next.runId)).executionStatus, 'completed');
  } finally { await manager.close(); }
  await f.assertOriginalUnchanged();
});

test('rehearsal restart preserves completed/failed/cancelled terminal states and rejects corrupted summary/provenance', async t => {
  const mutations: { name: string; change: (task: Record<string, any>) => void }[] = [
    { name: 'missing counters', change: task => { task.recording = {}; } },
    { name: 'missing sequence', change: task => { delete task.recording.lastSequence; } },
    { name: 'bad completeness status', change: task => { task.observationCompleteness.status = 'verified'; } },
    { name: 'bad completeness scope', change: task => { task.observationCompleteness.scope = 'whole-official-world'; } },
    { name: 'non-string reason', change: task => { task.observationCompleteness.reasons = [{}]; } },
    { name: 'fake provenance', change: task => { task.engineProvenance.authoritative = true; } },
    { name: 'fake passing verdict', change: task => { task.verdict = 'pass'; } },
    { name: 'invalid state', change: task => { task.executionStatus = 'unregistered-state'; } },
  ];
  for (const mutation of mutations) {
    await t.test(mutation.name, async t => {
      const f = await createRehearsalFixture(); t.after(() => f.cleanup());
      const manager = await RehearsalManager.open({ dataRoot: f.dataRoot, runner: createMockRunner() });
      const run = await manager.start(requestFor(f.project));
      const completed = await terminalRun(manager, run.runId); await manager.close();
      assert.equal(completed.executionStatus, 'completed');
      const path = runPath(f.dataRoot, run.runId, 'task.json');
      const task = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>;
      mutation.change(task); const corrupted = JSON.stringify(task); await writeFile(path, corrupted);
      await assert.rejects(RehearsalManager.open({ dataRoot: f.dataRoot, runner: createMockRunner() }), rehearsalCode('storage'));
      assert.equal(await readFile(path, 'utf8'), corrupted, 'Invalid persisted task must not be rewritten into a false valid result.');
      await f.assertOriginalUnchanged();
    });
  }
  const f = await createRehearsalFixture(); t.after(() => f.cleanup());
  let manager = await RehearsalManager.open({ dataRoot: f.dataRoot, runner: createMockRunner() });
  const run = await manager.start(requestFor(f.project)); const done = await terminalRun(manager, run.runId); await manager.close();
  manager = await RehearsalManager.open({ dataRoot: f.dataRoot, runner: createMockRunner() });
  try { assert.deepEqual(await manager.inspect(run.runId), done); }
  finally { await manager.close(); }
});

test("rehearsal recovery preserves partial unpublished UUID directories without blocking valid runs or inventing completed jobs", async (t) => {
  const f = await createRehearsalFixture();
  t.after(() => f.cleanup());
  let manager = await RehearsalManager.open({ dataRoot: f.dataRoot, runner: createMockRunner() });
  try {
    const valid = await manager.start(requestFor(f.project, 0));
    const done = await terminalRun(manager, valid.runId);
    const input = await manager.readInput(valid.runId);
    await manager.close();
    const orphans: { id: string; before: Record<string, string> }[] = [];
    for (const stage of [
      "directory",
      "records",
      "input",
      "task-temporary",
    ] as const) {
      const id = randomUUID();
      const directory = runPath(f.dataRoot, id);
      await mkdir(directory);
      if (stage !== "directory") await mkdir(join(directory, "records"));
      if (stage === "input" || stage === "task-temporary")
        await writeFile(join(directory, "input.json"), JSON.stringify(input));
      if (stage === "task-temporary")
        await writeFile(
          join(directory, "task.json.tmp-" + randomUUID()),
          JSON.stringify({ ...done, runId: id })
        );
      orphans.push({ id, before: await snapshotDirectory(directory) });
    }
    // These are real on-disk crash-stage fixtures, not a claim that a live BDS was started.
    manager = await RehearsalManager.open({ dataRoot: f.dataRoot, runner: createMockRunner() });
    assert.deepEqual(await manager.inspect(valid.runId), done);
    const listed = await manager.list();
    for (const orphan of orphans)
      assert(
        !listed.runs.some((run) => run.runId === orphan.id),
        "Unpublished directories are not committed tasks."
      );
    const next = await manager.start(requestFor(f.project, 0));
    assert.equal(
      (await terminalRun(manager, next.runId)).executionStatus,
      "completed"
    );
    for (const orphan of orphans)
      assert.deepEqual(
        await snapshotDirectory(runPath(f.dataRoot, orphan.id)),
        orphan.before,
        "Recovery must not delete or rewrite unknown partial input bytes."
      );
  } finally {
    await manager.close();
    await f.assertOriginalUnchanged();
  }
});

test(
  "rehearsal actual child exits after persisted input before task publication and recovery keeps the root usable",
  { timeout: 30_000 },
  async (t) => {
    const f = await createRehearsalFixture();
    t.after(() => f.cleanup());
    const childFile = fileURLToPath(
      new URL("./support/rehearsal-crash-child.ts", import.meta.url)
    );
    const child = spawn(
      process.execPath,
      ["--import", "tsx", childFile, f.dataRoot, "publish-input"],
      {
        cwd: fileURLToPath(new URL("../", import.meta.url)),
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (bytes) => {
      stdout += bytes.toString();
    });
    child.stderr.on("data", (bytes) => {
      stderr += bytes.toString();
    });
    const code = await within(
      new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      }),
      "isolated publication crash child",
      20_000
    );
    assert.equal(code, 0, stderr);
    const evidence = JSON.parse(stdout.trim()) as {
      runDirectory: string;
      inputSha256: string;
    };
    const inputPath = join(evidence.runDirectory, "input.json");
    const input = await readFile(inputPath);
    const { createHash } = await import("node:crypto");
    assert.equal(
      createHash("sha256").update(input).digest("hex"),
      evidence.inputSha256
    );
    const before = await snapshotDirectory(evidence.runDirectory);
    const manager = await RehearsalManager.open({ dataRoot: f.dataRoot, runner: createMockRunner() });
    try {
      assert.equal(
        (await manager.list()).runs.length,
        0,
        "An unpublished run is not a committed queued task."
      );
      const next = await manager.start(requestFor(f.project, 0));
      assert.equal(
        (await terminalRun(manager, next.runId)).executionStatus,
        "completed"
      );
      assert.deepEqual(
        await snapshotDirectory(evidence.runDirectory),
        before,
        "Recovery preserves unpublished bytes for diagnosis."
      );
      await f.assertOriginalUnchanged();
    } finally {
      await manager.close();
    }
  }
);
