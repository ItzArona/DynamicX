import type {
  EmitResult,
  ProtocolEvent,
  RehearsalLimits,
  RunSummary,
} from "./types.js";
import { RehearsalError, cloneJson, jsonBytes } from "./validation.js";
import { RehearsalStorage } from "./storage.js";

export class RehearsalRecorder {
  private nextSequence = 1;
  private lastTick = 0;
  private initialFrame = false;
  private finalSeen = false;
  private closed = false;

  constructor(
    private storage: RehearsalStorage,
    private summary: RunSummary,
    private limits: RehearsalLimits
  ) {}

  private incomplete(reason: string) {
    this.summary.observationCompleteness.status = "incomplete";
    this.summary.observationCompleteness.reasons = [
      ...new Set([...this.summary.observationCompleteness.reasons, reason]),
    ];
    this.summary.verdict = "inconclusive";
  }

  // Called through the manager's bounded short-operation queue, never the long runner queue.
  async emit(event: ProtocolEvent): Promise<EmitResult> {
    if (this.closed)
      throw new RehearsalError(
        "run_closed",
        "Cannot record after the run has closed"
      );
    const copy = cloneJson(event) as unknown as ProtocolEvent;
    const fields = [
      "protocolVersion",
      "runId",
      "requestId",
      "sequence",
      "tick",
      "phase",
      "type",
      "payload",
    ];
    if (
      !copy ||
      typeof copy !== "object" ||
      Array.isArray(copy) ||
      Object.keys(copy).length !== fields.length ||
      Object.keys(copy).some((key) => !fields.includes(key))
    )
      throw new RehearsalError(
        "invalid_event",
        "Event has missing or unsupported protocol fields"
      );
    if (
      !copy ||
      copy.protocolVersion !== 1 ||
      copy.runId !== this.summary.runId ||
      typeof copy.requestId !== "string" ||
      !copy.requestId ||
      Buffer.byteLength(copy.requestId, "utf8") > 128
    )
      throw new RehearsalError(
        "invalid_event",
        "Event protocol header is invalid"
      );
    if (
      !Number.isSafeInteger(copy.sequence) ||
      copy.sequence !== this.nextSequence
    )
      throw new RehearsalError(
        "invalid_sequence",
        `Expected event sequence ${this.nextSequence}`
      );
    if (
      !Number.isSafeInteger(copy.tick) ||
      copy.tick < this.lastTick ||
      copy.tick > 1_000_000_000
    )
      throw new RehearsalError(
        "invalid_event",
        "Event tick must be a bounded non-decreasing non-negative integer"
      );
    if (
      !["initial", "tick-boundary", "subtick", "final"].includes(copy.phase) ||
      !["keyframe", "delta", "observation"].includes(copy.type)
    )
      throw new RehearsalError("invalid_event", "Unknown event phase or type");
    if (
      this.finalSeen ||
      (this.nextSequence === 1 &&
        (copy.phase !== "initial" ||
          copy.tick !== 0 ||
          copy.type !== "keyframe")) ||
      (this.nextSequence > 1 && copy.phase === "initial")
    )
      throw new RehearsalError(
        "invalid_event",
        "Initial/final event ordering is invalid"
      );
    if (
      copy.type === "keyframe" &&
      (!copy.payload ||
        typeof copy.payload !== "object" ||
        Array.isArray(copy.payload))
    )
      throw new RehearsalError(
        "invalid_event",
        "Keyframe payload must be a JSON object"
      );
    if (copy.type === "delta") {
      const payload = copy.payload as { changes?: unknown };
      if (
        !payload ||
        typeof payload !== "object" ||
        Array.isArray(payload) ||
        !Array.isArray(payload.changes)
      )
        throw new RehearsalError(
          "invalid_event",
          "Delta payload must contain a changes array"
        );
      for (const change of payload.changes) {
        if (
          !change ||
          typeof change !== "object" ||
          Array.isArray(change) ||
          typeof (change as { key?: unknown }).key !== "string" ||
          !Object.hasOwn(change, "before") ||
          !Object.hasOwn(change, "after")
        )
          throw new RehearsalError(
            "invalid_event",
            "Delta change must have key, before, and after"
          );
      }
    }
    this.nextSequence++;
    this.lastTick = copy.tick;
    if (copy.phase === "final") this.finalSeen = true;
    const bytes = jsonBytes(copy);
    let reason: EmitResult["reason"];
    if (bytes > this.limits.maxEventBytes) reason = "event-limit";
    else if (
      this.summary.recording.eventCount >= this.limits.maxEvents ||
      this.summary.recording.storedBytes + bytes > this.limits.maxRecordingBytes
    )
      reason = "byte-limit";
    if (reason) {
      this.summary.recording.droppedEvents++;
      this.incomplete(
        reason === "event-limit"
          ? "event-size-limit"
          : "recording-capacity-limit"
      );
      return { accepted: false, sequence: copy.sequence, reason };
    }
    await this.storage.writeEvent(copy);
    this.summary.recording.eventCount++;
    this.summary.recording.storedBytes += bytes;
    this.summary.recording.lastSequence = copy.sequence;
    if (copy.phase === "initial") this.initialFrame = true;
    return { accepted: true, sequence: copy.sequence };
  }

  finish(): void {
    this.closed = true;
    if (!this.initialFrame) this.incomplete("initial-keyframe-missing");
    if (!this.finalSeen) this.incomplete("final-observation-missing");
    if (this.summary.recording.droppedEvents > 0)
      this.incomplete("events-dropped");
    if (this.summary.observationCompleteness.status !== "incomplete")
      this.summary.observationCompleteness.status = "complete";
  }

  close(): void {
    this.closed = true;
  }
}
