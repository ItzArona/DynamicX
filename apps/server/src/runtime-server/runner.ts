import { setTimeout as delay } from "node:timers/promises";
import type { Project, Vec3 } from "../types.js";
import type {
  JsonObject,
  JsonValue,
  ProtocolEvent,
  RunnerContext,
} from "../rehearsal/types.js";
import { cloneJson } from "../rehearsal/validation.js";
import { discoverRuntimes } from "./config.js";
import { RuntimeInstance } from "./instance.js";
import { pluginProfile } from './plugins.js';
import { MAX_JAVA_RCON_COMMAND_BYTES } from "./rcon.js";
import { writeRuntimeEvidence } from "./evidence.js";
import {
  redactRuntimeText,
  redactRuntimeValue,
  runtimeIsolation,
} from "./privacy.js";
import {
  checkAborted,
  runtimeError,
  type RuntimeBackend,
  type RuntimeServerOptions,
} from "./types.js";

type ScheduledCommand = { tickOffset: number; command: string };
type Position = { dimension: number; x: number; y: number; z: number };
function integer(
  value: unknown,
  min: number,
  max: number,
  field: string
): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < min ||
    (value as number) > max
  )
    throw runtimeError(
      "INVALID_SCENARIO",
      `${field} must be an integer in ${min}..${max}`
    );
  return value as number;
}
function position(value: unknown): Vec3 {
  if (!Array.isArray(value) || value.length !== 3)
    throw runtimeError("INVALID_SCENARIO", "Expected [x,y,z]");
  return [
    integer(value[0], -30000000, 30000000, "x"),
    integer(value[1], -64, 319, "y"),
    integer(value[2], -30000000, 30000000, "z"),
  ];
}
export function planRuntimeScenario(context: RunnerContext, project: Project) {
  if (context.input.candidateOperations.length)
    throw runtimeError(
      "CANDIDATE_OPERATIONS_UNSUPPORTED",
      "Apply validated edits to a captured candidate project before rehearsal; operations will not be silently ignored"
    );
  const scenario = context.input.scenario;
  for (const key of Object.keys(scenario))
    if (
      ![
        "ticks",
        "inputs",
        "commands",
        "observe",
        "timeoutMs",
        "includeEntities",
        'requirePlugin',
      ].includes(key)
    )
      throw runtimeError(
        "INVALID_SCENARIO",
        `Unknown runtime scenario field: ${key}`
      );
  if (scenario.requirePlugin !== undefined && typeof scenario.requirePlugin !== 'boolean')
    throw runtimeError('INVALID_SCENARIO', 'requirePlugin must be boolean');
  if (scenario.requirePlugin && !pluginProfile(context.profile))
    throw runtimeError('RUNTIME_PLUGIN_REQUIRED', 'Playback requires a server plugin');
  const ticks = integer(scenario.ticks ?? 40, 1, 1200, "ticks");
  const timeoutMs = integer(
    scenario.timeoutMs ?? 180000,
    1000,
    300000,
    "timeoutMs"
  );
  const commands: ScheduledCommand[] = [];
  const rawCommands = scenario.commands ?? [];
  if (!Array.isArray(rawCommands))
    throw runtimeError("INVALID_SCENARIO", "commands must be an array");
  for (const value of rawCommands) {
    const item = value as JsonObject;
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      typeof item.command !== "string" ||
      !item.command.trim() ||
      item.command.length > 32767 ||
      /[\r\n\0]/.test(item.command)
    )
      throw runtimeError("INVALID_SCENARIO", "Invalid scheduled command");
    commands.push({
      tickOffset: integer(
        item.tick ?? item.tickOffset ?? 0,
        0,
        ticks - 1,
        "command.tick"
      ),
      command: item.command.replace(/^\//, ""),
    });
  }
  const inputs = scenario.inputs ?? [];
  if (!Array.isArray(inputs))
    throw runtimeError("INVALID_SCENARIO", "inputs must be an array");
  for (const raw of inputs) {
    const input = raw as JsonObject;
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      typeof input.powered !== "boolean"
    )
      throw runtimeError("INVALID_SCENARIO", "Invalid switch input");
    const pos = position(input.pos),
      block = project.blocks.find((b) => b.pos.every((n, i) => n === pos[i]));
    if (!block || !/(?:lever|button|redstone_block)$/.test(block.name))
      throw runtimeError(
        "INVALID_SCENARIO",
        "Inputs must target existing levers, buttons or redstone blocks"
      );
    let name = block.name,
      states = { ...block.states };
    if (name === "minecraft:redstone_block") {
      if (!input.powered) name = "minecraft:air";
    } else if (context.profile.kind === "java")
      states.powered = input.powered ? "true" : "false";
    else
      states[/(?:button)$/.test(name) ? "button_pressed_bit" : "open_bit"] =
        input.powered;
    const suffix = Object.keys(states).length
      ? "[" +
        Object.entries(states)
          .map(([k, v]) =>
            context.profile.kind === "java"
              ? `${k}=${String(v)}`
              : `${JSON.stringify(k)}=${
                  typeof v === "string" ? JSON.stringify(v) : String(v)
                }`
          )
          .join(",") +
        "]"
      : "";
    commands.push({
      tickOffset: integer(input.tick ?? 0, 0, ticks - 1, "input.tick"),
      command: `setblock ${pos.join(" ")} ${name}${suffix}`,
    });
  }
  if (commands.length > 256)
    throw runtimeError(
      "SCENARIO_LIMIT",
      "At most 256 actual scheduled commands/inputs are supported"
    );
  commands.sort((a, b) => a.tickOffset - b.tickOffset);
  const rawObserve =
    scenario.observe ?? project.blocks.slice(0, 64).map((b) => b.pos);
  if (!Array.isArray(rawObserve) || rawObserve.length > 64)
    throw runtimeError(
      "SCENARIO_LIMIT",
      "At most 64 block observation positions are supported"
    );
  const observe: Position[] = rawObserve.map((raw) => {
    const [x, y, z] = position(raw);
    return { dimension: 0, x, y, z };
  });
  const java = context.profile.kind === "java";
  const commandByteLimit = java ? MAX_JAVA_RCON_COMMAND_BYTES : 4096;
  for (const item of commands)
    if (
      !item.command.trim() ||
      Buffer.byteLength(item.command, "utf8") > commandByteLimit
    )
      throw runtimeError(
        "SCENARIO_LIMIT",
        `Commands exceed the runtime UTF-8 byte limit (${commandByteLimit})`
      );
  if (
    !java &&
    Buffer.byteLength(
      JSON.stringify({
        id: "0".repeat(36),
        op: "begin_run",
        ticks,
        commands,
        observe,
      }) + "\n",
      "utf8"
    ) >
      64 * 1024
  )
    throw runtimeError(
      "SCENARIO_LIMIT",
      "Native begin_run exceeds its 64 KiB request budget; split the scenario"
    );
  return { ticks, timeoutMs, commands, observe };
}
function actualTick(value: unknown): number {
  return integer(value, 0, Number.MAX_SAFE_INTEGER, "observed runtime tick");
}
async function javaTick(
  instance: RuntimeInstance,
  signal: AbortSignal
): Promise<{ tick: number; output: string | JsonObject }> {
  instance.assertAlive();
  if (instance.javaPlugin) return instance.javaPlugin.tick(signal);
  const output = await instance.rcon!.command("time query gametime", signal);
  const match = /\btime is (\d+)\b/i.exec(output);
  if (!match)
    throw runtimeError(
      "JAVA_TICK_OBSERVATION_FAILED",
      `Java did not return a parseable game tick: ${output.slice(0, 512)}`
    );
  return { tick: actualTick(Number(match[1])), output };
}
async function loadArea(
  instance: RuntimeInstance,
  project: Project,
  observe: Position[],
  signal: AbortSignal,
  record: (value: JsonObject) => Promise<void>
): Promise<void> {
  const java = instance.installed.profile.kind === "java";
  const chunks = new Map<string, Vec3>();
  for (const [bx, , bz] of [
    ...project.blocks.map((b) => b.pos),
    ...observe.map((p) => [p.x, p.y, p.z]),
  ]) {
    const x = Math.floor(bx / 16) * 16,
      z = Math.floor(bz / 16) * 16;
    chunks.set(`${x},${z}`, [x, 0, z]);
  }
  if (chunks.size > (java ? 256 : 100))
    throw runtimeError(
      "LOADED_AREA_LIMIT",
      "Project exceeds supported always-loaded rehearsal chunk budget"
    );
  if (!chunks.size) chunks.set("0,0", [0, 0, 0]);
  if (java) {
    for (const [x, , z] of chunks.values()) {
      const command = `forceload add ${x} ${z}`;
      const output = await instance.rcon!.command(command, signal);
      await record({ command, output, source: "java-rcon" });
      if (!/marked.*force loaded|already marked/i.test(output))
        throw runtimeError("WORLD_PREPARATION_FAILED", output.slice(0, 1024));
    }
  } else {
    const values = [...chunks.values()],
      xs = values.map((p) => p[0]),
      zs = values.map((p) => p[2]);
    const minX = Math.min(...xs),
      maxX = Math.max(...xs),
      minZ = Math.min(...zs),
      maxZ = Math.max(...zs);
    if (((maxX - minX + 16) / 16) * ((maxZ - minZ + 16) / 16) > 100)
      throw runtimeError(
        "LOADED_AREA_LIMIT",
        "Bedrock rehearsal bounds exceed 100 ticking-area chunks"
      );
    const command = `tickingarea add ${minX} 0 ${minZ} ${maxX + 15} 0 ${
      maxZ + 15
    } dynamicx true`;
    const result = await instance.ipc!.request(
      "execute_command",
      { command },
      signal
    );
    await record({
      command,
      ...(cloneJson(result) as JsonObject),
      source: "bedrock-native",
    });
    if (result.succeeded !== true)
      throw runtimeError(
        "WORLD_PREPARATION_FAILED",
        "Runtime rejected the project ticking area: " +
          JSON.stringify(result.messages ?? [])
      );
  }
}
async function javaBlocks(
  instance: RuntimeInstance,
  project: Project,
  positions: Position[],
  signal: AbortSignal
): Promise<JsonValue[]> {
  const observations: JsonValue[] = [];
  for (const pos of positions) {
    checkAborted(signal);
    if (instance.javaPlugin) {
      observations.push(await instance.javaPlugin.block(pos, signal));
      continue;
    }
    const before = await javaTick(instance, signal),
      coords = `${pos.x} ${pos.y} ${pos.z}`;
    const expected = project.blocks.find(
      (block) =>
        block.pos[0] === pos.x &&
        block.pos[1] === pos.y &&
        block.pos[2] === pos.z
    );
    const name = expected?.name ?? "minecraft:air",
      states = expected?.states ?? {};
    if (
      !/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(name) ||
      Object.entries(states).some(
        ([k, v]) => !/^[a-z0-9_]+$/.test(k) || !/^[a-z0-9_.-]+$/.test(String(v))
      )
    )
      throw runtimeError("INVALID_PROJECT", "Invalid Java block predicate");
    const predicate =
      name +
      (Object.keys(states).length
        ? "[" +
          Object.entries(states)
            .map(([k, v]) => `${k}=${String(v)}`)
            .join(",") +
          "]"
        : "");
    const command = `execute if block ${coords} ${predicate} run time query gametime`;
    const output = await instance.rcon!.command(command, signal),
      matched = /\btime is \d+\b/i.test(output);
    const nbtCommand = `data get block ${coords}`,
      nbtOutput = await instance.rcon!.command(nbtCommand, signal);
    const after = await javaTick(instance, signal);
    observations.push({
      ...pos,
      tick: after.tick,
      tickBefore: before.tick,
      tickAfter: after.tick,
      receivedAt: new Date().toISOString(),
      status: matched ? "expected-state-matched" : "unknown-current-block",
      ...(matched ? { typeName: name, states: cloneJson(states) } : {}),
      expectedBlock: predicate,
      expectedStateMatches: matched,
      assertion: { command, output },
      blockEntity: {
        command: nbtCommand,
        output: nbtOutput,
        nbtPresent: /has the following block data:/i.test(nbtOutput),
      },
    });
  }
  return observations;
}

export async function createRuntimeBackend(
  options: RuntimeServerOptions = {}
): Promise<RuntimeBackend> {
  const { runtimes, diagnostics } = await discoverRuntimes(options);
  const profiles = Object.freeze(runtimes.map((r) => r.profile));
  return {
    profiles,
    diagnostics,
    runner: Object.freeze({
      kind: "runtime-server" as const,
      profiles,
      async run(context: RunnerContext): Promise<void> {
        const installed = runtimes.find(
          (r) => r.profile.id === context.profile.id
        );
        if (!installed)
          throw runtimeError(
            "RUNTIME_UNAVAILABLE",
            `Installed runtime not found for ${context.profile.id}`
          );
        const project = context.input.projectSnapshot as unknown as Project;
        if (project.version !== installed.profile.gameVersion)
          throw runtimeError(
            "RUNTIME_VERSION_MISMATCH",
            `Project ${project.version} cannot run on server ${installed.profile.gameVersion}`
          );
        if (!Array.isArray(project.blocks) || !Array.isArray(project.entities))
          throw runtimeError(
            "INVALID_PROJECT",
            "Runtime requires a complete project snapshot"
          );
        const scenario = planRuntimeScenario(context, project);
        if (!options.prepareWorld)
          throw runtimeError(
            "WORLD_PREPARER_MISSING",
            "Runtime backend requires an actual project-world exporter"
          );
        const deadline = Date.now() + scenario.timeoutMs;
        const signal = AbortSignal.any([
          context.signal,
          AbortSignal.timeout(scenario.timeoutMs),
        ]);
        let instance: RuntimeInstance | undefined,
          sequence = 0,
          baseline = 0;
        let nativeRun: string | undefined;
        let runtimeSecret = "";
        const record = async (
          tick: number,
          phase: ProtocolEvent["phase"],
          type: ProtocolEvent["type"],
          payload: JsonObject
        ) => {
          const result = await context.emit({
            protocolVersion: 1,
            runId: context.runId,
            requestId: `runtime-${sequence + 1}`,
            sequence: ++sequence,
            tick,
            phase,
            type,
            payload: redactRuntimeValue(
              {
                receivedAt: new Date().toISOString(),
                isolation: runtimeIsolation,
                ...payload,
              },
              runtimeSecret
            ),
          });
          if (!result.accepted)
            throw runtimeError(
              "RECORDING_LIMIT",
              "Actual runtime evidence exceeded recording budget"
            );
        };
        const emit = (
          tick: number,
          phase: ProtocolEvent["phase"],
          type: ProtocolEvent["type"],
          payload: JsonObject
        ) =>
          writeRuntimeEvidence(
            record,
            tick,
            phase,
            type,
            redactRuntimeValue(payload, runtimeSecret)
          );
        const preparation: JsonValue[] = [];
        try {
          const exportProject = structuredClone(project);
          if (context.input.scenario.includeEntities !== true)
            exportProject.entities = [];
          const world = await options.prepareWorld(exportProject, signal);
          checkAborted(signal);
          instance = await RuntimeInstance.prepare(
            installed,
            context.runId,
            world,
            options,
            signal,
            (text) => context.log(text)
          );
          runtimeSecret = instance.token;
          await context.phase("loading");
          await instance.start(signal);
          if (context.input.scenario.requirePlugin && (!instance.handshake ||
              (installed.profile.kind === 'java' && !instance.javaPlugin)))
            throw runtimeError('RUNTIME_PLUGIN_REQUIRED', 'No live plugin handshake');
          await loadArea(
            instance,
            project,
            scenario.observe,
            signal,
            async (evidence) => {
              if (preparation.length < 256) preparation.push(evidence);
            }
          );
          await context.phase("running");
          let final: JsonObject;
          if (installed.profile.kind === "java") {
            const initialBlocks = await javaBlocks(
              instance,
              project,
              scenario.observe,
              signal
            );
            const initial = await javaTick(instance, signal);
            baseline = initial.tick;
            const plugin = instance.javaPlugin;
            const source = plugin ? 'java-plugin' : 'java-rcon';
            const blockObservation: JsonObject = plugin ? {
              status: 'requested-terminal-samples',
              requestedPositions: scenario.observe.length,
              supported: ['block-type', 'block-properties', 'block-entity-snbt'],
              unsupported: ['full-entity-event-stream', 'automatic-mechanism-verdict'],
              sampling: 'sequential-start-and-terminal-not-atomic',
            } : {
              status: "partial",
              requestedPositions: scenario.observe.length,
              supported: [
                "expected-block-and-state-assertion",
                "block-entity-nbt-output",
              ],
              unsupported: [
                "arbitrary-block-state-enumeration",
                "full-entity-event-stream",
              ],
              sampling: "sequential-start-and-terminal-not-atomic",
            };
            await emit(0, "initial", "keyframe", {
              source,
              ...(plugin ? { handshake: cloneJson(instance.handshake) } : {}),
              runtimeTick: baseline,
              tickEvidence: initial.output,
              observations: initialBlocks,
              blockObservation,
              preparation,
              sourceRevision: context.input.expectedUpdatedAt,
              worldNotes: world.notes ?? [],
              limitations: [
                "Natural ticks; commands and sequential observations are not atomic with tick boundaries.",
                ...(plugin ? [] : [
                  'RCON observes expected-state assertions and block entity NBT, not a complete game-event stream.',
                  'A failed expected-state assertion does not identify the current block.',
                ]),
                "No automatic assertion verdict or deterministic replay.",
              ],
            });
            const commandResults: JsonValue[] = [];
            for (const item of scenario.commands) {
              let current = await javaTick(instance, signal);
              while (current.tick < baseline + item.tickOffset) {
                if (Date.now() >= deadline)
                  throw runtimeError(
                    "RUN_TIMEOUT",
                    "Java tick scenario exceeded deadline"
                  );
                await delay(25, undefined, { signal });
                current = await javaTick(instance, signal);
              }
              const output = await instance.rcon!.command(item.command, signal);
              const after = await javaTick(instance, signal);
              const evidence: JsonObject = {
                command: item.command,
                requestedTickOffset: item.tickOffset,
                actualTickOffset: current.tick - baseline,
                tickBefore: current.tick,
                tick: after.tick,
                output,
                source: "java-rcon",
                success: null,
              };
              commandResults.push(evidence);
              await emit(
                Math.max(0, after.tick - baseline),
                "tick-boundary",
                "observation",
                evidence
              );
            }
            let end = await javaTick(instance, signal);
            while (end.tick < baseline + scenario.ticks) {
              if (Date.now() >= deadline)
                throw runtimeError(
                  "RUN_TIMEOUT",
                  "Java tick scenario exceeded deadline"
                );
              await delay(25, undefined, { signal });
              end = await javaTick(instance, signal);
            }
            const blocks = await javaBlocks(
              instance,
              project,
              scenario.observe,
              signal
            );
            end = await javaTick(instance, signal);
            final = {
              source,
              startTick: baseline,
              endTick: end.tick,
              observedTicks: end.tick - baseline,
              requestedTicks: scenario.ticks,
              commandResults,
              observations: [
                {
                  tick: end.tick,
                  actualTickOffset: end.tick - baseline,
                  blocks,
                },
              ],
              blockObservation,
              limitations: [
                plugin ? 'Plugin observations sample requested positions sequentially, not a complete event stream.' :
                  'Only expected-state assertions and block entity NBT output are sampled; current unknown block states are never invented.',
                "Command output is retained verbatim; generic command success cannot be inferred reliably.",
              ],
            };
          } else {
            const initialBlocks: JsonValue[] = [];
            for (const pos of scenario.observe)
              initialBlocks.push({
                ...(cloneJson(
                  await instance.ipc!.request("get_block", pos, signal)
                ) as JsonObject),
                receivedAt: new Date().toISOString(),
              });
            const initialTick = await instance.ipc!.request(
              "get_tick",
              {},
              signal
            );
            baseline = actualTick(initialTick.tick);
            await emit(0, "initial", "keyframe", {
              source: "bedrock-native",
              runtimeTick: baseline,
              observations: initialBlocks,
              preparation,
              sourceRevision: context.input.expectedUpdatedAt,
              handshake: cloneJson(instance.handshake),
              worldNotes: world.notes ?? [],
              limitations: [
                "Natural server ticks, not pause/step simulation.",
                "Only requested block positions and command results are observed; not all game events.",
                "No automatic assertion verdict or deterministic replay.",
              ],
            });
            const started = await instance.ipc!.request(
              "begin_run",
              {
                ticks: scenario.ticks,
                commands: scenario.commands,
                observe: scenario.observe,
              },
              signal
            );
            if (typeof started.runId !== "string")
              throw runtimeError(
                "IPC_PROTOCOL",
                "begin_run did not return a native run id"
              );
            nativeRun = started.runId;
            const startTick = actualTick(started.startTick);
            baseline = startTick;
            let result: any;
            do {
              checkAborted(signal);
              instance.assertAlive();
              if (Date.now() >= deadline)
                throw runtimeError(
                  "RUN_TIMEOUT",
                  "Bedrock tick scenario exceeded deadline"
                );
              result = await instance.ipc!.request(
                "poll_run",
                { runId: nativeRun },
                signal
              );
              if (result.status === "failed" || result.status === "cancelled")
                throw runtimeError(
                  typeof result.errorCode === "string"
                    ? result.errorCode
                    : "RUNTIME_SCENARIO_FAILED",
                  String(result.errorCode ?? result.error ?? result.status)
                );
              if (result.status !== "completed")
                await delay(50, undefined, { signal });
            } while (result.status !== "completed");
            const endTick = actualTick(result.endTick);
            if (
              endTick - startTick < scenario.ticks ||
              !Array.isArray(result.commandResults) ||
              !Array.isArray(result.observations) ||
              result.commandResults.length !== scenario.commands.length
            )
              throw runtimeError(
                "IPC_EVIDENCE_INCOMPLETE",
                "Scenario lacks the requested actual ticks or command execution evidence"
              );
            for (const sample of result.observations) {
              actualTick(sample.tick);
              sample.receivedAt = new Date().toISOString();
              if (
                !Array.isArray(sample.blocks) ||
                sample.blocks.length !== scenario.observe.length
              )
                throw runtimeError(
                  "IPC_EVIDENCE_INCOMPLETE",
                  "Native block observation sample is incomplete"
                );
            }
            if (
              scenario.observe.length &&
              (result.observations.length < 2 ||
                !result.observations.some(
                  (sample: any) =>
                    actualTick(sample.tick) >= startTick + scenario.ticks
                ))
            )
              throw runtimeError(
                "IPC_EVIDENCE_INCOMPLETE",
                "Requested terminal block observation is missing"
              );
            const results = result.commandResults
              .map((evidence: any) => {
                const index = integer(
                  evidence.index,
                  0,
                  scenario.commands.length - 1,
                  "native command index"
                );
                const planned = scenario.commands[index];
                if (
                  evidence.tickOffset !== planned.tickOffset ||
                  typeof evidence.succeeded !== "boolean"
                )
                  throw runtimeError(
                    "IPC_EVIDENCE_INCOMPLETE",
                    "Native command evidence does not match the captured scenario"
                  );
                return {
                  ...(cloneJson(evidence) as JsonObject),
                  command: planned.command,
                };
              })
              .sort(
                (a: any, b: any) => actualTick(a.tick) - actualTick(b.tick)
              );
            if (
              new Set(results.map((evidence: any) => evidence.index)).size !==
              scenario.commands.length
            )
              throw runtimeError(
                "IPC_EVIDENCE_INCOMPLETE",
                "Duplicate or missing command evidence"
              );
            for (const command of results)
              await emit(
                Math.max(0, actualTick(command.tick) - baseline),
                "tick-boundary",
                "observation",
                { source: "bedrock-native", ...command }
              );
            final = {
              source: "bedrock-native",
              ...(cloneJson(result) as JsonObject),
              commandResults: results,
              observedTicks: endTick - startTick,
              requestedTicks: scenario.ticks,
              blockObservation: {
                status: "requested-terminal-samples",
                requestedPositions: scenario.observe.length,
                unsupported: [
                  "complete-game-event-stream",
                  "automatic-mechanism-verdict",
                ],
              },
            };
          }
          const endTick = actualTick(final.endTick);
          const cleanup = await instance.stop();
          instance = undefined;
          await context.phase("collecting");
          await emit(Math.max(0, endTick - baseline), "final", "keyframe", {
            ...final,
            cleanup: cloneJson(cleanup),
          });
        } catch (error: any) {
          throw runtimeError(
            error.code ?? "RUNTIME_FAILED",
            redactRuntimeText(String(error.message ?? error), runtimeSecret)
          );
        } finally {
          if (instance) {
            if (nativeRun && instance.ipc && !signal.aborted)
              await instance.ipc
                .request(
                  "cancel_run",
                  { runId: nativeRun },
                  AbortSignal.timeout(2000),
                  2000
                )
                .catch(() => undefined);
            await instance.stop();
          }
        }
      },
    }),
  };
}
