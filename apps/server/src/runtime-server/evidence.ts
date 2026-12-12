import { createHash, randomUUID } from "node:crypto";
import type {
  JsonObject,
  JsonValue,
  ProtocolEvent,
} from "../rehearsal/types.js";

type Write = (
  tick: number,
  phase: ProtocolEvent["phase"],
  type: ProtocolEvent["type"],
  payload: JsonObject
) => Promise<void>;
const payloadBudget = 48 * 1024;

// IPC can return 4 MiB, but each retained protocol event is limited to 64 KiB.
// Detach position samples and preparation records; command results are already recorded individually.
export async function writeRuntimeEvidence(
  write: Write,
  tick: number,
  phase: ProtocolEvent["phase"],
  type: ProtocolEvent["type"],
  payload: JsonObject
): Promise<void> {
  const { observations, preparation, commandResults, ...head } = payload;
  const records: JsonObject[] = [];
  const source = payload.source ?? "runtime-server";
  if (Array.isArray(preparation)) {
    head.preparationCount = preparation.length;
    for (const item of preparation)
      records.push({ source, preparation: [item] });
  }
  if (Array.isArray(commandResults))
    head.commandResultsCount = commandResults.length;
  if (Array.isArray(observations)) {
    head.observationCount = 0;
    for (const item of observations) {
      const sample = item as JsonObject;
      const blocks: JsonValue[] = Array.isArray(sample.blocks)
        ? sample.blocks
        : [item];
      const metadata = Array.isArray(sample.blocks)
        ? Object.fromEntries(
            Object.entries(sample).filter(([key]) => key !== "blocks")
          )
        : { tickOffset: phase === "initial" ? 0 : tick };
      for (const block of blocks) {
        const evidence: JsonObject = {
          source,
          observations: [{ ...metadata, blocks: [block] }],
        };
        if (typeof payload.startTick === "number")
          evidence.startTick = payload.startTick;
        if (typeof payload.runtimeTick === "number")
          evidence.runtimeTick = payload.runtimeTick;
        records.push(evidence);
        head.observationCount = Number(head.observationCount) + 1;
      }
    }
  }
  const bounded = async (
    value: JsonObject,
    recordPhase: ProtocolEvent["phase"],
    recordType: ProtocolEvent["type"]
  ) => {
    const bytes = Buffer.from(JSON.stringify(value));
    if (bytes.length <= payloadBudget)
      return write(tick, recordPhase, recordType, value);
    const id = randomUUID(),
      sha256 = createHash("sha256").update(bytes).digest("hex");
    const chunks: JsonObject[] = [];
    const total = Math.ceil(bytes.length / (24 * 1024));
    for (let index = 0; index < total; index++)
      chunks.push({
        source,
        evidenceFragment: {
          id,
          sha256,
          encoding: "base64-json-utf8",
          index,
          total,
          data: bytes
            .subarray(index * 24 * 1024, (index + 1) * 24 * 1024)
            .toString("base64"),
        },
      });
    const pointer: JsonObject = {
      source,
      evidenceReference: {
        id,
        sha256,
        bytes: bytes.length,
        fragments: total,
        encoding: "base64-json-utf8",
      },
      limitation:
        "Oversize raw evidence is retained losslessly in evidenceFragment records, not rendered as invented block data.",
    };
    for (const key of [
      "command",
      "tick",
      "succeeded",
      "success",
      "startTick",
      "runtimeTick",
      "endTick",
      "observedTicks",
      "requestedTicks",
      "cleanup",
    ])
      if (value[key] !== undefined) pointer[key] = value[key];
    if (Array.isArray(value.observations))
      pointer.observations = value.observations.map((item) => {
        const sample = item as JsonObject;
        const metadata = Object.fromEntries(
          Object.entries(sample).filter(([key]) => key !== "blocks")
        );
        return {
          ...metadata,
          blocks: (sample.blocks as JsonObject[]).map((block) => ({
            ...Object.fromEntries(
              [
                "dimension",
                "x",
                "y",
                "z",
                "tick",
                "typeName",
                "receivedAt",
                "tickBefore",
                "tickAfter",
              ]
                .filter((key) => block[key] !== undefined)
                .map((key) => [key, block[key]])
            ),
            rawEvidenceStatus: "fragmented",
            evidenceReference: pointer.evidenceReference,
          })),
        };
      });
    if (recordPhase === "final") {
      for (const chunk of chunks)
        await write(tick, "subtick", "observation", chunk);
      await write(tick, recordPhase, recordType, pointer);
    } else {
      await write(tick, recordPhase, recordType, pointer);
      for (const chunk of chunks)
        await write(tick, "subtick", "observation", chunk);
    }
  };
  if (phase === "initial") await bounded(head, phase, type);
  for (const item of records) await bounded(item, "subtick", "observation");
  if (phase !== "initial") await bounded(head, phase, type);
}
