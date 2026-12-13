import type { Project, Vec3 } from "./types.js";
import { RehearsalManager } from "./rehearsal/manager.js";
import type { JsonObject, ProtocolEvent } from "./rehearsal/types.js";
import { runtimeError } from "./runtime-server/types.js";
import { pluginProfile } from "./runtime-server/plugins.js";

export interface DryRunArguments {
  ticks: number;
  inputs: { pos: Vec3; powered: boolean; tick: number }[];
  commands?: { tick: number; command: string }[];
  observe?: Vec3[];
  profileId?: string;
  requirePlugin?: boolean;
  expectedUpdatedAt?: string;
  timeoutMs?: number;
  includeEntities?: boolean;
  wait?: boolean;
}
export async function dryRun(
  project: Project,
  args: DryRunArguments,
  manager?: RehearsalManager
) {
  if (!manager)
    throw runtimeError(
      "RUNTIME_NOT_CONFIGURED",
      "dryRun requires the managed real runtime backend; the old logic mock was removed"
    );
  if (args.expectedUpdatedAt && args.expectedUpdatedAt !== project.updatedAt)
    throw runtimeError(
      "PROJECT_REVISION_CHANGED",
      "Refresh the project revision before rehearsal"
    );
  const candidates = manager.profiles.filter(
    (profile) =>
      profile.kind !== "mock" &&
      profile.gameVersion === project.version &&
      (!args.profileId || args.profileId === profile.id)
  );
  const profile = args.requirePlugin
    ? candidates.find(pluginProfile)
    : candidates[0];
  if (!profile && candidates.length && args.requirePlugin)
    throw runtimeError(
      "RUNTIME_PLUGIN_REQUIRED",
      `Install a matching DynamicX rehearsal plugin for ${project.version}; plain RCON cannot be used for playback.`
    );
  if (!profile)
    throw runtimeError(
      "RUNTIME_UNAVAILABLE",
      "No installed exact-version dedicated runtime for " +
        project.version +
        ". Configure DYNAMICX_RUNTIME_SOURCES or install a matching runtime. " +
        manager.runtimeDiagnostics.join("; ")
    );
  const scenario = {
    ticks: args.ticks,
    inputs: args.inputs,
    commands: args.commands ?? [],
    ...(args.observe ? { observe: args.observe } : {}),
    timeoutMs: args.timeoutMs ?? 180000,
    includeEntities: args.includeEntities ?? false,
    ...(args.requirePlugin ? { requirePlugin: true } : {}),
  };
  const run = await manager.start({
    profileId: profile.id,
    projectId: project.id,
    expectedUpdatedAt: project.updatedAt,
    projectSnapshot: structuredClone(project),
    candidateOperations: [],
    scenario,
  });
  if (args.wait !== false) await manager.wait(run.runId);
  return inspectDryRun(manager, project.id, run.runId);
}
export async function inspectDryRun(
  manager: RehearsalManager,
  projectId: string,
  runId: string,
  options: { afterSequence?: number; limit?: number; logOffset?: number } = {}
) {
  let run = await manager.inspect(runId);
  if (run.projectId !== projectId)
    throw runtimeError("RUN_NOT_FOUND", "Run does not belong to this project");
  const events = await manager.readEvents(runId, {
    afterSequence: options.afterSequence ?? 0,
    limit: options.limit ?? 100,
  });
  const logs = await manager.readLogs(runId, {
    offset: options.logOffset ?? 0,
    limit: options.limit ?? 100,
  });
  const input = await manager.readInput(runId);
  run = await manager.inspect(runId);
  const trace: Record<string, unknown>[] = [],
    commands: Record<string, unknown>[] = [];
  let observedTicks = 0,
    blockObservation: JsonObject = { status: "pending" };
  let runtimeBaseline: number | undefined;
  const addBlock = (
    raw: unknown,
    event: ProtocolEvent,
    payload: JsonObject,
    sample: JsonObject = {}
  ) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const block = raw as JsonObject;
    if (![block.x, block.y, block.z].every(Number.isSafeInteger)) return;
    const runtimeTick = block.tick ?? sample.tick ?? payload.runtimeTick;
    const offset = sample.actualTickOffset ?? sample.tickOffset;
    const tick =
      typeof runtimeTick === "number" && runtimeBaseline !== undefined
        ? Math.max(0, runtimeTick - runtimeBaseline)
        : typeof offset === "number"
        ? offset
        : event.tick;
    const scheduledOffset = sample.tickOffset ?? offset;
    const phase =
      typeof scheduledOffset === "number"
        ? scheduledOffset === 0
          ? "initial"
          : scheduledOffset >= Number(input.scenario.ticks)
          ? "final"
          : "intermediate"
        : event.phase === "tick-boundary"
        ? "intermediate"
        : event.phase;
    // Engine ticks are sampling times; receipt wall time is explicitly not a reconstructed sampling timestamp.
    trace.push({
      ...block,
      tick,
      runtimeTick,
      tickOffset: sample.tickOffset,
      actualTickOffset: sample.actualTickOffset,
      receivedAt: block.receivedAt ?? sample.receivedAt ?? payload.receivedAt,
      pos: [block.x, block.y, block.z],
      block: block.typeName,
      states: block.states ?? block.state,
      event: "block_observation",
      eventSequence: event.sequence,
      phase,
      source: payload.source,
    });
  };
  for (const event of events.events) {
    const payload = event.payload as JsonObject;
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      continue;
    if (typeof payload.runtimeTick === "number" && event.phase === "initial")
      runtimeBaseline = payload.runtimeTick;
    if (typeof payload.startTick === "number")
      runtimeBaseline = payload.startTick;
    if (typeof payload.command === "string") {
      const evidence = {
        ...payload,
        tick: event.tick,
        runtimeTick: payload.tick,
        success:
          typeof payload.succeeded === "boolean"
            ? payload.succeeded
            : payload.success,
        event: "command",
        eventSequence: event.sequence,
        message:
          payload.output ??
          payload.message ??
          payload.messages ??
          "Actual runtime command result retained",
      };
      commands.push(evidence);
      trace.push(evidence);
    }
    if (Array.isArray(payload.observations))
      for (const raw of payload.observations) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const sample = raw as JsonObject;
        if (Array.isArray(sample.blocks))
          for (const block of sample.blocks)
            addBlock(block, event, payload, sample);
        else addBlock(sample, event, payload);
      }
    if (typeof payload.observedTicks === "number")
      observedTicks = payload.observedTicks;
    if (
      payload.blockObservation &&
      typeof payload.blockObservation === "object" &&
      !Array.isArray(payload.blockObservation)
    )
      blockObservation = payload.blockObservation as JsonObject;
  }
  trace.sort((a, b) => Number(a.tick) - Number(b.tick));
  return {
    ...run,
    status: run.executionStatus,
    fidelity: "runtime",
    authoritative: false,
    sourceRevision: input.expectedUpdatedAt,
    ticks: Number(input.scenario.ticks ?? 0),
    observedTicks,
    simulatedTicks: 0,
    trace,
    commands,
    blockObservation,
    events: events.events,
    nextAfterSequence: events.nextAfterSequence,
    hasMore: events.hasMore,
    logs,
    traceTruncated: events.hasMore || run.recording.droppedEvents > 0,
    warnings: [
      "Actual dedicated-server execution; observation coverage is limited, not a passing test verdict.",
      "Process and world-copy isolation only, not an OS security or outbound-network sandbox. Installed server code may access the host and network.",
      ...run.observationCompleteness.reasons,
    ],
    unsupported: [],
    summary: {
      commandsExecuted: commands.length,
      commandsSucceeded: commands.filter((command) => command.success === true)
        .length,
      observedTicks,
    },
    verification:
      "Inspect actual observations and engine provenance; no fabricated game-event trace, deterministic replay or all-mechanism certification.",
  };
}
