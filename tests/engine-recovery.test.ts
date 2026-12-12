import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Worker } from "node:worker_threads";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { Engine } from "../apps/server/src/engine.js";
import {
  testTarget,
  nativeEngine,
  repositoryRoot,
} from "./support/environment.js";

type Mode = "wasm" | "native";
interface ActiveInstance {
  transport:
    | { kind: "wasm"; worker: Worker }
    | { kind: "native"; child: ChildProcessWithoutNullStreams };
  pending: Map<string, unknown>;
}
const active = (engine: Engine) =>
  (engine as unknown as { instance: ActiveInstance }).instance;

function fixture(t: TestContext, mode: Mode) {
  const oldWasm = process.env.DYNAMICX_ENGINE_WASM,
    oldNative = process.env.DYNAMICX_ENGINE;
  if (mode === "wasm")
    process.env.DYNAMICX_ENGINE_WASM = join(
      testTarget,
      "wasm32-unknown-unknown/release/dynamicx_engine.wasm"
    );
  else {
    delete process.env.DYNAMICX_ENGINE_WASM;
    process.env.DYNAMICX_ENGINE = nativeEngine;
  }
  const engine = new Engine(repositoryRoot);
  t.after(() => {
    engine.close();
    if (oldWasm === undefined) delete process.env.DYNAMICX_ENGINE_WASM;
    else process.env.DYNAMICX_ENGINE_WASM = oldWasm;
    if (oldNative === undefined) delete process.env.DYNAMICX_ENGINE;
    else process.env.DYNAMICX_ENGINE = oldNative;
  });
  return engine;
}

for (const mode of ["wasm", "native"] as const) {
  for (const reason of ["error", "timeout"] as const) {
    test(
      `${mode} ${reason} drains concurrent requests and the first immediate retry survives stale events`,
      { timeout: 15_000 },
      async (t) => {
        const engine = fixture(t, mode);
        assert.equal(
          (await engine.call("ping")).result.engine,
          "dynamicx-engine"
        );
        if (reason === "timeout")
          t.mock.timers.enable({ apis: ["setTimeout"] });
        // All three requests are submitted before yielding to the real engine.
        // Inject the host-visible fault deterministically, without a two-minute wait.
        const calls = Array.from({ length: 3 }, () => engine.call("ping"));
        const results = Promise.allSettled(calls),
          previous = active(engine);
        const retry = calls[0].catch(() => {
          const answer = engine.call("ping");
          assert.notEqual(
            active(engine),
            previous,
            "retry must obtain a fresh instance immediately"
          );
          // A real old worker/child also exits asynchronously after termination.
          // These extra late messages verify they cannot consume new requests or output.
          if (previous.transport.kind === "wasm") {
            previous.transport.worker.emit(
              "error",
              new Error("stale worker error")
            );
            previous.transport.worker.emit("exit", 1);
          } else {
            previous.transport.child.stdout.emit(
              "data",
              "{incomplete stale output"
            );
            previous.transport.child.emit(
              "error",
              new Error("stale child error")
            );
            previous.transport.child.emit("exit", 1);
            previous.transport.child.stdin.emit(
              "error",
              new Error("stale stream error")
            );
          }
          return answer;
        });
        const failure =
          reason === "timeout"
            ? /Engine operation timed out/
            : /injected engine failure/;
        if (reason === "timeout") t.mock.timers.tick(120_000);
        else if (previous.transport.kind === "wasm")
          previous.transport.worker.emit("message", {
            id: previous.pending.keys().next().value,
            error: "injected engine failure",
          });
        else
          previous.transport.child.emit(
            "error",
            new Error("injected engine failure")
          );

        const [settled, recovered] = await Promise.all([results, retry]);
        assert.equal(recovered.result.engine, "dynamicx-engine");
        for (const result of settled) {
          assert.equal(result.status, "rejected");
          if (result.status === "rejected")
            assert.match(result.reason.message, failure);
        }
        assert.equal(
          previous.pending.size,
          0,
          "failed instance must leave no pending request or request timer"
        );
        assert.equal(active(engine).pending.size, 0);
        assert.equal(
          (await engine.call("ping")).result.engine,
          "dynamicx-engine"
        );
      }
    );
  }
}

for (const mode of ["native", "wasm"] as const)
  for (const kind of ["missing-id", "wrong-id", "malformed"] as const) {
    test(
      `${mode} ${kind} protocol frame rejects concurrent calls promptly and recovers`,
      { timeout: 10_000 },
      async (t) => {
        const engine = fixture(t, mode);
        await engine.call("ping");
        const calls = Array.from({ length: 3 }, () => engine.call("ping")),
          results = Promise.allSettled(calls),
          previous = active(engine);
        if (previous.transport.kind === "native") {
          const answer = {
            ...(kind === "wrong-id" ? { id: "not-a-pending-id" } : {}),
            ok: false,
            error: "invalid JSON fixture",
          };
          previous.transport.child.stdout.emit(
            "data",
            kind === "malformed" ? "null\n" : JSON.stringify(answer) + "\n"
          );
        } else {
          previous.transport.worker.emit(
            "message",
            kind === "malformed"
              ? null
              : {
                  ...(kind === "wrong-id" ? { id: "not-a-pending-id" } : {}),
                  error: "invalid JSON fixture",
                }
          );
        }
        for (const result of await results) {
          assert.equal(result.status, "rejected");
          if (result.status === "rejected")
            assert.match(
              result.reason.message,
              /uncorrelated|invalid response/
            );
        }
        assert.equal(previous.pending.size, 0);
        assert.equal(
          (await engine.call("ping")).result.engine,
          "dynamicx-engine"
        );
      }
    );
  }
