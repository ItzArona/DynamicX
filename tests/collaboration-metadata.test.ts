import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CollaborationData } from "../apps/server/src/collaboration.js";
import type { Engine } from "../apps/server/src/engine.js";
import type { Project } from "../apps/server/src/types.js";

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const structure = Buffer.from("complete exported structure");
const original = { ...fs };
const kinds = ["references", "assets"] as const;
type Kind = (typeof kinds)[number];

function project(version = "1.26.0.2"): Project {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    name: "metadata fixture",
    version,
    createdAt: now,
    updatedAt: now,
    blocks: [],
    entities: [],
    metadata: {},
  };
}
async function fixture(t: TestContext) {
  const data = await fs.mkdtemp(
    join(tmpdir(), "dynamicx-collaboration-metadata-")
  );
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await original.rm(data, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });
  const engine = {
    async call() {
      return {
        result: {
          base64: structure.toString("base64"),
          blockCount: 1,
          size: [1, 1, 1],
        },
      };
    },
  } as unknown as Engine;
  const collaboration = new CollaborationData(data, engine);
  await collaboration.init();
  return { data, collaboration, owner: project(), unrelated: project() };
}
async function save(
  collaboration: CollaborationData,
  kind: Kind,
  owner: Project,
  name = "record"
) {
  if (kind === "references")
    return (await collaboration.addReference(owner.id, name, png, "image/png"))
      .reference;
  return (
    await collaboration.saveAsset(owner, {
      name,
      scope: "project",
      from: [0, 0, 0],
      to: [0, 0, 0],
    })
  ).asset;
}
async function list(
  collaboration: CollaborationData,
  kind: Kind,
  owner: Project
) {
  if (kind === "references") {
    const result = await collaboration.references(owner.id);
    return { records: result.references, warnings: result.warnings };
  }
  const result = await collaboration.assets("project", owner.id);
  return { records: result.assets, warnings: result.warnings };
}
function read(collaboration: CollaborationData, kind: Kind, id: string) {
  return kind === "references"
    ? collaboration.reference(id)
    : collaboration.asset(id);
}
function remove(
  collaboration: CollaborationData,
  kind: Kind,
  owner: Project,
  id: string
) {
  return kind === "references"
    ? collaboration.removeReference(owner.id, id)
    : collaboration.removeAsset(id, owner.id);
}
function extension(kind: Kind, owner: Project) {
  return kind === "references"
    ? ".img"
    : owner.version === "1.21.1"
    ? ".nbt"
    : ".mcstructure";
}
function deferred<T>() {
  return Promise.withResolvers<T>();
}

// Intercept both the legacy final-path write and the staged FileHandle write,
// so this regression fails on the original code rather than waiting for a hook.
function pauseMetadataWrite(t: TestContext, directory: string) {
  const reached = deferred<string>(),
    resume = deferred<void>();
  let held = false;
  const matches = (path: unknown) =>
    dirname(String(path)) === directory &&
    /\.json(?:\.tmp-.+)?$/.test(basename(String(path)));
  t.mock.method(fs, "writeFile", async (path, data, options) => {
    if (!held && matches(path)) {
      held = true;
      await original.writeFile(path, "{", options);
      reached.resolve(String(path));
      await resume.promise;
    }
    return original.writeFile(path, data, options);
  });
  t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    const file = await original.open(...args);
    if (!held && matches(args[0])) {
      held = true;
      const write = file.writeFile.bind(file);
      t.mock.method(
        file,
        "writeFile",
        async (...writeArgs: Parameters<typeof file.writeFile>) => {
          await write("{");
          reached.resolve(String(args[0]));
          await resume.promise;
          await file.truncate(0);
          await file.write(writeArgs[0] as string, 0, "utf8");
        }
      );
    }
    return file;
  });
  syncBuiltinESMExports();
  return { reached: reached.promise, release: () => resume.resolve() };
}

for (const kind of kinds) {
  test(
    `${kind}: partial metadata writes are invisible and unrelated projects remain usable`,
    { timeout: 10_000 },
    async (t) => {
      const { data, collaboration, owner, unrelated } = await fixture(t);
      const existing = await save(
        collaboration,
        kind,
        unrelated,
        "already committed"
      );
      const directory = join(data, kind),
        gate = pauseMetadataWrite(t, directory);
      const pending = save(collaboration, kind, owner);
      try {
        const temporary = await gate.reached;
        assert.equal(await original.readFile(temporary, "utf8"), "{");
        const result = await list(collaboration, kind, unrelated);
        assert.deepEqual(
          result.records.map((record) => record.id),
          [existing.id]
        );
        assert.equal(result.warnings, undefined);
        const visible = await original.readdir(directory);
        assert.deepEqual(
          visible.filter((name) => name.endsWith(".json")),
          [existing.id + ".json"]
        );
        assert.deepEqual((await list(collaboration, kind, owner)).records, []);
        // A second writer must finish even while the first writer is paused.
        const independent = await save(
          collaboration,
          kind,
          unrelated,
          "independent writer"
        );
        assert(
          (await list(collaboration, kind, unrelated)).records.some(
            (record) => record.id === independent.id
          )
        );
      } finally {
        gate.release();
        await pending;
      }
      const committed = await pending;
      assert.equal(
        (await list(collaboration, kind, owner)).records[0].id,
        committed.id
      );
      assert.deepEqual(
        await original.readFile(
          join(directory, committed.id + extension(kind, owner))
        ),
        kind === "references" ? png : structure
      );
      assert(
        !(await original.readdir(directory)).some((name) =>
          name.includes(".tmp-")
        )
      );
    }
  );

  test(`${kind}: persistent malformed and mismatched records warn without poisoning other projects`, async (t) => {
    const { data, collaboration, owner, unrelated } = await fixture(t);
    const valid = await save(collaboration, kind, unrelated);
    const source = await save(collaboration, kind, owner);
    const directory = join(data, kind);
    const malformed = [
      () => "{",
      () => "null",
      () => "[]",
      (id: string) => JSON.stringify({ ...source, id, createdAt: 17 }),
      (id: string) =>
        JSON.stringify({ ...source, id, createdAt: "invalid date" }),
      () => JSON.stringify({ ...source, id: valid.id }),
      (id: string) => JSON.stringify({ ...source, id, projectId: null }),
      (id: string) =>
        JSON.stringify(
          kind === "assets"
            ? { ...source, id, scope: "unknown" }
            : { ...source, id, mime: "text/html" }
        ),
    ];
    const ids: string[] = [];
    for (const contents of malformed) {
      const id = randomUUID();
      ids.push(id);
      await fs.writeFile(join(directory, id + ".json"), contents(id));
    }
    await fs.writeFile(join(directory, "legacy.json"), "{");
    const untouchedTemp = join(directory, source.id + ".json.tmp-unowned");
    await fs.writeFile(untouchedTemp, "unfinished unrelated writer");
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await list(collaboration, kind, unrelated);
      assert.deepEqual(
        result.records.map((record) => record.id),
        [valid.id]
      );
      assert.equal(result.warnings?.length, malformed.length + 1);
      assert(
        result.warnings?.every((warning) =>
          warning.startsWith("Ignored invalid ")
        )
      );
    }
    for (const id of ids) {
      await assert.rejects(read(collaboration, kind, id), {
        name: "InvalidMetadataError",
      });
      await assert.rejects(remove(collaboration, kind, owner, id), {
        name: "InvalidMetadataError",
      });
    }
    const restarted = new CollaborationData(data, {} as Engine);
    await restarted.init();
    assert.equal(
      (await list(restarted, kind, unrelated)).warnings?.length,
      malformed.length + 1
    );
    assert.equal(
      await fs.readFile(untouchedTemp, "utf8"),
      "unfinished unrelated writer"
    );
    await save(collaboration, kind, owner, "still writable");
  });

  test(`${kind}: lists tolerate metadata removed after directory enumeration`, async (t) => {
    const { data, collaboration, owner, unrelated } = await fixture(t);
    const removed = await save(collaboration, kind, owner),
      retained = await save(collaboration, kind, unrelated);
    const path = join(data, kind, removed.id + ".json");
    let injected = false;
    t.mock.method(fs, "readFile", async (...args) => {
      if (!injected && String(args[0]) === path) {
        injected = true;
        await remove(collaboration, kind, owner, removed.id);
      }
      return original.readFile(...args);
    });
    syncBuiltinESMExports();
    const result = await list(collaboration, kind, unrelated);
    assert(injected);
    assert.deepEqual(
      result.records.map((record) => record.id),
      [retained.id]
    );
    assert.equal(result.warnings, undefined);
  });

  test(`${kind}: authorization and owned binary association survive concurrent removals`, async (t) => {
    const { data, collaboration, owner, unrelated } = await fixture(t);
    if (kind === "assets") owner.version = "1.21.1";
    const record = await save(collaboration, kind, owner);
    const directory = join(data, kind),
      binary = join(directory, record.id + extension(kind, owner));
    await assert.rejects(
      remove(collaboration, kind, unrelated, record.id),
      /belongs to another project/
    );
    assert.deepEqual(
      await fs.readFile(binary),
      kind === "references" ? png : structure
    );
    const foreignBinary = join(
      directory,
      record.id + (kind === "assets" ? ".mcstructure" : ".nbt")
    );
    await fs.writeFile(foreignBinary, "foreign binary");
    const reached = deferred<void>(),
      resume = deferred<void>();
    const path = join(directory, record.id + ".json");
    let reads = 0;
    t.mock.method(fs, "readFile", async (...args) => {
      const result = await original.readFile(...args);
      if (String(args[0]) === path && ++reads <= 2) {
        if (reads === 2) reached.resolve();
        await resume.promise;
      }
      return result;
    });
    syncBuiltinESMExports();
    const first = remove(collaboration, kind, owner, record.id),
      second = remove(collaboration, kind, owner, record.id);
    await reached.promise;
    resume.resolve();
    await Promise.all([first, second]);
    assert.equal(await fs.readFile(foreignBinary, "utf8"), "foreign binary");
    await assert.rejects(fs.access(path), { code: "ENOENT" });
    await assert.rejects(fs.access(binary), { code: "ENOENT" });
  });

  test(`${kind}: direct reads racing a remove report ENOENT without exposing mismatched bytes`, async (t) => {
    const { data, collaboration, owner, unrelated } = await fixture(t);
    const record = await save(collaboration, kind, owner);
    const retained = await save(collaboration, kind, unrelated);
    const path = join(data, kind, record.id + ".json");
    let injected = false;
    t.mock.method(fs, "readFile", async (...args) => {
      const result = await original.readFile(...args);
      if (!injected && String(args[0]) === path) {
        injected = true;
        await remove(collaboration, kind, owner, record.id);
      }
      return result;
    });
    syncBuiltinESMExports();
    const pending =
      kind === "references"
        ? collaboration.reference(record.id)
        : collaboration.instantiate(owner, {
            id: record.id,
            origin: [0, 0, 0],
          });
    await assert.rejects(pending, { code: "ENOENT" });
    assert.equal(
      (await list(collaboration, kind, unrelated)).records[0].id,
      retained.id
    );
  });

  for (const phase of ["binary-write", "metadata-write", "publish"] as const) {
    test(`${kind}: ${phase} failure removes only owned files`, async (t) => {
      const { data, collaboration, owner, unrelated } = await fixture(t);
      const existing = await save(collaboration, kind, unrelated);
      const directory = join(data, kind),
        unownedTemp = join(directory, existing.id + ".json.tmp-unowned");
      await fs.writeFile(unownedTemp, "do not remove");
      const before = (await fs.readdir(directory)).sort();
      if (phase === "publish") {
        t.mock.method(fs, "link", async () => {
          throw new Error("injected publication failure");
        });
      } else {
        t.mock.method(
          fs,
          "open",
          async (...args: Parameters<typeof fs.open>) => {
            const file = await original.open(...args);
            const metadata = String(args[0]).includes(".json.tmp-");
            if (metadata === (phase === "metadata-write")) {
              const write = file.writeFile.bind(file);
              t.mock.method(file, "writeFile", async () => {
                await write("partial");
                throw new Error("injected write failure");
              });
            }
            return file;
          }
        );
      }
      syncBuiltinESMExports();
      await assert.rejects(
        save(collaboration, kind, owner),
        /injected (publication|write) failure/
      );
      assert.deepEqual((await fs.readdir(directory)).sort(), before);
      assert.equal(await fs.readFile(unownedTemp, "utf8"), "do not remove");
      assert.equal(
        (await list(collaboration, kind, unrelated)).records[0].id,
        existing.id
      );
    });
  }

  for (const collision of ["binary", "temporary", "metadata"] as const) {
    test(`${kind}: ${collision} collision never overwrites or cleans unowned paths`, async (t) => {
      const { data, collaboration, owner } = await fixture(t);
      const directory = join(data, kind),
        sentinel = "preexisting foreign contents";
      let foreignPath = "";
      if (collision === "metadata") {
        t.mock.method(
          fs,
          "link",
          async (...args: Parameters<typeof fs.link>) => {
            foreignPath = String(args[1]);
            await original.writeFile(args[1], sentinel);
            return original.link(...args);
          }
        );
      } else {
        t.mock.method(
          fs,
          "open",
          async (...args: Parameters<typeof fs.open>) => {
            const metadata = String(args[0]).includes(".json.tmp-");
            if (metadata === (collision === "temporary")) {
              foreignPath = String(args[0]);
              await original.writeFile(args[0], sentinel);
            }
            return original.open(...args);
          }
        );
      }
      syncBuiltinESMExports();
      await assert.rejects(save(collaboration, kind, owner), {
        code: "EEXIST",
      });
      assert(foreignPath);
      assert.equal(await original.readFile(foreignPath, "utf8"), sentinel);
      assert.deepEqual(await original.readdir(directory), [
        basename(foreignPath),
      ]);
    });
  }

  test(`${kind}: unexpected read errors remain visible instead of being mistaken for corruption`, async (t) => {
    const { data, collaboration, owner } = await fixture(t);
    const record = await save(collaboration, kind, owner),
      path = join(data, kind, record.id + ".json");
    t.mock.method(fs, "readFile", async (...args) => {
      if (String(args[0]) === path)
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      return original.readFile(...args);
    });
    syncBuiltinESMExports();
    await assert.rejects(list(collaboration, kind, owner), { code: "EACCES" });
  });
}
