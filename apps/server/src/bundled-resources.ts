import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  writeFile,
  rename,
  rm,
  link,
  lstat,
} from "node:fs/promises";
import { join, dirname } from "node:path";
import { unzipSync } from "fflate";
import { forEachConcurrent } from "./io-pool.js";
import { VERSIONS, isJava } from "./types.js";

export async function unpackResources(bytes: Buffer, data: string) {
  if (bytes.length > 96 * 1024 * 1024)
    throw new Error("Embedded resources exceed compressed size limit");
  const digest = createHash("sha256").update(bytes).digest("hex"),
    base = join(data, "bundled-resources"),
    dest = join(base, digest);
  let total = 0,
    count = 0;
  const entries = unzipSync(bytes, {
    filter: (file) => {
      if (
        ++count > 60001 ||
        file.originalSize > 64 * 1024 * 1024 ||
        (total += file.originalSize) > 280 * 1024 * 1024
      )
        throw new Error("Embedded resources exceed extraction budget");
      if (
        file.name !== "manifest.json" &&
        !/^blobs\/[a-f0-9]{64}$/.test(file.name)
      )
        throw new Error("Invalid embedded resource entry");
      return true;
    },
  });
  const manifest = JSON.parse(
    Buffer.from(entries["manifest.json"] || []).toString("utf8")
  );
  if (
    manifest.format !== 1 ||
    !Array.isArray(manifest.packs) ||
    manifest.packs.length > 5
  )
    throw new Error("Invalid embedded resource manifest");
  const paths: { version: string; path: string }[] = [],
    seen = new Set<string>();
  let fileCount = 0;
  for (const pack of manifest.packs) {
    if (
      !VERSIONS.includes(pack.version) ||
      seen.has(pack.version) ||
      pack.edition !== (isJava(pack.version) ? "java" : "bedrock")
    )
      throw new Error("Invalid embedded resource target");
    seen.add(pack.version);
    for (const [name, hash] of Object.entries(
      pack.files as Record<string, string>
    )) {
      if (
        ++fileCount > 60000 ||
        !name ||
        !/^[a-zA-Z0-9_./-]+$/.test(name) ||
        name.split("/").some((p) => !p || p === "." || p === "..") ||
        !/\.(?:json|png|tga|mcmeta)$/.test(name) ||
        !/^([a-f0-9]{64})$/.test(hash)
      )
        throw new Error("Invalid embedded resource file");
      const blob = entries["blobs/" + hash];
      if (!blob || createHash("sha256").update(blob).digest("hex") !== hash)
        throw new Error("Embedded resource hash mismatch");
    }
    paths.push({ version: pack.version, path: join(dest, pack.version) });
  }
  await mkdir(base, { recursive: true });
  if ((await lstat(base)).isSymbolicLink())
    throw new Error("Embedded resource directory must not be linked");
  // Completed digest directories are immutable, and never overlap imported/user resources.
  const existing = await lstat(dest).catch(() => null);
  if (existing?.isSymbolicLink())
    throw new Error("Embedded resource snapshot must not be linked");
  if (
    (await readFile(join(dest, ".complete"), "utf8").catch(() => null)) ===
    digest
  )
    return paths;
  const temp = join(base, ".extract-" + randomUUID());
  await mkdir(temp);
  try {
    await mkdir(join(temp, "blobs"));
    const blobs = Object.entries(entries).filter(([name]) =>
      name.startsWith("blobs/")
    );
    await forEachConcurrent(
      blobs,
      async ([name, blob]) => {
        await writeFile(join(temp, name), blob, { flag: "wx" });
      },
      24
    );
    const targets: { file: string; hash: string }[] = [],
      dirs = new Set<string>();
    for (const pack of manifest.packs)
      for (const [name, hash] of Object.entries(
        pack.files as Record<string, string>
      )) {
        const file = join(temp, pack.version, name);
        dirs.add(dirname(file));
        targets.push({ file, hash });
      }
    await forEachConcurrent(
      [...dirs].sort((a, b) => a.length - b.length),
      async (dir) => {
        await mkdir(dir, { recursive: true });
      },
      24
    );
    await forEachConcurrent(
      targets,
      async ({ file, hash }) => {
        try {
          await link(join(temp, "blobs", hash), file);
        } catch {
          await writeFile(file, entries["blobs/" + hash], { flag: "wx" });
        }
      },
      24
    );
    await writeFile(join(temp, ".complete"), digest, { flag: "wx" });
    try {
      await rename(temp, dest);
    } catch (error) {
      if (
        (await readFile(join(dest, ".complete"), "utf8").catch(() => null)) !==
        digest
      )
        throw error;
      await rm(temp, { recursive: true, force: true });
    }
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
  return paths;
}
