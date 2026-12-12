import { createHash } from "node:crypto";
import type {
  JsonObject,
  JsonValue,
  RehearsalLimits,
  RunRequest,
} from "./types.js";

export const RUN_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const DEFAULT_LIMITS: RehearsalLimits = Object.freeze({
  maxInputBytes: 4 * 1024 * 1024,
  maxCandidateOperations: 1000,
  maxRuns: 1000,
  maxQueuedRuns: 100,
  maxEvents: 10000,
  maxEventBytes: 64 * 1024,
  maxRecordingBytes: 64 * 1024 * 1024,
  maxLogBytes: 1024 * 1024,
  maxLogEntryBytes: 4096,
  maxLogEntries: 1000,
  maxPageSize: 100,
  maxPageBytes: 1024 * 1024,
  maxPendingWrites: 8,
  maxRunMs: 300_000,
  shutdownGraceMs: 30_000,
});

export class RehearsalError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "RehearsalError";
  }
}

function invalid(message: string): never {
  throw new RehearsalError("invalid_request", message);
}

export function normalizeLimits(
  overrides: Partial<RehearsalLimits> = {}
): RehearsalLimits {
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides))
    invalid("limits must be an object");
  for (const key of Object.keys(overrides))
    if (!Object.hasOwn(DEFAULT_LIMITS, key))
      invalid(`Unknown rehearsal limit: ${key}`);
  const result = { ...DEFAULT_LIMITS, ...overrides };
  for (const [key, value] of Object.entries(result)) {
    if (
      !Number.isSafeInteger(value) ||
      value <= 0 ||
      value > DEFAULT_LIMITS[key as keyof RehearsalLimits]
    )
      invalid(`Invalid rehearsal limit: ${key}`);
  }
  return Object.freeze(result);
}

export function cloneJson(
  value: unknown,
  path = "$",
  depth = 0,
  budget = { remaining: DEFAULT_LIMITS.maxInputBytes }
): JsonValue {
  const charge = (bytes: number) => {
    budget.remaining -= bytes;
    if (budget.remaining < 0)
      throw new RehearsalError(
        "json_too_large",
        "JSON snapshot exceeds its bounded copy budget"
      );
  };
  if (depth > 64) invalid(`JSON nesting exceeds limit at ${path}`);
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    if (
      typeof value === "string" &&
      Buffer.byteLength(value, "utf8") > budget.remaining
    )
      throw new RehearsalError(
        "json_too_large",
        "JSON string exceeds its bounded copy budget"
      );
    charge(jsonBytes(value));
    return value;
  }
  if (typeof value === "number") {
    if (
      !Number.isFinite(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value))
    )
      invalid(
        `Non-finite/unsafe number at ${path}; encode 64-bit values as typed decimal strings`
      );
    charge(jsonBytes(value));
    return value;
  }
  if (!value || typeof value !== "object") invalid(`Non-JSON value at ${path}`);
  if (Object.getOwnPropertySymbols(value).length)
    invalid(`Symbol property at ${path}`);
  charge(2);
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype)
      invalid(`Non-plain array at ${path}`);
    if (value.length > budget.remaining)
      throw new RehearsalError(
        "json_too_large",
        "JSON array exceeds its bounded copy budget"
      );
    const result: JsonValue[] = [];
    for (let i = 0; i < value.length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable)
        invalid(`Sparse/accessor array at ${path}[${i}]`);
      charge(i ? 1 : 0);
      result.push(
        cloneJson(descriptor.value, `${path}[${i}]`, depth + 1, budget)
      );
    }
    for (const key of Object.getOwnPropertyNames(value))
      if (
        key !== "length" &&
        (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)
      )
        invalid(`Array property is not JSON data at ${path}.${key}`);
    return result;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null)
    invalid(`Non-plain object at ${path}`);
  const result: Record<string, JsonValue> = {};
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable)
      invalid(`Accessor or hidden property at ${path}.${key}`);
    if (Buffer.byteLength(key, "utf8") > budget.remaining)
      throw new RehearsalError(
        "json_too_large",
        "JSON key exceeds its bounded copy budget"
      );
    charge(jsonBytes(key) + 2);
    Object.defineProperty(result, key, {
      value: cloneJson(descriptor.value, `${path}.${key}`, depth + 1, budget),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>))
      deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}
export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function validateRunId(runId: string): void {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId))
    throw new RehearsalError("invalid_run_id", "Invalid rehearsal runId");
}

export function validateStartRequest(
  request: RunRequest,
  profileId: string,
  limits: RehearsalLimits
) {
  if (!request || typeof request !== "object" || Array.isArray(request))
    invalid("Request must be an object");
  if (
    typeof profileId !== "string" ||
    !profileId ||
    request.profileId !== profileId
  )
    throw new RehearsalError(
      "profile_unavailable",
      `Runtime profile is unavailable: ${profileId}`
    );
  if (
    typeof request.projectId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(request.projectId) ||
    request.projectId === "." ||
    request.projectId === ".."
  )
    invalid("Invalid projectId");
  if (
    typeof request.expectedUpdatedAt !== "string" ||
    !Number.isFinite(Date.parse(request.expectedUpdatedAt)) ||
    new Date(request.expectedUpdatedAt).toISOString() !==
      request.expectedUpdatedAt
  )
    invalid("expectedUpdatedAt must be a canonical ISO timestamp");
  if (
    !Array.isArray(request.candidateOperations) ||
    request.candidateOperations.length > limits.maxCandidateOperations
  )
    invalid("candidateOperations exceeds its limit or is not an array");
  const projectSnapshot = cloneJson(
    request.projectSnapshot,
    "$.projectSnapshot"
  );
  const candidateOperations = cloneJson(
    request.candidateOperations,
    "$.candidateOperations"
  );
  const scenario = cloneJson(request.scenario, "$.scenario");
  if (
    !projectSnapshot ||
    typeof projectSnapshot !== "object" ||
    Array.isArray(projectSnapshot)
  )
    invalid("projectSnapshot must be a JSON object");
  if (!Array.isArray(candidateOperations))
    invalid("candidateOperations must be a JSON array");
  if (!scenario || typeof scenario !== "object" || Array.isArray(scenario))
    invalid("scenario must be a JSON object");
  const snapshot = projectSnapshot as JsonObject;
  if (
    snapshot.id !== request.projectId ||
    snapshot.updatedAt !== request.expectedUpdatedAt ||
    typeof snapshot.version !== "string" ||
    !snapshot.version
  )
    invalid(
      "Project snapshot identity, version, or revision does not match the request"
    );
  const ticks = (scenario as JsonObject).ticks;
  if (
    ticks !== undefined &&
    (!Number.isSafeInteger(ticks) ||
      (ticks as number) < 0 ||
      (ticks as number) > 100_000)
  )
    invalid("scenario.ticks must be an integer between 0 and 100000");
  const fixed = {
    profileId,
    projectId: request.projectId,
    expectedUpdatedAt: request.expectedUpdatedAt,
    projectSnapshot,
    candidateOperations,
    scenario,
  };
  const inputHash = sha256(JSON.stringify(fixed));
  const input = { ...fixed, inputHash };
  const bytes = jsonBytes(input);
  if (bytes > limits.maxInputBytes)
    throw new RehearsalError(
      "input_too_large",
      `Rehearsal input is ${bytes} bytes; limit is ${limits.maxInputBytes}`
    );
  return { input: deepFreeze(input), bytes };
}

export function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = Math.min(bytes.length, Math.max(0, maxBytes));
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}
