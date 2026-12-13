import { EventEmitter } from "node:events";
import { writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { catalog, toolsByName } from "./catalog.js";
import { Engine } from "./engine.js";
import { ProjectStore } from "./store.js";
import { Resources } from "./resources.js";
import { dryRun, inspectDryRun, type DryRunArguments } from "./dry-run.js";
import { RehearsalManager } from "./rehearsal/manager.js";
import type { RehearsalRunner } from "./rehearsal/types.js";
import type { RuntimeServerOptions } from "./runtime-server/index.js";
import { checkAborted, runtimeError } from "./runtime-server/types.js";
import { exportWorld, tag } from "./world.js";
import {
  blockKey,
  keyOf,
  LATEST_VERSION,
  isJava,
  targetInfo,
  type Project,
  type Vec3,
} from "./types.js";
import { CollaborationData } from "./collaboration.js";
import { Addons } from "./addons.js";
import { applicationVersion, embedded } from "./runtime.js";
import { exportJavaWorld } from "./java-world.js";
import { javaCommandBlock } from "./java-edit.js";
import { ProjectActivity } from "./activity.js";
import { compactResponse, projectStats, queryBlocks } from "./project-query.js";
import { OnboardingManager } from "./onboarding.js";

export class Service extends EventEmitter {
  readonly engine: Engine;
  readonly store: ProjectStore;
  readonly resources: Resources;
  readonly onboarding: OnboardingManager;
  readonly collaboration: CollaborationData;
  readonly addons: Addons;
  readonly sessionToken = randomUUID() + randomUUID();
  readonly activity = new ProjectActivity((projectId, constructionStatus) =>
    this.emit("change", { type: "activity", projectId, constructionStatus })
  );
  private activityTimer = setInterval(() => this.activity.sweep(), 500).unref();
  async projects() {
    return (await this.store.list()).map((p) => ({
      ...p,
      constructionStatus: this.activity.status(p.id),
    }));
  }
  async callMcp(sessionId: string, name: string, input: unknown) {
    this.activity.heartbeat(sessionId);
    const projectId = (input as any)?.projectId;
    if (typeof projectId === "string" && /^[a-f0-9-]{36}$/.test(projectId))
      this.activity.touch(sessionId, projectId);
    const response = await this.call(name, input);
    if (name === "project_create")
      this.activity.touch(sessionId, response.project.id);
    return compactResponse(name, response);
  }
  rehearsal?: RehearsalManager;
  private rehearsalOpening?: Promise<RehearsalManager>;
  private closed = false;
  private projectQueues = new Map<string, Promise<void>>();
  private sharedWrites: Promise<void> = Promise.resolve();
  private inFlight = new Set<Promise<unknown>>();
  engineReady = false;
  private closePromise?: Promise<void>;
  constructor(
    readonly root: string,
    readonly data: string,
    readonly port: number,
    private runtimeOptions: RuntimeServerOptions & {
      runner?: RehearsalRunner;
    } = {}
  ) {
    super();
    this.engine = new Engine(root);
    this.store = new ProjectStore(data);
    this.resources = new Resources(root, data);
    this.onboarding = new OnboardingManager(root, this.resources, (event) => {
      this.emit("change", event);
      const job = event.job as { status?: string } | undefined;
      if (
        event.type === "resources" ||
        (event.type === "onboarding" && job?.status === "completed")
      ) {
        void this.rehearsal
          ?.refreshRuntimeProfiles()
          .then(() => this.emit("change", { type: "runtime-profiles" }))
          .catch((error) =>
            process.stderr.write(`Runtime discovery: ${String(error)}\n`)
          );
      }
    });
    this.collaboration = new CollaborationData(data, this.engine);
    this.addons = new Addons(data);
  }
  async init() {
    await this.store.init();
    await this.resources.init();
    await this.collaboration.init();
    await this.addons.init();
    await this.runtimeManager();
    try {
      await this.engine.call("ping");
      this.engineReady = true;
    } catch (e) {
      process.stderr.write((e as Error).message + "\n");
    }
  }
  status(projectId?: string) {
    return {
      name: "dynamicx",
      version: applicationVersion,
      root: this.root,
      data: this.data,
      embedded,
      engineReady: this.engineReady,
      recommendedVersion: LATEST_VERSION,
      versionPolicy: "latest-unless-explicit",
      versions: this.resources.versions(),
      resources: this.resources.sources(),
      tools: catalog.map(({ name, description, group, readOnly }) => ({
        name,
        description,
        group,
        readOnly,
      })),
      entityPolicy: {
        mode: "prompt",
        warning:
          "Obtain explicit conversational user authorization before using entities; no technical token gate exists.",
      },
      limits: { maxBlocks: 1_000_000, maxVolume: 4_000_000, maxHistory: 20 },
      dryRun: {
        fidelity: "runtime",
        authoritative: false,
        profiles: this.rehearsal?.profiles ?? [],
        diagnostics: this.rehearsal?.runtimeDiagnostics ?? [],
        stepping: false,
        persistence: "disk",
      },
    };
  }
  call(name: string, input: unknown): Promise<any> {
    if (this.closed) return Promise.reject(new Error("Service is closed"));
    const tool = toolsByName.get(name);
    if (!tool) return Promise.reject(new Error("Unknown tool: " + name));
    const parsed = tool.schema.safeParse(input);
    if (!parsed.success)
      return Promise.reject(
        new Error("Invalid arguments: " + parsed.error.message)
      );
    const args = parsed.data as Record<string, any>;
    const runtime = ["dry_run", "dry_run_inspect", "dry_run_cancel"].includes(
      name
    );
    const sharedMutation =
      name === "resource_import" ||
      (name === "addon_manage" && args.action !== "list") ||
      (name === "asset_library" && ["save", "remove"].includes(args.action));
    const result = runtime
      ? this.callRuntime(name, args)
      : this.projectQueue(
          args.projectId,
          () => this.dispatch(name, args),
          sharedMutation
        );
    this.inFlight.add(result);
    const settled = () => {
      this.inFlight.delete(result);
    };
    void result.then(settled, settled);
    return result;
  }
  private projectQueue<T>(
    projectId: string | undefined,
    action: () => Promise<T>,
    sharedMutation = false
  ): Promise<T> {
    // Reserve dependencies at submission time: no nested locks or cross-project head-of-line blocking.
    const dependencies: Promise<void>[] = [];
    if (projectId && this.projectQueues.has(projectId))
      dependencies.push(this.projectQueues.get(projectId)!);
    if (sharedMutation) dependencies.push(this.sharedWrites);
    const result = Promise.all(dependencies).then(action);
    const tail = result.then(
      () => undefined,
      () => undefined
    );
    if (projectId) {
      this.projectQueues.set(projectId, tail);
      void tail.then(() => {
        if (this.projectQueues.get(projectId) === tail)
          this.projectQueues.delete(projectId);
      });
    }
    if (sharedMutation) this.sharedWrites = tail;
    return result;
  }
  private runtimeManager(): Promise<RehearsalManager> {
    if (!this.rehearsalOpening)
      this.rehearsalOpening = RehearsalManager.open({
        dataRoot: this.data,
        runner: this.runtimeOptions.runner,
        runtime: {
          ...this.runtimeOptions,
          root: this.root,
          prepareWorld:
            this.runtimeOptions.prepareWorld ??
            ((project, signal) => this.prepareRuntimeWorld(project, signal)),
        },
      }).then((manager) => {
        this.rehearsal = manager;
        return manager;
      });
    return this.rehearsalOpening;
  }
  private async callRuntime(name: string, input: unknown) {
    const tool = toolsByName.get(name)!;
    const parsed = tool.schema.safeParse(input);
    if (!parsed.success)
      throw new Error(
        "Invalid arguments: " +
          parsed.error.issues
            .map((e) => e.path.join(".") + ": " + e.message)
            .join("; ")
      );
    const args = parsed.data as Record<string, any>;
    if (name !== "dry_run") {
      const manager = await this.runtimeManager();
      const run = await manager.inspect(args.runId);
      if (run.projectId !== args.projectId)
        throw runtimeError(
          "RUN_NOT_FOUND",
          "Run does not belong to this project"
        );
      if (name === "dry_run_cancel") await manager.cancel(args.runId);
      return {
        result: await inspectDryRun(manager, args.projectId, args.runId, args),
      };
    }
    // Capture behind this project's edits only; discovery and execution never hold its queue.
    const snapshot = await this.projectQueue(args.projectId, async () => {
      if (this.closed) throw new Error("Service is closed");
      const project = await this.store.get(args.projectId);
      if (
        args.expectedUpdatedAt &&
        args.expectedUpdatedAt !== project.updatedAt
      )
        throw runtimeError(
          "PROJECT_REVISION_CHANGED",
          "Refresh project_context before rehearsal"
        );
      return structuredClone(project);
    });
    const manager = await this.runtimeManager();
    await manager.refreshRuntimeProfiles();
    return { result: await dryRun(snapshot, args as DryRunArguments, manager) };
  }
  private async prepareRuntimeWorld(project: Project, signal: AbortSignal) {
    checkAborted(signal);
    const valid = await this.engine.call("project_validate", project, {});
    if (valid.result?.valid === false)
      throw runtimeError(
        "PROJECT_INVALID",
        "Runtime world preparation rejected invalid project data"
      );
    const spawn = this.spawnPoint(project);
    if (isJava(project.version)) {
      await this.normalizeJava(project);
      const mods = (await this.resources.java.list(project)).mods.filter(
        (mod) => mod.active
      );
      return exportJavaWorld(project, null, true, spawn, mods);
    }
    const level = await this.engine.call("export_level", project, {
      name: project.name,
      spawn,
    });
    checkAborted(signal);
    return exportWorld(
      project,
      Buffer.from(level.result.base64, "base64"),
      null,
      true,
      await this.addons.exportedFiles(project)
    );
  }
  private async dispatch(name: string, input: unknown) {
    const tool = toolsByName.get(name);
    if (!tool) throw new Error("Unknown tool: " + name);
    const parsed = tool.schema.safeParse(input);
    if (!parsed.success)
      throw new Error(
        "Invalid arguments: " +
          parsed.error.issues
            .map((e) => e.path.join(".") + ": " + e.message)
            .join("; ")
      );
    const args = parsed.data as Record<string, any>,
      projectId = args.projectId;
    if (name === "project_list") return { result: await this.projects() };
    if (name === "project_create") {
      const p = await this.store.create(args.name, args.version);
      this.emit("change", { type: "project", projectId: p.id });
      return { result: p, project: p, versionInfo: this.versionInfo(p) };
    }
    if (name === "resource_versions")
      return { result: this.resources.versions() };
    if (name === "resource_import") {
      const r = await this.resources.import(args.version, args.path);
      this.emit("change", { type: "resources" });
      return { result: r };
    }
    if (name === "resource_search")
      return {
        result: await this.searchResources(
          args.version,
          args.q,
          args.offset,
          args.limit,
          projectId
        ),
      };
    if (name === "resource_block") {
      const p = projectId ? await this.store.get(projectId) : undefined;
      return {
        result: p
          ? await this.definition(p, args.name, args.states)
          : await this.resources.definition(
              args.version,
              args.name,
              args.states
            ),
      };
    }
    if (name === "asset_library" && args.action === "list")
      return { result: await this.collaboration.assets(args.scope, projectId) };
    if (name === "asset_library" && args.action === "remove") {
      if (!args.id) throw new Error("Asset removal requires id");
      const result = await this.collaboration.removeAsset(args.id, projectId);
      this.emit("change", { type: "assets", projectId });
      return { result };
    }
    const project = await this.store.get(projectId);
    if (name === "project_open") return { result: project, project };
    if (name === "block_query")
      return { result: queryBlocks(project, args as any) };
    if (name === "project_stats") return { result: projectStats(project) };
    if (name === "block_get" || name === "nbt_get") {
      const block = project.blocks.find(
        (b) => keyOf(b.pos) === keyOf(args.pos)
      );
      return {
        result:
          name === "block_get"
            ? { block: block || null }
            : { nbt: block?.nbt || null },
      };
    }
    if (name === "project_batch") {
      if (
        args.expectedUpdatedAt &&
        args.expectedUpdatedAt !== project.updatedAt
      )
        throw new Error(
          "Project changed; refresh project_context before editing"
        );
      let work = 0;
      for (const operation of args.operations) {
        const a = operation.args;
        work += a.from
          ? a.from.reduce(
              (n: number, v: number, i: number) =>
                n * (Math.abs(v - a.to[i]) + 1),
              1
            ) * (a.count || 1)
          : 1;
        if (work > 16000000)
          throw new Error(
            "Batch exceeds 16000000 requested cell operations; split it into smaller batches"
          );
        await this.assertNamesAvailable(
          project,
          [a.block?.name].filter(Boolean)
        );
      }
      return this.edit(project, "project_batch", args);
    }
    if (name === "project_save") {
      const before = structuredClone(project);
      if (args.name) project.name = args.name;
      await this.store.commit(before, project);
      this.changed(project);
      return { result: { saved: true }, project };
    }
    if (name === "project_delete") {
      await this.store.remove(projectId);
      this.activity.forget(projectId);
      this.emit("change", { type: "deleted", projectId });
      return { result: { deleted: true } };
    }
    if (name === "project_checkpoint")
      return { result: await this.store.checkpoint(project, args.label) };
    if (name === "project_undo" || name === "project_redo") {
      const p = await this.store.restore(
        project,
        name === "project_undo" ? "undo" : "redo"
      );
      this.changed(p);
      return { result: { restored: true }, project: p };
    }
    if (name === "annotation") {
      const before = structuredClone(project),
        result = this.collaboration.annotate(project, args);
      if (args.action !== "list") {
        await this.store.commit(before, project);
        this.changed(project);
      }
      return { result, project };
    }
    if (name === "asset_library") {
      if (args.action === "save") {
        const result = await this.collaboration.saveAsset(project, args);
        this.emit("change", { type: "assets", projectId });
        return { result };
      }
      if (args.action === "instantiate") {
        const response = await this.collaboration.instantiate(project, args);
        if (isJava(response.project.version))
          await this.normalizeJava(response.project);
        await this.assertNewBlocksAvailable(project, response.project);
        await this.store.commit(project, response.project);
        this.changed(response.project);
        return response;
      }
    }
    if (name === "addon_manage" && isJava(project.version)) {
      const mods = this.resources.java;
      if (args.action === "list") return { result: await mods.list(project) };
      const before = structuredClone(project);
      let result;
      if (args.action === "import") {
        if (!args.path) throw new Error("Mod import requires path");
        const mod = await mods.import(project.version, args.path, "mod");
        await mods.setEnabled(project, mod.id, true);
        result = { addon: mod, mod };
      } else {
        if (!args.id) throw new Error("Mod action requires id");
        result = await mods.setEnabled(
          project,
          args.id,
          args.action === "enable"
        );
      }
      await this.store.commit(before, project);
      this.changed(project);
      return { result, project };
    }
    if (name === "addon_manage") {
      if (args.action === "list")
        return { result: await this.addons.list(project) };
      const before = structuredClone(project);
      let result;
      if (args.action === "import") {
        if (!args.path) throw new Error("Addon import requires path");
        const addon = await this.addons.import(args.path);
        await this.addons.setEnabled(project, addon.id, true);
        result = { addon };
      } else {
        if (!args.id) throw new Error("Addon action requires id");
        result =
          args.action === "remove"
            ? await this.addons.remove(project, args.id)
            : await this.addons.setEnabled(
                project,
                args.id,
                args.action === "enable"
              );
      }
      await this.store.commit(before, project);
      this.changed(project);
      return { result, project };
    }
    if (name === "reference_image") {
      if (args.action === "list")
        return { result: await this.collaboration.references(projectId) };
      if (args.action === "read") {
        if (!args.id) throw new Error("Reading a reference requires id");
        const ref = await this.collaboration.reference(args.id);
        if (ref.meta.projectId !== projectId)
          throw new Error("Reference belongs to a different project");
        return {
          result: {
            reference: ref.meta,
            base64: ref.bytes.toString("base64"),
            mime: ref.meta.mime,
          },
        };
      }
      let result;
      if (args.action === "add") {
        if (!args.path) throw new Error("Adding a reference requires path");
        result = await this.collaboration.referenceFromPath(
          projectId,
          args.path,
          args.name
        );
      } else {
        if (!args.id) throw new Error("Removing a reference requires id");
        result = await this.collaboration.removeReference(projectId, args.id);
      }
      this.emit("change", { type: "references", projectId });
      return { result };
    }
    if (name === "project_context") {
      return {
        result: {
          project: {
            id: project.id,
            name: project.name,
            version: project.version,
            ...targetInfo(project.version),
            updatedAt: project.updatedAt,
          },
          versionInfo: this.versionInfo(project),
          stats: projectStats(project),
          ...this.collaboration.annotations(project),
          projectAssets: (await this.collaboration.assets("project", projectId))
            .assets,
          globalAssets: (await this.collaboration.assets("global")).assets,
          ...(await this.extensions(project)),
          ...(await this.collaboration.references(projectId)),
        },
      };
    }
    if (name === "project_preview") {
      const { missing } = await this.preview(project);
      return {
        result: {
          url: `http://127.0.0.1:${this.port}/?project=${projectId}`,
          missing,
          blockCount: project.blocks.length,
        },
      };
    }

    if (name === "command_set") {
      if (isJava(project.version))
        return this.edit(project, "block_set", {
          pos: args.pos,
          block: javaCommandBlock(args),
        });
      const block = {
        name:
          "minecraft:" +
          (args.mode === "repeat"
            ? "repeating_"
            : args.mode === "chain"
            ? "chain_"
            : "") +
          "command_block",
        states: {
          facing_direction: args.facing,
          conditional_bit: args.conditional,
        },
        nbt: {
          id: tag("string", "CommandBlock"),
          Command: tag("string", args.command),
          CustomName: tag("string", ""),
          auto: tag("byte", Number(args.alwaysActive)),
          TrackOutput: tag("byte", 1),
          TickDelay: tag("int", args.tickDelay),
          ExecuteOnFirstTick: tag("byte", 0),
          powered: tag("byte", 0),
          conditionMet: tag("byte", 0),
          SuccessCount: tag("int", 0),
          Version: tag("int", 1),
        },
      };
      return this.edit(project, "block_set", { pos: args.pos, block });
    }
    if (name === "export_structure" || name === "export_world") {
      if (isJava(project.version)) await this.normalizeJava(project);
      const valid = await this.engine.call("project_validate", project, {});
      if (valid.result?.valid === false)
        throw new Error(
          "Project validation failed; run project_validate first"
        );
      await this.assertNamesAvailable(
        project,
        project.blocks.map((block) => block.name)
      );
      const min = [Infinity, Infinity, Infinity],
        max = [-Infinity, -Infinity, -Infinity];
      for (const block of project.blocks)
        for (let i = 0; i < 3; i++) {
          min[i] = Math.min(min[i], block.pos[i]);
          max[i] = Math.max(max[i], block.pos[i]);
        }
      const volume = project.blocks.length
        ? min.reduce((n, v, i) => n * (max[i] - v + 1), 1)
        : 1;
      // The world database is sparse. A dense optional structure backup must not limit its extent.
      const structure =
        name === "export_world" &&
        volume > (isJava(project.version) ? 1_000_000 : 4_000_000)
          ? null
          : await this.engine.call("export_structure", project, args);
      let bytes = structure
          ? Buffer.from(structure.result.base64, "base64")
          : Buffer.alloc(0),
        extra: Record<string, any> = {
          size: structure?.result.size,
          blockCount: project.blocks.length,
        };
      if (name === "export_world") {
        const spawn = args.spawn || this.spawnPoint(project);
        if (spawn[1] < -64 || spawn[1] > 319)
          throw new Error("World spawn Y must be in -64..319");
        if (isJava(project.version)) {
          const world = exportJavaWorld(
            project,
            structure ? bytes : null,
            args.includeEntities,
            spawn,
            (await this.resources.java.list(project)).mods.filter(
              (p) => p.origin === "imported" && p.active
            )
          );
          bytes = world.bytes;
          extra = {
            chunkCount: world.chunkCount,
            notes: world.notes,
            target: world.target,
            spawn,
          };
        } else {
          const level = await this.engine.call("export_level", project, {
            name: project.name,
            spawn,
          });
          const world = exportWorld(
            project,
            Buffer.from(level.result.base64, "base64"),
            structure ? bytes : null,
            args.includeEntities,
            await this.addons.exportedFiles(project)
          );
          bytes = world.bytes;
          extra = {
            chunkCount: world.chunkCount,
            recordCount: world.recordCount,
            notes: world.notes,
            spawn,
          };
        }
      }
      const extension = isJava(project.version)
          ? name === "export_world"
            ? "zip"
            : "nbt"
          : name === "export_world"
          ? "mcworld"
          : "mcstructure",
        id = randomUUID(),
        filename =
          project.name.replace(/[^\p{L}\p{N}_.-]/gu, "_") + "." + extension;
      await writeFile(join(this.data, "exports", id + "." + extension), bytes);
      await writeFile(
        join(this.data, "exports", id + ".json"),
        JSON.stringify({ filename, extension })
      );
      return {
        result: {
          downloadUrl: "/api/download/" + id,
          absoluteUrl: `http://127.0.0.1:${this.port}/api/download/${id}`,
          filename,
          path: join(this.data, "exports", id + "." + extension),
          bytes: bytes.length,
          ...extra,
        },
      };
    }
    if (name === "project_validate") {
      const result = (await this.engine.call(name, project, {})).result;
      if (isJava(project.version)) {
        try {
          await this.normalizeJava(project);
        } catch (error) {
          result.valid = false;
          result.issues.push((error as Error).message);
        }
      }
      const { missing } = await this.preview(project),
        availability = await this.checkNames(
          project,
          project.blocks.map((block) => block.name)
        );
      return {
        result: {
          ...result,
          structuralValid: result.valid,
          valid:
            result.valid &&
            availability.unavailableBlocks.length === 0 &&
            availability.unknownBlocks.length === 0,
          ...availability,
          version: project.version,
          missingTextures: missing,
          resourceAvailable: this.versionInfo(project)?.available,
          versionValidation:
            "IDs are checked against target-specific resources and enabled compatible extensions. Java reports validate state properties when present; asset-only catalogs are not complete registries. Validate game and mod behavior in the specified runtime.",
        },
      };
    }
    if (tool.readOnly)
      return { result: (await this.engine.call(name, project, args)).result };
    return this.edit(project, name, args);
  }
  private spawnPoint(project: Project): Vec3 {
    if (!project.blocks.length) return [0, 4, 0];
    const first = project.blocks[0].pos,
      x = first[0],
      z = first[2];
    let maxY = -64;
    for (const b of project.blocks)
      if (b.pos[0] === x && b.pos[2] === z) maxY = Math.max(maxY, b.pos[1]);
    return [x, Math.min(319, maxY + 2), z];
  }
  private changed(p: Project) {
    this.emit("change", { type: "project", projectId: p.id });
  }
  private versionInfo(project: Project) {
    return this.resources.versions().find((v) => v.version === project.version);
  }
  async extensions(project: Project) {
    return isJava(project.version)
      ? this.resources.java.list(project)
      : this.addons.list(project);
  }
  async mods(project: Project) {
    if (isJava(project.version)) return this.resources.java.list(project);
    return {
      edition: "bedrock" as const,
      version: project.version,
      loader: "vanilla" as const,
      mods: [],
    };
  }
  async addonsForProject(project: Project) {
    if (!isJava(project.version)) return this.addons.list(project);
    const listed = await this.resources.java.list(project);
    return {
      edition: "java" as const,
      version: project.version,
      loader: listed.loader,
      addons: [],
      mods: listed.mods,
    };
  }
  private async availability(project: Project, name: string) {
    if (isJava(project.version))
      return this.resources.java.availability(project.version, name, project);
    const addon = await this.addons.availability(project, name);
    if (!addon) return this.resources.availability(project.version, name);
    if (!addon.available && name.startsWith("minecraft:")) {
      const vanilla = await this.resources.availability(project.version, name);
      if (vanilla.available === true) return vanilla;
    }
    return addon;
  }
  private async checkNames(project: Project, names: Iterable<string>) {
    const unavailableBlocks: { name: string; reason?: string }[] = [],
      unknownBlocks: { name: string; reason?: string }[] = [];
    for (const name of new Set(names)) {
      const status = await this.availability(project, name);
      if (status.available === false)
        unavailableBlocks.push({ name, reason: status.reason });
      else if (status.available === null)
        unknownBlocks.push({ name, reason: status.reason });
    }
    return { unavailableBlocks, unknownBlocks };
  }
  private async assertNamesAvailable(
    project: Project,
    names: Iterable<string>
  ) {
    const { unavailableBlocks, unknownBlocks } = await this.checkNames(
        project,
        names
      ),
      failures = [...unavailableBlocks, ...unknownBlocks];
    if (failures.length)
      throw new Error(
        `Blocks unavailable or unverified for ${project.version}: ${failures
          .slice(0, 12)
          .map((b) => `${b.name} (${b.reason || "not in target catalog"})`)
          .join("; ")}${
          failures.length > 12 ? `; ${failures.length - 12} more` : ""
        }. Query resource_search with projectId; use resource_import for official resources or addon_manage to enable matching Addons/mods. Java requires the exact release; Bedrock can share historical vanilla layers.`
      );
  }
  private async assertNewBlocksAvailable(before: Project, after: Project) {
    const previous = new Map<string, string>();
    for (const block of before.blocks)
      previous.set(keyOf(block.pos), block.name);
    const names = new Set<string>();
    for (const block of after.blocks)
      if (previous.get(keyOf(block.pos)) !== block.name) names.add(block.name);
    await this.assertNamesAvailable(after, names);
  }
  private async normalizeJava(project: Project) {
    const seen = new Map<string, import("./types.js").Block["states"]>();
    for (const block of project.blocks) {
      const key = blockKey(block);
      let states = seen.get(key);
      if (!states) {
        await this.resources.java.normalize(project, block);
        states = block.states;
        seen.set(key, states);
      }
      block.states = { ...states };
    }
  }
  private async edit(before: Project, op: string, args: Record<string, any>) {
    if (
      !isJava(before.version) &&
      op === "nbt_container" &&
      args.items?.some((item: any) => item.components)
    )
      throw new Error(
        "Item components are only supported for Java 1.21.1; Bedrock uses tag."
      );
    // Reject an unavailable input before an expensive geometry operation; inspect decoded imports
    // and region operations again before committing so failures cannot partially change a project.
    const names: string[] = [];
    if (args.block?.name) names.push(args.block.name);
    if (args.surface?.name) names.push(args.surface.name);
    if (args.blocks) for (const block of args.blocks) names.push(block.name);
    await this.assertNamesAvailable(before, names);
    const response = await this.engine.call(op, before, args);
    if (!response.project)
      throw new Error("Engine did not return an edited project");
    if (isJava(response.project.version))
      await this.normalizeJava(response.project);
    await this.assertNewBlocksAvailable(before, response.project);
    await this.store.commit(before, response.project);
    this.changed(response.project);
    return { result: response.result, project: response.project };
  }
  async definition(
    project: Project,
    name: string,
    states: Record<string, any> = {}
  ) {
    if (isJava(project.version)) {
      const definition = await this.resources.java.definition(
        project.version,
        name,
        states,
        project
      );
      return Array.isArray(project.metadata.enabledMods) &&
        project.metadata.enabledMods.length
        ? definition
        : this.resources.adapt(definition, states);
    }
    const addon = await this.addons.definition(project, name, states);
    if (!addon) return this.resources.definition(project.version, name, states);
    if (addon.available === false && name.startsWith("minecraft:")) {
      const vanilla = await this.resources.definition(
        project.version,
        name,
        states
      );
      if (vanilla.available === true) return vanilla;
    }
    return addon;
  }
  async preview(project: Project) {
    const definitions: Record<string, import("./types.js").BlockDefinition> =
        {},
      missing = new Set<string>();
    for (const block of project.blocks) {
      const key = blockKey(block);
      if (definitions[key]) continue;
      try {
        definitions[key] = await this.definition(
          project,
          block.name,
          block.states
        );
      } catch (e) {
        definitions[key] = {
          name: block.name,
          version: project.version,
          available: null,
          faces: {},
          source: "",
          warning: (e as Error).message,
        };
      }
      if (definitions[key].warning) missing.add(block.name);
    }
    const info = targetInfo(project.version);
    return {
      project: {
        ...project,
        edition: info.edition,
        ...(info.edition === "java" ? { loader: info.loader } : {}),
      },
      definitions,
      missing: [...missing],
    };
  }
  async searchResources(
    version: string,
    q: string,
    offset: number,
    limit: number,
    projectId?: string
  ) {
    if (!projectId) return this.resources.search(version, q, offset, limit);
    const p = await this.store.get(projectId);
    if (isJava(p.version))
      return this.resources.java.search(p.version, q, offset, limit, p);
    const custom = await this.addons.search(p, q);
    let base;
    try {
      base = await this.resources.search(
        p.version,
        q,
        Math.max(0, offset - custom.length),
        limit,
        new Set(custom.map((block) => block.name))
      );
    } catch (e) {
      if (!custom.length) throw e;
      return {
        version: p.version,
        resourceVersion: null,
        resourceMode: "missing",
        blocks: custom.slice(offset, offset + limit),
        total: custom.length,
        offset,
        limit,
        warning: (e as Error).message,
      };
    }
    return {
      version: p.version,
      resourceVersion: base.resourceVersion,
      resourceMode: base.resourceMode,
      blocks: [...custom.slice(offset, offset + limit), ...base.blocks].slice(
        0,
        limit
      ),
      total: base.total + custom.length,
      offset,
      limit,
    };
  }
  async download(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid export file ID");
    const meta = JSON.parse(
      await readFile(join(this.data, "exports", id + ".json"), "utf8")
    );
    return {
      filename: meta.filename,
      bytes: await readFile(
        join(this.data, "exports", id + "." + meta.extension)
      ),
    };
  }
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    clearInterval(this.activityTimer);
    // Cancel downloads/installers before waiting on unrelated runtime shutdown.
    const onboardingClosing = this.onboarding.close();
    this.closePromise = (async () => {
      try {
        if (this.rehearsalOpening) await (await this.rehearsalOpening).close();
      } finally {
        await Promise.allSettled([
          onboardingClosing,
          ...this.inFlight,
          this.sharedWrites,
          ...this.projectQueues.values(),
        ]);
        await this.engine.close();
      }
    })();
    return this.closePromise;
  }
}
