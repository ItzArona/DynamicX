export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  | JsonPrimitive
  | JsonValue[]
  | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface RuntimeProfile {
  readonly id: string;
  readonly kind: "mock" | "bedrock-ll" | "java";
  readonly gameVersion: string;
  readonly digestScope: "mock-descriptor" | "installed-artifacts";
  readonly runtime: {
    readonly name: string;
    readonly version: string;
    readonly sha256: string;
  };
  readonly loader: {
    readonly name: string;
    readonly version: string;
    readonly sha256: string;
  } | null;
  readonly observer: {
    readonly name: string;
    readonly version: string;
    readonly sha256: string;
  };
  readonly capabilities: {
    readonly recording: true;
    readonly replay: false;
    readonly realTime: boolean;
    readonly step: false;
  };
  readonly installed: true;
  readonly authoritative: false;
}

export type ExecutionStatus =
  | "queued"
  | "preparing"
  | "starting"
  | "loading"
  | "running"
  | "collecting"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";
export type TerminalStatus = Extract<
  ExecutionStatus,
  "completed" | "failed" | "cancelled" | "interrupted"
>;
export type CompletenessStatus = "pending" | "complete" | "incomplete";
export type ObservationPhase =
  | "initial"
  | "tick-boundary"
  | "subtick"
  | "final";
export type EventType = "keyframe" | "delta" | "observation";

export interface FixedInput {
  readonly profileId: string;
  readonly projectId: string;
  readonly expectedUpdatedAt: string;
  readonly projectSnapshot: JsonObject;
  readonly candidateOperations: JsonValue[];
  readonly scenario: JsonObject;
  readonly inputHash: string;
}

export interface RunRequest {
  profileId: string;
  projectId: string;
  expectedUpdatedAt: string;
  projectSnapshot: unknown;
  candidateOperations: unknown[];
  scenario: unknown;
}

export interface RecordingSummary {
  eventCount: number;
  droppedEvents: number;
  storedBytes: number;
  lastSequence: number;
}

export interface RunSummary {
  schemaVersion: 1;
  runId: string;
  profileId: string;
  projectId: string;
  createdAt: string;
  updatedAt: string;
  executionStatus: ExecutionStatus;
  verdict: "not-evaluated" | "inconclusive";
  observationCompleteness: {
    status: CompletenessStatus;
    scope:
      | "mock-metadata"
      | "runtime-command-and-block-observations"
      | "runtime-command-observations";
    reasons: string[];
  };
  engineProvenance: RuntimeProfile;
  inputHash: string;
  recording: RecordingSummary;
  diagnostics: { entries: number; bytes: number; truncated: boolean };
  persistence: "saved" | "failed";
  error?: string;
}

export interface ProtocolEvent {
  protocolVersion: 1;
  runId: string;
  requestId: string;
  sequence: number;
  tick: number;
  phase: ObservationPhase;
  type: EventType;
  payload: JsonValue;
}

export interface EmitResult {
  accepted: boolean;
  sequence?: number;
  reason?: "event-limit" | "byte-limit" | "pending-limit";
}

export interface RunnerContext {
  readonly runId: string;
  readonly input: FixedInput;
  readonly profile: RuntimeProfile;
  readonly signal: AbortSignal;
  phase(next: "loading" | "running" | "collecting"): Promise<void>;
  emit(event: ProtocolEvent): Promise<EmitResult>;
  log(text: string): Promise<void>;
}
export interface RehearsalRunner {
  readonly kind: "mock" | "runtime-server";
  readonly profiles?: readonly RuntimeProfile[];
  run(context: RunnerContext): Promise<void>;
}

export interface RehearsalLimits {
  maxInputBytes: number;
  maxCandidateOperations: number;
  // Concurrent admitted tasks (including unsettled terminal runners), also the
  // idle terminal-object cache bound. Persisted history is never deleted by this.
  maxRuns: number;
  maxQueuedRuns: number;
  maxEvents: number;
  maxEventBytes: number;
  maxRecordingBytes: number;
  maxLogBytes: number;
  maxLogEntryBytes: number;
  maxLogEntries: number;
  maxPageSize: number;
  maxPageBytes: number;
  maxPendingWrites: number;
  maxRunMs: number;
  shutdownGraceMs: number;
}

export interface OpenOptions {
  dataRoot: string;
  runner?: RehearsalRunner;
  runtime?: import("../runtime-server/types.js").RuntimeServerOptions;
  limits?: Partial<RehearsalLimits>;
}

export interface ListOptions {
  offset?: number;
  limit?: number;
}
export interface ListResult {
  runs: RunSummary[];
  nextOffset: number | null;
  hasMore: boolean;
}
export interface ReadEventOptions {
  afterSequence?: number;
  limit?: number;
}
export interface ReadEventResult {
  events: ProtocolEvent[];
  nextAfterSequence: number | null;
  hasMore: boolean;
  observationCompleteness: RunSummary["observationCompleteness"];
}
export interface ReadLogsOptions {
  offset?: number;
  limit?: number;
}
export interface ReadLogsResult {
  entries: { at: string; text: string }[];
  nextOffset: number | null;
  hasMore: boolean;
  truncated: boolean;
}
