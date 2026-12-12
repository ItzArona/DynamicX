import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ProjectStore } from "../apps/server/src/store.js";
import type { Project } from "../apps/server/src/types.js";

async function fixture(t: TestContext) {
  const data = await mkdtemp(join(tmpdir(), "dynamicx-store-transaction-"));
  t.after(() =>
    rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  );
  const store = new ProjectStore(data);
  await store.init();
  const project = await store.create("original", "1.26.0.2");
  return { data, store, project };
}
const changed = (p: Project, name: string) => ({ ...structuredClone(p), name });
type StoreInternals = {
  index: (id: string, h: unknown) => Promise<void>;
  atomicWrite: (path: string, contents: string | Uint8Array) => Promise<void>;
};
const internals = (store: ProjectStore) => store as unknown as StoreInternals;
const history = (data: string, id: string) =>
  readFile(join(data, "history", id, "index.json"), "utf8").then(JSON.parse);

for (const phase of ["before-index", "after-index"] as const)
  test(`store commit ${phase} failure restores project and prior undo/redo`, async (t) => {
    const { data, store, project } = await fixture(t);
    const first = changed(project, "first");
    await store.commit(project, first);
    const prior = await history(data, project.id),
      saved = await store.get(project.id),
      next = changed(saved, "must not persist");
    const target = internals(store),
      index = target.index.bind(store);
    let injected = false;
    t.mock.method(target, "index", async (id, h) => {
      if (!injected) {
        injected = true;
        if (phase === "after-index") await index(id, h);
        throw new Error("injected history failure");
      }
      await index(id, h);
    });
    await assert.rejects(store.commit(saved, next), /injected history failure/);
    assert.deepEqual(await store.get(project.id), saved);
    assert.deepEqual(await history(data, project.id), prior);
    const restored = await store.restore(saved, "undo");
    assert.equal(restored.name, "original");
    assert.equal((await store.restore(restored, "redo")).name, "first");
    await assert.rejects(
      access(join(data, "history", project.id, "transaction.json")),
      /ENOENT/
    );
  });

for (const direction of ["undo", "redo"] as const)
  test(`store ${direction} index failure leaves both stacks and the visible project intact`, async (t) => {
    const { data, store, project } = await fixture(t);
    let current = changed(project, "edited");
    await store.commit(project, current);
    if (direction === "redo") current = await store.restore(current, "undo");
    const prior = await history(data, project.id),
      target = internals(store),
      index = target.index.bind(store);
    let fail = true;
    t.mock.method(target, "index", async (id, h) => {
      if (fail) {
        fail = false;
        throw new Error("restore index failure");
      }
      await index(id, h);
    });
    await assert.rejects(
      store.restore(current, direction),
      /restore index failure/
    );
    assert.deepEqual(await store.get(project.id), current);
    assert.deepEqual(await history(data, project.id), prior);
    assert.equal(
      (await store.restore(current, direction)).name,
      direction === "undo" ? "original" : "edited"
    );
  });

test("persistent rollback failure retains the journal and blocks reads until recovery succeeds", async (t) => {
  const { data, store, project } = await fixture(t),
    target = internals(store);
  t.mock.method(target, "index", async () => {
    throw new Error("disk unavailable");
  });
  await assert.rejects(
    store.commit(project, changed(project, "uncommitted")),
    /recovery is required/
  );
  await access(join(data, "history", project.id, "transaction.json"));
  await assert.rejects(store.get(project.id), /disk unavailable/);
  await assert.rejects(store.list(), /disk unavailable/);
  t.mock.restoreAll();
  const restarted = new ProjectStore(data);
  await restarted.init();
  assert.deepEqual(await restarted.get(project.id), project);
  assert.deepEqual(await history(data, project.id), { undo: [], redo: [] });
  await assert.rejects(restarted.restore(project, "undo"), /No edit to undo/);
});

test("project write failure preserves bytes, revision and history", async (t) => {
  const { data, store, project } = await fixture(t),
    target = internals(store),
    write = target.atomicWrite.bind(store);
  const before = await readFile(
    join(data, "projects", project.id + ".json"),
    "utf8"
  );
  let fail = true;
  t.mock.method(target, "atomicWrite", async (path, contents) => {
    if (fail && path === join(data, "projects", project.id + ".json")) {
      fail = false;
      throw new Error("project write failure");
    }
    await write(path, contents);
  });
  await assert.rejects(
    store.commit(project, changed(project, "lost")),
    /project write failure/
  );
  assert.equal(
    await readFile(join(data, "projects", project.id + ".json"), "utf8"),
    before
  );
  assert.deepEqual(await store.get(project.id), project);
  assert.deepEqual(await history(data, project.id), { undo: [], redo: [] });
});

for (const phase of ["project", "index"] as const)
  test(
    `actual process exit after ${phase} rename rolls back the interrupted transaction on restart`,
    { timeout: 15_000 },
    async (t) => {
      const { data, store, project } = await fixture(t),
        first = changed(project, "committed");
      await store.commit(project, first);
      const prior = await history(data, project.id),
        childFile = fileURLToPath(
          new URL("./support/store-crash-child.ts", import.meta.url)
        );
      const child = spawn(
        process.execPath,
        ["--import", "tsx", childFile, data, project.id, phase],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
      t.after(() => {
        if (child.exitCode === null) child.kill();
      });
      let errors = "";
      child.stderr.on("data", (b) => (errors += b.toString()));
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      });
      assert.equal(code, 73, errors);
      const restarted = new ProjectStore(data);
      await restarted.init();
      assert.deepEqual(await restarted.get(project.id), first);
      assert.deepEqual(await history(data, project.id), prior);
      assert.equal((await restarted.restore(first, "undo")).name, "original");
    }
  );

test("concurrent stale commits are serialized and one is rejected without losing undo", async (t) => {
  const { store, project } = await fixture(t),
    first = changed(project, "first"),
    second = changed(project, "second");
  const results = await Promise.allSettled([
    store.commit(project, first),
    store.commit(project, second),
  ]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].status, "rejected");
  assert.equal((await store.get(project.id)).name, "first");
  assert.equal((await store.restore(first, "undo")).name, "original");
});

test("store enforces the project budget before creating a transaction or modifying the old project", async (t) => {
  const { data, store, project } = await fixture(t),
    next = changed(project, "oversize");
  // One actual >128 MiB UTF-8 payload, not a mocked transport-size result.
  next.metadata.large = "x".repeat(128 * 1024 * 1024);
  await assert.rejects(
    store.commit(project, next),
    /128 MiB engine request budget/
  );
  next.metadata = {};
  assert.deepEqual(await store.get(project.id), project);
  assert.deepEqual(await readdir(join(data, "history")), []);
});
