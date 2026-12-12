import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Service } from "../apps/server/src/service.js";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Independent operation was blocked")), 1500);
    })]);
  } finally { clearTimeout(timer); }
}
async function fixture() {
  const data = await mkdtemp(join(tmpdir(), "dynamicx-queue-test-"));
  const service = new Service(resolve("."), data, 0);
  await service.store.init();
  const a = (await service.call("project_create", { name: "A" })).project;
  const b = (await service.call("project_create", { name: "B" })).project;
  return { service, a, b, async close() { await service.close(); await rm(data, { recursive: true, force: true }); } };
}

test("a suspended project does not block other projects or independent reads; same-project writes retain order", async () => {
  const f = await fixture(), entered = gate(), release = gate();
  const original = f.service.store.commit.bind(f.service.store);
  const order: string[] = [];
  f.service.store.commit = async (before, after) => {
    if (after.id === f.a.id && after.name === "A1") { entered.resolve(); await release.promise; }
    order.push(after.name);
    return original(before, after);
  };
  try {
    const first = f.service.call("project_save", { projectId: f.a.id, name: "A1" });
    await within(entered.promise);
    const second = f.service.call("project_save", { projectId: f.a.id, name: "A2" });
    await within(f.service.call("project_save", { projectId: f.b.id, name: "B1" }));
    await within(f.service.call("project_stats", { projectId: f.b.id }));
    await within(f.service.call("project_list", {}));
    assert.deepEqual(order, ["B1"]);
    release.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["B1", "A1", "A2"]);
    assert.equal((await f.service.store.get(f.a.id)).name, "A2");
    await assert.rejects(f.service.call("project_save", { projectId: f.a.id, invented: true }), /Invalid arguments/);
    await f.service.call("project_save", { projectId: f.a.id, name: "A3" });
    assert.equal((await f.service.store.get(f.a.id)).name, "A3");
  } finally { release.resolve(); await f.close(); }
});

test("shared catalog writes serialize without blocking unrelated project reads", async () => {
  const f = await fixture(), entered = gate(), release = gate();
  const calls: string[] = [];
  f.service.resources.import = async (_version, path) => {
    calls.push(path);
    if (path === "first") { entered.resolve(); await release.promise; }
    return {} as any;
  };
  try {
    const first = f.service.call("resource_import", { version: "1.26.60.6", path: "first" });
    await within(entered.promise);
    const second = f.service.call("resource_import", { version: "1.26.60.6", path: "second" });
    await within(f.service.call("project_stats", { projectId: f.b.id }));
    assert.deepEqual(calls, ["first"]);
    release.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(calls, ["first", "second"]);
  } finally { release.resolve(); await f.close(); }
});
