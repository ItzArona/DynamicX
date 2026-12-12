import { testTarget, nativeEngine } from "./support/environment.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const root = process.cwd(),
  wasmPath = join(
    testTarget,
    "wasm32-unknown-unknown/release/dynamicx_engine.wasm"
  );
interface Abi {
  memory: WebAssembly.Memory;
  abi_version(): number;
  max_input_bytes(): number;
  alloc(length: number): number;
  dealloc(pointer: number, length: number): number;
  run(pointer: number, length: number): bigint;
}
async function instance() {
  const bytes = await readFile(wasmPath),
    module = await WebAssembly.compile(bytes);
  assert.deepEqual(
    WebAssembly.Module.imports(module),
    [],
    "Wasm must not depend on WASI or native callbacks"
  );
  const { exports } = await WebAssembly.instantiate(module, {});
  return exports as unknown as Abi;
}
function response(abi: Abi, packed: bigint) {
  assert.notEqual(packed, 0n, "output allocation failed");
  const unsigned = BigInt.asUintN(64, packed),
    pointer = Number(unsigned >> 32n),
    length = Number(unsigned & 0xffffffffn);
  try {
    return JSON.parse(
      Buffer.from(new Uint8Array(abi.memory.buffer, pointer, length)).toString(
        "utf8"
      )
    );
  } finally {
    assert.equal(abi.dealloc(pointer, length), 1);
  }
}
function rawCall(abi: Abi, input: Uint8Array) {
  const pointer = abi.alloc(input.length) >>> 0;
  assert.notEqual(pointer, 0);
  try {
    new Uint8Array(abi.memory.buffer, pointer, input.length).set(input);
    return response(abi, abi.run(pointer, input.length));
  } finally {
    assert.equal(abi.dealloc(pointer, input.length), 1);
  }
}
const call = (abi: Abi, value: unknown) =>
  rawCall(abi, Buffer.from(JSON.stringify(value)));
const project = () => ({
  id: "wasm-test",
  name: "内存建筑",
  version: "1.20.12.01",
  createdAt: "",
  updatedAt: "",
  blocks: [],
  entities: [],
  metadata: {},
});

test("Wasm ABI is self-contained and uses explicit safe input/output buffer ownership", async () => {
  const abi = await instance();
  assert.equal(abi.abi_version(), 1);
  assert.equal(abi.max_input_bytes(), 128 * 1024 * 1024);
  assert.equal(abi.alloc(0), 0);
  assert.equal(abi.alloc(abi.max_input_bytes() + 1), 0);
  assert.equal(abi.dealloc(123, 12), 0);
  const pointer = abi.alloc(32);
  assert(pointer > 0);
  assert.equal(abi.dealloc(pointer, 31), 0);
  assert.equal(response(abi, abi.run(pointer, 31)).ok, false);
  assert.equal(abi.dealloc(pointer, 32), 1);
  assert.equal(abi.dealloc(pointer, 32), 0);
  assert.equal(response(abi, abi.run(pointer, 32)).ok, false);
  assert.equal(response(abi, abi.run(0, abi.max_input_bytes() + 1)).ok, false);
  const valid = call(abi, { id: "ping", op: "ping" });
  assert.equal(valid.id, "ping");
  assert.equal(valid.ok, true);
  assert.equal(valid.result.engine, "dynamicx-engine");
  for (const invalid of [
    Buffer.from("not JSON"),
    Buffer.from([255]),
    Buffer.from("null"),
    Buffer.from('{"op":42}'),
  ]) {
    const result = rawCall(abi, invalid);
    assert.equal(result.ok, false);
    assert.equal(typeof result.error, "string");
    assert.equal(result.project, undefined);
  }
  // Errors must not invalidate the instance; repeated releases must not leak response buffers.
  const sizeAfterWarmup = abi.memory.buffer.byteLength;
  for (let n = 0; n < 300; n++)
    assert.equal(call(abi, { id: n, op: "ping" }).id, n);
  assert(
    abi.memory.buffer.byteLength <= sizeAfterWarmup + 65536,
    "small repeated calls should reuse linear memory"
  );
});

test("Wasm and native NDJSON execute the same geometry, NBT, terrain and Bedrock export logic", async () => {
  const abi = await instance(),
    requests: any[] = [],
    answers: any[] = [];
  let p: any = project();
  function run(op: string, args: unknown = {}) {
    const request = { id: String(requests.length), op, project: p, args },
      answer = call(abi, request);
    requests.push(request);
    answers.push(answer);
    assert.equal(answer.ok, true, answer.error);
    if (answer.project) p = answer.project;
    return answer;
  }
  run("shape_box", {
    from: [0, 0, 0],
    to: [4, 4, 4],
    block: { name: "minecraft:stone" },
    hollow: true,
  });
  assert.equal(p.blocks.length, 98);
  run("block_set", {
    pos: [2, 1, 1],
    block: { name: "minecraft:chest", states: { facing_direction: 2 } },
  });
  run("nbt_container", {
    pos: [2, 1, 1],
    items: [{ slot: 0, name: "minecraft:diamond", count: 16 }],
  });
  run("region_rotate", { from: [0, 0, 0], to: [4, 4, 4], degrees: 90 });
  run("terrain_noise", {
    from: [7, 0, 0],
    to: [10, 4, 3],
    seed: 17,
    scale: 3,
    amplitude: 2,
    baseHeight: 2,
    block: { name: "minecraft:dirt" },
    surface: { name: "minecraft:grass" },
  });
  const exported = run("export_structure");
  assert.equal(Buffer.from(exported.result.base64, "base64")[0], 10);
  const level = run("export_level");
  const levelBytes = Buffer.from(level.result.base64, "base64");
  assert.equal(levelBytes.readUInt32LE(4), levelBytes.length - 8);
  const imported = call(abi, {
    id: "import",
    op: "import_structure",
    project: project(),
    args: { base64: exported.result.base64, origin: [20, 30, 40] },
  });
  assert.equal(imported.ok, true);
  assert.equal(imported.project.blocks.length, p.blocks.length);
  assert(imported.project.blocks.some((b: any) => b.nbt?.Items));
  const failure = call(abi, {
    id: "oversized",
    op: "block_fill",
    project: p,
    args: {
      from: [0, 0, 0],
      to: [999, 999, 999],
      block: { name: "minecraft:stone" },
    },
  });
  assert.equal(failure.ok, false);
  assert.equal(failure.project, undefined);
  const native = execFileSync(nativeEngine, [], {
    input: requests.map((r) => JSON.stringify(r)).join("\n") + "\n",
    maxBuffer: 16 * 1024 * 1024,
  })
    .toString()
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    native,
    answers,
    "native and Wasm must have byte-semantic identical JSON results"
  );
});

test("Wasm handles a growing input memory view and preserves caller project on failure", async () => {
  const abi = await instance();
  const request = {
    id: "large",
    op: "project_stats",
    project: {
      ...project(),
      metadata: { padding: "x".repeat(2 * 1024 * 1024) },
    },
  };
  const bytes = Buffer.from(JSON.stringify(request)),
    before = abi.memory.buffer,
    pointer = abi.alloc(bytes.length);
  assert(pointer > 0);
  new Uint8Array(abi.memory.buffer, pointer, bytes.length).set(bytes);
  const result = response(abi, abi.run(pointer, bytes.length));
  assert.equal(result.ok, true);
  assert.equal(result.result.blockCount, 0);
  assert.equal(abi.dealloc(pointer, bytes.length), 1);
  assert(abi.memory.buffer.byteLength > before.byteLength);
  const invalid = call(abi, {
    op: "nbt_set",
    project: project(),
    args: {
      pos: [0, 0, 0],
      nbt: { bad: { type: "long", value: "9223372036854775808" } },
    },
  });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /integer/);
  assert.equal(invalid.project, undefined);
  assert.equal(
    call(abi, { op: "project_stats", project: project() }).result.blockCount,
    0
  );
});

test("Java targets retain native/Wasm geometry parity and cannot enter the Bedrock codec", async () => {
  const abi = await instance();
  for (const version of ["1.20.1", "1.21.1"]) {
    const p = {
      ...project(),
      version,
      blocks: [
        {
          pos: [0, 0, 0],
          name: "minecraft:oak_stairs",
          states: { facing: "north", half: "bottom", shape: "inner_left" },
        },
      ],
    };
    const request = {
      id: "java-rotate",
      op: "region_rotate",
      project: p,
      args: { from: [0, 0, 0], to: [0, 0, 0], degrees: 90 },
    };
    const wasm = call(abi, request);
    assert.equal(wasm.ok, true);
    assert.equal(wasm.project.blocks[0].states.facing, "east");
    const native = JSON.parse(
      execFileSync(nativeEngine, [], {
        input: JSON.stringify(request) + "\n",
      }).toString()
    );
    assert.deepEqual(wasm, native);
    const rejected = call(abi, {
      op: "export_structure",
      project: p,
      args: {},
    });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /Java codec/);
  }
});

test("the isolated BDS target preserves native/Wasm codec parity and shared coordinate limits", async () => {
  const abi = await instance(),
    requests: any[] = [];
  const p = {
    ...project(),
    version: "1.26.60.6",
    blocks: [{ pos: [0, 64, 0], name: "minecraft:stone", states: {} }],
  };
  for (const op of ["project_validate", "export_structure", "export_level"])
    requests.push({ id: op, op, project: p, args: {} });
  for (const y of [-2048, 2047, -2049, 2048])
    requests.push({
      id: "y-" + y,
      op: "block_set",
      project: p,
      args: { pos: [0, y, 0], block: { name: "minecraft:stone" } },
    });
  const wasm = requests.map((request) => call(abi, request));
  const native = execFileSync(nativeEngine, [], {
    input: requests.map((request) => JSON.stringify(request)).join("\n") + "\n",
    maxBuffer: 4 * 1024 * 1024,
  })
    .toString()
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(wasm, native);
  assert(wasm.slice(0, 5).every((answer) => answer.ok === true));
  for (const answer of wasm.slice(5)) {
    assert.equal(answer.ok, false);
    assert.equal(answer.project, undefined);
    assert.match(answer.error, /Y coordinate/);
  }
  assert.equal(p.version, "1.26.60.6");
  assert.deepEqual(p.blocks[0].pos, [0, 64, 0]);
});
