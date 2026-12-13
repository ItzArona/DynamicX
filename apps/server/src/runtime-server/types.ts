import type { Project } from "../types.js";
import type { PluginFile } from "./plugins.js";
import type {
  JsonObject,
  RehearsalRunner,
  RuntimeProfile,
} from "../rehearsal/types.js";

export interface RuntimeServerOptions {
  root?: string;
  sources?: string[];
  temporaryRoot?: string;
  startupTimeoutMs?: number;
  stopTimeoutMs?: number;
  prepareWorld?: (
    project: Project,
    signal: AbortSignal
  ) => Promise<PreparedWorld>;
}
export interface PreparedWorld {
  bytes: Uint8Array;
  notes?: string[];
}
export interface InstalledRuntime {
  source: string;
  command: string;
  args: string[];
  commandRelative: boolean;
  commandSha256?: string;
  profile: RuntimeProfile;
  artifacts: { path: string; sha256: string }[];
  pluginFiles?: PluginFile[];
  content?: {
    directories: string[];
    excludedRootEntries: readonly string[];
  };
}
export interface RuntimeBackend {
  profiles: readonly RuntimeProfile[];
  runner: RehearsalRunner;
  diagnostics: string[];
}
export interface CommandEvidence extends JsonObject {
  command: string;
  tick: number;
}
export function runtimeError(
  code: string,
  message: string
): Error & { code: string } {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}
export function checkAborted(signal: AbortSignal): void {
  if (signal.aborted)
    throw (
      signal.reason ??
      runtimeError("RUN_CANCELLED", "Runtime operation cancelled")
    );
}
