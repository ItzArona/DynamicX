import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Engine, assertProjectFitsEngine } from "../apps/server/src/engine.js";
import { requiresEntityPermission } from "../apps/server/src/store.js";
import type { Project } from "../apps/server/src/types.js";
import {
  nativeEngine,
  repositoryRoot,
  useNativeTestEngine,
} from "./support/environment.js";

const project = (): Project => ({
  id: "00000000-0000-4000-8000-000000000000",
  name: "limits",
  version: "1.26.0.2",
  createdAt: "",
  updatedAt: "",
  blocks: [],
  entities: [],
  metadata: {},
});
function deep(depth: number) {
  let value: unknown = {};
  for (let i = 0; i < depth; i++) value = { nested: value };
  return value;
}

test(
  "arbitrary NBT depth fails before serialization/Java codec without poisoning the native engine",
  { timeout: 10_000 },
  async (t) => {
    useNativeTestEngine();
    const engine = new Engine(repositoryRoot);
    t.after(() => engine.close());
    assert.equal((await engine.call("ping")).ok, true);
    for (const version of ["1.26.0.2", "1.21.1"]) {
      const p = project();
      p.version = version;
      await assert.rejects(
        engine.call("nbt_set", p, {
          pos: [0, 0, 0],
          nbt: { bad: { type: "compound", value: deep(10_000) } },
        }),
        /depth limit/
      );
      await assert.rejects(
        engine.call(
          "export_structure",
          { ...p, metadata: { nested: deep(10_000) } },
          {}
        ),
        /depth limit/
      );
    }
    assert.equal((await engine.call("ping")).result.engine, "dynamicx-engine");
    assert.throws(() => requiresEntityPermission(deep(10_000)), /depth limit/);
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    await assert.rejects(engine.call("ping", undefined, { cycle }), /cycles/);
    assert.equal(requiresEntityPermission(cycle), false);
  }
);

test(
  "native NDJSON malformed/deep frames return prompt errors and the next request still succeeds",
  { timeout: 10_000 },
  async (t) => {
    const child = spawn(nativeEngine, [], { stdio: ["pipe", "pipe", "pipe"] });
    t.after(() => child.kill());
    const lines: string[] = [];
    let buffer = "";
    child.stdout.setEncoding("utf8");
    const done = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.stdout.on("data", (chunk) => {
        buffer += chunk;
        let at: number;
        while ((at = buffer.indexOf("\n")) >= 0) {
          lines.push(buffer.slice(0, at));
          buffer = buffer.slice(at + 1);
        }
        if (lines.length === 3) resolve();
      });
    });
    const nested =
      '{"id":"deep-frame","op":"ping","args":' +
      "[".repeat(300) +
      "0" +
      "]".repeat(300) +
      "}";
    child.stdin.end(
      "not json\n" +
        nested +
        "\n" +
        JSON.stringify({ id: "survivor", op: "ping" }) +
        "\n"
    );
    await done;
    const [syntax, deepFrame, ping] = lines.map((line) => JSON.parse(line));
    assert.equal(syntax.ok, false);
    assert.match(syntax.error, /invalid JSON/);
    assert.equal(deepFrame.ok, false);
    assert.equal(deepFrame.id, "deep-frame");
    assert.match(deepFrame.error, /recursion limit/);
    assert.equal(ping.id, "survivor");
    assert.equal(ping.ok, true);
  }
);

test(
  "TS schema and native engine agree on Y bounds including transformed and entity positions",
  { timeout: 10_000 },
  async (t) => {
    useNativeTestEngine();
    const engine = new Engine(repositoryRoot);
    t.after(() => engine.close());
    let p = project();
    for (const y of [-2048, 2047])
      p = (
        await engine.call("block_set", p, {
          pos: [0, y, 0],
          block: { name: "minecraft:stone" },
        })
      ).project!;
    for (const y of [-2049, 2048]) {
      await assert.rejects(
        engine.call("block_set", p, {
          pos: [0, y, 0],
          block: { name: "minecraft:stone" },
        }),
        /-2048\.\.2047/
      );
      await assert.rejects(
        engine.call("entity_add", p, {
          entity: { id: "out", identifier: "minecraft:pig", pos: [0, y, 0] },
        }),
        /-2048\.\.2047/
      );
    }
    await assert.rejects(
      engine.call("region_copy", p, {
        from: [0, 2047, 0],
        to: [0, 2047, 0],
        offset: [0, 1, 0],
      }),
      /-2048\.\.2047/
    );
    assert.equal((await engine.call("project_validate", p)).result.valid, true);
  }
);

test(
  "a small real native mutation cannot return a project over the next-request budget",
  { timeout: 90_000 },
  async (t) => {
    useNativeTestEngine();
    const engine = new Engine(repositoryRoot);
    t.after(() => engine.close());
    const before = project(),
      bytes = JSON.stringify(before),
      args = {
        from: [0, 0, 0],
        to: [2299, 0, 0],
        block: {
          name: "minecraft:chest",
          nbt: { text: { type: "string", value: "x".repeat(60_000) } },
        },
      };
    assert(
      Buffer.byteLength(JSON.stringify(args)) < 64 * 1024,
      "the input must fit easily: only output replication crosses 128 MiB"
    );
    await assert.rejects(
      engine.call("block_fill", before, args),
      /128 MiB engine request budget/
    );
    assert.equal(JSON.stringify(before), bytes);
    assert.equal(
      (await engine.call("project_validate", before)).result.valid,
      true
    );
    assert.equal((await engine.call("ping")).ok, true);
  }
);

test(
  "project commit depth includes the next request envelope",
  { timeout: 10_000 },
  async (t) => {
    useNativeTestEngine();
    const engine = new Engine(repositoryRoot);
    t.after(() => engine.close());
    for (let depth = 110; depth <= 122; depth++) {
      const p = project();
      p.metadata = { value: deep(depth) };
      let fits = true;
      try {
        assertProjectFitsEngine(p);
      } catch (error) {
        fits = false;
        assert.match((error as Error).message, /depth limit/);
      }
      if (fits)
        assert.equal(
          (await engine.call("ping", p)).ok,
          true,
          `accepted commit depth ${depth} must remain requestable`
        );
      else await assert.rejects(engine.call("ping", p), /depth limit/);
    }
  }
);
