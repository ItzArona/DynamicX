import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { zipSync } from "fflate";
import { RuntimeInstance } from "../apps/server/src/runtime-server/instance.js";
import { RuntimeIpc } from "../apps/server/src/runtime-server/ipc.js";
import type { InstalledRuntime } from "../apps/server/src/runtime-server/types.js";

// Synthetic child/IPC fixtures exercise the owned-session contract, not a BDS game.
async function fixture(t: TestContext) {
  const source = await mkdtemp(join(tmpdir(), "dynamicx-handshake-contract-"));
  await mkdir(join(source, "mods"));
  const instance = await RuntimeInstance.prepare(
    {
      source,
      command: "synthetic-never-spawned.exe",
      commandRelative: true,
      args: [],
      artifacts: [],
      profile: {
        kind: "bedrock-ll",
        gameVersion: "1.26.60.6",
        loader: { version: "26.60.13" },
      },
    } as InstalledRuntime,
    "synthetic-handshake-contract",
    { bytes: zipSync({ "level.dat": Buffer.from("inert world fixture") }) },
    { startupTimeoutMs: 2000, stopTimeoutMs: 1000 },
    new AbortController().signal,
    async () => {}
  );
  const child = Object.assign(new EventEmitter(), {
    pid: process.pid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {
      throw new Error("Synthetic child must never kill a process");
    },
  });
  child.stdin.on("data", (chunk: Buffer) => {
    if (chunk.toString().trim() === "stop")
      queueMicrotask(() => child.emit("close", 0, null));
  });
  t.mock.method(
    childProcess,
    "spawn",
    (_command: unknown, _args: unknown, options: any) => {
      assert.equal(options.cwd, instance.root);
      assert.equal(
        options.env.DYNAMICX_REHEARSAL_SESSION_ID,
        instance.sessionId
      );
      assert.equal(options.env.DYNAMICX_REHEARSAL_OWNED_ROOT, instance.root);
      assert.equal(options.env.DYNAMICX_REHEARSAL_LOOPBACK_ONLY, "1");
      assert.equal(options.shell, false);
      queueMicrotask(() =>
        child.stdout.write("Version: 1.26.60.6\nServer started\n")
      );
      return child as any;
    }
  );
  syncBuiltinESMExports();
  let closed = 0;
  const hello: Record<string, any> = {
    protocolVersion: 1,
    executionProtocolVersion: 1,
    bdsVersion: "1.26.60.6",
    gameVersion: "1.26.60.6",
    loaderVersion: "26.60.13",
    pluginName: "DynamicXBedrockRehearsal",
    pluginVersion: "0.2.0",
    sessionId: instance.sessionId,
    processId: child.pid,
    capabilities: {
      loopbackGuard: true,
      executeCommand: true,
      runScenario: true,
      tickObservation: true,
      blockObservation: true,
    },
  };
  const ipc = {
    async request(op: string, fields: Record<string, unknown>) {
      assert.equal(op, "handshake");
      assert.equal(fields.token, instance.token);
      return hello;
    },
    close() {
      closed++;
    },
  };
  t.mock.method(RuntimeIpc, "connect", async (port: number) => {
    assert.equal(port, instance.ipcPort);
    return ipc as unknown as RuntimeIpc;
  });
  t.after(async () => {
    try {
      await instance.stop();
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await rm(source, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  return { instance, hello, ipc, closed: () => closed };
}

test("identity contract only: current observer handshake binds the owned session before IPC is retained", async (t) => {
  const f = await fixture(t);
  await f.instance.start(new AbortController().signal);
  assert.equal(f.instance.handshake, f.hello);
  assert.equal(f.instance.ipc, f.ipc);
  assert.equal(f.closed(), 0);
});

const invalid = [
  [
    "legacy 0.1 observer without sessionId",
    (hello: Record<string, any>) => {
      hello.pluginVersion = "0.1.0";
      delete hello.sessionId;
    },
  ],
  [
    "different owned session",
    (hello: Record<string, any>) => {
      hello.sessionId = "f".repeat(48);
    },
  ],
  [
    "wrong protocol",
    (hello: Record<string, any>) => {
      hello.protocolVersion = 2;
    },
  ],
  [
    "wrong installed BDS version",
    (hello: Record<string, any>) => {
      hello.bdsVersion = "1.26.62.1";
    },
  ],
  [
    "different observer",
    (hello: Record<string, any>) => {
      hello.pluginName = "OtherObserver";
    },
  ],
  [
    "inactive loopback guard",
    (hello: Record<string, any>) => {
      hello.capabilities.loopbackGuard = false;
    },
  ],
  [
    "wrong server pid",
    (hello: Record<string, any>) => {
      hello.processId++;
    },
  ],
  [
    "wrong loader",
    (hello: Record<string, any>) => {
      hello.loaderVersion = "26.60.12";
    },
  ],
  [
    "old plugin",
    (hello: Record<string, any>) => {
      hello.pluginVersion = "0.1.0";
    },
  ],
  [
    "no block observations",
    (hello: Record<string, any>) => {
      delete hello.capabilities.blockObservation;
    },
  ],
] as const;

for (const [name, mutate] of invalid) {
  test(`identity contract only: rejects ${name} without accepting the IPC connection`, async (t) => {
    const f = await fixture(t);
    mutate(f.hello);
    await assert.rejects(f.instance.start(new AbortController().signal), {
      code: "RUNTIME_IDENTITY_MISMATCH",
    });
    assert.equal(f.instance.handshake, undefined);
    assert.equal(f.instance.ipc, undefined);
    assert.equal(
      f.closed(),
      1,
      "Failed identity must close the authenticated connection."
    );
  });
}
