import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Service } from "../apps/server/src/service.js";
import {
  RehearsalManager,
  type RehearsalRunner,
  type RunnerContext,
  type RuntimeProfile,
} from "../apps/server/src/rehearsal/index.js";
import { gate, within } from "./support/rehearsal-fixtures.js";
import { testRoot, useNativeTestEngine } from "./support/environment.js";

// Only API/job/persistence contracts are tested with this injected descriptor.
// It is deliberately synthetic, not evidence of an installed or executed server.
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const profile: RuntimeProfile = {
  id: "synthetic-bridge-contract-only",
  kind: "bedrock-ll",
  gameVersion: "1.26.60.6",
  digestScope: "installed-artifacts",
  runtime: {
    name: "Synthetic transport descriptor, not Minecraft",
    version: "fixture",
    sha256: hash("fixture-runtime"),
  },
  loader: {
    name: "Synthetic loader",
    version: "fixture",
    sha256: hash("fixture-loader"),
  },
  observer: {
    name: "Synthetic observer",
    version: "fixture",
    sha256: hash("fixture-observer"),
  },
  capabilities: { recording: true, replay: false, realTime: true, step: false },
  installed: true,
  authoritative: false,
};
async function fixture(t: TestContext, runner?: RehearsalRunner) {
  useNativeTestEngine();
  const data = await mkdtemp(join(tmpdir(), "dynamicx-runtime-contract-"));
  const service = new Service(testRoot, data, 19491, { sources: [], runner });
  t.after(async () => {
    await service.close();
    await rm(data, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });
  await service.init();
  return { service, data };
}
async function emitBoundary(
  context: RunnerContext,
  sequence: number,
  phase: "initial" | "final"
) {
  await context.emit({
    protocolVersion: 1,
    runId: context.runId,
    requestId: "synthetic-" + sequence,
    sequence,
    tick: phase === "initial" ? 0 : 2,
    phase,
    type: "keyframe",
    payload: { contractFixture: true },
  });
}

test("default runtime manager never silently substitutes the old mock profile", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "dynamicx-no-runtime-"));
  const manager = await RehearsalManager.open({
    dataRoot: data,
    runtime: { sources: [] },
  });
  t.after(async () => {
    await manager.close();
    await rm(data, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });
  assert.deepEqual(manager.profiles, []);
  await assert.rejects(
    manager.start({
      profileId: "mock-v1",
      projectId: "test",
      expectedUpdatedAt: "2026-12-05T00:00:01.000Z",
      projectSnapshot: {},
      candidateOperations: [],
      scenario: { ticks: 1 },
    }),
    { code: "profile_unavailable" }
  );
  assert.equal((await manager.list()).runs.length, 0);
});

test("public dry_run rejects unavailable exact runtimes for both editions without changing a project", async (t) => {
  const { service } = await fixture(t);
  assert.equal(service.status().dryRun.fidelity, "runtime");
  assert.deepEqual(service.status().dryRun.profiles, []);
  for (const version of ["1.26.60.6", "1.26.62.1", "1.21.1", "1.20.1"]) {
    const project = (
      await service.call("project_create", {
        name: "Missing " + version,
        version,
      })
    ).project;
    const before = await service.store.get(project.id);
    await assert.rejects(
      service.call("dry_run", { projectId: project.id, ticks: 1, wait: false }),
      { code: "RUNTIME_UNAVAILABLE" }
    );
    assert.deepEqual(await service.store.get(project.id), before);
  }
});

test(
  "bridge contract only: wait=false captures a revision without holding the editor queue and supports scoped cancellation/restart",
  { timeout: 15000 },
  async (t) => {
    const entered = gate<RunnerContext>(),
      release = gate<void>();
    t.after(() => release.resolve());
    let calls = 0;
    const runner: RehearsalRunner = {
      kind: "runtime-server",
      profiles: [profile],
      async run(context) {
        calls++;
        await context.phase("loading");
        await context.phase("running");
        await emitBoundary(context, 1, "initial");
        await context.log("synthetic contract first");
        await context.log("synthetic contract second");
        entered.resolve(context);
        await release.promise;
        if (context.signal.aborted) return;
        await context.phase("collecting");
        await emitBoundary(context, 2, "final");
      },
    };
    const { service, data } = await fixture(t, runner);
    const project = (
      await service.call("project_create", {
        name: "Captured revision",
        version: "1.26.60.6",
      })
    ).project;
    const other = (
      await service.call("project_create", {
        name: "Different scope",
        version: "1.26.60.6",
      })
    ).project;
    const before = await service.store.get(project.id);
    const started = (
      await within(
        service.call("dry_run", {
          projectId: project.id,
          ticks: 2,
          wait: false,
          commands: [{ command: "say fixture", tick: 1 }],
        }),
        "nonblocking public dry_run"
      )
    ).result;
    const context = await within(entered.promise, "injected runner entered");
    assert.equal(started.sourceRevision, before.updatedAt);
    assert.equal(context.input.expectedUpdatedAt, before.updatedAt);
    assert.equal(context.input.scenario.includeEntities, false);
    assert.deepEqual(context.input.candidateOperations, []);
    assert.deepEqual(context.input.projectSnapshot.entities, []);
    assert.equal(started.simulatedTicks, 0);
    assert.deepEqual(started.trace, []);
    await within(
      service.call("entity_add", {
        projectId: project.id,
        entity: { id: "fixture", identifier: "minecraft:pig", pos: [0, 64, 0] },
      }),
      "edit while runtime held"
    );
    assert.equal((await service.store.get(project.id)).entities.length, 1);
    assert.deepEqual(
      context.input.projectSnapshot.entities,
      [],
      "Running snapshot must not observe later editor mutations."
    );
    await assert.rejects(
      service.call("dry_run", {
        projectId: project.id,
        expectedUpdatedAt: before.updatedAt,
        wait: false,
      }),
      { code: "PROJECT_REVISION_CHANGED" }
    );
    assert.equal(calls, 1);
    const queued = (
      await service.call("dry_run", {
        projectId: project.id,
        ticks: 2,
        wait: false,
      })
    ).result;
    assert.equal(queued.executionStatus, "queued");
    const scoped = { projectId: other.id, runId: started.runId };
    await assert.rejects(service.call("dry_run_inspect", scoped), {
      code: "RUN_NOT_FOUND",
    });
    await assert.rejects(service.call("dry_run_cancel", scoped), {
      code: "RUN_NOT_FOUND",
    });
    const page = (
      await service.call("dry_run_inspect", {
        projectId: project.id,
        runId: started.runId,
        limit: 1,
      })
    ).result;
    assert.equal(page.events.length, 1);
    assert.equal(page.logs.entries.length, 1);
    assert.equal(page.logs.hasMore, true);
    const logs = (
      await service.call("dry_run_inspect", {
        projectId: project.id,
        runId: started.runId,
        limit: 1,
        logOffset: page.logs.nextOffset,
      })
    ).result.logs;
    assert.equal(logs.entries[0].text, "synthetic contract second");
    assert.equal(
      (
        await service.call("dry_run_cancel", {
          projectId: project.id,
          runId: queued.runId,
        })
      ).result.executionStatus,
      "cancelled"
    );
    assert.equal(
      (
        await service.call("dry_run_cancel", {
          projectId: project.id,
          runId: started.runId,
        })
      ).result.executionStatus,
      "cancelled"
    );
    assert(context.signal.aborted);
    release.resolve();
    const after = await service.store.get(project.id);
    await service.close();
    const reopened = new Service(testRoot, data, 19492, { sources: [] });
    try {
      await reopened.init();
      const retained = (
        await reopened.call("dry_run_inspect", {
          projectId: project.id,
          runId: started.runId,
        })
      ).result;
      assert.equal(retained.executionStatus, "cancelled");
      assert.equal(retained.sourceRevision, before.updatedAt);
      assert.equal(retained.simulatedTicks, 0);
      assert.deepEqual(retained.trace, []);
      assert.deepEqual(await reopened.store.get(project.id), after);
      assert.equal(
        JSON.parse(
          await readFile(
            join(data, "rehearsals", started.runId, "input.json"),
            "utf8"
          )
        ).expectedUpdatedAt,
        before.updatedAt
      );
    } finally {
      await reopened.close();
    }
  }
);

test(
  "bridge contract only: default wait=true waits for terminal persistence while unrelated edits remain responsive",
  { timeout: 15000 },
  async (t) => {
    const entered = gate<void>(),
      release = gate<void>();
    t.after(() => release.resolve());
    const runner: RehearsalRunner = {
      kind: "runtime-server",
      profiles: [profile],
      async run(context) {
        await context.phase("loading");
        await context.phase("running");
        await emitBoundary(context, 1, "initial");
        entered.resolve();
        await release.promise;
        await context.phase("collecting");
        await emitBoundary(context, 2, "final");
      },
    };
    const { service } = await fixture(t, runner);
    const project = (
      await service.call("project_create", {
        name: "Synchronous runtime contract",
        version: "1.26.60.6",
      })
    ).project;
    let settled = false;
    const pending = service
      .call("dry_run", { projectId: project.id, ticks: 2 })
      .finally(() => {
        settled = true;
      });
    await within(entered.promise, "synchronous runner entered");
    assert.equal(settled, false);
    await within(
      service.call("project_create", { name: "Editor still usable" }),
      "unrelated edit during synchronous wait"
    );
    release.resolve();
    const completed = (await within(pending, "terminal public dry_run")).result;
    assert.equal(completed.executionStatus, "completed");
    assert.equal(completed.verdict, "inconclusive");
    assert.equal(completed.authoritative, false);
    assert.equal(completed.observationCompleteness.status, "incomplete");
    assert.equal(
      completed.observationCompleteness.scope,
      "runtime-command-and-block-observations"
    );
    assert.equal(completed.simulatedTicks, 0);
    assert.deepEqual(completed.trace, []);
    const page = (
      await service.call("dry_run_inspect", {
        projectId: project.id,
        runId: completed.runId,
        limit: 1,
      })
    ).result;
    assert.equal(page.hasMore, true);
    assert.equal(page.nextAfterSequence, 1);
    const last = (
      await service.call("dry_run_inspect", {
        projectId: project.id,
        runId: completed.runId,
        limit: 1,
        afterSequence: page.nextAfterSequence,
      })
    ).result;
    assert.equal(last.events[0].phase, "final");
    assert.equal(last.hasMore, false);
  }
);
