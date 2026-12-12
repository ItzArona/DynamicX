import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import {
  DEFAULT_LIMITS,
  MOCK_PROFILE,
  RehearsalManager,
  createMockRunner,
  type OpenOptions,
  type RunRequest,
} from "../apps/server/src/rehearsal/index.js";
import { createRehearsalFixture } from "./support/rehearsal-fixtures.js";
import {
  openFixture,
  rehearsalCode,
  runPath,
  terminalRun,
} from "./support/rehearsal-api.js";

test("rehearsal freezes the entire input before yielding and never writes original project/history/world", async (t) => {
  const f = await openFixture(t);
  const originalRequest = structuredClone(f.request);
  const pending = f.manager.start(f.request);
  f.project.blocks[0].name = "minecraft:diamond_block";
  f.project.blocks[0].states.facing_direction = 5;
  f.project.blocks[0].nbt!.TickCount.value = "1";
  (f.project.metadata.nested as { values: number[] }).values.push(99);
  (f.request.candidateOperations[0] as { pos: number[] }).pos[0] = 99;
  (f.request.scenario as { inputs: { tick: number }[] }).inputs[0].tick = 999;
  f.request.profileId = "not-an-available-profile";
  const started = await pending;
  assert.equal(started.executionStatus, "queued");
  const input = await f.manager.readInput(started.runId);
  const { inputHash, ...body } = input;
  assert.deepEqual(body, originalRequest);
  assert.equal(
    inputHash,
    createHash("sha256").update(JSON.stringify(body)).digest("hex")
  );
  assert.equal(started.inputHash, inputHash);
  assert.equal(
    (
      input.projectSnapshot.blocks as {
        nbt: { TickCount: { value: string } };
      }[]
    )[0].nbt.TickCount.value,
    "9223372036854775806"
  );
  assert(Object.isFrozen(input));
  assert(Object.isFrozen(input.projectSnapshot));
  assert(Object.isFrozen(input.projectSnapshot.blocks));
  assert(Object.isFrozen(input.candidateOperations[0]));
  assert(Object.isFrozen(input.scenario.inputs));
  assert.throws(() => {
    (input.candidateOperations as unknown[]).push({});
  }, TypeError);
  assert.throws(() => {
    (input.projectSnapshot as { name: string }).name = "changed";
  }, TypeError);
  const stored = JSON.parse(
    await readFile(runPath(f.dataRoot, started.runId, "input.json"), "utf8")
  );
  assert.deepEqual(stored, input);
  const done = await terminalRun(f.manager, started.runId);
  assert.equal(done.executionStatus, "completed");
  started.engineProvenance.runtime.name = "False BDS claim";
  done.observationCompleteness.reasons.push("caller-only mutation");
  const again = await f.manager.inspect(started.runId);
  assert.deepEqual(again.engineProvenance, MOCK_PROFILE);
  assert(
    !again.observationCompleteness.reasons.includes("caller-only mutation")
  );
  await f.assertOriginalUnchanged();
});

test("explicit synthetic fixtures retain frozen mock provenance and reject invalid runners before opening storage", async (t) => {
  const f = await openFixture(t);
  assert.deepEqual(f.manager.profiles, [MOCK_PROFILE]);
  for (const value of [
    f.manager.profiles,
    MOCK_PROFILE,
    MOCK_PROFILE.runtime,
    MOCK_PROFILE.observer,
    MOCK_PROFILE.capabilities,
  ])
    assert(Object.isFrozen(value));
  assert.equal(MOCK_PROFILE.kind, "mock");
  assert.equal(MOCK_PROFILE.gameVersion, "not-applicable");
  assert.equal(MOCK_PROFILE.digestScope, "mock-descriptor");
  assert.equal(MOCK_PROFILE.authoritative, false);
  assert.equal(MOCK_PROFILE.loader, null);
  assert.equal(MOCK_PROFILE.capabilities.realTime, false);
  assert.equal(MOCK_PROFILE.capabilities.step, false);
  assert.match(MOCK_PROFILE.runtime.sha256, /^[a-f0-9]{64}$/);
  for (const profileId of [
    "",
    "../mock-v1",
    "bedrock-1.26.60.6",
    "java-neoforge-1.21.1",
    "MOCK-V1",
  ]) {
    await assert.rejects(
      f.manager.start({ ...f.request, profileId }),
      rehearsalCode("profile_unavailable")
    );
  }
  const isolated = await createRehearsalFixture();
  t.after(() => isolated.cleanup());
  for (const runner of [
    { kind: "bds", run: async () => {} },
    {
      kind: "mock",
      run: async () => {},
      engineProvenance: { authoritative: true },
    },
  ]) {
    await assert.rejects(
      RehearsalManager.open({
        dataRoot: isolated.dataRoot,
        runner,
      } as unknown as OpenOptions),
      rehearsalCode("runner_mismatch")
    );
    assert.deepEqual(
      await readdir(isolated.dataRoot),
      [],
      "An invalid runner must not create or lock runtime storage."
    );
  }
  await assert.rejects(
    RehearsalManager.open({
      dataRoot: f.dataRoot,
      profiles: [{ ...MOCK_PROFILE, authoritative: true }],
    } as unknown as OpenOptions),
    rehearsalCode("invalid_request")
  );
  await assert.rejects(
    f.manager.start({
      ...f.request,
      engineProvenance: { kind: "official-bds" },
    } as unknown as RunRequest),
    rehearsalCode("invalid_request")
  );
  assert.equal((await f.manager.list()).runs.length, 0);
  assert.deepEqual(
    (await readdir(runPath(f.dataRoot, "").replace(/[\\/]$/, ""))).filter(
      (name) => !name.startsWith(".")
    ),
    []
  );
});

test("rehearsal validates identities, revisions, scenario and canonical JSON before persisting", async (t) => {
  const f = await openFixture(t);
  let getterReads = 0;
  const accessor = Object.defineProperty({}, "bad", {
    enumerable: true,
    get() {
      getterReads++;
      return 1;
    },
  });
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const cases: { name: string; mutate: (request: RunRequest) => void }[] = [
    {
      name: "project path",
      mutate: (r) => {
        r.projectId = "../original";
      },
    },
    {
      name: "revision alias",
      mutate: (r) => {
        r.expectedUpdatedAt = "2026-12-05";
      },
    },
    {
      name: "stale revision",
      mutate: (r) => {
        r.expectedUpdatedAt = "2026-12-05T00:00:02.000Z";
      },
    },
    {
      name: "wrong identity",
      mutate: (r) => {
        (r.projectSnapshot as { id: string }).id = "other";
      },
    },
    {
      name: "empty version",
      mutate: (r) => {
        (r.projectSnapshot as { version: string }).version = "";
      },
    },
    {
      name: "no object snapshot",
      mutate: (r) => {
        r.projectSnapshot = [];
      },
    },
    {
      name: "scenario array",
      mutate: (r) => {
        r.scenario = [];
      },
    },
    {
      name: "negative ticks",
      mutate: (r) => {
        r.scenario = { ticks: -1 };
      },
    },
    {
      name: "fractional ticks",
      mutate: (r) => {
        r.scenario = { ticks: 0.5 };
      },
    },
    {
      name: "too many ticks",
      mutate: (r) => {
        r.scenario = { ticks: 100001 };
      },
    },
    {
      name: "NaN",
      mutate: (r) => {
        r.scenario = { ticks: Number.NaN };
      },
    },
    {
      name: "unsafe integer",
      mutate: (r) => {
        r.scenario = { value: Number.MAX_SAFE_INTEGER + 1 };
      },
    },
    {
      name: "bigint",
      mutate: (r) => {
        r.scenario = { value: 1n };
      },
    },
    {
      name: "undefined",
      mutate: (r) => {
        r.scenario = { value: undefined };
      },
    },
    {
      name: "accessor is not invoked",
      mutate: (r) => {
        r.scenario = accessor;
      },
    },
    {
      name: "sparse operations",
      mutate: (r) => {
        r.candidateOperations = new Array(2);
      },
    },
    {
      name: "Date is not JSON",
      mutate: (r) => {
        r.scenario = new Date();
      },
    },
    {
      name: "cyclic data",
      mutate: (r) => {
        r.scenario = cyclic;
      },
    },
    {
      name: "symbol property",
      mutate: (r) => {
        (r.scenario as Record<symbol, unknown>)[Symbol("hidden")] = true;
      },
    },
    {
      name: "hidden property",
      mutate: (r) => {
        Object.defineProperty(r.scenario, "hidden", { value: true });
      },
    },
  ];
  for (const item of cases) {
    await t.test(item.name, async () => {
      const request = structuredClone(f.request);
      item.mutate(request);
      await assert.rejects(
        f.manager.start(request),
        rehearsalCode("invalid_request")
      );
    });
  }
  assert.equal(getterReads, 0);
  assert.equal((await f.manager.list()).runs.length, 0);
  await f.assertOriginalUnchanged();
});

test("rehearsal copy preserves dangerous JSON keys as data without prototype pollution", async (t) => {
  const f = await openFixture(t);
  (f.request.projectSnapshot as { metadata: unknown }).metadata = JSON.parse(
    '{"__proto__":{"rehearsalPolluted":true},"constructor":{"prototype":{"rehearsalPolluted":true}}}'
  );
  const run = await f.manager.start(f.request);
  const input = await f.manager.readInput(run.runId);
  assert.equal(
    (Object.prototype as { rehearsalPolluted?: boolean }).rehearsalPolluted,
    undefined
  );
  const metadata = input.projectSnapshot.metadata as Record<string, unknown>;
  assert(Object.hasOwn(metadata, "__proto__"));
  assert.equal(
    (metadata.__proto__ as { rehearsalPolluted: boolean }).rehearsalPolluted,
    true
  );
  assert(Object.isFrozen(metadata.__proto__));
  await terminalRun(f.manager, run.runId);
});

test("rehearsal enforces input/operation limits and refuses invalid configuration before creating files", async (t) => {
  const f = await openFixture(t, {
    limits: { maxInputBytes: 1500, maxCandidateOperations: 1 },
  });
  await assert.rejects(
    f.manager.start({ ...f.request, candidateOperations: [{}, {}] }),
    rehearsalCode("invalid_request")
  );
  await assert.rejects(
    f.manager.start({ ...f.request, scenario: { text: "x".repeat(2000) } }),
    rehearsalCode("input_too_large")
  );
  const isolated = await createRehearsalFixture();
  t.after(() => isolated.cleanup());
  for (const limits of [
    { maxEvents: 0 },
    { maxPageSize: -1 },
    { maxPendingWrites: 0.5 },
    { maxRuns: DEFAULT_LIMITS.maxRuns + 1 },
    { unexpected: 1 },
  ]) {
    await assert.rejects(
      RehearsalManager.open({
        dataRoot: isolated.dataRoot,
        limits,
      } as OpenOptions),
      rehearsalCode("invalid_request")
    );
  }
  assert.deepEqual(await readdir(isolated.dataRoot), []);
  assert.throws(
    () => createMockRunner({ yieldEveryTicks: 0 }),
    /positive integer/
  );
  assert.throws(
    () => createMockRunner({ yieldEveryTicks: 0.5 }),
    /positive integer/
  );
});

test("rehearsal metadata explicitly says mock operations were not executed and completion is not a passing verdict", async (t) => {
  const f = await openFixture(t);
  const run = await f.manager.start(f.request);
  const done = await terminalRun(f.manager, run.runId);
  assert.equal(done.executionStatus, "completed");
  assert.equal(done.verdict, "not-evaluated");
  assert.equal(done.observationCompleteness.status, "complete");
  assert.equal(done.observationCompleteness.scope, "mock-metadata");
  assert.equal(done.engineProvenance.authoritative, false);
  const events = (await f.manager.readEvents(run.runId)).events;
  const metadata = (
    events[0].payload as {
      metadata: { kind: string; candidateOperationCount: number };
    }
  ).metadata;
  assert.equal(metadata.kind, "mock-metadata-only");
  assert.equal(
    metadata.candidateOperationCount,
    f.request.candidateOperations.length
  );
  assert(
    !events.some((event) =>
      JSON.stringify(event.payload).includes("minecraft:stone")
    )
  );
  const logs = await f.manager.readLogs(run.runId);
  assert(
    logs.entries.some((entry) =>
      /no Minecraft engine or candidate operation was executed/.test(entry.text)
    )
  );
  await f.assertOriginalUnchanged();
});
