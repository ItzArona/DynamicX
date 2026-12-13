import {
  mkdir,
  readFile,
  open,
  link,
  readdir,
  rm,
  stat,
} from "node:fs/promises";
import { join, basename } from "node:path";
import { randomUUID } from "node:crypto";
import type { Engine } from "./engine.js";
import { isJava, type Project, type Vec3 } from "./types.js";

export interface Annotation {
  id: string;
  kind: "block" | "region";
  from: Vec3;
  to: Vec3;
  text: string;
  createdAt: string;
}
export interface Asset {
  id: string;
  name: string;
  description: string;
  scope: "project" | "global";
  projectId?: string;
  tags: string[];
  version: string;
  blockCount: number;
  entityCount: number;
  size: Vec3;
  createdAt: string;
}
export interface Reference {
  id: string;
  projectId: string;
  name: string;
  mime: string;
  createdAt: string;
  url: string;
}
function safeId(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid ID");
  return id;
}
type Metadata = { assets: Asset; references: Reference };
class InvalidMetadataError extends Error {
  constructor(kind: keyof Metadata, id: string, options?: ErrorOptions) {
    super(
      `Invalid ${kind === "assets" ? "asset" : "reference"} metadata: ${id}`,
      options
    );
    this.name = "InvalidMetadataError";
  }
}
function validMetadata(
  kind: keyof Metadata,
  record: unknown,
  id: string
): record is Asset | Reference {
  if (!record || typeof record !== "object" || Array.isArray(record))
    return false;
  const value = record as Record<string, unknown>;
  if (
    value.id !== id ||
    typeof value.name !== "string" ||
    typeof value.createdAt !== "string" ||
    !Number.isFinite(Date.parse(value.createdAt))
  )
    return false;
  if (kind === "references")
    return (
      typeof value.projectId === "string" &&
      value.projectId.length > 0 &&
      ["image/png", "image/jpeg", "image/webp"].includes(
        value.mime as string
      ) &&
      value.url === "/api/reference-image/" + id
    );
  return (
    (value.scope === "global" ||
      (value.scope === "project" &&
        typeof value.projectId === "string" &&
        value.projectId.length > 0)) &&
    typeof value.version === "string" &&
    value.version.length > 0 &&
    typeof value.description === "string" &&
    Array.isArray(value.tags) &&
    value.tags.every((tag) => typeof tag === "string") &&
    Number.isInteger(value.blockCount) &&
    (value.blockCount as number) >= 0 &&
    Number.isInteger(value.entityCount) &&
    (value.entityCount as number) >= 0 &&
    Array.isArray(value.size) &&
    value.size.length === 3 &&
    value.size.every((n) => Number.isInteger(n) && n >= 0)
  );
}
export class CollaborationData {
  constructor(private data: string, private engine: Engine) {}
  async init() {
    for (const d of ["assets", "references"])
      await mkdir(join(this.data, d), { recursive: true });
  }
  private async readMetadata<K extends keyof Metadata>(
    kind: K,
    id: string
  ): Promise<Metadata[K]> {
    const text = await readFile(
      join(this.data, kind, safeId(id) + ".json"),
      "utf8"
    );
    let record: unknown;
    try {
      record = JSON.parse(text);
    } catch (error) {
      throw new InvalidMetadataError(kind, id, { cause: error });
    }
    if (!validMetadata(kind, record, id))
      throw new InvalidMetadataError(kind, id);
    return record as Metadata[K];
  }
  private async listMetadata<K extends keyof Metadata>(kind: K) {
    const records: Metadata[K][] = [],
      warnings: string[] = [];
    for (const name of await readdir(join(this.data, kind))) {
      if (!name.endsWith(".json")) continue;
      try {
        if (!/^[a-f0-9-]{36}\.json$/.test(name))
          throw new InvalidMetadataError(kind, name);
        records.push(await this.readMetadata(kind, name.slice(0, -5)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        if (!(error instanceof InvalidMetadataError)) throw error;
        warnings.push(
          `Ignored invalid ${
            kind === "assets" ? "asset" : "reference"
          } metadata: ${name}`
        );
      }
    }
    return { records, warnings };
  }
  private async publishRecord<K extends keyof Metadata>(
    kind: K,
    record: Metadata[K],
    bytes: Buffer,
    extension: string
  ) {
    const path = join(this.data, kind, record.id + ".json"),
      temporary = path + ".tmp-" + randomUUID(),
      binary = join(this.data, kind, record.id + extension);
    let ownsBinary = false,
      ownsTemporary = false,
      published = false;
    try {
      const file = await open(binary, "wx");
      ownsBinary = true;
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
      const metadata = await open(temporary, "wx");
      ownsTemporary = true;
      try {
        await metadata.writeFile(JSON.stringify(record));
        await metadata.sync();
      } finally {
        await metadata.close();
      }
      // The final JSON is the commit point. A hard link publishes complete bytes
      // atomically and, unlike rename, cannot replace another record on collision.
      await link(temporary, path);
      published = true;
    } finally {
      if (ownsTemporary) await rm(temporary, { force: true }).catch(() => {});
      if (ownsBinary && !published)
        await rm(binary, { force: true }).catch(() => {});
    }
  }
  annotations(project: Project) {
    return { markers: (project.metadata.annotations || []) as Annotation[] };
  }
  annotate(project: Project, args: Record<string, any>) {
    let markers = this.annotations(project).markers;
    if (args.action === "add") {
      if (!args.from || !args.kind)
        throw new Error("Adding an annotation requires kind and from");
      if (markers.length >= 2000)
        throw new Error("At most 2000 annotations per project");
      const a = args.from as Vec3,
        b = (args.kind === "block" ? a : args.to || a) as Vec3;
      markers = [
        ...markers,
        {
          id: randomUUID(),
          kind: args.kind,
          from: a.map((n, i) => Math.min(n, b[i])) as Vec3,
          to: a.map((n, i) => Math.max(n, b[i])) as Vec3,
          text: args.text || "",
          createdAt: new Date().toISOString(),
        },
      ];
    } else if (args.action === "remove") {
      if (!args.id) throw new Error("Removing an annotation requires id");
      markers = markers.filter((m) => m.id !== args.id);
    } else if (args.action === "clear") markers = [];
    project.metadata.annotations = markers;
    return { markers };
  }
  async assets(scope: "project" | "global", projectId?: string) {
    if (scope === "project" && !projectId)
      throw new Error("Project asset scope requires projectId");
    const { records, warnings } = await this.listMetadata("assets");
    const assets = records.filter(
      (a) =>
        a.scope === scope && (scope === "global" || a.projectId === projectId)
    );
    return {
      assets: assets.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      ...(warnings.length ? { warnings } : {}),
    };
  }
  async saveAsset(project: Project, args: Record<string, any>) {
    if (!args.name) throw new Error("Saving an asset requires name");
    const exported = (
      await this.engine.call("export_structure", project, {
        from: args.from,
        to: args.to,
        includeEntities: args.includeEntities,
        includeAir: true,
      })
    ).result;
    const id = randomUUID(),
      asset: Asset = {
        id,
        name: args.name,
        description: args.description || "",
        scope: args.scope,
        projectId: args.scope === "project" ? project.id : undefined,
        tags: args.tags || [],
        version: project.version,
        blockCount: exported.blockCount,
        entityCount: args.includeEntities ? project.entities.length : 0,
        size: exported.size,
        createdAt: new Date().toISOString(),
      };
    await this.publishRecord(
      "assets",
      asset,
      Buffer.from(exported.base64, "base64"),
      isJava(project.version) ? ".nbt" : ".mcstructure"
    );
    return { asset };
  }
  async asset(id: string): Promise<Asset> {
    return this.readMetadata("assets", id);
  }
  async removeAsset(id: string, projectId?: string) {
    const a = await this.asset(id);
    if (a.scope === "project" && a.projectId !== projectId)
      throw new Error("Asset belongs to another project");
    await rm(join(this.data, "assets", id + ".json"), { force: true });
    await rm(
      join(
        this.data,
        "assets",
        id + (isJava(a.version) ? ".nbt" : ".mcstructure")
      ),
      { force: true }
    );
    return { removed: true, id };
  }
  async instantiate(project: Project, args: Record<string, any>) {
    if (!args.id || !args.origin)
      throw new Error("Instantiating an asset requires id and origin");
    const asset = await this.asset(args.id);
    if (asset.scope === "project" && asset.projectId !== project.id)
      throw new Error("Save assets from other projects to global scope first");
    if (asset.version !== project.version)
      throw new Error(
        `Asset target ${asset.version} does not match project ${project.version}; explicitly import, validate and save a new asset`
      );
    const base64 = (
      await readFile(
        join(
          this.data,
          "assets",
          asset.id + (isJava(project.version) ? ".nbt" : ".mcstructure")
        )
      )
    ).toString("base64");
    let staged: Project = {
      ...project,
      id: randomUUID(),
      blocks: [],
      entities: [],
      metadata: {},
    };
    staged = (
      await this.engine.call("import_structure", staged, {
        base64,
        origin: [0, 0, 0],
        includeEntities: args.includeEntities,
      })
    ).project!;
    let size = [...asset.size] as Vec3;
    const region = () => ({ from: [0, 0, 0], to: size.map((n) => n - 1) });
    if (args.mirror) {
      staged = (
        await this.engine.call("region_mirror", staged, {
          ...region(),
          axis: args.mirror,
        })
      ).project!;
      const axis = { x: 0, y: 1, z: 2 }[args.mirror as "x" | "y" | "z"];
      for (const e of staged.entities) e.pos[axis] = size[axis] - e.pos[axis];
    }
    const rotation = Number(args.rotation || 0);
    if (rotation) {
      staged = (
        await this.engine.call("region_rotate", staged, {
          ...region(),
          degrees: rotation,
        })
      ).project!;
      for (let turn = 0; turn < rotation / 90; turn++) {
        for (const e of staged.entities) {
          const x = e.pos[0];
          e.pos[0] = size[2] - e.pos[2];
          e.pos[2] = x;
        }
        size = [size[2], size[1], size[0]];
      }
    }
    // Export the full asset bounds to preserve deliberate air inside a reused module.
    const rotated = (
      await this.engine.call("export_structure", staged, {
        ...region(),
        includeAir: true,
        includeEntities: args.includeEntities,
      })
    ).result;
    const response = await this.engine.call("import_structure", project, {
      base64: rotated.base64,
      origin: args.origin,
      includeEntities: args.includeEntities,
    });
    return {
      project: response.project!,
      result: {
        assetId: asset.id,
        name: asset.name,
        origin: args.origin,
        size,
        blockCount: asset.blockCount,
        warnings:
          asset.entityCount && args.includeEntities
            ? [
                "Obtain explicit conversational user authorization before reusing entities.",
              ]
            : [],
      },
    };
  }
  async references(projectId: string) {
    const { records, warnings } = await this.listMetadata("references");
    const refs = records.filter((r) => r.projectId === projectId);
    return {
      references: refs.sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      ...(warnings.length ? { warnings } : {}),
    };
  }
  async addReference(
    projectId: string,
    name: string,
    bytes: Buffer,
    mime?: string
  ) {
    if (bytes.length > 10 * 1024 * 1024)
      throw new Error("Reference image limit: 10 MiB");
    const detected = bytes
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      ? "image/png"
      : bytes[0] === 255 && bytes[1] === 216
      ? "image/jpeg"
      : bytes.subarray(0, 4).toString() === "RIFF" &&
        bytes.subarray(8, 12).toString() === "WEBP"
      ? "image/webp"
      : null;
    if (!detected || (mime && detected !== mime))
      throw new Error(
        "Reference must be valid PNG/JPEG/WebP with matching MIME type"
      );
    if ((await this.references(projectId)).references.length >= 30)
      throw new Error("At most 30 references per project");
    const id = randomUUID(),
      r: Reference = {
        id,
        projectId,
        name: name.slice(0, 100) || "Reference image",
        mime: detected,
        createdAt: new Date().toISOString(),
        url: "/api/reference-image/" + id,
      };
    await this.publishRecord("references", r, bytes, ".img");
    return { reference: r };
  }
  async referenceFromPath(projectId: string, path: string, name?: string) {
    const info = await stat(path);
    if (info.size > 10 * 1024 * 1024 || !info.isFile())
      throw new Error("Reference file is invalid or exceeds 10 MiB");
    return this.addReference(
      projectId,
      name || basename(path),
      await readFile(path)
    );
  }
  async removeReference(projectId: string, id: string) {
    const r = await this.readMetadata("references", id);
    if (r.projectId !== projectId)
      throw new Error("Reference belongs to another project");
    await rm(join(this.data, "references", id + ".json"), { force: true });
    await rm(join(this.data, "references", id + ".img"), { force: true });
    return { removed: true, id };
  }
  async reference(id: string) {
    const r = await this.readMetadata("references", id);
    return {
      meta: r,
      bytes: await readFile(join(this.data, "references", id + ".img")),
    };
  }
}
