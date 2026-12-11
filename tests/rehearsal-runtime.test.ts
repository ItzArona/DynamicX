import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  REHEARSAL_PROFILE,
  parseProbeArgs,
  probeEnvironment,
  runProbeCli,
} from "../scripts/rehearsal-probe.mjs";
import { createProbeFixture } from "./support/rehearsal-probe.js";

function assertUnverified(
  report: Awaited<ReturnType<typeof probeEnvironment>>
) {
  for (const key of [
    "build",
    "runtime",
    "realExecution",
    "ipc",
    "handshake",
    "observation",
    "stepping",
  ])
    assert.equal(
      report.capabilities[key],
      false,
      key + " must not be inferred from discovery."
    );
  assert.deepEqual(report.safety, {
    readOnly: true,
    downloadsPerformed: false,
    filesWritten: false,
    processesStarted: false,
    processesKilled: false,
    worldContentsRead: false,
  });
  assert.equal(report.runtime.processStarted, false);
  assert.equal(report.runtime.engineVersionVerified, false);
  assert(
    report.blockers.some(
      (blocker) => blocker.code === "NATIVE_BUILD_UNVERIFIED"
    )
  );
  assert(
    report.blockers.some(
      (blocker) => blocker.code === "RUNTIME_EXECUTION_UNVERIFIED"
    )
  );
}

test("rehearsal probe profile is deeply frozen, pinned and explicitly candidate, not an installed runtime", async () => {
  assert(Object.isFrozen(REHEARSAL_PROFILE));
  assert(Object.isFrozen(REHEARSAL_PROFILE.loader));
  assert(Object.isFrozen(REHEARSAL_PROFILE.fingerprint));
  assert.equal(REHEARSAL_PROFILE.status, "candidate");
  assert.equal(REHEARSAL_PROFILE.bdsVersion, "1.26.60.6");
  assert.equal(REHEARSAL_PROFILE.loader.version, "26.60.13");
  assert.equal(
    REHEARSAL_PROFILE.loader.sourceCommit,
    "b6b6bbf005203eea9eace18ce3e5967970a6795d"
  );
  assert.equal(REHEARSAL_PROFILE.runtimeDataVersion, "26.60.6-server.20");
  assert.equal(REHEARSAL_PROFILE.platform, "win32");
  assert.equal(REHEARSAL_PROFILE.arch, "x64");
  assert.equal(REHEARSAL_PROFILE.fingerprint.kind, "expected-profile-sha256");
  assert.match(REHEARSAL_PROFILE.fingerprint.sha256, /^[a-f0-9]{64}$/);
  assert.throws(() => {
    REHEARSAL_PROFILE.loader.version = "unverified";
  }, TypeError);
});

test("rehearsal probe arguments reject unknown, duplicate, malformed and side-effect options", () => {
  assert.deepEqual(parseProbeArgs([]), { strict: false, help: false });
  assert.deepEqual(
    parseProbeArgs([
      "--strict",
      "--project-root=fixture",
      "--source-root",
      "source",
    ]),
    { strict: true, help: false, projectRoot: "fixture", sourceRoot: "source" }
  );
  for (const argv of [
    ["--install"],
    ["--download"],
    ["--prepare"],
    ["--strict=true"],
    ["--strict", "--strict"],
    ["--sdk-root"],
    ["--sdk-root", "--strict"],
    ["--runtime-root="],
    ["--source-root=\0"],
    ["--cache-root", "a", "--cache-root=b"],
    ["--unknown=x"],
    ["--project-root=" + "x".repeat(4097)],
  ])
    assert.throws(() => parseProbeArgs(argv), TypeError);
  assert.throws(() => parseProbeArgs("not-an-array"), TypeError);
  assert.throws(() => parseProbeArgs([1]), TypeError);
});

test("rehearsal probe missing prerequisites remains read-only, leaves directories absent and reports actionable blockers", async (t) => {
  const f = await createProbeFixture();
  t.after(() => f.cleanup());
  const before = await f.snapshot();
  const report = await probeEnvironment({ ...f.options, fs: f.readonlyFs });
  assert.equal(report.mode, "probe");
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.source.status, "missing");
  assert.equal(report.sdk.status, "missing");
  assert.equal(report.runtime.status, "missing");
  assert.equal(report.tools.xmake.available, false);
  assert.equal(report.tools.clangCl.available, false);
  assert.equal(report.tools.cl.available, false);
  assert.equal(report.capabilities.buildPrerequisitesPresent, false);
  assert(
    report.blockers.some((blocker) => blocker.code === "SDK_ROOT_MISSING")
  );
  assert(
    report.blockers.some((blocker) => blocker.code === "RUNTIME_ROOT_MISSING")
  );
  assertUnverified(report);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(await f.snapshot(), before);
  await f.assertOriginalUnchanged();
});

test("rehearsal probe synthetic matching headers/artifact hashes are only metadata-match-unverified, never successful build or real execution", async (t) => {
  const f = await createProbeFixture();
  t.after(() => f.cleanup());
  await f.populateSyntheticPrerequisites();
  const before = await f.snapshot();
  const report = await probeEnvironment({ ...f.options, fs: f.readonlyFs });
  assert.equal(report.source.status, "metadata-match-unverified");
  assert.equal(report.source.worktreeContentsVerified, false);
  assert.equal(
    report.source.observed.commit,
    REHEARSAL_PROFILE.loader.sourceCommit
  );
  assert.equal(report.sdk.status, "metadata-match-unverified");
  assert.equal(report.sdk.prerequisitesPresent, true);
  assert.equal(report.sdk.metadata.provenance.independentlyVerified, false);
  assert.equal(report.sdk.transitiveIncludes.closureVerified, false);
  assert.equal(report.sdk.importLibrary.hashMatches, true);
  assert.equal(report.runtime.status, "metadata-match-unverified");
  assert(report.runtime.files.every((file) => file.hashMatches));
  assert.equal(report.capabilities.buildPrerequisitesPresent, true);
  for (const tool of ["xmake", "clangCl", "cl", "cmake", "ninja", "lip"]) {
    assert.equal(report.tools[tool].available, true);
    assert.equal(report.tools[tool].version, null);
    assert.equal(report.tools[tool].versionStatus, "not-probed");
  }
  assertUnverified(report);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(await f.snapshot(), before);
  await f.assertOriginalUnchanged();
});

test("rehearsal probe matches the pinned preloaded LL manifest and rejects ordinary mods or redirected entries", async (t) => {
  const f = await createProbeFixture();
  t.after(() => f.cleanup());
  await f.populateSyntheticPrerequisites();
  const expected = {
    name: "LeviLamina",
    version: "26.60.13",
    type: "preload-native",
    entry: "LeviLamina.dll",
  };
  const manifestPath = join(
    f.runtimeRoot,
    "mods",
    "LeviLamina",
    "manifest.json"
  );
  const variants = [
    { manifest: expected, matches: true },
    { manifest: { ...expected, type: "native" }, matches: false },
    { manifest: { ...expected, type: "preload-script" }, matches: false },
    { manifest: { ...expected, version: "26.60.14" }, matches: false },
    { manifest: { ...expected, name: "AnotherMod" }, matches: false },
    { manifest: { ...expected, entry: "../Other.dll" }, matches: false },
    { manifest: { ...expected, entry: null }, matches: false },
  ];
  for (const { manifest, matches } of variants) {
    await f.put(manifestPath, JSON.stringify(manifest));
    const before = await f.snapshot();
    const report = await probeEnvironment({ ...f.options, fs: f.readonlyFs });
    assert.equal(report.runtime.loaderManifest.versionMatches, matches);
    assert.equal(
      report.blockers.some(
        (blocker) => blocker.code === "RUNTIME_LOADER_MANIFEST_UNVERIFIED"
      ),
      !matches
    );
    assert.equal(
      report.runtime.status,
      matches ? "metadata-match-unverified" : "incomplete"
    );
    assertUnverified(report);
    assert.deepEqual(await f.snapshot(), before);
  }
  assert.deepEqual(f.writes, []);
  await f.assertOriginalUnchanged();
});

test("rehearsal probe rejects mismatching profile, artifact hashes and SDK path traversal without filesystem escape", async (t) => {
  const f = await createProbeFixture();
  t.after(() => f.cleanup());
  await f.populateSyntheticPrerequisites();
  const baseSdk = await f.readMetadata("sdk");
  const baseRuntime = await f.readMetadata("runtime");
  const mutations: {
    name: string;
    kind: "sdk" | "runtime";
    change: (metadata: Record<string, any>) => void;
    code: string;
  }[] = [
    {
      name: "wrong BDS",
      kind: "runtime",
      change: (value) => {
        value.bdsVersion = "1.26.62.1";
      },
      code: "RUNTIME_PROFILE_MISMATCH",
    },
    {
      name: "wrong loader commit",
      kind: "sdk",
      change: (value) => {
        value.loader.sourceCommit = "0".repeat(40);
      },
      code: "SDK_PROFILE_MISMATCH",
    },
    {
      name: "wrong library hash",
      kind: "sdk",
      change: (value) => {
        value.provenance.artifactSha256.importLibrary = "0".repeat(64);
      },
      code: "SDK_IMPORT_LIBRARY_HASH_UNVERIFIED",
    },
    {
      name: "wrong server hash",
      kind: "runtime",
      change: (value) => {
        value.provenance.artifactSha256.bedrockServerExe = "0".repeat(64);
      },
      code: "RUNTIME_HASH_UNVERIFIED",
    },
    {
      name: "relative escape",
      kind: "sdk",
      change: (value) => {
        value.importLibrary = "../outside.lib";
      },
      code: "SDK_PATH_INVALID",
    },
    {
      name: "absolute path",
      kind: "sdk",
      change: (value) => {
        value.includeRoot = "C:/Windows";
      },
      code: "SDK_PATH_INVALID",
    },
    {
      name: "backslash escape",
      kind: "sdk",
      change: (value) => {
        value.transitiveIncludeRoot = "..\\outside";
      },
      code: "SDK_PATH_INVALID",
    },
    {
      name: "unsafe transitive header",
      kind: "sdk",
      change: (value) => {
        value.transitiveHeaders = ["../outside.h"];
      },
      code: "SDK_TRANSITIVE_MISSING",
    },
    {
      name: "too many transitive headers",
      kind: "sdk",
      change: (value) => {
        value.transitiveHeaders = new Array(129).fill("header.h");
      },
      code: "SDK_TRANSITIVE_INVALID",
    },
    {
      name: "unsafe link library",
      kind: "sdk",
      change: (value) => {
        value.linkLibraries = ["../outside.lib"];
      },
      code: "SDK_LINK_LIBRARY_MISSING",
    },
  ];
  for (const item of mutations) {
    await t.test(item.name, async () => {
      await f.writeMetadata("sdk", baseSdk);
      await f.writeMetadata("runtime", baseRuntime);
      const metadata = structuredClone(
        item.kind === "sdk" ? baseSdk : baseRuntime
      );
      item.change(metadata);
      await f.writeMetadata(item.kind, metadata);
      const before = await f.snapshot();
      const report = await probeEnvironment({ ...f.options, fs: f.readonlyFs });
      assert(
        report.blockers.some((blocker) => blocker.code === item.code),
        item.code
      );
      if (item.kind === "sdk")
        assert.equal(report.capabilities.buildPrerequisitesPresent, false);
      assertUnverified(report);
      assert.deepEqual(await f.snapshot(), before);
      assert.deepEqual(f.writes, []);
    });
  }
  await f.assertOriginalUnchanged();
});

test("rehearsal probe bounds text, directory entries and PATH discovery and reports platform mismatch", async (t) => {
  const f = await createProbeFixture();
  t.after(() => f.cleanup());
  await f.populateSyntheticPrerequisites();
  await f.put(join(f.sourceRoot, "lip.toml"), "x".repeat(256 * 1024 + 1));
  for (let index = 0; index < 70; index++)
    await f.put(join(f.cacheRoot, "entry-" + index), "synthetic");
  const separator = process.platform === "win32" ? ";" : ":";
  const report = await probeEnvironment({
    ...f.options,
    fs: f.readonlyFs,
    platform: "linux",
    env: { PATH: new Array(130).fill(f.toolRoot).join(separator) },
  });
  assert.equal(report.source.versionMatches, false);
  assert.equal(report.source.evidence[0].error.code, "TEXT_LIMIT");
  assert.equal(report.cache.entryCount, 64);
  assert.equal(report.cache.entries.length, 64);
  assert.equal(report.cache.truncated, true);
  assert.equal(report.tools.scan.pathEntriesChecked, 128);
  assert.equal(report.tools.scan.truncated, true);
  assert.equal(report.capabilities.buildPrerequisitesPresent, false);
  assert(
    report.blockers.some((blocker) => blocker.code === "HOST_PROFILE_MISMATCH")
  );
  assertUnverified(report);
});

test("rehearsal CLI emits a single structured JSON report; strict is failure even when diagnostic probe succeeds", async (t) => {
  const f = await createProbeFixture();
  t.after(() => f.cleanup());
  const args = [
    "--project-root",
    f.projectRoot,
    "--source-root",
    f.sourceRoot,
    "--sdk-root",
    f.sdkRoot,
    "--runtime-root",
    f.runtimeRoot,
    "--cache-root",
    f.cacheRoot,
  ];
  const before = await f.snapshot();
  for (const item of [
    { args, code: 0, mode: "probe" },
    { args: [...args, "--strict"], code: 1, mode: "probe" },
    { args: ["--help"], code: 0, mode: "help" },
    { args: ["--prepare"], code: 2, mode: "error" },
  ]) {
    let output = "";
    const code = await runProbeCli(item.args, {
      write(text: string) {
        output += text;
      },
    });
    assert.equal(code, item.code);
    const report = JSON.parse(output);
    assert.equal(report.mode, item.mode);
    assert.equal(report.schemaVersion, 1);
    if (item.mode === "probe") assertUnverified(report);
    else assert.equal(report.readOnly, true);
  }
  assert.deepEqual(await f.snapshot(), before);
  await f.assertOriginalUnchanged();
});

test("rehearsal native source and manifest declare opt-in M0 loopback guard, local authenticated IPC and block observation while staying inert by default", async () => {
  const root = new URL("../native/bedrock-rehearsal/", import.meta.url);
  const manifest = JSON.parse(
    await readFile(new URL("manifest.json", root), "utf8")
  );
  assert.equal(manifest.type, "native");
  assert.equal(manifest.version, "0.1.0");
  assert.match(
    manifest.description,
    /opt-in loopback guard.*local authenticated IPC.*block observation/i
  );
  assert.match(manifest.description, /inert by default/i);
  assert.match(manifest.description, /stepping not implemented/i);
  // Preloaded LL is filtered out of the ordinary mod dependency graph.
  assert.deepEqual(manifest.dependencies, []);
  assert.equal(manifest.extraInfo.dynamicxProfile, REHEARSAL_PROFILE.id);
  assert.equal(
    manifest.extraInfo.dynamicxLoaderVersion,
    REHEARSAL_PROFILE.loader.version
  );
  assert.equal(
    manifest.extraInfo.dynamicxUpstreamCommit,
    REHEARSAL_PROFILE.loader.sourceCommit
  );
  for (const capability of [
    "ipc=opt-in",
    "handshake=opt-in",
    "blockObservation=opt-in",
    "loopbackGuard=opt-in",
    "realExecution=false",
    "stepping=false",
  ])
    assert(manifest.extraInfo.dynamicxCapabilities.includes(capability));
  const source = await readFile(new URL("src/NativePlugin.cpp", root), "utf8");
  for (const method of ["load", "enable", "disable", "unload"])
    assert(source.includes("NativePlugin::" + method + "()"));
  assert.match(
    source,
    /inert unless explicitly enabled via env vars; stepping is not implemented/
  );
  assert.match(source, /ll::getLoaderVersion\(\)/);
  assert.match(source, /loaderVersion\.major != 26/);
  assert.match(source, /loaderVersion\.minor != 60/);
  assert.match(source, /loaderVersion\.patch != 13/);
  assert.match(source, /loaderVersion\.preRelease\.has_value\(\)/);
  assert.match(source, /LoopbackGuard::installIfConfigured/);
  assert.match(source, /LoopbackGuard::uninstall/);
  assert.match(source, /mIpc\.startIfConfigured/);
  assert.match(source, /mIpc\.stop/);
  assert.match(source, /LL_REGISTER_MOD/);

  const loopbackGuard = await readFile(
    new URL("src/LoopbackGuard.cpp", root),
    "utf8"
  );
  assert.match(loopbackGuard, /DYNAMICX_REHEARSAL_LOOPBACK_ONLY/);
  assert.match(loopbackGuard, /ll::memory::hook\(/);
  assert.match(loopbackGuard, /ll::memory::unhook\(/);
  assert.match(loopbackGuard, /INADDR_LOOPBACK/);
  assert.match(loopbackGuard, /in6addr_loopback/);
  assert.match(loopbackGuard, /WSAEACCES/);

  const ipcServer = await readFile(new URL("src/IpcServer.cpp", root), "utf8");
  assert.match(ipcServer, /DYNAMICX_REHEARSAL_IPC_PORT/);
  assert.match(ipcServer, /DYNAMICX_REHEARSAL_IPC_TOKEN/);
  assert.match(ipcServer, /constantTimeEquals/);
  assert.match(ipcServer, /INADDR_LOOPBACK/);
  assert.match(ipcServer, /ll::thread::ServerThreadExecutor::getDefault\(\)/);
  assert.match(ipcServer, /CHUNK_UNLOADED/);
  assert.match(ipcServer, /"stepping",\s*false/);

  const xmake = await readFile(new URL("xmake.lua", root), "utf8");
  assert.match(xmake, /set_allowedplats\("windows"\)/);
  assert.match(xmake, /set_allowedarchs\("x64"\)/);
  assert.match(xmake, /add_syslinks\("ws2_32"\)/);
  assert.match(xmake, /ll\/api\/Versions\.h/);
  assert.match(xmake, /No download or install is performed/);
  // This is a source consistency assertion, deliberately not a C++ compile or load claim.
  assert.equal(createHash("sha256").update(source).digest("hex").length, 64);
});

test("rehearsal native mod compiles LL's real unified allocator in exactly one translation unit", async () => {
  const sourceRoot = new URL(
    "../native/bedrock-rehearsal/src/",
    import.meta.url
  );
  const sources = await Promise.all(
    (
      await readdir(sourceRoot)
    )
      .filter((name) => name.endsWith(".cpp"))
      .map(async (name) => ({
        name,
        text: await readFile(new URL(name, sourceRoot), "utf8"),
      }))
  );
  const allocators = sources.filter(({ text }) =>
    text.includes('#include "ll/api/memory/MemoryOperators.h"')
  );
  assert.deepEqual(
    allocators.map(({ name }) => name),
    ["MemoryOperators.cpp"]
  );
  assert.match(allocators[0].text, /^#define LL_MEMORY_OPERATORS\s*$/m);
  assert(
    !sources.some(({ text }) => text.includes("ll_memory_operator_overrided"))
  );
  const xmake = await readFile(
    new URL("../native/bedrock-rehearsal/xmake.lua", import.meta.url),
    "utf8"
  );
  assert.match(xmake, /add_files\("src\/\*\*\.cpp"\)/);
  assert.match(xmake, /ll\/api\/memory\/MemoryOperators\.h/);
  assert(!xmake.includes('add_defines("LL_MEMORY_OPERATORS"'));
});
