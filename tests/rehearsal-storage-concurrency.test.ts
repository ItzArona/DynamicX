import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { RehearsalStorage } from "../apps/server/src/rehearsal/storage.js";
import { DEFAULT_LIMITS } from "../apps/server/src/rehearsal/index.js";
import type { RunSummary } from "../apps/server/src/rehearsal/index.js";
import { gate, within } from "./support/rehearsal-fixtures.js";

async function fixture(t: TestContext) {
  const data = await fs.mkdtemp(join(tmpdir(), "dynamicx-storage-concurrency-"));
  const storage = await RehearsalStorage.open(data, DEFAULT_LIMITS);
  const runId = randomUUID();
  // Storage only uses the identity; manager schema validation is exercised separately.
  await storage.createRun({ runId } as RunSummary, {});
  await storage.writeLogs(runId, '{"text":"old"}\n');
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await storage.releaseLock();
    await fs.rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { storage, runId, path: storage.logsPath(runId) };
}

function sharingError(code: string) {
  return Object.assign(new Error(`injected rename ${code}`), { code });
}

test("rehearsal atomic replacement waits for an active reader without blocking another run", async t => {
  const { storage, runId, path } = await fixture(t);
  const otherId = randomUUID();
  await storage.createRun({ runId: otherId } as RunSummary, {});
  const originalOpen = fs.open;
  const originalRename = fs.rename;
  const opened = gate();
  const release = gate();
  let holding = false;
  let blockedRenames = 0;
  const openMock = t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    const file = await originalOpen(...args);
    if (String(args[0]) === path && args[1] === "r") {
      holding = true;
      t.mock.method(file, "read", async (...readArgs: Parameters<typeof file.read>) => {
        opened.resolve();
        await release.promise;
        return Object.getPrototypeOf(file).read.apply(file, readArgs);
      });
      const close = file.close.bind(file);
      t.mock.method(file, "close", async () => { try { await close(); } finally { holding = false; } });
    }
    return file;
  });
  const renameMock = t.mock.method(fs, "rename", async (from, to) => {
    if (String(to) === path && holding) {
      blockedRenames++;
      throw sharingError("EPERM");
    }
    return originalRename(from, to);
  });
  syncBuiltinESMExports();
  const read = storage.readLogs(runId);
  let write: Promise<void> | undefined;
  try {
    await within(opened.promise, "open diagnostic reader");
    write = storage.writeLogs(runId, '{"text":"new and longer"}\n');
    write.catch(() => undefined);
    await within(storage.writeLogs(otherId, '{"text":"independent"}\n'), "unrelated run publication");
    await delay(30);
    assert.equal(blockedRenames, 0, "Publication must not race this storage's open reader");
    release.resolve();
    assert.equal(await read, '{"text":"old"}\n');
    await write;
    assert.equal(await storage.readLogs(runId), '{"text":"new and longer"}\n');
  } finally {
    release.resolve();
    await Promise.allSettled([read, ...(write ? [write] : [])]);
    openMock.mock.restore();
    renameMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("rehearsal readers do not combine old stat size with a newly replaced log snapshot", async t => {
  const { storage, runId, path } = await fixture(t);
  const originalStat = fs.lstat;
  const sampled = gate();
  const release = gate();
  let held = false;
  const statMock = t.mock.method(fs, "lstat", async (...args: Parameters<typeof fs.lstat>) => {
    const info = await originalStat(...args);
    if (String(args[0]) === path && !held) {
      held = true;
      sampled.resolve();
      await release.promise;
    }
    return info;
  });
  syncBuiltinESMExports();
  const read = storage.readLogs(runId);
  let published = false;
  let write: Promise<void> | undefined;
  try {
    await within(sampled.promise, "old stat snapshot");
    write = storage.writeLogs(runId, '{"text":"a much longer complete JSON snapshot"}\n').then(() => { published = true; });
    write.catch(() => undefined);
    await delay(30);
    assert.equal(published, false, "Stat, open, bounded read and close must share the publication lock");
    release.resolve();
    assert.deepEqual(JSON.parse((await read).trim()), { text: "old" });
    await write;
    assert.deepEqual(JSON.parse((await storage.readLogs(runId)).trim()), { text: "a much longer complete JSON snapshot" });
  } finally {
    release.resolve();
    await Promise.allSettled([read, ...(write ? [write] : [])]);
    statMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("Windows transient sharing failures retry replacement without deleting the previous snapshot", { skip: process.platform !== "win32" }, async t => {
  const { storage, runId, path } = await fixture(t);
  const originalRename = fs.rename;
  let attempts = 0;
  const codes = ["EPERM", "EACCES", "EBUSY"];
  const renameMock = t.mock.method(fs, "rename", async (from, to) => {
    if (String(to) === path && attempts++ < codes.length) {
      assert.equal(await fs.readFile(path, "utf8"), '{"text":"old"}\n');
      throw sharingError(codes[attempts - 1]);
    }
    return originalRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await storage.writeLogs(runId, '{"text":"published"}\n');
    assert.equal(attempts, 4);
    assert.equal(await storage.readLogs(runId), '{"text":"published"}\n');
    assert(!(await fs.readdir(storage.runDir(runId))).some(name => name.includes(".tmp-")));
  } finally {
    renameMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("permanent and non-sharing publication failures remain bounded and preserve old data", async t => {
  for (const code of ["EPERM", "ENOSPC"]) {
    await t.test(code, async t => {
      const { storage, runId, path } = await fixture(t);
      const originalRename = fs.rename;
      let attempts = 0;
      const renameMock = t.mock.method(fs, "rename", async (from, to) => {
        if (String(to) === path) { attempts++; throw sharingError(code); }
        return originalRename(from, to);
      });
      syncBuiltinESMExports();
      try {
        await within(assert.rejects(storage.writeLogs(runId, '{"text":"not published"}\n'), { code }), "bounded publication failure");
        assert.equal(attempts, code === "EPERM" && process.platform === "win32" ? 6 : 1);
        assert.equal(await storage.readLogs(runId), '{"text":"old"}\n');
        assert(!(await fs.readdir(storage.runDir(runId))).some(name => name.includes(".tmp-")));
      } finally {
        renameMock.mock.restore();
        syncBuiltinESMExports();
      }
      await storage.writeLogs(runId, '{"text":"recovered"}\n');
      assert.equal(await storage.readLogs(runId), '{"text":"recovered"}\n');
    });
  }
});
