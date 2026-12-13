import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { zipSync } from "fflate";
import { discoverRuntimes } from "../apps/server/src/runtime-server/config.js";
import { RuntimeInstance } from "../apps/server/src/runtime-server/instance.js";
import { snapshotDirectory } from "./support/rehearsal-fixtures.js";

// These inert bytes test metadata identity and isolated copying, not a Java game.
async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), "dynamicx-integrity-fixture-"));
  const source = join(base, "installation"), copies = join(base, "copies");
  await mkdir(source); await mkdir(copies);
  const files: Record<string, string> = {
    "bin/java.exe": "inert launcher fixture",
    "user_jvm_args.txt": "-Xmx1G\n",
    "libraries/fixture_args.txt": "-cp libraries/server.jar;libraries/loader.jar fixture.Main\n",
    "libraries/server.jar": "inert server jar bytes",
    "libraries/loader.jar": "inert loader jar bytes",
    "mods/extension.jar": "inert mod jar bytes",
    "config/extension.toml": "enabled=true\n",
    "defaultconfigs/extension.toml": "default=true\n",
    "scripts/startup.js": "inert script bytes",
    "server.properties": "level-name=original-save\nview-distance=12\n",
    "original-save/level.dat": "original world bytes",
    "world/level.dat": "original default world bytes",
    "logs/latest.log": "mutable log",
    "cache/download.bin": "mutable cache",
  };
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(source, path)), { recursive: true });
    await writeFile(join(source, path), text);
  }
  await writeFile(join(source, "dynamicx-runtime.json"), JSON.stringify({
    kind: "java", gameVersion: "1.21.1", installed: true, loader: "neoforge",
    loaderVersion: "fixture", launchReady: true,
    launch: { command: "bin/java.exe", args: ["@user_jvm_args.txt", "@libraries/fixture_args.txt", "nogui"], cwd: "." },
  }));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  async function discover() {
    const result = await discoverRuntimes({ sources: [source] });
    assert.deepEqual(result.diagnostics, []);
    assert.equal(result.runtimes.length, 1);
    return result.runtimes[0];
  }
  async function prepare(runtime: Awaited<ReturnType<typeof discover>>) {
    return RuntimeInstance.prepare(runtime, "metadata-integrity-only",
      { bytes: zipSync({ "level.dat": Buffer.from("prepared world fixture") }) },
      { temporaryRoot: copies }, new AbortController().signal, async () => {});
  }
  return { base, source: await realpath(source), copies, discover, prepare };
}

for (const path of ["libraries/server.jar", "libraries/loader.jar", "mods/extension.jar", "config/extension.toml", "defaultconfigs/extension.toml", "scripts/startup.js"]) {
  test(`metadata only: Java ${path} mutation changes the installation profile`, async t => {
    const f = await fixture(t), before = await f.discover();
    assert(before.artifacts.some(file => file.path === path));
    await writeFile(join(f.source, path), "different bytes for " + path);
    const after = await f.discover();
    assert.notEqual(after.profile.id, before.profile.id);
    assert.notEqual(after.profile.runtime.sha256, before.profile.runtime.sha256);
    assert.notEqual(after.profile.loader!.sha256, before.profile.loader!.sha256);
    assert.match(after.profile.runtime.name, /copied installation tree.*not full JRE/);
    await assert.rejects(f.prepare(before), { code: "RUNTIME_CHANGED" });
    assert.deepEqual(await readdir(f.copies), [], "Failed preparation cleans only its owned copy.");
  });
}

for (const mutation of ["added", "missing"] as const) {
  test(`metadata only: ${mutation} executable content changes discovery and invalidates a captured profile`, async t => {
    const f = await fixture(t), before = await f.discover();
    if (mutation === "added") await writeFile(join(f.source, "mods", "added.jar"), "inert new mod");
    else await rm(join(f.source, "mods", "extension.jar"));
    const changed = await snapshotDirectory(f.source), after = await f.discover();
    assert.notEqual(before.profile.id, after.profile.id);
    await assert.rejects(f.prepare(before), { code: "RUNTIME_CHANGED" });
    assert.deepEqual(await snapshotDirectory(f.source), changed, "Rejecting stale identity must never restore/delete originals.");
    assert.deepEqual(await readdir(f.copies), []);
  });
}

test("metadata only: mutable world/log/cache bytes are excluded consistently and originals survive successful preparation", async t => {
  const f = await fixture(t), runtime = await f.discover();
  for (const path of ["original-save/level.dat", "world/level.dat", "logs/latest.log", "cache/download.bin"])
    await writeFile(join(f.source, path), "new mutable bytes");
  assert.deepEqual((await f.discover()).profile, runtime.profile);
  const before = await snapshotDirectory(f.source), instance = await f.prepare(runtime);
  try {
    assert.equal(await readFile(join(instance.root, "mods", "extension.jar"), "utf8"), "inert mod jar bytes");
    assert.equal(await readFile(join(instance.root, "world", "level.dat"), "utf8"), "prepared world fixture");
    for (const path of ["logs", "cache", "original-save"])
      await assert.rejects(readFile(join(instance.root, path)), { code: "ENOENT" });
    assert.match(await readFile(join(instance.root, "server.properties"), "utf8"), /server-ip=127\.0\.0\.1/);
  } finally { await instance.stop(); }
  assert.deepEqual(await snapshotDirectory(f.source), before);
  assert.deepEqual(await readdir(f.copies), []);
});

for (const mutation of ["changed", "added", "missing", "destination-tampered"] as const) {
  test(`metadata only: deterministic ${mutation} DURING copy is rejected`, async t => {
    const f = await fixture(t), runtime = await f.discover();
    const originalCopy = fs.copyFile;
    let injected = false;
    const mod = join(f.source, "mods", "extension.jar");
    t.mock.method(fs, "copyFile", async (from: any, to: any, mode?: number) => {
      await originalCopy(from, to, mode);
      if (!injected && resolve(String(from)) === resolve(mod)) {
        injected = true;
        if (mutation === "changed") await writeFile(mod, "mutated at copy boundary");
        if (mutation === "added") await writeFile(join(f.source, "mods", "late.jar"), "late executable bytes");
        if (mutation === "missing") await rm(mod);
        if (mutation === "destination-tampered") await writeFile(to, "corrupted copied executable");
      }
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(f.prepare(runtime), { code: "RUNTIME_CHANGED" });
      assert.equal(injected, true, "Mutation hook must hit the actual copy path.");
      assert.deepEqual(await readdir(f.copies), []);
      if (mutation === "changed") assert.equal(await readFile(mod, "utf8"), "mutated at copy boundary");
      if (mutation === "added") assert.equal(await readFile(join(f.source, "mods", "late.jar"), "utf8"), "late executable bytes");
      if (mutation === "missing") await assert.rejects(readFile(mod), { code: "ENOENT" });
    } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  });
}

for (const name of ["mods/linked", "logs"] as const) {
  test(`metadata only: rejects ${name} directory links during discovery and copying`, async t => {
    const f = await fixture(t), runtime = await f.discover();
    const target = join(f.base, "outside"); await mkdir(target);
    await writeFile(join(target, "external.jar"), "outside sentinel");
    if (name === "logs") await rm(join(f.source, name), { recursive: true });
    await symlink(target, join(f.source, name), process.platform === "win32" ? "junction" : "dir");
    const found = await discoverRuntimes({ sources: [f.source] });
    assert.equal(found.runtimes.length, 0); assert.match(found.diagnostics.join("\n"), /UNSAFE_RUNTIME_PATH/);
    await assert.rejects(f.prepare(runtime), { code: "UNSAFE_RUNTIME_PATH" });
    assert.equal(await readFile(join(target, "external.jar"), "utf8"), "outside sentinel");
    assert.deepEqual(await readdir(f.copies), []);
  });
}

for (const level of ["mods", "config", "libraries"] as const) {
  test(`metadata only: custom level-name cannot hide ${level} executable inputs`, async (t) => {
    const f = await fixture(t);
    await writeFile(
      join(f.source, "server.properties"),
      `level-name=${level}\n`
    );
    const found = await discoverRuntimes({ sources: [f.source] });
    assert.equal(found.runtimes.length, 0);
    assert.match(found.diagnostics.join("\n"), /UNSAFE_RUNTIME_PATH/);
  });
}

test("metadata only: arbitrary custom level directory without a real save stays in artifact identity", async (t) => {
  const f = await fixture(t);
  await writeFile(
    join(f.source, "server.properties"),
    "level-name=extensions\n"
  );
  await mkdir(join(f.source, "extensions"));
  await writeFile(
    join(f.source, "extensions", "entry.jar"),
    "inert extra executable"
  );
  const before = await f.discover();
  assert(before.artifacts.some((file) => file.path === "extensions/entry.jar"));
  await writeFile(
    join(f.source, "extensions", "entry.jar"),
    "mutated extra executable"
  );
  assert.notEqual((await f.discover()).profile.id, before.profile.id);
});

test("metadata only: the inert Java launcher is installation-relative and never depends on PATH", async (t) => {
  const f = await fixture(t),
    previous = process.env.PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  });
  process.env.PATH = "";
  const runtime = await f.discover();
  assert.equal(runtime.commandRelative, true);
  assert.equal(
    resolve(f.source, runtime.command),
    join(f.source, "bin", "java.exe")
  );
  assert(runtime.artifacts.some((file) => file.path === "bin/java.exe"));
  const instance = await f.prepare(runtime);
  try {
    assert.equal(
      await readFile(join(instance.root, runtime.command), "utf8"),
      "inert launcher fixture"
    );
  } finally {
    await instance.stop();
  }
  assert.deepEqual(await readdir(f.copies), []);
});

for (const selection of ["PATH", "absolute"] as const) {
  test(`metadata only: ${selection} Java links resolve to a pinned regular launcher without relaxing integrity`, async (t) => {
    const f = await fixture(t),
      bin = join(f.base, "path-bin"),
      jdk = join(f.base, "jdk");
    await mkdir(bin);
    await mkdir(jdk);
    const launcher = join(jdk, "launcher"),
      replacement = join(jdk, "replacement");
    const alternative = join(f.base, "java-alternative");
    const alias = join(bin, process.platform === "win32" ? "java.exe" : "java");
    await writeFile(launcher, "inert external launcher");
    await writeFile(replacement, "different external launcher");
    try {
      await symlink(launcher, alternative, "file");
      await symlink(alternative, alias, "file");
    } catch (error) {
      if (
        process.platform !== "win32" ||
        (error as NodeJS.ErrnoException).code !== "EPERM"
      )
        throw error;
      t.skip(
        "Windows file symlinks require Developer Mode or symlink privileges"
      );
      return;
    }
    const manifest = join(f.source, "dynamicx-runtime.json");
    const meta = JSON.parse(await readFile(manifest, "utf8"));
    meta.launch.command = selection === "PATH" ? "java" : alias;
    await writeFile(manifest, JSON.stringify(meta));
    const previous = process.env.PATH;
    t.after(() => {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
    });
    process.env.PATH = bin;
    const runtime = await f.discover();
    assert.equal(runtime.commandRelative, false);
    assert.equal(runtime.command, await realpath(launcher));
    const before = await snapshotDirectory(f.source);
    // Switching the system alias must not redirect a captured run to another JVM.
    await rm(alternative);
    await symlink(replacement, alternative, "file");
    const instance = await f.prepare(runtime);
    try {
      assert.equal(runtime.command, await realpath(launcher));
    } finally {
      await instance.stop();
    }
    assert.equal((await f.discover()).command, await realpath(replacement));
    assert.deepEqual(await snapshotDirectory(f.source), before);
    await writeFile(launcher, "changed after discovery");
    await assert.rejects(f.prepare(runtime), { code: "RUNTIME_CHANGED" });
    await rm(launcher);
    await symlink(replacement, launcher, "file");
    await assert.rejects(f.prepare(runtime), { code: "UNSAFE_RUNTIME_PATH" });
    assert.deepEqual(await readdir(f.copies), []);
  });
}
