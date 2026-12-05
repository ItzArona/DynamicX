import type {
  EmitResult,
  ProtocolEvent,
  RehearsalLimits,
  RunSummary,
} from "./types.js";
import { RehearsalError, cloneJson, jsonBytes } from "./validation.js";
import { RehearsalStorage } from "./storage.js";

export function validateProtocolEvent(
  value: unknown,
  runId: string
): ProtocolEvent {
  const event = cloneJson(value) as unknown as ProtocolEvent;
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
    !event ||
    typeof event !== "object" ||
    Array.isArray(event) ||
    Object.keys(event).length !== fields.length ||
    Object.keys(event).some((key) => !fields.includes(key))
  )
    throw new RehearsalError(
      "invalid_event",
      "Event has missing or unsupported protocol fields"
    );
  if (
    event.protocolVersion !== 1 ||
    event.runId !== runId ||
    typeof event.requestId !== "string" ||
    !event.requestId ||
    Buffer.byteLength(event.requestId, "utf8") > 128
  )
    throw new RehearsalError(
      "invalid_event",
      "Event protocol header is invalid"
    );
  if (
    !Number.isSafeInteger(event.sequence) ||
    event.sequence < 1 ||
    event.sequence > 999_999_999_999 ||
    !Number.isSafeInteger(event.tick) ||
    event.tick < 0 ||
    event.tick > 1_000_000_000
  )
    throw new RehearsalError(
      "invalid_event",
      "Event sequence or tick is out of bounds"
    );
  if (
    !["initial", "tick-boundary", "subtick", "final"].includes(event.phase) ||
    !["keyframe", "delta", "observation"].includes(event.type)
  )
    throw new RehearsalError("invalid_event", "Unknown event phase or type");
  if (
    (event.sequence === 1 &&
      (event.phase !== "initial" ||
        event.tick !== 0 ||
        event.type !== "keyframe")) ||
    (event.sequence > 1 && event.phase === "initial") ||
    (event.phase === "final" && event.type !== "keyframe")
  )
    throw new RehearsalError(
      "invalid_event",
      "Initial and final records must be keyframes at valid sequence boundaries"
    );
  if (
    event.type === "keyframe" &&
    (!event.payload ||
      typeof event.payload !== "object" ||
      Array.isArray(event.payload))
  )
    throw new RehearsalError(
      "invalid_event",
      "Keyframe payload must be a JSON object"
    );
  if (event.type === "delta") {
    const payload = event.payload as { changes?: unknown };
    if (
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      Object.keys(payload).length !== 1 ||
      !Array.isArray(payload.changes)
    )
      throw new RehearsalError(
        "invalid_event",
        "Delta payload must contain only a changes array"
      );
    const keys = new Set<string>();
    for (const change of payload.changes) {
      if (
        !change ||
        typeof change !== "object" ||
        Array.isArray(change) ||
        Object.keys(change).length !== 3 ||
        !Object.hasOwn(change, "key") ||
        !Object.hasOwn(change, "before") ||
        !Object.hasOwn(change, "after")
      )
        throw new RehearsalError(
          "invalid_event",
          "Delta change must have key, before, and after"
        );
      const key = (change as { key?: unknown }).key;
      if (
        typeof key !== "string" ||
        !key ||
        Buffer.byteLength(key, "utf8") > 1024 ||
        keys.has(key)
      )
        throw new RehearsalError(
          "invalid_event",
          "Delta keys must be non-empty, bounded and unique"
        );
      keys.add(key);
    }
  }
  return event;
}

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

  private incomplete(reason: string): void {
    this.summary.observationCompleteness.status = "incomplete";
    this.summary.observationCompleteness.reasons = [
      ...new Set([...this.summary.observationCompleteness.reasons, reason]),
    ];
    this.summary.verdict = "inconclusive";
  }

  // Called through the manager's bounded short-operation queue, never the long runner queue.
  async emit(value: ProtocolEvent): Promise<EmitResult> {
    if (this.closed)
      throw new RehearsalError(
        "run_closed",
        "Cannot record after the run has closed"
      );
    const event = validateProtocolEvent(value, this.summary.runId);
    if (event.sequence !== this.nextSequence)
      throw new RehearsalError(
        "invalid_sequence",
        `Expected event sequence ${this.nextSequence}`
      );
    if (event.tick < this.lastTick || this.finalSeen)
      throw new RehearsalError(
        "invalid_event",
        "Event tick moved backwards or arrived after final keyframe"
      );
    this.nextSequence++;
    this.lastTick = event.tick;
    if (event.phase === "final") this.finalSeen = true;
    const bytes = jsonBytes(event);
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
      return { accepted: false, sequence: event.sequence, reason };
    }
    await this.storage.writeEvent(event);
    this.summary.recording.eventCount++;
    this.summary.recording.storedBytes += bytes;
    this.summary.recording.lastSequence = event.sequence;
    if (event.phase === "initial") this.initialFrame = true;
    return { accepted: true, sequence: event.sequence };
  }

  finish(): void {
    this.closed = true;
    if (!this.initialFrame) this.incomplete("initial-keyframe-missing");
    if (!this.finalSeen) this.incomplete("final-keyframe-missing");
    if (this.summary.recording.droppedEvents > 0)
      this.incomplete("events-dropped");
    if (this.summary.observationCompleteness.status !== "incomplete")
      this.summary.observationCompleteness.status = "complete";
  }

  close(): void {
    this.closed = true;
  }
}
