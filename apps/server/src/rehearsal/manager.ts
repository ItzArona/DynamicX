import { randomUUID } from "node:crypto";
import { lstat, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { RehearsalRecorder, validateProtocolEvent } from "./recording.js";
import { MOCK_PROFILE, resolveMockProfile } from "./profiles.js";
import { RehearsalStorage } from "./storage.js";
import {
  RehearsalError,
  cloneJson,
  deepFreeze,
  jsonBytes,
  normalizeLimits,
  RUN_ID_PATTERN,
  sha256,
  truncateUtf8,
  validateRunId,
  validateStartRequest,
} from "./validation.js";
import { createRuntimeBackend } from "../runtime-server/index.js";
import { validateRuntimeProfile } from "./profiles.js";
import { pluginProfile } from "../runtime-server/plugins.js";
import type {
  FixedInput,
  ListOptions,
  ListResult,
  OpenOptions,
  ProtocolEvent,
  ReadEventOptions,
  ReadEventResult,
  ReadLogsOptions,
  ReadLogsResult,
  RehearsalLimits,
  RunRequest,
  RunSummary,
  RunnerContext,
  TerminalStatus,
} from "./types.js";

type ManagedRun = {
  summary: RunSummary;
  input?: FixedInput;
  controller?: AbortController;
  recorder?: RehearsalRecorder;
  runner?: (context: RunnerContext) => Promise<void>;
  tail: Promise<void>;
  pending: number;
  leases: number;
  writes: number;
  dirty?: boolean;
  accepting: boolean;
  stop?: (error: Error) => void;
  shutdownReason?: "cancelled" | "interrupted";
  finished?: Promise<void>;
  logs: { at: string; text: string }[];
};
const terminal = new Set(["completed", "failed", "cancelled", "interrupted"]);
const allowed: Record<string, string[]> = {
  queued: ["preparing"],
  preparing: ["starting"],
  starting: ["loading"],
  loading: ["running"],
  running: ["collecting"],
  collecting: ["completed"],
};

export class RehearsalManager {
  private currentProfiles: readonly import("./types.js").RuntimeProfile[];
  private currentDiagnostics: readonly string[];
  private refreshPromise?: Promise<void>;
  get profiles() {
    return this.currentProfiles;
  }
  get runtimeDiagnostics() {
    return this.currentDiagnostics;
  }
  // Full task/evidence bytes stay on disk. Only a compact stable pagination index
  // grows with history; idle terminal objects are an LRU bounded by maxRuns.
  private runs = new Map<string, ManagedRun>();
  private history = new Map<string, string>();
  private historyLoads = new Map<string, Promise<ManagedRun>>();
  private queue: string[] = [];
  private active?: ManagedRun;
  private startTail: Promise<void> = Promise.resolve();
  private closed = false;
  private shutdownPersisted = false;
  private closePromise?: Promise<void>;

  private constructor(
    private storage: RehearsalStorage,
    private runRunner: (context: RunnerContext) => Promise<void>,
    private limits: RehearsalLimits,
    profiles: readonly import("./types.js").RuntimeProfile[],
    diagnostics: readonly string[],
    private backendOptions?: import("../runtime-server/types.js").RuntimeServerOptions
  ) {
    this.currentProfiles = Object.freeze([...profiles]);
    this.currentDiagnostics = Object.freeze([...diagnostics]);
  }

  static async open(options: OpenOptions): Promise<RehearsalManager> {
    if (!options || typeof options !== "object" || Array.isArray(options))
      throw new RehearsalError(
        "invalid_request",
        "Manager options are required"
      );
    for (const key of Object.keys(options))
      if (!["dataRoot", "runner", "limits", "runtime"].includes(key))
        throw new RehearsalError(
          "invalid_request",
          `Unknown manager option: ${key}`
        );
    const limits = normalizeLimits(options.limits);
    if (
      Object.hasOwn(options, "runner") &&
      options.runner !== undefined &&
      (!options.runner ||
        typeof options.runner !== "object" ||
        Array.isArray(options.runner))
    )
      throw new RehearsalError(
        "runner_mismatch",
        "Runner must be an explicitly identified object"
      );
    const backend = options.runner
      ? undefined
      : await createRuntimeBackend(options.runtime);
    const runner = options.runner ?? backend!.runner;
    if (
      !runner ||
      !["mock", "runtime-server"].includes(runner.kind) ||
      typeof runner.run !== "function"
    )
      throw new RehearsalError(
        "runner_mismatch",
        "Runner kind must be mock or runtime-server and provide a run function"
      );
    for (const key of Object.keys(runner))
      if (!["kind", "run", "profiles"].includes(key))
        throw new RehearsalError(
          "runner_mismatch",
          "Runner cannot override engine provenance or capabilities"
        );
    if (runner.profiles !== undefined && !Array.isArray(runner.profiles))
      throw new RehearsalError(
        "runner_mismatch",
        "Runner profiles must be an array"
      );
    const profiles =
      runner.kind === "mock"
        ? [resolveMockProfile("mock-v1", runner.kind)]
        : runner.profiles ?? [];
    for (const profile of profiles) validateRuntimeProfile(profile);
    if (new Set(profiles.map((p) => p.id)).size !== profiles.length)
      throw new RehearsalError(
        "runner_mismatch",
        "Duplicate runtime profile ids"
      );
    const runRunner = runner.run.bind(runner);
    const storage = await RehearsalStorage.open(options.dataRoot, limits);
    const manager = new RehearsalManager(
      storage,
      runRunner,
      limits,
      profiles,
      backend?.diagnostics ?? [],
      options.runner ? undefined : options.runtime ?? {}
    );
    try {
      await manager.recover();
      return manager;
    } catch (error) {
      await storage.releaseLock();
      throw error;
    }
  }

  async refreshRuntimeProfiles(): Promise<void> {
    this.assertOpen();
    if (!this.backendOptions) return;
    if (!this.refreshPromise)
      this.refreshPromise = (async () => {
        const backend = await createRuntimeBackend(this.backendOptions);
        this.assertOpen();
        for (const profile of backend.profiles) validateRuntimeProfile(profile);
        this.runRunner = backend.runner.run.bind(backend.runner);
        this.currentProfiles = Object.freeze([...backend.profiles]);
        this.currentDiagnostics = Object.freeze([...backend.diagnostics]);
      })().finally(() => {
        this.refreshPromise = undefined;
      });
    return this.refreshPromise;
  }

  private async recover(): Promise<void> {
    const root = this.storage.runsRoot;
    const info = await lstat(root);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (await realpath(root)) !== root
    )
      throw new RehearsalError(
        "unsafe_path",
        "Rehearsal history root is not a real directory"
      );
    // Stream entries and validate one bounded summary at a time. The storage
    // legacy listRunIds helper still has the old lifetime-count limit.
    for await (const entry of await opendir(root)) {
      if (!RUN_ID_PATTERN.test(entry.name)) {
        if (entry.name.startsWith(".dynamicx-rehearsal-staging-"))
          process.emitWarning(
            `Ignoring unpublished rehearsal staging entry ${entry.name}`,
            { code: "DYNAMICX_REHEARSAL_UNPUBLISHED_RUN" }
          );
        continue;
      }
      const runId = entry.name;
      if (!entry.isDirectory() || entry.isSymbolicLink())
        throw new RehearsalError(
          "unsafe_path",
          "Run path is not a real directory"
        );
      let summary: RunSummary;
      try {
        const task = await lstat(join(root, runId, "task.json"));
        if (!task.isFile() || task.isSymbolicLink())
          throw new RehearsalError(
            "unsafe_path",
            "Run task is not a regular file"
          );
        summary = await this.storage.readTask(runId);
      } catch (error) {
        if (
          (error instanceof RehearsalError && error.code === "not_found") ||
          (error as NodeJS.ErrnoException).code === "ENOENT"
        ) {
          // Preserve unpublished legacy directories, including partial input bytes.
          process.emitWarning(
            `Ignoring rehearsal directory without a published task: ${runId}`,
            { code: "DYNAMICX_REHEARSAL_UNPUBLISHED_RUN" }
          );
          continue;
        }
        throw error;
      }
      this.validateStoredSummary(summary, runId);
      if (!terminal.has(summary.executionStatus)) {
        summary.executionStatus = "interrupted";
        summary.updatedAt = new Date().toISOString();
        this.incomplete(summary, "process-restarted");
        await this.storage.writeTask(summary);
      }
      this.history.set(runId, summary.createdAt);
      this.runs.set(runId, this.historicalRun(summary));
      this.trimHistoryCache();
    }
  }

  private historicalRun(summary: RunSummary): ManagedRun {
    return {
      summary,
      tail: Promise.resolve(),
      pending: 0,
      leases: 0,
      writes: 0,
      accepting: false,
      logs: [],
    };
  }

  private trimHistoryCache(): void {
    let idle = 0;
    for (const run of this.runs.values())
      if (
        terminal.has(run.summary.executionStatus) &&
        run !== this.active &&
        !run.leases &&
        !run.writes
      )
        idle++;
    for (const [id, run] of this.runs) {
      if (idle <= this.limits.maxRuns) break;
      if (
        terminal.has(run.summary.executionStatus) &&
        run !== this.active &&
        !run.leases &&
        !run.writes &&
        !this.historyLoads.has(id) &&
        !run.dirty
      ) {
        this.runs.delete(id);
        idle--;
      }
    }
  }

  private releaseRun(run: ManagedRun): void {
    run.leases--;
    this.trimHistoryCache();
  }

  private validateStoredSummary(summary: RunSummary, runId: string): void {
    const invalid = (detail: string): never => {
      throw new RehearsalError(
        "storage",
        `Invalid persisted task ${runId}: ${detail}`
      );
    };
    const object = (value: unknown): value is Record<string, unknown> =>
      !!value && typeof value === "object" && !Array.isArray(value);
    const exactKeys = (
      value: unknown,
      required: string[],
      optional: string[] = []
    ): boolean =>
      object(value) &&
      required.every((key) => Object.hasOwn(value, key)) &&
      Object.keys(value).every(
        (key) => required.includes(key) || optional.includes(key)
      );
    const integer = (value: unknown): value is number =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
    const timestamp = (value: unknown): value is string =>
      typeof value === "string" &&
      value.length === 24 &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString() === value;
    const fields = [
      "schemaVersion",
      "runId",
      "profileId",
      "projectId",
      "createdAt",
      "updatedAt",
      "executionStatus",
      "verdict",
      "observationCompleteness",
      "engineProvenance",
      "inputHash",
      "recording",
      "diagnostics",
      "persistence",
    ];
    if (
      !exactKeys(summary, fields, ["error"]) ||
      summary.schemaVersion !== 1 ||
      summary.runId !== runId ||
      typeof summary.profileId !== "string" ||
      summary.engineProvenance?.id !== summary.profileId
    )
      invalid("schema or identity");
    if (
      typeof summary.projectId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(summary.projectId) ||
      summary.projectId === "." ||
      summary.projectId === ".."
    )
      invalid("project identity");
    if (
      !timestamp(summary.createdAt) ||
      !timestamp(summary.updatedAt) ||
      summary.updatedAt < summary.createdAt
    )
      invalid("timestamps");
    if (
      typeof summary.executionStatus !== "string" ||
      (!terminal.has(summary.executionStatus) &&
        !Object.hasOwn(allowed, summary.executionStatus))
    )
      invalid("execution status");
    if (
      !this.validProfile(summary.engineProvenance) ||
      typeof summary.inputHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(summary.inputHash)
    )
      invalid("engine provenance or input hash");
    if (
      !["saved", "failed"].includes(summary.persistence) ||
      (summary.error !== undefined &&
        (typeof summary.error !== "string" ||
          Buffer.byteLength(summary.error, "utf8") > 2048))
    )
      invalid("persistence or error");
    const recording = summary.recording;
    if (
      !exactKeys(recording, [
        "eventCount",
        "droppedEvents",
        "storedBytes",
        "lastSequence",
      ]) ||
      !Object.values(recording).every(integer)
    )
      invalid("recording counters");
    if (
      recording.eventCount > this.limits.maxEvents ||
      recording.storedBytes > this.limits.maxRecordingBytes ||
      recording.lastSequence < recording.eventCount ||
      recording.lastSequence > recording.eventCount + recording.droppedEvents
    )
      invalid("recording limits or sequence accounting");
    if (
      (recording.eventCount === 0 &&
        (recording.storedBytes !== 0 || recording.lastSequence !== 0)) ||
      (recording.eventCount > 0 && recording.storedBytes < recording.eventCount)
    )
      invalid("recording byte accounting");
    const diagnostics = summary.diagnostics;
    if (
      !exactKeys(diagnostics, ["entries", "bytes", "truncated"]) ||
      !integer(diagnostics.entries) ||
      !integer(diagnostics.bytes) ||
      typeof diagnostics.truncated !== "boolean" ||
      diagnostics.entries > this.limits.maxLogEntries ||
      diagnostics.bytes > this.limits.maxLogBytes ||
      (diagnostics.entries === 0 && diagnostics.bytes !== 0) ||
      (diagnostics.entries > 0 && diagnostics.bytes < diagnostics.entries)
    )
      invalid("diagnostic counters");
    const completeness = summary.observationCompleteness;
    if (
      !exactKeys(completeness, ["status", "scope", "reasons"]) ||
      !["pending", "complete", "incomplete"].includes(completeness.status) ||
      // Early Java plugin runs used the narrower RCON scope. Keep those records readable.
      (completeness.scope !== this.profileScope(summary.engineProvenance) &&
        !(
          summary.engineProvenance.kind === "java" &&
          completeness.scope === "runtime-command-observations"
        )) ||
      !Array.isArray(completeness.reasons) ||
      completeness.reasons.length > 32 ||
      completeness.reasons.some(
        (reason) =>
          typeof reason !== "string" ||
          !reason ||
          Buffer.byteLength(reason, "utf8") > 256
      ) ||
      new Set(completeness.reasons).size !== completeness.reasons.length
    )
      invalid("observation completeness");
    if (completeness.status === "incomplete") {
      if (
        summary.verdict !== "inconclusive" ||
        completeness.reasons.length === 0
      )
        invalid("incomplete verdict or missing reason");
    } else if (
      summary.verdict !== "not-evaluated" ||
      completeness.reasons.length !== 0 ||
      recording.droppedEvents !== 0 ||
      summary.persistence !== "saved"
    )
      invalid("complete/pending verdict or loss accounting");
    if (summary.executionStatus === "completed") {
      if (completeness.status === "pending")
        invalid("completed run cannot have pending observations");
    } else if (terminal.has(summary.executionStatus)) {
      if (completeness.status !== "incomplete")
        invalid("non-completed terminal must be incomplete");
    } else if (completeness.status === "complete")
      invalid("active run cannot claim complete observations");
    if (
      completeness.status === "complete" &&
      (recording.eventCount < 2 ||
        recording.lastSequence !== recording.eventCount)
    )
      invalid("complete recording lacks initial/final records");
  }
  private validProfile(value: unknown): boolean {
    try {
      validateRuntimeProfile(value);
      return true;
    } catch {
      return false;
    }
  }
  private profileScope(
    profile: import("./types.js").RuntimeProfile
  ): RunSummary["observationCompleteness"]["scope"] {
    if (profile.kind === "mock") return "mock-metadata";
    return profile.kind === "java" && !pluginProfile(profile)
      ? "runtime-command-observations"
      : "runtime-command-and-block-observations";
  }
  private assertOpen(): void {
    if (this.closed)
      throw new RehearsalError("manager_closed", "Rehearsal manager is closed");
  }
  async wait(runId: string): Promise<RunSummary> {
    const run = await this.getRun(runId);
    try {
      while (!terminal.has(run.summary.executionStatus))
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      if (run.finished) await run.finished;
      await run.tail;
      return structuredClone(run.summary);
    } finally {
      this.releaseRun(run);
    }
  }
  private async getRun(runId: string): Promise<ManagedRun> {
    validateRunId(runId);
    let run = this.runs.get(runId);
    if (!run) {
      if (!this.history.has(runId))
        throw new RehearsalError(
          "not_found",
          `Rehearsal run not found: ${runId}`
        );
      let loading = this.historyLoads.get(runId);
      if (!loading) {
        loading = (async () => {
          const summary = await this.storage.readTask(runId);
          this.validateStoredSummary(summary, runId);
          if (
            !terminal.has(summary.executionStatus) ||
            summary.createdAt !== this.history.get(runId)
          )
            throw new RehearsalError(
              "storage",
              "Historical task identity or terminal state changed"
            );
          const loaded = this.historicalRun(summary);
          this.runs.set(runId, loaded);
          return loaded;
        })();
        this.historyLoads.set(runId, loading);
      }
      try {
        run = await loading;
      } finally {
        this.historyLoads.delete(runId);
      }
    }
    run.leases++;
    // Touch the LRU while its lease prevents concurrent operations from evicting it.
    this.runs.delete(runId);
    this.runs.set(runId, run);
    return run;
  }
  private incomplete(summary: RunSummary, reason: string): void {
    summary.observationCompleteness.status = "incomplete";
    summary.observationCompleteness.reasons = [
      ...new Set([...summary.observationCompleteness.reasons, reason]),
    ];
    summary.verdict = "inconclusive";
  }
  private errorText(error: unknown): string {
    return truncateUtf8(
      error instanceof Error ? error.message : String(error),
      2048
    );
  }

  // Only small state/record/log operations enter this queue; it never awaits runner.run().
  private enqueue<T>(run: ManagedRun, action: () => Promise<T>): Promise<T> {
    run.writes++;
    const result = run.tail.then(action);
    const settled = () => {
      run.writes--;
      this.trimHistoryCache();
    };
    run.tail = result.then(settled, settled);
    result.catch(() => undefined);
    return result;
  }

  private async persist(run: ManagedRun): Promise<void> {
    run.summary.updatedAt = new Date().toISOString();
    try {
      await this.storage.writeTask(run.summary);
      run.dirty = false;
    } catch (error) {
      run.dirty = true;
      run.summary.persistence = "failed";
      throw new RehearsalError(
        "storage",
        `Task persistence failed: ${this.errorText(error)}`
      );
    }
  }

  private async fail(
    run: ManagedRun,
    error: unknown,
    reason: string
  ): Promise<void> {
    if (terminal.has(run.summary.executionStatus)) return;
    run.accepting = false;
    run.controller?.abort();
    run.recorder?.close();
    run.summary.executionStatus = run.shutdownReason ?? "failed";
    if (!run.shutdownReason) run.summary.error = this.errorText(error);
    this.incomplete(
      run.summary,
      run.shutdownReason === "cancelled"
        ? "run-cancelled"
        : run.shutdownReason === "interrupted"
        ? "manager-closed"
        : reason
    );
    run.stop?.(
      new RehearsalError(
        "run_failed",
        run.summary.error ?? "Run is no longer active"
      )
    );
    await this.persist(run).catch(() => undefined);
  }

  private phase(
    run: ManagedRun,
    next: "preparing" | "starting" | "loading" | "running" | "collecting"
  ): Promise<void> {
    return this.enqueue(run, async () => {
      if (!run.accepting || terminal.has(run.summary.executionStatus))
        throw new RehearsalError("run_closed", "Run is no longer active");
      try {
        if (!allowed[run.summary.executionStatus]?.includes(next))
          throw new RehearsalError(
            "invalid_state",
            `Invalid rehearsal state transition ${run.summary.executionStatus} -> ${next}`
          );
        run.summary.executionStatus = next;
        await this.persist(run);
      } catch (error) {
        await this.fail(run, error, "state-or-persistence-failed");
        throw error;
      }
    });
  }

  async start(request: RunRequest): Promise<RunSummary> {
    // Snapshot before the first await, including the outer request's enumerable properties.
    this.assertOpen();
    const copy = cloneJson(request) as unknown as RunRequest;
    for (const key of Object.keys(copy))
      if (
        ![
          "profileId",
          "projectId",
          "expectedUpdatedAt",
          "projectSnapshot",
          "candidateOperations",
          "scenario",
        ].includes(key)
      )
        throw new RehearsalError(
          "invalid_request",
          `Unknown run request field: ${key}`
        );
    const profile = this.profiles.find(
      (profile) => profile.id === copy.profileId
    );
    if (!profile)
      throw new RehearsalError(
        "profile_unavailable",
        `Runtime profile is unavailable: ${copy.profileId}`
      );
    const { input } = validateStartRequest(copy, profile.id, this.limits);
    const fixedInput = input as FixedInput;
    const creation = this.startTail.then(async () => {
      this.assertOpen();
      const queued = [...this.runs.values()].filter(
        (run) => run.summary.executionStatus === "queued"
      ).length;
      if (queued >= this.limits.maxQueuedRuns)
        throw new RehearsalError("queue_full", "Rehearsal queue is full");
      // Retry unsaved terminal results before admission/cache accounting. Never
      // evict their only current evidence; prolonged disk failure bounds admission.
      for (const run of this.runs.values())
        if (
          run.dirty &&
          terminal.has(run.summary.executionStatus) &&
          run !== this.active
        )
          await this.enqueue(run, () => this.persist(run)).catch(
            () => undefined
          );
      // A terminal but unsettled runner still owns resources and an admission slot.
      // Persisted completed/failed/cancelled history never consumes new-run capacity.
      const admitted = [...this.runs.values()].filter(
        (run) =>
          !terminal.has(run.summary.executionStatus) ||
          run === this.active ||
          run.dirty
      ).length;
      if (admitted >= this.limits.maxRuns)
        throw new RehearsalError(
          "run_limit",
          "Rehearsal active-run limit reached"
        );
      const now = new Date().toISOString(),
        runId = randomUUID();
      const summary: RunSummary = {
        schemaVersion: 1,
        runId,
        profileId: profile.id,
        projectId: input.projectId,
        createdAt: now,
        updatedAt: now,
        executionStatus: "queued",
        verdict: "not-evaluated",
        observationCompleteness: {
          status: "pending",
          scope: this.profileScope(profile),
          reasons: [],
        },
        engineProvenance: profile,
        inputHash: input.inputHash,
        recording: {
          eventCount: 0,
          droppedEvents: 0,
          storedBytes: 0,
          lastSequence: 0,
        },
        diagnostics: { entries: 0, bytes: 0, truncated: false },
        persistence: "saved",
      };
      await this.storage.createRun(summary, fixedInput);
      const run: ManagedRun = {
        summary,
        input: fixedInput,
        runner: this.runRunner,
        tail: Promise.resolve(),
        pending: 0,
        leases: 0,
        writes: 0,
        accepting: true,
        logs: [],
      };
      run.recorder = new RehearsalRecorder(this.storage, summary, this.limits);
      this.runs.set(runId, run);
      this.history.set(runId, summary.createdAt);
      this.trimHistoryCache();
      this.queue.push(runId);
      const result = structuredClone(summary);
      setImmediate(() => this.drain());
      return result;
    });
    this.startTail = creation.then(
      () => undefined,
      () => undefined
    );
    return creation;
  }

  private drain(): void {
    if (this.closed || this.active) return;
    while (this.queue.length) {
      const run = this.runs.get(this.queue.shift()!);
      if (!run || run.summary.executionStatus !== "queued") continue;
      this.active = run;
      run.finished = this.execute(run).finally(() => {
        if (this.active === run) this.active = undefined;
        this.trimHistoryCache();
        if (this.closed) void this.releaseWhenIdle();
        else setImmediate(() => this.drain());
      });
      run.finished.catch(() => undefined);
      return;
    }
  }

  private contextCall<T>(
    run: ManagedRun,
    action: () => Promise<T>
  ): Promise<T> {
    if (
      !run.accepting ||
      this.closed ||
      terminal.has(run.summary.executionStatus)
    ) {
      const rejected = Promise.reject<T>(
        new RehearsalError("run_closed", "Run is no longer active")
      );
      rejected.catch(() => undefined);
      return rejected;
    }
    if (run.pending >= this.limits.maxPendingWrites) {
      run.accepting = false;
      const error = new RehearsalError(
        "pending_limit",
        "Runner exceeded the bounded pending-write queue; await context operations"
      );
      return this.enqueue(run, async () => {
        await this.fail(run, error, "pending-write-overflow");
        throw error;
      });
    }
    run.pending++;
    const result = this.enqueue(run, async () => {
      if (!run.accepting || terminal.has(run.summary.executionStatus))
        throw new RehearsalError("run_closed", "Run is no longer active");
      try {
        return await action();
      } catch (error) {
        await this.fail(run, error, "protocol-or-recording-failed");
        throw error;
      }
    });
    const counted = result.finally(() => {
      run.pending--;
    });
    counted.catch(() => undefined);
    return counted;
  }

  private async execute(run: ManagedRun): Promise<void> {
    const controller = new AbortController();
    run.controller = controller;
    let work: Promise<void> | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      await this.phase(run, "preparing");
      await this.phase(run, "starting");
      const context: RunnerContext = Object.freeze({
        runId: run.summary.runId,
        input: run.input!,
        profile: run.summary.engineProvenance,
        signal: controller.signal,
        phase: (next: "loading" | "running" | "collecting") => {
          if (!["loading", "running", "collecting"].includes(next))
            return this.contextCall(run, async () => {
              throw new RehearsalError("invalid_state", "Invalid runner phase");
            });
          return this.contextCall(run, async () => {
            if (!allowed[run.summary.executionStatus]?.includes(next))
              throw new RehearsalError(
                "invalid_state",
                `Invalid runner phase ${run.summary.executionStatus} -> ${next}`
              );
            run.summary.executionStatus = next;
            await this.persist(run);
          });
        },
        emit: (event: ProtocolEvent) => {
          let snapshot: ProtocolEvent;
          try {
            if (
              !run.accepting ||
              this.closed ||
              run.pending >= this.limits.maxPendingWrites
            )
              return this.contextCall(run, async () => {
                throw new RehearsalError(
                  "run_closed",
                  "Run is no longer active"
                );
              });
            snapshot = deepFreeze(cloneJson(event)) as unknown as ProtocolEvent;
          } catch (error) {
            return this.contextCall(run, async () => {
              throw error;
            });
          }
          return this.contextCall(run, async () => {
            if (
              !["running", "collecting"].includes(run.summary.executionStatus)
            )
              throw new RehearsalError(
                "invalid_state",
                "Records require running or collecting phase"
              );
            if (
              snapshot.phase === "final" &&
              run.summary.executionStatus !== "collecting"
            )
              throw new RehearsalError(
                "invalid_state",
                "Final records require collecting phase"
              );
            const result = await run.recorder!.emit(snapshot);
            await this.persist(run);
            return result;
          });
        },
        log: (text: string) =>
          this.contextCall(run, () => this.appendLog(run, text)),
      });
      const stopped = new Promise<never>((_, reject) => {
        run.stop = reject;
      });
      work = Promise.resolve().then(() =>
        (run.runner ?? this.runRunner)(context)
      );
      work.catch(() => undefined);
      timer = setTimeout(() => {
        run.accepting = false;
        controller.abort();
        const error = new RehearsalError(
          "run_timeout",
          `Run exceeded ${this.limits.maxRunMs} ms`
        );
        run.stop?.(error);
      }, this.limits.maxRunMs);
      await Promise.race([work, stopped]);
      await this.enqueue(run, async () => {
        if (terminal.has(run.summary.executionStatus)) return;
        if (!run.accepting || run.summary.executionStatus !== "collecting") {
          await this.fail(
            run,
            new RehearsalError(
              "invalid_state",
              "Runner must reach collecting before completion"
            ),
            "invalid-final-state"
          );
          return;
        }
        run.recorder!.finish();
        const engine = run.summary.engineProvenance;
        if (engine.kind !== "mock")
          this.incomplete(
            run.summary,
            engine.kind === "java" && !pluginProfile(engine)
              ? "java-rcon-expected-state-and-block-entity-only"
              : "requested-blocks-and-command-results-only"
          );
        run.accepting = false;
        run.summary.executionStatus = "completed";
        try {
          await this.persist(run);
        } catch (error) {
          run.summary.executionStatus = "running";
          await this.fail(run, error, "task-persistence-failed");
        }
      });
    } catch (error) {
      await this.enqueue(run, () =>
        this.fail(
          run,
          error,
          error instanceof RehearsalError && error.code === "run_timeout"
            ? "execution-budget-exceeded"
            : "runner-failed"
        )
      );
    } finally {
      if (timer) clearTimeout(timer);
      run.accepting = false;
      run.recorder?.close();
      await run.tail;
      // An uncooperative injected runner keeps the slot and root lock until it settles.
      // A timeout/cancel changes the visible task state immediately, not concurrency safety.
      if (work) await work.catch(() => undefined);
      await run.tail;
      run.input = undefined;
      run.logs = [];
      run.recorder = undefined;
    }
  }

  private async appendLog(run: ManagedRun, text: string): Promise<void> {
    if (typeof text !== "string")
      throw new RehearsalError("invalid_log", "Diagnostic log must be text");
    const at = new Date().toISOString();
    let safeText = truncateUtf8(text, this.limits.maxLogEntryBytes);
    let entry = { at, text: safeText },
      bytes = jsonBytes(entry) + 1;
    while (bytes > this.limits.maxLogEntryBytes && safeText.length) {
      safeText = truncateUtf8(
        safeText,
        Math.max(
          0,
          Buffer.byteLength(safeText, "utf8") -
            Math.max(1, bytes - this.limits.maxLogEntryBytes)
        )
      );
      entry = { at, text: safeText };
      bytes = jsonBytes(entry) + 1;
    }
    if (safeText !== text) run.summary.diagnostics.truncated = true;
    if (
      bytes > this.limits.maxLogEntryBytes ||
      run.summary.diagnostics.entries >= this.limits.maxLogEntries ||
      run.summary.diagnostics.bytes + bytes > this.limits.maxLogBytes
    ) {
      run.summary.diagnostics.truncated = true;
    } else {
      const nextLogs = [...run.logs, entry];
      await this.storage.writeLogs(
        run.summary.runId,
        nextLogs.map((log) => JSON.stringify(log)).join("\n") + "\n"
      );
      run.logs = nextLogs;
      run.summary.diagnostics.entries++;
      run.summary.diagnostics.bytes += bytes;
    }
    await this.persist(run);
  }

  async inspect(runId: string): Promise<RunSummary> {
    const run = await this.getRun(runId);
    try {
      return structuredClone(run.summary);
    } finally {
      this.releaseRun(run);
    }
  }

  async list(options: ListOptions = {}): Promise<ListResult> {
    const { offset, limit } = this.page(options.offset, options.limit);
    const all = [...this.history].sort(
      (a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0])
    );
    const runs: RunSummary[] = [],
      bytes = { count: 0 };
    for (const [runId] of all.slice(offset, offset + limit)) {
      const summary = await this.inspect(runId);
      if (!this.fitPage(bytes, summary)) break;
      runs.push(summary);
    }
    const next = offset + runs.length;
    return {
      runs,
      nextOffset: next < all.length ? next : null,
      hasMore: next < all.length,
    };
  }

  async cancel(runId: string): Promise<RunSummary> {
    this.assertOpen();
    const run = await this.getRun(runId);
    try {
      if (terminal.has(run.summary.executionStatus)) {
        await run.tail;
        return structuredClone(run.summary);
      }
      // Remove queued tombstones immediately: an unsettled active owner can keep
      // drain() blocked indefinitely while many queued runs are cancelled.
      this.queue = this.queue.filter((id) => id !== runId);
      run.shutdownReason = "cancelled";
      run.accepting = false;
      run.controller?.abort();
      run.stop?.(new RehearsalError("run_cancelled", "Run was cancelled"));
      return await this.enqueue(run, async () => {
        if (!terminal.has(run.summary.executionStatus)) {
          run.summary.executionStatus = "cancelled";
          run.recorder?.close();
          this.incomplete(run.summary, "run-cancelled");
          await this.persist(run).catch(() => undefined);
        }
        return structuredClone(run.summary);
      });
    } finally {
      this.releaseRun(run);
    }
  }

  async readInput(runId: string): Promise<FixedInput> {
    const run = await this.getRun(runId);
    try {
      const stored = (await this.storage.readInput(runId)) as FixedInput;
      const { inputHash, ...body } = stored;
      if (
        inputHash !== run.summary.inputHash ||
        sha256(JSON.stringify(body)) !== inputHash
      )
        throw new RehearsalError(
          "storage",
          "Persisted rehearsal input hash mismatch"
        );
      return deepFreeze(cloneJson(stored)) as unknown as FixedInput;
    } finally {
      this.releaseRun(run);
    }
  }

  private async markRecordIssue(
    run: ManagedRun,
    reason: "record-segment-missing" | "record-corrupt",
    error?: unknown
  ): Promise<void> {
    const apply = async () => {
      const changed =
        !run.summary.observationCompleteness.reasons.includes(reason);
      this.incomplete(run.summary, reason);
      if (error !== undefined && run.summary.error === undefined)
        run.summary.error = this.errorText(error);
      if (changed && !this.closed)
        await this.persist(run).catch(() => undefined);
    };
    if (this.closed) await apply();
    else await this.enqueue(run, apply);
  }

  async readEvents(
    runId: string,
    options: ReadEventOptions = {}
  ): Promise<ReadEventResult> {
    const run = await this.getRun(runId);
    try {
      return await this.readRunEvents(run, options);
    } finally {
      this.releaseRun(run);
    }
  }

  private async readRunEvents(
    run: ManagedRun,
    options: ReadEventOptions
  ): Promise<ReadEventResult> {
    const runId = run.summary.runId,
      after = options.afterSequence ?? 0;
    const { limit } = this.page(0, options.limit);
    if (!Number.isSafeInteger(after) || after < 0)
      throw new RehearsalError("invalid_request", "Invalid event cursor");
    if (terminal.has(run.summary.executionStatus)) await run.tail;
    let snapshot = structuredClone(run.summary);
    let settled =
      terminal.has(snapshot.executionStatus) &&
      !run.accepting &&
      run.pending === 0;
    const events: ProtocolEvent[] = [],
      bytes = { count: 0 };
    let allFiles: string[];
    try {
      allFiles = await this.storage.readEventFiles(runId, 0);
      // An active directory read may finish after the runner. Never compare its old list
      // against new terminal counters; refresh only after the short write tail settles.
      if (
        !settled &&
        terminal.has(run.summary.executionStatus) &&
        !run.accepting
      ) {
        await run.tail;
        snapshot = structuredClone(run.summary);
        settled = terminal.has(snapshot.executionStatus) && run.pending === 0;
        allFiles = await this.storage.readEventFiles(runId, 0);
      }
      const lastSequence = Number(allFiles.at(-1)?.slice(0, 12) ?? 0);
      if (
        settled &&
        (allFiles.length > snapshot.recording.eventCount ||
          lastSequence > snapshot.recording.lastSequence)
      )
        throw new RehearsalError(
          "storage",
          "Stored recording has unsupported segments"
        );
      const missing =
        settled &&
        (allFiles.length !== snapshot.recording.eventCount ||
          lastSequence !== snapshot.recording.lastSequence);
      if (missing) await this.markRecordIssue(run, "record-segment-missing");
      let first: Pick<ProtocolEvent, "sequence" | "phase"> | undefined;
      let previous:
        | Pick<ProtocolEvent, "sequence" | "tick" | "phase">
        | undefined;
      let storedBytes = 0,
        pageFull = false;
      // Stream the bounded recording, retaining only the requested page. Validation is
      // independent of the cursor so corrupt prefixes and final boundaries cannot hide.
      for (const file of allFiles) {
        const event = validateProtocolEvent(
          await this.storage.readEvent(runId, file),
          runId
        );
        if (event.sequence !== Number(file.slice(0, 12)))
          throw new RehearsalError(
            "storage",
            "Stored event sequence does not match its segment"
          );
        if (
          previous &&
          (event.sequence <= previous.sequence ||
            event.tick < previous.tick ||
            previous.phase === "final")
        )
          throw new RehearsalError(
            "storage",
            "Stored event ordering is invalid"
          );
        storedBytes += jsonBytes(event);
        if (storedBytes > this.limits.maxRecordingBytes)
          throw new RehearsalError(
            "storage",
            "Stored recording exceeds its byte limit"
          );
        first ??= { sequence: event.sequence, phase: event.phase };
        previous = {
          sequence: event.sequence,
          tick: event.tick,
          phase: event.phase,
        };
        if (event.sequence > after && !pageFull) {
          if (events.length >= limit || !this.fitPage(bytes, event))
            pageFull = true;
          else events.push(event);
        }
      }
      if (settled && !missing) {
        if (
          storedBytes !== snapshot.recording.storedBytes ||
          lastSequence - allFiles.length > snapshot.recording.droppedEvents
        )
          throw new RehearsalError(
            "storage",
            "Stored recording accounting is invalid"
          );
        const requireBoundaries =
          snapshot.executionStatus === "completed" &&
          snapshot.recording.droppedEvents === 0 &&
          !snapshot.observationCompleteness.reasons.includes(
            "initial-keyframe-missing"
          ) &&
          !snapshot.observationCompleteness.reasons.includes(
            "final-keyframe-missing"
          );
        if (
          requireBoundaries &&
          (first?.sequence !== 1 ||
            first.phase !== "initial" ||
            previous?.phase !== "final")
        )
          throw new RehearsalError(
            "storage",
            "Completed recording lacks initial/final keyframes"
          );
      }
    } catch (error) {
      if (error instanceof RehearsalError && error.code === "page_too_small")
        throw error;
      await this.markRecordIssue(run, "record-corrupt", error);
      if (error instanceof RehearsalError && error.code === "unsafe_path")
        throw error;
      throw new RehearsalError(
        "storage",
        `Stored recording is invalid: ${this.errorText(error)}`
      );
    }
    const next = events.at(-1)?.sequence ?? after;
    const hasMore = allFiles.some((file) => Number(file.slice(0, 12)) > next);
    return {
      events,
      nextAfterSequence: hasMore ? next : null,
      hasMore,
      observationCompleteness: structuredClone(
        run.summary.observationCompleteness.status === "incomplete"
          ? run.summary.observationCompleteness
          : snapshot.observationCompleteness
      ),
    };
  }

  async readLogs(
    runId: string,
    options: ReadLogsOptions = {}
  ): Promise<ReadLogsResult> {
    const run = await this.getRun(runId);
    try {
      return await this.readRunLogs(run, options);
    } finally {
      this.releaseRun(run);
    }
  }

  private async readRunLogs(
    run: ManagedRun,
    options: ReadLogsOptions
  ): Promise<ReadLogsResult> {
    const runId = run.summary.runId,
      { offset, limit } = this.page(options.offset, options.limit);
    const text = await this.storage.readLogs(runId);
    const logs = text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { at: string; text: string }),
      entries: { at: string; text: string }[] = [],
      bytes = { count: 0 };
    for (const log of logs.slice(offset, offset + limit)) {
      if (!this.fitPage(bytes, log)) break;
      entries.push({ ...log });
    }
    const next = offset + entries.length;
    return {
      entries,
      nextOffset: next < logs.length ? next : null,
      hasMore: next < logs.length,
      truncated: run.summary.diagnostics.truncated,
    };
  }

  private page(offset = 0, limit = 50): { offset: number; limit: number } {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1
    )
      throw new RehearsalError("invalid_request", "Invalid query page");
    return { offset, limit: Math.min(limit, this.limits.maxPageSize) };
  }

  private fitPage(bytes: { count: number }, value: unknown): boolean {
    const size = jsonBytes(value);
    if (size > this.limits.maxPageBytes)
      throw new RehearsalError(
        "page_too_small",
        "A single result exceeds maxPageBytes"
      );
    if (bytes.count + size > this.limits.maxPageBytes) return false;
    bytes.count += size;
    return true;
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    for (const run of this.runs.values()) {
      if (!terminal.has(run.summary.executionStatus))
        run.shutdownReason = "interrupted";
      run.accepting = false;
      run.controller?.abort();
      run.stop?.(new RehearsalError("manager_closed", "Manager was closed"));
    }
    this.closePromise = (async () => {
      await this.startTail;
      for (const run of [...this.runs.values()])
        await this.enqueue(run, async () => {
          if (!terminal.has(run.summary.executionStatus)) {
            run.summary.executionStatus = "interrupted";
            run.recorder?.close();
            this.incomplete(run.summary, "manager-closed");
            await this.persist(run).catch(() => undefined);
          }
        });
      this.shutdownPersisted = true;
      if (this.backendOptions) {
        // Owned servers must finish teardown before application shutdown can exit.
        await this.active?.finished;
      } else {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          this.active?.finished ?? Promise.resolve(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, this.limits.shutdownGraceMs);
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      await this.refreshPromise?.catch(() => undefined);
      await this.releaseWhenIdle();
    })();
    return this.closePromise;
  }

  private async releaseWhenIdle(): Promise<void> {
    if (this.closed && this.shutdownPersisted && !this.active)
      await this.storage.releaseLock().catch(() => undefined);
  }
}
