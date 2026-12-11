import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  REHEARSAL_PROFILE,
  SDK_INCLUDE_HEADERS,
  SDK_TRANSITIVE_HEADERS,
  SDK_METADATA_FILENAME,
  RUNTIME_METADATA_FILENAME,
} from "../../scripts/rehearsal-probe.mjs";
import {
  createRehearsalFixture,
  snapshotDirectory,
} from "./rehearsal-fixtures.js";

const hash = (content: string) =>
  createHash("sha256").update(content).digest("hex");

export async function createProbeFixture() {
  const fixture = await createRehearsalFixture();
  const projectRoot = join(fixture.root, "probe");
  const sourceRoot = join(projectRoot, "source");
  const sdkRoot = join(projectRoot, "sdk");
  const runtimeRoot = join(projectRoot, "runtime");
  const cacheRoot = join(projectRoot, "cache");
  const toolRoot = join(projectRoot, "tools");
  await fs.mkdir(projectRoot);
  const options = {
    projectRoot,
    sourceRoot,
    sdkRoot,
    runtimeRoot,
    cacheRoot,
    platform: "win32",
    arch: "x64",
    env: { PATH: "" },
  };
  const writes: string[] = [];
  const readonlyFs = {
    ...fs,
    async open(path: fs.PathLike, flags: string | number, ...args: unknown[]) {
      assert.equal(flags, "r", "Probe must open only read handles.");
      return (fs.open as (...args: unknown[]) => ReturnType<typeof fs.open>)(
        path,
        flags,
        ...args
      );
    },
  } as unknown as typeof fs;
  for (const name of [
    "writeFile",
    "appendFile",
    "mkdir",
    "mkdtemp",
    "rename",
    "rm",
    "unlink",
    "copyFile",
    "cp",
    "symlink",
    "link",
    "truncate",
    "chmod",
    "chown",
  ]) {
    (readonlyFs as unknown as Record<string, unknown>)[name] = async () => {
      writes.push(name);
      assert.fail("Read-only probe attempted fs." + name);
    };
  }
  async function put(path: string, bytes: string) {
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.writeFile(path, bytes);
  }
  const metadata = {
    schemaVersion: 1,
    profileId: REHEARSAL_PROFILE.id,
    platform: REHEARSAL_PROFILE.platform,
    arch: REHEARSAL_PROFILE.arch,
    bdsVersion: REHEARSAL_PROFILE.bdsVersion,
    loader: { ...REHEARSAL_PROFILE.loader },
    runtimeDataVersion: REHEARSAL_PROFILE.runtimeDataVersion,
  };
  async function populateSyntheticPrerequisites() {
    await put(
      join(sourceRoot, ".git", "HEAD"),
      REHEARSAL_PROFILE.loader.sourceCommit + "\n"
    );
    await put(join(sourceRoot, "lip.toml"), 'version = "26.60.13"\n');
    await put(
      join(sourceRoot, "xmake.lua"),
      'add_requires("bedrockdata v26.60.6-server.20")\n'
    );
    for (const header of SDK_INCLUDE_HEADERS)
      await put(
        join(sdkRoot, "include", header),
        "// Synthetic header, not a real SDK\n"
      );
    for (const header of SDK_TRANSITIVE_HEADERS)
      await put(
        join(sdkRoot, "transitive", header),
        "// Synthetic transitive header, not a real SDK\n"
      );
    const library = "Synthetic import library, not linkable";
    const server = "Synthetic BDS sentinel, not executable";
    const loader = "Synthetic LeviLamina sentinel, not executable";
    await put(join(sdkRoot, "lib", "LeviLamina.lib"), library);
    await put(
      join(sdkRoot, SDK_METADATA_FILENAME),
      JSON.stringify({
        ...metadata,
        includeRoot: "include",
        transitiveIncludeRoot: "transitive",
        importLibrary: "lib/LeviLamina.lib",
        provenance: {
          source: "synthetic-qa-fixture",
          sourceCommit: REHEARSAL_PROFILE.loader.sourceCommit,
          buildMethod: "not-built-synthetic",
          artifactSha256: { importLibrary: hash(library) },
        },
      })
    );
    await put(join(runtimeRoot, "bedrock_server.exe"), server);
    await put(
      join(runtimeRoot, "mods", "LeviLamina", "LeviLamina.dll"),
      loader
    );
    await put(
      join(runtimeRoot, "mods", "LeviLamina", "manifest.json"),
      JSON.stringify({
        name: "LeviLamina",
        version: "26.60.13",
        type: "preload-native",
        entry: "LeviLamina.dll",
      })
    );
    await put(
      join(runtimeRoot, RUNTIME_METADATA_FILENAME),
      JSON.stringify({
        ...metadata,
        provenance: {
          source: "synthetic-qa-fixture",
          artifactSha256: {
            bedrockServerExe: hash(server),
            leviLaminaDll: hash(loader),
          },
        },
      })
    );
    for (const name of ["xmake", "clang-cl", "cl", "cmake", "ninja", "lip"])
      await put(
        join(toolRoot, name + (process.platform === "win32" ? ".exe" : "")),
        "Synthetic discovered tool, MUST NOT EXECUTE\n"
      );
    await fs.mkdir(cacheRoot);
    options.env.PATH = toolRoot;
  }
  return {
    ...fixture,
    projectRoot,
    sourceRoot,
    sdkRoot,
    runtimeRoot,
    cacheRoot,
    toolRoot,
    options,
    readonlyFs,
    writes,
    put,
    populateSyntheticPrerequisites,
    snapshot: () => snapshotDirectory(projectRoot),
    async readMetadata(kind: "sdk" | "runtime") {
      return JSON.parse(
        await fs.readFile(
          join(
            kind === "sdk" ? sdkRoot : runtimeRoot,
            kind === "sdk" ? SDK_METADATA_FILENAME : RUNTIME_METADATA_FILENAME
          ),
          "utf8"
        )
      );
    },
    async writeMetadata(kind: "sdk" | "runtime", value: unknown) {
      await fs.writeFile(
        join(
          kind === "sdk" ? sdkRoot : runtimeRoot,
          kind === "sdk" ? SDK_METADATA_FILENAME : RUNTIME_METADATA_FILENAME
        ),
        JSON.stringify(value)
      );
    },
  };
}
