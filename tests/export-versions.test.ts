import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { Service } from "../apps/server/src/service.js";
import { testRoot, useNativeTestEngine } from "./support/environment.js";

// Sharing the production codec would let matching encoder/decoder bugs pass these checks.
class NbtReader {
  at: number;
  constructor(readonly bytes: Buffer, offset = 0) {
    this.at = offset;
  }
  take(length: number) {
    assert(Number.isInteger(length) && length >= 0);
    assert(this.at + length <= this.bytes.length, "truncated NBT");
    const value = this.bytes.subarray(this.at, this.at + length);
    this.at += length;
    return value;
  }
  byte() {
    return this.take(1)[0];
  }
  int() {
    return this.take(4).readInt32LE();
  }
  length() {
    const n = this.int();
    assert(n >= 0 && n <= 4_000_000);
    return n;
  }
  string() {
    return this.take(this.take(2).readUInt16LE()).toString("utf8");
  }
  root() {
    assert.equal(this.byte(), 10);
    this.string();
    return this.payload(10);
  }
  payload(type: number, depth = 0): any {
    assert(depth < 64);
    switch (type) {
      case 1:
        return this.take(1).readInt8();
      case 2:
        return this.take(2).readInt16LE();
      case 3:
        return this.int();
      case 4:
        return this.take(8).readBigInt64LE();
      case 5:
        return this.take(4).readFloatLE();
      case 6:
        return this.take(8).readDoubleLE();
      case 7:
        return this.take(this.length());
      case 8:
        return this.string();
      case 9: {
        const element = this.byte(),
          length = this.length();
        return Array.from({ length }, () => this.payload(element, depth + 1));
      }
      case 10: {
        const value: Record<string, any> = Object.create(null);
        for (let tag = this.byte(); tag !== 0; tag = this.byte()) {
          const name = this.string();
          assert(!Object.hasOwn(value, name));
          value[name] = this.payload(tag, depth + 1);
        }
        return value;
      }
      case 11:
        return Array.from({ length: this.length() }, () => this.int());
      case 12:
        return Array.from({ length: this.length() }, () =>
          this.take(8).readBigInt64LE()
        );
      default:
        assert.fail("unknown NBT tag " + type);
    }
  }
}
function decode(bytes: Uint8Array) {
  const reader = new NbtReader(Buffer.from(bytes)),
    root = reader.root();
  assert.equal(reader.at, bytes.length);
  return root;
}

// The reader uses the file-format contract, not exporter helpers, so layout mistakes remain observable.
function walEntries(log: Buffer) {
  const records: Buffer[] = [],
    fragments: Buffer[] = [];
  let at = 0;
  while (at < log.length) {
    const remaining = 32768 - (at % 32768);
    if (remaining < 7) {
      at += remaining;
      continue;
    }
    assert(at + 7 <= log.length);
    const size = log.readUInt16LE(at + 4),
      type = log[at + 6];
    assert(size <= remaining - 7);
    at += 7;
    const data = log.subarray(at, at + size);
    assert.equal(data.length, size);
    at += size;
    if (type === 1) {
      assert.equal(fragments.length, 0);
      records.push(data);
    } else if (type === 2) {
      assert.equal(fragments.length, 0);
      fragments.push(data);
    } else if (type === 3) {
      assert(fragments.length);
      fragments.push(data);
    } else if (type === 4) {
      assert(fragments.length);
      fragments.push(data);
      records.push(Buffer.concat(fragments));
      fragments.length = 0;
    } else assert.fail("invalid physical log record");
  }
  assert.equal(fragments.length, 0);
  const entries: { key: Buffer; value: Buffer }[] = [];
  for (const record of records) {
    let offset = 12;
    assert(record.length >= 12);
    const count = record.readUInt32LE(8);
    const varint = () => {
      let value = 0,
        shift = 0;
      for (;;) {
        assert(offset < record.length);
        const b = record[offset++];
        value += (b & 127) * 2 ** shift;
        if (!(b & 128)) return value;
        shift += 7;
        assert(shift < 35);
      }
    };
    const slice = () => {
      const length = varint();
      assert(offset + length <= record.length);
      const value = record.subarray(offset, offset + length);
      offset += length;
      return value;
    };
    for (let i = 0; i < count; i++) {
      assert.equal(record[offset++], 1);
      entries.push({ key: slice(), value: slice() });
    }
    assert.equal(offset, record.length);
  }
  return entries;
}
function subchunkPalette(value: Buffer) {
  assert.equal(value[0], 9);
  assert.equal(value[1], 1);
  assert.equal(value[3] & 1, 0);
  const bits = value[3] >>> 1;
  assert([1, 2, 3, 4, 5, 6, 8, 16].includes(bits));
  const paletteAt = 4 + Math.ceil(4096 / Math.floor(32 / bits)) * 4,
    count = value.readInt32LE(paletteAt);
  assert(count > 0);
  const reader = new NbtReader(value, paletteAt + 4),
    palette = Array.from({ length: count }, () => reader.root());
  assert.equal(reader.at, value.length);
  return palette;
}

test(
  "shared preview source does not change target .mcstructure/.mcworld versions",
  { timeout: 120000 },
  async () => {
    useNativeTestEngine();
    const data = await mkdtemp(join(tmpdir(), "dynamicx-export-versions-")),
      service = new Service(testRoot, data, 19486);
    await service.init();
    try {
      for (const target of [
        {
          version: "1.26.62.1",
          mode: "exact",
          palette: 18168865,
          network: 2225,
          release: [1, 26, 62, 1, 0],
          chunk: 42,
        },
        {
          version: "1.26.60.6",
          mode: "shared",
          palette: 18168865,
          network: 2225,
          release: [1, 26, 60, 6, 0],
          chunk: 42,
        },
        {
          version: "1.20.12.01",
          mode: "shared",
          palette: 18090528,
          network: 594,
          release: [1, 20, 12, 1, 0],
          chunk: 40,
        },
        {
          version: "1.26.0.2",
          mode: "shared",
          palette: 18168865,
          network: 924,
          release: [1, 26, 0, 2, 0],
          chunk: 42,
        },
      ]) {
        const created = await service.call("project_create", {
            name: "导出版本 " + target.version,
            version: target.version,
          }),
          projectId = created.project.id;
        assert.equal(created.versionInfo.resourceVersion, "1.26.62.1");
        assert.equal(created.versionInfo.resourceMode, target.mode);
        await service.call("block_batch", {
          projectId,
          blocks: [
            { pos: [0, 4, 0], name: "minecraft:stone" },
            { pos: [1, 4, 0], name: "minecraft:cherry_planks" },
          ],
        });
        const exported = (await service.call("export_structure", { projectId }))
            .result,
          structure = decode(await readFile(exported.path));
        assert.equal(structure.format_version, 1);
        assert.deepEqual(structure.size, [2, 1, 1]);
        const blockPalette = structure.structure.palette.default.block_palette;
        assert.deepEqual(
          blockPalette.map((b: any) => b.name),
          ["minecraft:air", "minecraft:stone", "minecraft:cherry_planks"]
        );
        assert(blockPalette.every((b: any) => b.version === target.palette));
        const world = (await service.call("export_world", { projectId }))
            .result,
          archive = unzipSync(await readFile(world.path));
        const level = Buffer.from(archive["level.dat"]);
        assert.equal(level.readUInt32LE(0), 10);
        assert.equal(level.readUInt32LE(4), level.length - 8);
        const metadata = decode(level.subarray(8));
        assert.equal(metadata.NetworkVersion, target.network);
        assert.equal(metadata.StorageVersion, 10);
        assert.deepEqual(
          metadata.MinimumCompatibleClientVersion,
          target.release
        );
        assert.deepEqual(metadata.lastOpenedWithVersion, target.release);
        const embedded = decode(archive["dynamicx/structure.mcstructure"]);
        assert(
          embedded.structure.palette.default.block_palette.every(
            (b: any) => b.version === target.palette
          )
        );
        const records = walEntries(Buffer.from(archive["db/000002.log"])),
          chunkVersions = records.filter(
            (e) => e.key.length === 9 && e.key[8] === 0x2c
          ),
          sections = records.filter(
            (e) => e.key.length === 10 && e.key[8] === 0x2f
          );
        assert.equal(chunkVersions.length, 1);
        assert.equal(chunkVersions[0].value[0], target.chunk);
        assert.equal(sections.length, 24);
        const palettes = sections.flatMap((e) => subchunkPalette(e.value));
        assert(palettes.some((b) => b.name === "minecraft:cherry_planks"));
        assert(palettes.every((b) => b.version === target.palette));
        assert.equal(
          JSON.parse(Buffer.from(archive["dynamicx/project.json"]).toString())
            .version,
          target.version
        );
        assert.equal(
          (await service.store.get(projectId)).version,
          target.version
        );
        assert(
          !Object.keys(archive).some((name) =>
            name.startsWith("resource_packs/")
          ),
          "official preview textures are not copied into world exports"
        );
      }
      assert.deepEqual(
        JSON.parse(await readFile(join(data, "resources.json"), "utf8")).map(
          (r: any) => r.version
        ),
        ["1.26.62.1"]
      );
    } finally {
      service.close();
      await rm(data, { recursive: true, force: true });
    }
  }
);
