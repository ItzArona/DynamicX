import type { RuntimeProfile } from "./types.js";
import { RehearsalError, sha256 } from "./validation.js";

const runtimeDigest = sha256(
  "DynamicX inert mock runner v1; no Minecraft engine"
);
const observerDigest = sha256("DynamicX mock metadata recorder protocol v1");

export const MOCK_PROFILE: RuntimeProfile = Object.freeze({
  id: "mock-v1",
  kind: "mock",
  gameVersion: "not-applicable",
  digestScope: "mock-descriptor",
  runtime: Object.freeze({
    name: "DynamicX inert mock runner",
    version: "1",
    sha256: runtimeDigest,
  }),
  loader: null,
  observer: Object.freeze({
    name: "DynamicX mock metadata recorder",
    version: "1",
    sha256: observerDigest,
  }),
  capabilities: Object.freeze({
    recording: true,
    replay: false,
    realTime: false,
    step: false,
  }),
  installed: true,
  authoritative: false,
});

export function resolveMockProfile(
  profileId: string,
  runnerKind: string
): RuntimeProfile {
  if (profileId !== MOCK_PROFILE.id)
    throw new RehearsalError(
      "profile_unavailable",
      `Runtime profile is unavailable: ${profileId}`
    );
  if (runnerKind !== "mock")
    throw new RehearsalError(
      "runner_mismatch",
      "The mock profile only accepts an explicitly identified mock runner"
    );
  return MOCK_PROFILE;
}
