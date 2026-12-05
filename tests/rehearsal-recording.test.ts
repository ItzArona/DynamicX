import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import {
  type EmitResult,
  type ProtocolEvent,
  type ReadEventOptions,
  type RehearsalRunner,
  type RunnerContext,
} from '../apps/server/src/rehearsal/index.js';
import { validateProtocolEvent } from '../apps/server/src/rehearsal/recording.js';
import { RehearsalStorage } from '../apps/server/src/rehearsal/storage.js';
import { gate, within } from './support/rehearsal-fixtures.js';
import { completeSyntheticRun, eventFor, openFixture, readTask, rehearsalCode, runPath, terminalRun } from './support/rehearsal-api.js';

test('rehearsal records immutable envelopes in exact order and paginates without gaps or caller mutation', async t => {
  let emitted: ProtocolEvent[] = [];
  const runner: RehearsalRunner = {
    kind: 'mock',
    async run(context) {
      await context.phase('loading'); await context.phase('running');
      const initial = eventFor(context, 1);
      emitted.push(structuredClone(initial));
      const first = context.emit(initial);
      (initial.payload as { mockTick: number }).mockTick = 999;
      initial.requestId = 'caller-mutated';
      assert.equal((await first).accepted, true);
      const middle = [eventFor(context, 2, 1, 'tick-boundary', 'delta'), eventFor(context, 3, 1, 'subtick', 'observation'), eventFor(context, 4, 2, 'tick-boundary', 'delta')];
      emitted.push(...structuredClone(middle));
      assert((await Promise.all(middle.map(event => context.emit(event)))).every(result => result.accepted));
      await context.phase('collecting');
      const final = eventFor(context, 5, 2, 'final'); emitted.push(structuredClone(final)); await context.emit(final);
    },
  };
  const f = await openFixture(t, { runner, limits: { maxPageSize: 2 } });
  const run = await f.manager.start(f.request); const done = await terminalRun(f.manager, run.runId);
  assert.equal(done.executionStatus, 'completed');
  assert.equal(done.recording.eventCount, 5);
  assert.equal(done.recording.lastSequence, 5);
  assert.equal(done.observationCompleteness.status, 'complete');
  const all: ProtocolEvent[] = [];
  let afterSequence = 0;
  for (let pages = 0; pages < 4; pages++) {
    const page = await f.manager.readEvents(run.runId, { afterSequence, limit: 99999 });
    assert(page.events.length <= 2);
    all.push(...page.events);
    if (!page.hasMore) { assert.equal(page.nextAfterSequence, null); break; }
    assert(page.nextAfterSequence! > afterSequence); afterSequence = page.nextAfterSequence!;
  }
  assert.deepEqual(all, emitted);
  (all[0].payload as { mockTick: number }).mockTick = 1000;
  assert.equal(((await f.manager.readEvents(run.runId)).events[0].payload as { mockTick: number }).mockTick, 0);
  const files = await readdir(runPath(f.dataRoot, run.runId, 'records'));
  assert.deepEqual(files.sort(), [1, 2, 3, 4, 5].map(sequence => String(sequence).padStart(12, '0') + '.json'));
  const sizes = await Promise.all(files.map(async file => (await stat(runPath(f.dataRoot, run.runId, 'records', file))).size));
  assert.equal(sizes.reduce((sum, size) => sum + size, 0), done.recording.storedBytes);
});

test('rehearsal rejects malformed protocol/state/sequence/payload and still executes the following task', async t => {
  const cases: { name: string; code: string; mutate: (event: Record<string, any>) => void }[] = [
    { name: 'wrong protocol', code: 'invalid_event', mutate: event => { event.protocolVersion = 2; } },
    { name: 'wrong run', code: 'invalid_event', mutate: event => { event.runId = '00000000-0000-4000-8000-000000000000'; } },
    { name: 'empty request', code: 'invalid_event', mutate: event => { event.requestId = ''; } },
    { name: 'oversized request', code: 'invalid_event', mutate: event => { event.requestId = 'x'.repeat(129); } },
    { name: 'sequence gap', code: 'invalid_sequence', mutate: event => { event.sequence = 3; } },
    { name: 'duplicate sequence', code: 'invalid_sequence', mutate: event => { event.sequence = 1; event.tick = 0; event.phase = 'initial'; event.type = 'keyframe'; event.payload = {}; } },
    { name: 'fractional sequence', code: 'invalid_event', mutate: event => { event.sequence = 2.1; } },
    { name: 'negative tick', code: 'invalid_event', mutate: event => { event.tick = -1; } },
    { name: 'fractional tick', code: 'invalid_event', mutate: event => { event.tick = 0.5; } },
    { name: 'unbounded tick', code: 'invalid_event', mutate: event => { event.tick = 1000000001; } },
    { name: 'unknown phase', code: 'invalid_event', mutate: event => { event.phase = 'engine-tick-end'; } },
    { name: 'unknown type', code: 'invalid_event', mutate: event => { event.type = 'official-world'; } },
    { name: 'repeated initial', code: 'invalid_event', mutate: event => { event.phase = 'initial'; } },
    { name: 'final outside collecting', code: 'invalid_state', mutate: event => { event.phase = 'final'; } },
    { name: 'keyframe primitive', code: 'invalid_event', mutate: event => { event.type = 'keyframe'; event.payload = 3; } },
    { name: 'delta missing changes', code: 'invalid_event', mutate: event => { event.payload = {}; } },
    { name: 'delta missing before', code: 'invalid_event', mutate: event => { event.payload = { changes: [{ key: 'tick', after: 1 }] }; } },
    { name: 'missing payload', code: 'invalid_event', mutate: event => { delete event.payload; } },
    { name: 'untrusted provenance field', code: 'invalid_event', mutate: event => { event.engineProvenance = { kind: 'official-bds' }; } },
  ];
  for (const item of cases) {
    await t.test(item.name, async t => {
      let calls = 0, actualCode: string | undefined;
      const f = await openFixture(t, { runner: {
        kind: 'mock',
        async run(context) {
          if (++calls > 1) { await completeSyntheticRun(context); return; }
          await context.phase('loading'); await context.phase('running'); await context.emit(eventFor(context, 1));
          const event = eventFor(context, 2, 1, 'tick-boundary', 'delta'); item.mutate(event);
          try { await context.emit(event); }
          catch (error) { actualCode = (error as { code?: string }).code; throw error; }
        },
      } });
      const run = await f.manager.start(f.request); const failed = await terminalRun(f.manager, run.runId);
      assert.equal(failed.executionStatus, 'failed');
      assert.equal(actualCode, item.code);
      assert.equal(failed.observationCompleteness.status, 'incomplete');
      assert.equal(failed.verdict, 'inconclusive');
      assert.equal(failed.recording.eventCount, 1);
      const next = await f.manager.start(f.request);
      assert.equal((await terminalRun(f.manager, next.runId)).executionStatus, 'completed');
    });
  }
});

test('rehearsal refuses decreasing ticks, non-initial first frame and records after final', async t => {
  for (const mode of ['decreasing', 'not-initial', 'after-final'] as const) {
    await t.test(mode, async t => {
      const f = await openFixture(t, { runner: { kind: 'mock', async run(context) {
        await context.phase('loading'); await context.phase('running');
        if (mode === 'not-initial') { await context.emit(eventFor(context, 1, 1, 'tick-boundary')); return; }
        await context.emit(eventFor(context, 1));
        if (mode === 'decreasing') { await context.emit(eventFor(context, 2, 2, 'tick-boundary', 'delta')); await context.emit(eventFor(context, 3, 1, 'subtick', 'observation')); }
        else { await context.phase('collecting'); await context.emit(eventFor(context, 2, 0, 'final')); await context.emit(eventFor(context, 3, 0, 'subtick', 'observation')); }
      } } });
      const run = await f.manager.start(f.request);
      assert.equal((await terminalRun(f.manager, run.runId)).executionStatus, 'failed');
    });
  }
});

test('rehearsal event/byte/count overflow is bounded and explicitly incomplete, not a passing report', async t => {
  for (const mode of ['event-size', 'recording-bytes', 'event-count'] as const) {
    await t.test(mode, async t => {
      const results: EmitResult[] = [];
      const limits = mode === 'event-size' ? { maxEventBytes: 512 } : mode === 'recording-bytes' ? { maxRecordingBytes: 512 } : { maxEvents: 2 };
      const f = await openFixture(t, { limits, runner: { kind: 'mock', async run(context) {
        await context.phase('loading'); await context.phase('running');
        const initial = eventFor(context, 1); if (mode === 'event-size') (initial.payload as Record<string, unknown>).large = 'x'.repeat(1000);
        results.push(await context.emit(initial));
        results.push(await context.emit(eventFor(context, 2, 1, 'tick-boundary', 'delta')));
        await context.phase('collecting'); results.push(await context.emit(eventFor(context, 3, 1, 'final')));
      } } });
      const run = await f.manager.start(f.request); const done = await terminalRun(f.manager, run.runId);
      assert.equal(done.executionStatus, 'completed', 'A completed procedure is distinct from complete observation.');
      assert.equal(done.observationCompleteness.status, 'incomplete');
      assert.equal(done.verdict, 'inconclusive');
      assert(done.recording.droppedEvents > 0);
      assert(done.observationCompleteness.reasons.includes('events-dropped'));
      assert(results.some(result => !result.accepted && !!result.reason));
      assert.equal(done.recording.droppedEvents, results.filter(result => !result.accepted).length);
      const files = await readdir(runPath(f.dataRoot, run.runId, 'records'));
      assert.equal(files.length, done.recording.eventCount);
      for (const file of files) assert((await stat(runPath(f.dataRoot, run.runId, 'records', file))).size <= (limits.maxEventBytes ?? 65536));
      assert(done.recording.storedBytes <= (limits.maxRecordingBytes ?? 64 * 1024 * 1024));
      assert(done.recording.eventCount <= (limits.maxEvents ?? 10000));
      const page = await f.manager.readEvents(run.runId);
      assert.equal(page.observationCompleteness.status, 'incomplete', 'Known dropped records remain readable but never complete.');
      assert(page.events.length <= done.recording.eventCount);
    });
  }
});

test('rehearsal unawaited writes overflow the pending queue explicitly and cannot grow unbounded', async t => {
  const settled = gate<PromiseSettledResult<EmitResult>[]>();
  const f = await openFixture(t, { limits: { maxPendingWrites: 1 }, runner: { kind: 'mock', async run(context) {
    await context.phase('loading'); await context.phase('running');
    const a = context.emit(eventFor(context, 1));
    const b = context.emit(eventFor(context, 2, 1, 'tick-boundary', 'delta'));
    const c = context.emit(eventFor(context, 3, 2, 'tick-boundary', 'delta'));
    settled.resolve(await Promise.allSettled([a, b, c]));
  } } });
  const run = await f.manager.start(f.request); const failed = await terminalRun(f.manager, run.runId);
  assert.equal(failed.executionStatus, 'failed');
  assert(failed.observationCompleteness.reasons.includes('pending-write-overflow'));
  assert.equal(failed.verdict, 'inconclusive');
  assert((await settled.promise).some(result => result.status === 'rejected'));
  assert(failed.recording.eventCount <= 1);
});

test('rehearsal recording and task I/O errors stay explicit, preserve originals and do not poison following runs', async t => {
  for (const target of ['records', 'task'] as const) {
    await t.test(target, async t => {
      let calls = 0;
      const f = await openFixture(t, { runner: { kind: 'mock', async run(context) {
        if (++calls > 1) { await completeSyntheticRun(context); return; }
        await context.phase('loading'); await context.phase('running');
        const path = runPath(f.dataRoot, context.runId, target === 'records' ? 'records' : 'task.json');
        if (target === 'records') { await rm(path, { recursive: true }); await writeFile(path, 'QA I/O failure sentinel'); }
        else { await rm(path); await import('node:fs/promises').then(fs => fs.mkdir(path)); }
        await context.emit(eventFor(context, 1));
      } } });
      const run = await f.manager.start(f.request); const failed = await terminalRun(f.manager, run.runId);
      assert.equal(failed.executionStatus, 'failed');
      assert.equal(failed.verdict, 'inconclusive');
      assert.equal(failed.observationCompleteness.status, 'incomplete');
      if (target === 'task') assert.equal(failed.persistence, 'failed');
      else { assert.equal(failed.recording.eventCount, 0); assert.equal((await readTask(f.dataRoot, run.runId)).executionStatus, 'failed'); }
      const next = await f.manager.start(f.request);
      assert.equal((await terminalRun(f.manager, next.runId)).executionStatus, 'completed');
      await f.assertOriginalUnchanged();
    });
  }
});

test('rehearsal missing initial/final observations and missing disk segments cannot remain complete', async t => {
  for (const mode of ['no-events', 'missing-final', 'missing-segment'] as const) {
    await t.test(mode, async t => {
      const f = await openFixture(t, { runner: { kind: 'mock', async run(context) {
        await context.phase('loading'); await context.phase('running');
        if (mode !== 'no-events') await context.emit(eventFor(context, 1));
        await context.phase('collecting'); if (mode === 'missing-segment') await context.emit(eventFor(context, 2, 0, 'final'));
      } } });
      const run = await f.manager.start(f.request); const done = await terminalRun(f.manager, run.runId);
      if (mode === 'missing-segment') {
        assert.equal(done.observationCompleteness.status, 'complete');
        await rm(runPath(f.dataRoot, run.runId, 'records', '000000000001.json'));
        const page = await f.manager.readEvents(run.runId);
        assert.equal(page.observationCompleteness.status, 'incomplete');
        assert(page.observationCompleteness.reasons.includes('record-segment-missing'));
        assert.equal((await f.manager.inspect(run.runId)).verdict, 'inconclusive');
        assert.equal((await readTask(f.dataRoot, run.runId)).observationCompleteness.status, 'incomplete');
      } else {
        assert.equal(done.observationCompleteness.status, 'incomplete');
        assert.equal(done.verdict, 'inconclusive');
        assert(done.observationCompleteness.reasons.includes('final-keyframe-missing'));
        if (mode === 'no-events') assert(done.observationCompleteness.reasons.includes('initial-keyframe-missing'));
      }
    });
  }
});

test('rehearsal query count/byte limits and invalid cursors are enforced', async t => {
  const f = await openFixture(t, { limits: { maxPageSize: 1, maxPageBytes: 250 } });
  const run = await f.manager.start(f.request); await terminalRun(f.manager, run.runId);
  await assert.rejects(f.manager.list(), rehearsalCode('page_too_small'));
  await assert.rejects(f.manager.readEvents(run.runId), rehearsalCode('page_too_small'));
  for (const options of [{ afterSequence: -1 }, { afterSequence: 0.5 }, { limit: 0 }, { limit: -1 }, { limit: Number.NaN }]) await assert.rejects(f.manager.readEvents(run.runId, options), rehearsalCode('invalid_request'));
  for (const options of [{ offset: -1 }, { offset: 0.5 }, { limit: 0 }]) await assert.rejects(f.manager.list(options), rehearsalCode('invalid_request'));
});

test('rehearsal diagnostic logs are byte/count bounded, truncated explicitly and independently paginated', async t => {
  const f = await openFixture(t, { limits: { maxLogEntryBytes: 96, maxLogBytes: 192, maxLogEntries: 2, maxPageSize: 1 }, runner: { kind: 'mock', async run(context) {
    await completeSyntheticRun(context);
    await context.log('\u{1f600}'.repeat(100)); await context.log('second diagnostic'); await context.log('dropped diagnostic');
  } } });
  const run = await f.manager.start(f.request); const done = await terminalRun(f.manager, run.runId);
  assert.equal(done.executionStatus, 'completed'); assert.equal(done.diagnostics.truncated, true);
  assert(done.diagnostics.entries <= 2); assert(done.diagnostics.bytes <= 192);
  const path = runPath(f.dataRoot, run.runId, 'diagnostics.ndjson');
  const bytes = await readFile(path); assert(bytes.length <= 192); assert.equal(bytes.length, done.diagnostics.bytes);
  for (const line of bytes.toString('utf8').trim().split('\n')) { assert(Buffer.byteLength(line + '\n') <= 96); assert(!JSON.parse(line).text.includes('\ufffd')); }
  const first = await f.manager.readLogs(run.runId, { limit: 500 }); assert(first.entries.length <= 1); assert(first.truncated);
  if (first.hasMore) { const next = await f.manager.readLogs(run.runId, { offset: first.nextOffset!, limit: 500 }); assert(next.entries.length <= 1); assert(!next.hasMore); }
});

test('rehearsal runId traversal/Windows special paths are rejected for every reader and cancellation', async t => {
  const f = await openFixture(t);
  const ids = ['..', '../original/project.json', '..\\original', '/etc/passwd', 'C:\\Windows', '\\\\server\\share', '%2e%2e%2fproject', 'file:stream', 'CON', 'NUL', '00000000-0000-4000-8000-000000000000/..', '00000000-0000-4000-8000-000000000000\0'];
  for (const id of ids) {
    for (const read of [() => f.manager.inspect(id), () => f.manager.cancel(id), () => f.manager.readInput(id), () => f.manager.readEvents(id), () => f.manager.readLogs(id)]) await assert.rejects(read(), rehearsalCode('invalid_run_id'));
  }
  await assert.rejects(f.manager.inspect('00000000-0000-4000-8000-000000000000'), rehearsalCode('not_found'));
  await f.assertOriginalUnchanged();
});

test('rehearsal refuses linked run/record paths without touching original sentinels', async t => {
  const f = await openFixture(t);
  const run = await f.manager.start(f.request); await terminalRun(f.manager, run.runId);
  const records = runPath(f.dataRoot, run.runId, 'records'); await rm(records, { recursive: true });
  await symlink(f.originalRoot, records, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.manager.readEvents(run.runId), rehearsalCode('unsafe_path'));
  await f.assertOriginalUnchanged();
});

test('rehearsal detects input tampering and corrupt stored protocol records instead of successful reads', async t => {
  const mutations: { name: string; change: (event: Record<string, any>) => void }[] = [
    { name: 'wrong protocol', change: event => { event.protocolVersion = 2; } },
    { name: 'wrong sequence header', change: event => { event.sequence = 5; } },
    { name: 'wrong run header', change: event => { event.runId = '00000000-0000-4000-8000-000000000000'; } },
    { name: 'negative tick', change: event => { event.tick = -1; } },
    { name: 'invalid phase', change: event => { event.phase = 'official-tick-end'; } },
    { name: 'invalid delta payload', change: event => { event.payload = { changes: [{}] }; } },
  ];
  for (const item of mutations) {
    await t.test(item.name, async t => {
      const f = await openFixture(t); const run = await f.manager.start(f.request); await terminalRun(f.manager, run.runId);
      const path = runPath(f.dataRoot, run.runId, 'records', '000000000002.json');
      const event = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>; item.change(event); await writeFile(path, JSON.stringify(event));
      await assert.rejects(f.manager.readEvents(run.runId), rehearsalCode('storage'));
      await f.assertOriginalUnchanged();
    });
  }
  const f = await openFixture(t); const run = await f.manager.start(f.request); await terminalRun(f.manager, run.runId);
  const path = runPath(f.dataRoot, run.runId, 'input.json'); const input = JSON.parse(await readFile(path, 'utf8')); input.scenario.ticks = 999; await writeFile(path, JSON.stringify(input));
  await assert.rejects(f.manager.readInput(run.runId), rehearsalCode('storage'));
});

test("rehearsal reading an active file snapshot cannot permanently mark later completed records missing", async (t) => {
  const entered = gate<void>(),
    finish = gate<void>();
  const snapshotTaken = gate<string[]>(),
    readRelease = gate<void>();
  const f = await openFixture(t, {
    runner: {
      kind: "mock",
      async run(context) {
        await context.phase("loading");
        await context.phase("running");
        await context.emit(eventFor(context, 1));
        entered.resolve();
        await finish.promise;
        await context.phase("collecting");
        await context.emit(eventFor(context, 2, 1, "final"));
      },
    },
  });
  const originalRead = RehearsalStorage.prototype.readEventFiles;
  let targetId: string | undefined,
    held = false;
  t.mock.method(
    RehearsalStorage.prototype,
    "readEventFiles",
    async function (this: RehearsalStorage, runId: string, after: number) {
      const files = await originalRead.call(this, runId, after);
      if (runId === targetId && !held) {
        held = true;
        snapshotTaken.resolve([...files]);
        await readRelease.promise;
      }
      return files;
    }
  );
  let pendingRead: ReturnType<typeof f.manager.readEvents> | undefined;
  try {
    const run = await f.manager.start(f.request);
    targetId = run.runId;
    await within(
      entered.promise,
      "initial record before snapshot race",
      15_000
    );
    pendingRead = f.manager.readEvents(run.runId);
    pendingRead.catch(() => undefined);
    assert.deepEqual(
      await within(snapshotTaken.promise, "captured active file list", 15_000),
      ["000000000001.json"]
    );
    finish.resolve();
    const done = await terminalRun(f.manager, run.runId);
    assert.equal(done.observationCompleteness.status, "complete");
    assert.equal(done.recording.eventCount, 2);
    readRelease.resolve();
    const oldPage = await pendingRead;
    assert.notEqual(
      oldPage.observationCompleteness.status,
      "incomplete",
      "An older active snapshot is not evidence of lost completed records."
    );
    assert(
      !oldPage.observationCompleteness.reasons.includes(
        "record-segment-missing"
      )
    );
    const finalPage = await f.manager.readEvents(run.runId);
    assert.equal(finalPage.events.length, 2);
    assert.equal(finalPage.observationCompleteness.status, "complete");
    assert.equal(
      (await f.manager.inspect(run.runId)).observationCompleteness.status,
      "complete"
    );
    assert.equal(
      (await readTask(f.dataRoot, run.runId)).observationCompleteness.status,
      "complete"
    );
  } finally {
    finish.resolve();
    readRelease.resolve();
    await pendingRead?.catch(() => undefined);
  }
});

test("rehearsal corrupt record ordering or missing final boundary cannot be reported complete at any page size or cursor", async (t) => {
  const queries: ReadEventOptions[] = [
    { limit: 1 },
    { limit: 2 },
    { limit: 3 },
    { afterSequence: 2, limit: 1 },
  ];
  for (const mode of [
    "cross-page-tick-reversal",
    "missing-final-boundary",
  ] as const) {
    for (const query of queries) {
      await t.test(mode + " " + JSON.stringify(query), async (t) => {
        const f = await openFixture(t);
        f.request.scenario = { ticks: 1 };
        const run = await f.manager.start(f.request);
        const done = await terminalRun(f.manager, run.runId);
        assert.equal(done.observationCompleteness.status, "complete");
        assert.equal(done.recording.eventCount, 3);
        const sequence = mode === "cross-page-tick-reversal" ? 2 : 3;
        const path = runPath(
          f.dataRoot,
          run.runId,
          "records",
          String(sequence).padStart(12, "0") + ".json"
        );
        const event = JSON.parse(await readFile(path, "utf8")) as ProtocolEvent;
        if (mode === "cross-page-tick-reversal") event.tick = 2;
        else event.phase = "tick-boundary";
        assert.doesNotThrow(
          () => validateProtocolEvent(event, run.runId),
          "The isolated header remains legal; whole-recording semantics are corrupt."
        );
        await writeFile(path, JSON.stringify(event));
        let page: Awaited<ReturnType<typeof f.manager.readEvents>> | undefined;
        try {
          page = await f.manager.readEvents(run.runId, query);
        } catch (error) {
          rehearsalCode("storage")(error);
        }
        if (page)
          assert.equal(
            page.observationCompleteness.status,
            "incomplete",
            "A bounded page must not bypass whole-recording integrity."
          );
        const inspected = await f.manager.inspect(run.runId);
        assert.equal(
          inspected.executionStatus,
          "completed",
          "The procedure finished, but its later-corrupted observation is not complete."
        );
        assert.equal(inspected.observationCompleteness.status, "incomplete");
        assert.equal(inspected.verdict, "inconclusive");
        assert(inspected.observationCompleteness.reasons.length > 0);
        const stored = await readTask(f.dataRoot, run.runId);
        assert.equal(stored.observationCompleteness.status, "incomplete");
        assert.equal(stored.verdict, "inconclusive");
        await f.assertOriginalUnchanged();
      });
    }
  }
});
