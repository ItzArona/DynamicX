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

export function validateRuntimeProfile(
  value: unknown
): asserts value is RuntimeProfile {
  const profile = value as RuntimeProfile;
  if (profile?.kind === "mock") {
    if (JSON.stringify(profile) !== JSON.stringify(MOCK_PROFILE))
      throw new RehearsalError(
        "profile_invalid",
        "Legacy mock provenance mismatch"
      );
    return;
  }
  const artifact = (item: any) =>
    !!item &&
    typeof item.name === "string" &&
    item.name.length > 0 &&
    item.name.length <= 256 &&
    typeof item.version === "string" &&
    item.version.length > 0 &&
    item.version.length <= 128 &&
    typeof item.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(item.sha256) &&
    Object.keys(item).sort().join(",") === "name,sha256,version";
  if (
    !profile ||
    !["bedrock-ll", "java"].includes(profile.kind) ||
    typeof profile.id !== "string" ||
    !/^[A-Za-z0-9._-]{1,160}$/.test(profile.id) ||
    !/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(profile.gameVersion) ||
    profile.digestScope !== "installed-artifacts" ||
    !artifact(profile.runtime) ||
    !artifact(profile.observer) ||
    !artifact(profile.loader) ||
    profile.installed !== true ||
    profile.authoritative !== false ||
    profile.capabilities?.recording !== true ||
    profile.capabilities.replay !== false ||
    profile.capabilities.realTime !== true ||
    profile.capabilities.step !== false ||
    Object.keys(profile.capabilities).sort().join(",") !==
      "realTime,recording,replay,step" ||
    Object.keys(profile).sort().join(",") !==
      "authoritative,capabilities,digestScope,gameVersion,id,installed,kind,loader,observer,runtime"
  )
    throw new RehearsalError(
      "profile_invalid",
      "Invalid installed-runtime provenance"
    );
}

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
