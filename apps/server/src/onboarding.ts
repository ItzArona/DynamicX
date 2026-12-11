import { createHash, randomUUID } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { mkdir, rename, rm, stat, writeFile, copyFile } from "node:fs/promises";
import http from "node:http";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import tls from "node:tls";
import yauzl from "yauzl";
import type { Resources } from "./resources.js";
import {
  BEDROCK_VERSIONS,
  JAVA_VERSIONS,
  LATEST_VERSION,
  targetInfo,
} from "./types.js";

export const DEFAULT_PROXY_URL = "http://127.0.0.1:7890";
export const DEFAULT_JAVA_VERSION = "1.21.1" as const;
const BEDROCK_LL_PLUGIN_NAME = "DynamicXBedrockRehearsal";
const BEDROCK_LL_PLUGIN_DLL = "DynamicXBedrockRehearsal.dll";
const BEDROCK_LL_PLUGIN_MANIFEST = "manifest.json";
const BEDROCK_LL_RUNTIME_PROFILE = "bedrock-bds-1.26.60.6-ll-26.60.13";
export type OnboardingSource = "official" | "bmclapi";
export type OnboardingItemState = "ready" | "shared" | "partial" | "missing";
export type OnboardingStepStatus =
  | "pending"
  | "running"
  | "done"
  | "error"
  | "skipped";

export interface OnboardingStep {
  id: string;
  label: string;
  status: OnboardingStepStatus;
  progress: number;
  detail?: string;
}

export interface OnboardingJob {
  id: string;
  status: "idle" | "running" | "completed" | "failed" | "cancelled";
  source: OnboardingSource;
  version: string;
  progress: number;
  step: string;
  currentStep: string;
  steps: OnboardingStep[];
  logs: string[];
  startedAt: string;
  finishedAt?: string;
  error?: string;
}

export interface OnboardingComponentStatus {
  state: OnboardingItemState;
  label: string;
  detail?: string;
  versions?: string[];
  path?: string;
}

export interface OnboardingStatus {
  resRoot: string;
  ready: boolean;
  needsOnboarding: boolean;
  recommendedJavaVersion: string;
  availableJavaVersions: string[];
  defaultJavaVersion: typeof DEFAULT_JAVA_VERSION;
  defaultSource: OnboardingSource;
  proxy: string;
  javaResources: OnboardingComponentStatus & {
    ready: boolean;
    installedVersions: string[];
    versionDetails: Array<{
      version: string;
      loader: string;
      ready: boolean;
      source: string | null;
      path: string | null;
    }>;
  };
  bedrockResources: OnboardingComponentStatus & {
    ready: boolean;
    mode: "native" | "java-shared" | "missing";
    sharedFromJava: boolean;
    nativeApkImported: boolean;
    nativeVersions: string[];
    sharedFromJavaVersion: string | null;
  };
  servers: {
    java: OnboardingComponentStatus & {
      ready: boolean;
      id: string;
      version: string | null;
      loader: string;
      pluginsReady: boolean;
      pluginsInstalled: boolean;
      legacyDetected: boolean;
    };
    bedrock: OnboardingComponentStatus & {
      ready: boolean;
      installed: boolean;
      id: string;
      version: string | null;
      loader: string;
      pluginsReady: boolean;
      pluginsInstalled: boolean;
      legacyDetected: boolean;
    };
  };
  job: OnboardingJob | null;
  activeJob: OnboardingJob | null;
  lastJob: OnboardingJob | null;
}

export interface OnboardingInstallRequest {
  source?: OnboardingSource;
  version?: string;
  javaVersion?: string;
  installJavaResources?: boolean;
  installJavaServer?: boolean;
  installBedrockServer?: boolean;
  installPlugins?: boolean;
  targets?: {
    javaResources?: boolean;
    javaServer?: boolean;
    bedrockServer?: boolean;
    plugins?: boolean;
  };
}

export interface OnboardingImportApkRequest {
  version?: string;
  path?: string;
  apkPath?: string;
  base64?: string;
  filename?: string;
}

export interface DownloadResult {
  bytes: number;
  sha1: string;
  sha256: string;
}

export interface OnboardingTransport {
  fetchJson(
    url: string,
    options: { proxy: string; signal?: AbortSignal; timeoutMs?: number }
  ): Promise<any>;
  downloadFile(
    url: string,
    destPath: string,
    options: {
      proxy: string;
      signal?: AbortSignal;
      timeoutMs?: number;
      onProgress?: (downloaded: number, total: number) => void;
    }
  ): Promise<DownloadResult>;
}

export class OnboardingConflictError extends Error {
  readonly statusCode = 409;
  constructor(message: string, readonly job: OnboardingJob) {
    super(message);
  }
}

function rewriteForBmclapi(url: string): string {
  return url
    .replace(
      /^https:\/\/piston-meta\.mojang\.com/i,
      "https://bmclapi2.bangbang93.com"
    )
    .replace(
      /^https:\/\/piston-data\.mojang\.com/i,
      "https://bmclapi2.bangbang93.com"
    )
    .replace(
      /^https:\/\/launcher\.mojang\.com/i,
      "https://bmclapi2.bangbang93.com"
    )
    .replace(
      /^https:\/\/launchermeta\.mojang\.com/i,
      "https://bmclapi2.bangbang93.com"
    );
}

function openProxiedStream(
  targetUrl: string,
  proxyUrl: string,
  signal?: AbortSignal,
  timeoutMs = 60000,
  redirects = 0
): Promise<{
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  stream: http.IncomingMessage;
}> {
  if (redirects > 10)
    return Promise.reject(new Error("Too many redirects while downloading"));
  if (signal?.aborted) return Promise.reject(new Error("Download cancelled"));

  const target = new URL(targetUrl);
  const proxy = new URL(proxyUrl);
  const proxyHost = proxy.hostname;
  const proxyPort = Number(
    proxy.port || (proxy.protocol === "https:" ? 443 : 80)
  );

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const done = (
      err?: unknown,
      value?: {
        statusCode: number;
        headers: http.IncomingHttpHeaders;
        stream: http.IncomingMessage;
      }
    ) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(value!);
    };

    let activeReq: http.ClientRequest | undefined;
    const onAbort = () => {
      activeReq?.destroy(new Error("Download cancelled"));
      done(new Error("Download cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      activeReq?.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
      done(new Error(`Request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const handleResponse = (res: http.IncomingMessage) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        const nextUrl = new URL(res.headers.location, target).toString();
        res.resume();
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        settled = true;
        openProxiedStream(
          nextUrl,
          proxyUrl,
          signal,
          timeoutMs,
          redirects + 1
        ).then(resolvePromise, rejectPromise);
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        done(new Error(`HTTP ${code} from ${target.host}${target.pathname}`));
        return;
      }
      done(undefined, { statusCode: code, headers: res.headers, stream: res });
    };

    if (target.protocol === "http:") {
      activeReq = http.request(
        {
          host: proxyHost,
          port: proxyPort,
          method: "GET",
          path: target.toString(),
          headers: {
            Host: target.host,
            "User-Agent": "DynamicX-Onboarding/0.1",
            Accept: "*/*",
          },
        },
        handleResponse
      );
      activeReq.on("error", (err) => done(err));
      activeReq.end();
      return;
    }

    const targetPort = Number(target.port || 443);
    const connectReq = http.request({
      host: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: `${target.hostname}:${targetPort}`,
      headers: {
        Host: `${target.hostname}:${targetPort}`,
        "User-Agent": "DynamicX-Onboarding/0.1",
      },
    });
    activeReq = connectReq;
    connectReq.on("error", (err) => done(err));
    connectReq.on("connect", (proxyRes, socket) => {
      if (proxyRes.statusCode !== 200) {
        socket.destroy();
        done(
          new Error(`Proxy CONNECT failed with HTTP ${proxyRes.statusCode}`)
        );
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: target.hostname,
      });
      const req = http.request(
        {
          createConnection: () => tlsSocket,
          host: target.hostname,
          port: targetPort,
          method: "GET",
          path: target.pathname + target.search,
          headers: {
            Host: target.host,
            "User-Agent": "DynamicX-Onboarding/0.1",
            Accept: "*/*",
            Connection: "close",
          },
        },
        handleResponse
      );
      activeReq = req;
      req.on("error", (err) => done(err));
      req.end();
    });
    connectReq.end();
  });
}

export const defaultOnboardingTransport: OnboardingTransport = {
  async fetchJson(url, { proxy, signal, timeoutMs = 30000 }) {
    const { stream } = await openProxiedStream(url, proxy, signal, timeoutMs);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
      if (signal?.aborted) throw new Error("Download cancelled");
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > 32 * 1024 * 1024)
        throw new Error("JSON response exceeded 32 MiB limit");
      chunks.push(buf);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  },
  async downloadFile(
    url,
    destPath,
    { proxy, signal, timeoutMs = 180000, onProgress }
  ) {
    await mkdir(dirname(destPath), { recursive: true });
    const tmpPath = `${destPath}.${randomUUID()}.tmp`;
    const { headers, stream } = await openProxiedStream(
      url,
      proxy,
      signal,
      timeoutMs
    );
    const total = Number(headers["content-length"] || 0);
    const sha1 = createHash("sha1");
    const sha256 = createHash("sha256");
    let bytes = 0;
    const out = createWriteStream(tmpPath);
    try {
      for await (const chunk of stream) {
        if (signal?.aborted) throw new Error("Download cancelled");
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.length;
        sha1.update(buf);
        sha256.update(buf);
        if (!out.write(buf)) {
          await new Promise<void>((res, rej) => {
            out.once("drain", res);
            out.once("error", rej);
          });
        }
        onProgress?.(bytes, total);
      }
      await new Promise<void>((res, rej) => {
        out.end(() => res());
        out.once("error", rej);
      });
      await rename(tmpPath, destPath);
      return { bytes, sha1: sha1.digest("hex"), sha256: sha256.digest("hex") };
    } catch (error) {
      out.destroy();
      await rm(tmpPath, { force: true }).catch(() => {});
      throw error;
    }
  },
};

function isAcceptedJavaClientEntry(name: string): boolean {
  if (
    !name ||
    name.includes("\\") ||
    name.includes("\0") ||
    name.startsWith("/") ||
    name.split("/").some((s) => s === ".." || s === ".")
  ) {
    return false;
  }
  return /^(?:version\.json|pack\.mcmeta|assets\/minecraft\/(?:blockstates|models|lang)\/[a-z0-9_./-]+\.json|assets\/minecraft\/textures\/[a-z0-9_./-]+\.png(?:\.mcmeta)?)$/.test(
    name
  );
}

async function extractJavaClientJar(
  jarPath: string,
  destDir: string,
  signal?: AbortSignal
): Promise<number> {
  const staging = `${destDir}.staging-${randomUUID()}`;
  await mkdir(staging, { recursive: true });
  let count = 0;
  let totalBytes = 0;
  try {
    await new Promise<void>((ok, bad) => {
      yauzl.open(
        jarPath,
        { lazyEntries: true, strictFileNames: true, validateEntrySizes: true },
        (err, zip) => {
          if (err || !zip) {
            bad(err || new Error("Failed to open client JAR"));
            return;
          }
          let finished = false;
          const fail = (e: unknown) => {
            if (!finished) {
              finished = true;
              zip.close();
              bad(e);
            }
          };
          zip.on("error", fail);
          zip.on("end", () => {
            if (!finished) {
              finished = true;
              ok();
            }
          });
          zip.on("entry", (entry) => {
            (async () => {
              if (signal?.aborted) throw new Error("Extraction cancelled");
              const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
              if (mode === 0xa000 || entry.generalPurposeBitFlag & 1) {
                throw new Error(
                  "Linked or encrypted JAR entries are unsupported"
                );
              }
              if (!isAcceptedJavaClientEntry(entry.fileName)) {
                zip.readEntry();
                return;
              }
              if (
                ++count > 50000 ||
                entry.uncompressedSize > 64 * 1024 * 1024 ||
                (totalBytes += entry.uncompressedSize) > 1024 * 1024 * 1024
              ) {
                throw new Error("Java client extraction budget exceeded");
              }
              const target = resolve(staging, entry.fileName);
              if (!target.startsWith(resolve(staging) + sep)) {
                throw new Error("Extraction path escaped target directory");
              }
              await mkdir(dirname(target), { recursive: true });
              await new Promise<void>((res, rej) => {
                zip.openReadStream(entry, (openErr, stream) => {
                  if (openErr || !stream) {
                    rej(openErr || new Error("Failed to read JAR entry"));
                    return;
                  }
                  pipeline(
                    stream,
                    createWriteStream(target, { flags: "wx" })
                  ).then(res, rej);
                });
              });
              zip.readEntry();
            })().catch(fail);
          });
          zip.readEntry();
        }
      );
    });
    if (!existsSync(join(staging, "version.json"))) {
      throw new Error("Downloaded client JAR is missing version.json");
    }
    await mkdir(dirname(destDir), { recursive: true });
    await rm(destDir, { recursive: true, force: true });
    await rename(staging, destDir);
    return count;
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

function readJsonSafe(filePath: string): any | null {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export class OnboardingManager {
  private activeJob: OnboardingJob | null = null;
  private lastJob: OnboardingJob | null = null;
  private jobs = new Map<string, OnboardingJob>();
  private abortController: AbortController | null = null;
  private transport: OnboardingTransport;

  constructor(
    private root: string,
    private resources: Resources,
    private onEvent: (event: { type: string; [key: string]: unknown }) => void,
    options: { transport?: OnboardingTransport; proxy?: string } = {}
  ) {
    this.transport = options.transport || defaultOnboardingTransport;
    this.proxyOverride = options.proxy;
  }
  private proxyOverride?: string;

  get proxy(): string {
    return (
      this.proxyOverride || process.env.DYNAMICX_PROXY_URL || DEFAULT_PROXY_URL
    );
  }

  get resRoot(): string {
    return process.env.DYNAMICX_RES_ROOT
      ? resolve(this.root, process.env.DYNAMICX_RES_ROOT)
      : join(this.root, ".dynamicx-res");
  }

  private cloneJob(job: OnboardingJob | null): OnboardingJob | null {
    return job ? structuredClone(job) : null;
  }

  private emitJob(job: OnboardingJob) {
    this.onEvent({
      type: "onboarding",
      job: this.cloneJob(job),
      status: this.getStatus(),
    });
  }

  private appendLog(job: OnboardingJob, line: string) {
    const stamped = `[${new Date().toISOString().slice(11, 19)}] ${line}`;
    job.logs.push(stamped);
    if (job.logs.length > 200) job.logs.splice(0, job.logs.length - 200);
  }

  private recalcProgress(job: OnboardingJob) {
    if (!job.steps.length) {
      job.progress = 0;
      return;
    }
    const sum = job.steps.reduce(
      (acc, s) =>
        acc +
        (s.status === "done" || s.status === "skipped" ? 100 : s.progress),
      0
    );
    job.progress = Math.round(sum / job.steps.length);
  }

  private detectJavaServer() {
    const serversDir = join(this.resRoot, "servers", "java");
    const candidates = [
      { id: "neoforge-1.21.1", version: "1.21.1", loader: "neoforge" },
      { id: "forge-1.20.1", version: "1.20.1", loader: "forge" },
    ];
    for (const c of candidates) {
      const dir = join(serversDir, c.id);
      const manifest = readJsonSafe(join(dir, "dynamicx-server.json"));
      const hasFiles =
        existsSync(dir) &&
        (existsSync(join(dir, "dynamicx-server.json")) ||
          readdirSync(dir).some((name) => /\.jar$/i.test(name)));
      if (hasFiles) {
        const pluginsInstalled = Boolean(
          manifest?.pluginsInstalled ||
            existsSync(join(dir, "mods", "dynamicx-rehearsal.json"))
        );
        const ver = manifest?.version || c.version;
        const loader = manifest?.loader || c.loader;
        return {
          state: "ready" as const,
          label: `Java ${loader} ${ver}`,
          detail: pluginsInstalled
            ? "Server & rehearsal plugin ready"
            : "Server provisioned in .dynamicx-res",
          versions: [ver],
          path: dir,
          ready: true,
          id: c.id,
          version: ver,
          loader,
          pluginsReady: pluginsInstalled,
          pluginsInstalled,
          legacyDetected: false,
        };
      }
    }
    const legacyDir = join(this.root, ".local", "runtimes", "java");
    const legacyDetected = existsSync(legacyDir);
    return {
      state: (legacyDetected ? "partial" : "missing") as OnboardingItemState,
      label: "Java NeoForge / Forge",
      detail: legacyDetected
        ? "Detected legacy .local/runtimes/java"
        : "Not provisioned yet",
      versions: legacyDetected ? ["1.21.1"] : [],
      path: legacyDetected ? legacyDir : undefined,
      ready: legacyDetected,
      id: "neoforge-1.21.1",
      version: legacyDetected ? "1.21.1" : null,
      loader: "neoforge",
      pluginsReady: false,
      pluginsInstalled: false,
      legacyDetected,
    };
  }

  private hasBedrockExecutable(dir: string) {
    return (
      existsSync(join(dir, "bedrock_server_mod.exe")) ||
      existsSync(join(dir, "bedrock_server.exe")) ||
      existsSync(join(dir, "bedrock_server"))
    );
  }

  private hasLeviLaminaRuntime(dir: string) {
    return (
      existsSync(join(dir, "PreLoader.dll")) &&
      existsSync(join(dir, "mods", "LeviLamina", "LeviLamina.dll")) &&
      existsSync(join(dir, "bedrock_runtime_data"))
    );
  }

  private detectBedrockPluginLayout(dir: string) {
    const pluginDir = join(dir, "mods", BEDROCK_LL_PLUGIN_NAME);
    const hasDll = existsSync(join(pluginDir, BEDROCK_LL_PLUGIN_DLL));
    const hasManifest = existsSync(join(pluginDir, BEDROCK_LL_PLUGIN_MANIFEST));
    return {
      pluginDir,
      hasDll,
      hasManifest,
      ready: hasDll && hasManifest,
    };
  }

  private detectBedrockServer() {
    const dir = join(this.resRoot, "servers", "bedrock", "bds-ll");
    const manifest = readJsonSafe(join(dir, "dynamicx-server.json"));
    const hasModBinary = existsSync(join(dir, "bedrock_server_mod.exe"));
    const hasBinary = this.hasBedrockExecutable(dir);
    const hasLeviLamina = this.hasLeviLaminaRuntime(dir);
    const plugin = this.detectBedrockPluginLayout(dir);
    const pluginsReady = plugin.ready;
    const pluginsInstalled =
      pluginsReady || plugin.hasManifest || Boolean(manifest?.pluginsInstalled);
    if (
      hasBinary ||
      hasLeviLamina ||
      manifest ||
      plugin.hasManifest ||
      plugin.hasDll
    ) {
      const installed = hasBinary;
      const ready = hasBinary || Boolean(manifest?.ready);
      return {
        state: (ready ? "ready" : "partial") as OnboardingItemState,
        label: "Bedrock BDS + LeviLamina",
        detail: ready
          ? pluginsReady
            ? hasModBinary && hasLeviLamina
              ? "BDS + LeviLamina & DynamicXBedrockRehearsal plugin ready"
              : "BDS + LeviLamina & rehearsal plugin ready"
            : plugin.hasManifest
            ? "BDS + LeviLamina ready; DynamicXBedrockRehearsal.dll not built yet"
            : "BDS + LeviLamina directory ready"
          : "Layout prepared; place bedrock_server_mod.exe (with PreLoader.dll, mods/LeviLamina/LeviLamina.dll, bedrock_runtime_data) to enable live rehearsal",
        versions: manifest?.version ? [manifest.version] : [],
        path: dir,
        ready,
        installed,
        id: "bds-ll",
        version: manifest?.version || null,
        loader: "levilamina",
        pluginsReady,
        pluginsInstalled,
        legacyDetected: false,
      };
    }
    const legacyRoot = join(this.root, ".local", "runtimes");
    let legacyPath: string | undefined;
    if (existsSync(legacyRoot)) {
      try {
        for (const entry of readdirSync(legacyRoot)) {
          if (/bedrock|bds/i.test(entry)) {
            legacyPath = join(legacyRoot, entry);
            break;
          }
        }
      } catch {}
    }
    const legacyInstalled = legacyPath
      ? this.hasBedrockExecutable(legacyPath)
      : false;
    const legacyPlugin = legacyPath
      ? this.detectBedrockPluginLayout(legacyPath)
      : { ready: false, hasManifest: false };
    return {
      state: (legacyPath ? "partial" : "missing") as OnboardingItemState,
      label: "Bedrock BDS + LeviLamina",
      detail: legacyPath
        ? "Detected legacy .local/runtimes Bedrock runtime"
        : "Not provisioned yet",
      versions: [],
      path: legacyPath,
      ready: Boolean(legacyPath),
      installed: legacyInstalled,
      id: "bds-ll",
      version: null,
      loader: "levilamina",
      pluginsReady: legacyPlugin.ready,
      pluginsInstalled: legacyPlugin.ready || legacyPlugin.hasManifest,
      legacyDetected: Boolean(legacyPath),
    };
  }

  getStatus(): OnboardingStatus {
    const allVersions = this.resources.versions() as Array<{
      version: string;
      available: boolean;
      source: string | null;
      resourceMode: string;
      resourceVersion: string | null;
    }>;
    const javaVersions = JAVA_VERSIONS.map((version) => {
      const info = allVersions.find((v) => v.version === version);
      const resDir = join(this.resRoot, "resources", "java", version);
      return {
        version,
        loader: targetInfo(version).loader,
        ready: Boolean(info?.available),
        source: info?.source || null,
        path: existsSync(resDir) ? resDir : info?.source || null,
      };
    });
    const installedJava = javaVersions
      .filter((v) => v.ready)
      .map((v) => v.version);

    const bedrockInfos = BEDROCK_VERSIONS.map((version) =>
      allVersions.find((v) => v.version === version)
    ).filter(Boolean);
    const nativeBedrock = bedrockInfos
      .filter(
        (v: any) =>
          v.available &&
          (v.resourceMode === "exact" || v.resourceMode === "shared")
      )
      .map((v: any) => v.version as string);
    const javaShared = bedrockInfos.find(
      (v: any) => v.available && v.resourceMode === "java-shared"
    ) as any;
    const bedrockMode: "native" | "java-shared" | "missing" =
      nativeBedrock.length ? "native" : javaShared ? "java-shared" : "missing";

    const javaReady = installedJava.length > 0;
    const bedrockReady = bedrockMode !== "missing";
    const ready = javaReady || bedrockReady;
    const currentJob = this.cloneJob(this.activeJob || this.lastJob);

    return {
      resRoot: this.resRoot,
      ready,
      needsOnboarding: !ready,
      recommendedJavaVersion: DEFAULT_JAVA_VERSION,
      availableJavaVersions: [...JAVA_VERSIONS],
      defaultJavaVersion: DEFAULT_JAVA_VERSION,
      defaultSource: "bmclapi",
      proxy: this.proxy,
      javaResources: {
        state: javaReady ? "ready" : "missing",
        label: "Java Edition Resources",
        detail: javaReady
          ? `Installed: ${installedJava.join(", ")}`
          : "Download Java 1.21.1 client assets (shared with Bedrock)",
        versions: installedJava,
        path:
          javaVersions.find((v) => v.ready)?.path ||
          join(this.resRoot, "resources", "java"),
        ready: javaReady,
        installedVersions: installedJava,
        versionDetails: javaVersions,
      },
      bedrockResources: {
        state:
          bedrockMode === "native"
            ? "ready"
            : bedrockMode === "java-shared"
            ? "shared"
            : "missing",
        label: "Bedrock Edition Resources",
        detail:
          bedrockMode === "native"
            ? `Native Bedrock resources (${nativeBedrock.join(", ")})`
            : bedrockMode === "java-shared"
            ? `Shared from Java ${javaShared.resourceVersion} resources (import APK optionally to override)`
            : "Missing; downloading Java resources automatically unlocks Bedrock too",
        versions:
          bedrockMode === "native"
            ? nativeBedrock
            : javaShared
            ? [javaShared.resourceVersion]
            : [],
        path: join(this.resRoot, "resources", "bedrock"),
        ready: bedrockReady,
        mode: bedrockMode,
        sharedFromJava: bedrockMode === "java-shared",
        nativeApkImported: bedrockMode === "native",
        nativeVersions: nativeBedrock,
        sharedFromJavaVersion: javaShared?.resourceVersion || null,
      },
      servers: {
        java: this.detectJavaServer(),
        bedrock: this.detectBedrockServer(),
      },
      job: currentJob,
      activeJob: this.cloneJob(this.activeJob),
      lastJob: this.cloneJob(this.lastJob),
    };
  }

  getJob(id: string): OnboardingJob | null {
    return this.cloneJob(this.jobs.get(id) || null);
  }

  cancelJob(jobId?: string): OnboardingJob | null {
    if (!this.activeJob) return null;
    if (jobId && this.activeJob.id !== jobId) return null;
    this.abortController?.abort();
    this.activeJob.status = "cancelled";
    this.activeJob.finishedAt = new Date().toISOString();
    this.activeJob.error = "Cancelled by user";
    for (const step of this.activeJob.steps) {
      if (step.status === "running" || step.status === "pending")
        step.status = "skipped";
    }
    this.appendLog(this.activeJob, "Onboarding job cancelled.");
    const finished = this.activeJob;
    this.lastJob = finished;
    this.activeJob = null;
    this.abortController = null;
    this.emitJob(finished);
    return this.cloneJob(finished);
  }

  startInstall(input: OnboardingInstallRequest = {}): OnboardingJob {
    if (this.activeJob && this.activeJob.status === "running") {
      throw new OnboardingConflictError(
        "An onboarding job is already running",
        this.cloneJob(this.activeJob)!
      );
    }
    const source: OnboardingSource =
      input.source === "official" ? "official" : "bmclapi";
    const requestedVersion = input.javaVersion ?? input.version;
    const version =
      typeof requestedVersion === "string" &&
      JAVA_VERSIONS.includes(requestedVersion as any)
        ? requestedVersion
        : DEFAULT_JAVA_VERSION;
    const targets = {
      javaResources:
        input.installJavaResources !== undefined
          ? Boolean(input.installJavaResources)
          : input.targets?.javaResources !== false,
      javaServer: Boolean(input.installJavaServer ?? input.targets?.javaServer),
      bedrockServer: Boolean(
        input.installBedrockServer ?? input.targets?.bedrockServer
      ),
      plugins: Boolean(input.installPlugins ?? input.targets?.plugins),
    };

    const steps: OnboardingStep[] = [];
    if (targets.javaResources) {
      steps.push({
        id: "java-resources",
        label: `Download & extract Java ${version} resources (shared with Bedrock)`,
        status: "pending",
        progress: 0,
      });
    }
    if (targets.javaServer) {
      const loader = targetInfo(version).loader;
      steps.push({
        id: "java-server",
        label: `Provision Java ${loader} ${version} rehearsal server`,
        status: "pending",
        progress: 0,
      });
    }
    if (targets.bedrockServer) {
      steps.push({
        id: "bedrock-server",
        label: "Provision Bedrock BDS + LeviLamina server layout",
        status: "pending",
        progress: 0,
      });
    }
    if (targets.plugins) {
      steps.push({
        id: "plugins",
        label: "Install rehearsal plugins & patches",
        status: "pending",
        progress: 0,
      });
    }
    if (!steps.length) {
      steps.push({
        id: "java-resources",
        label: `Download & extract Java ${version} resources (shared with Bedrock)`,
        status: "pending",
        progress: 0,
      });
    }

    const job: OnboardingJob = {
      id: randomUUID(),
      status: "running",
      source,
      version,
      progress: 0,
      step: steps[0].id,
      currentStep: steps[0].label,
      steps,
      logs: [],
      startedAt: new Date().toISOString(),
    };
    this.activeJob = job;
    this.jobs.set(job.id, job);
    this.abortController = new AbortController();
    this.appendLog(
      job,
      `Starting onboarding (${source}, Java ${version}) via proxy ${this.proxy}`
    );
    this.emitJob(job);

    void this.runJob(job, this.abortController.signal);
    return this.cloneJob(job)!;
  }

  private async runJob(job: OnboardingJob, signal: AbortSignal) {
    try {
      for (const step of job.steps) {
        if (signal.aborted) throw new Error("Cancelled by user");
        job.step = step.id;
        job.currentStep = step.label;
        step.status = "running";
        step.progress = 5;
        this.recalcProgress(job);
        this.emitJob(job);

        if (step.id === "java-resources") {
          await this.provisionJavaResources(job, step, signal);
        } else if (step.id === "java-server") {
          await this.provisionJavaServer(job, step, signal);
        } else if (step.id === "bedrock-server") {
          await this.provisionBedrockServer(job, step, signal);
        } else if (step.id === "plugins") {
          await this.provisionPlugins(job, step, signal);
        }

        if (signal.aborted) throw new Error("Cancelled by user");
        step.status = "done";
        step.progress = 100;
        this.recalcProgress(job);
        this.emitJob(job);
      }

      if (this.activeJob?.id === job.id) {
        job.status = "completed";
        job.progress = 100;
        job.finishedAt = new Date().toISOString();
        this.appendLog(job, "Onboarding completed successfully.");
        this.lastJob = job;
        this.activeJob = null;
        this.abortController = null;
        this.emitJob(job);
      }
    } catch (error) {
      if (this.activeJob?.id !== job.id) return; // already cancelled
      const message = error instanceof Error ? error.message : String(error);
      const isCancelled = signal.aborted;
      job.status = isCancelled ? "cancelled" : "failed";
      job.error = message;
      job.finishedAt = new Date().toISOString();
      for (const step of job.steps) {
        if (step.status === "running")
          step.status = isCancelled ? "skipped" : "error";
      }
      this.appendLog(
        job,
        `${isCancelled ? "Cancelled" : "Failed"}: ${message}`
      );
      this.lastJob = job;
      this.activeJob = null;
      this.abortController = null;
      this.emitJob(job);
    }
  }

  private async provisionJavaResources(
    job: OnboardingJob,
    step: OnboardingStep,
    signal: AbortSignal
  ) {
    const manifestUrl =
      job.source === "bmclapi"
        ? "https://bmclapi2.bangbang93.com/mc/game/version_manifest_v2.json"
        : "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
    this.appendLog(job, `Fetching version manifest from ${manifestUrl}`);
    const manifest = await this.transport.fetchJson(manifestUrl, {
      proxy: this.proxy,
      signal,
    });
    const entry = Array.isArray(manifest?.versions)
      ? manifest.versions.find((v: any) => v.id === job.version)
      : null;
    if (!entry?.url)
      throw new Error(`Version ${job.version} not found in manifest`);

    step.progress = 15;
    step.detail = `Fetching ${job.version} metadata`;
    this.recalcProgress(job);
    this.emitJob(job);

    const versionMetaUrl =
      job.source === "bmclapi" ? rewriteForBmclapi(entry.url) : entry.url;
    const versionMeta = await this.transport.fetchJson(versionMetaUrl, {
      proxy: this.proxy,
      signal,
    });
    const clientInfo = versionMeta?.downloads?.client;
    if (!clientInfo?.url)
      throw new Error(`Client download URL missing for ${job.version}`);

    const clientUrl =
      job.source === "bmclapi"
        ? rewriteForBmclapi(clientInfo.url)
        : clientInfo.url;
    const cacheJar = join(
      this.resRoot,
      "cache",
      "downloads",
      `minecraft-${job.version}-client.jar`
    );
    this.appendLog(job, `Downloading Minecraft ${job.version} client JAR...`);
    step.detail = "Downloading client JAR";
    let lastEmit = 0;
    const download = await this.transport.downloadFile(clientUrl, cacheJar, {
      proxy: this.proxy,
      signal,
      onProgress: (downloaded, total) => {
        const pct =
          total > 0
            ? Math.min(75, 20 + Math.round((downloaded / total) * 55))
            : 45;
        step.progress = pct;
        step.detail =
          total > 0
            ? `Downloaded ${(downloaded / (1024 * 1024)).toFixed(1)} / ${(
                total /
                (1024 * 1024)
              ).toFixed(1)} MiB`
            : `Downloaded ${(downloaded / (1024 * 1024)).toFixed(1)} MiB`;
        const now = Date.now();
        if (now - lastEmit > 400) {
          lastEmit = now;
          this.recalcProgress(job);
          this.emitJob(job);
        }
      },
    });
    if (
      clientInfo.sha1 &&
      download.sha1 !== String(clientInfo.sha1).toLowerCase()
    ) {
      throw new Error(
        `Client JAR SHA-1 mismatch (expected ${clientInfo.sha1}, got ${download.sha1})`
      );
    }
    this.appendLog(
      job,
      `Verified client JAR (${download.bytes} bytes, sha1 ${download.sha1.slice(
        0,
        12
      )}...)`
    );

    step.progress = 80;
    step.detail = "Extracting blockstates, models & textures";
    this.recalcProgress(job);
    this.emitJob(job);

    const destDir = join(this.resRoot, "resources", "java", job.version);
    const extractedFiles = await extractJavaClientJar(
      cacheJar,
      destDir,
      signal
    );
    this.appendLog(
      job,
      `Extracted ${extractedFiles} asset files to ${destDir}`
    );

    step.progress = 92;
    step.detail = "Registering resources for Java & Bedrock";
    this.recalcProgress(job);
    this.emitJob(job);

    await this.resources.java.import(job.version, destDir);
    this.onEvent({ type: "resources" });
    this.appendLog(
      job,
      `Registered Java ${job.version} resources (now shared with Bedrock projects).`
    );
  }

  private async provisionJavaServer(
    job: OnboardingJob,
    step: OnboardingStep,
    signal: AbortSignal
  ) {
    const loader = targetInfo(job.version).loader;
    const serverId = `${loader}-${job.version}`;
    const serverDir = join(this.resRoot, "servers", "java", serverId);
    await mkdir(join(serverDir, "mods"), { recursive: true });

    let installerUrl = "";
    let loaderVersion = "";
    if (loader === "neoforge") {
      if (job.source === "bmclapi") {
        const list = await this.transport.fetchJson(
          `https://bmclapi2.bangbang93.com/neoforge/list/${job.version}`,
          { proxy: this.proxy, signal }
        );
        const latest = Array.isArray(list) ? list[list.length - 1] : null;
        loaderVersion = latest?.version || "";
        if (!loaderVersion)
          throw new Error(`No NeoForge version found for ${job.version}`);
        installerUrl = `https://bmclapi2.bangbang93.com/neoforge/version/${loaderVersion}/download/installer.jar`;
      } else {
        const meta = await this.transport.fetchJson(
          "https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge",
          { proxy: this.proxy, signal }
        );
        const matching = Array.isArray(meta?.versions)
          ? meta.versions.filter((v: string) => v.startsWith("21.1."))
          : [];
        loaderVersion = matching[matching.length - 1] || "";
        if (!loaderVersion) throw new Error(`No NeoForge 21.1.* release found`);
        installerUrl = `https://maven.neoforged.net/releases/net/neoforged/neoforge/${loaderVersion}/neoforge-${loaderVersion}-installer.jar`;
      }
    } else {
      if (job.source === "bmclapi") {
        const list = await this.transport.fetchJson(
          `https://bmclapi2.bangbang93.com/forge/minecraft/${job.version}`,
          { proxy: this.proxy, signal }
        );
        const latest = Array.isArray(list) ? list[list.length - 1] : null;
        loaderVersion = latest?.version || "";
        if (!loaderVersion)
          throw new Error(`No Forge version found for ${job.version}`);
        installerUrl = `https://bmclapi2.bangbang93.com/forge/download?mcversion=${job.version}&version=${loaderVersion}&category=installer&format=jar`;
      } else {
        const promos = await this.transport.fetchJson(
          "https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json",
          { proxy: this.proxy, signal }
        );
        loaderVersion =
          promos?.promos?.[`${job.version}-recommended`] ||
          promos?.promos?.[`${job.version}-latest`] ||
          "";
        if (!loaderVersion)
          throw new Error(`No Forge release found for ${job.version}`);
        installerUrl = `https://maven.minecraftforge.net/net/minecraftforge/forge/${job.version}-${loaderVersion}/forge-${job.version}-${loaderVersion}-installer.jar`;
      }
    }

    const installerName = `${loader}-${loaderVersion}-installer.jar`;
    const installerPath = join(serverDir, installerName);
    this.appendLog(job, `Downloading ${installerName} from ${installerUrl}`);
    step.detail = `Downloading ${installerName}`;
    step.progress = 30;
    this.recalcProgress(job);
    this.emitJob(job);

    const download = await this.transport.downloadFile(
      installerUrl,
      installerPath,
      { proxy: this.proxy, signal }
    );
    await writeFile(join(serverDir, "eula.txt"), "eula=true\n", "utf8");
    const manifest = {
      id: serverId,
      edition: "java",
      version: job.version,
      loader,
      loaderVersion,
      installer: installerName,
      sha256: download.sha256,
      source: job.source,
      installedAt: new Date().toISOString(),
      pluginsInstalled: existsSync(
        join(serverDir, "mods", "dynamicx-rehearsal.json")
      ),
      ready: true,
    };
    await writeFile(
      join(serverDir, "dynamicx-server.json"),
      JSON.stringify(manifest, null, 2),
      "utf8"
    );
    this.appendLog(job, `Provisioned Java server installer at ${serverDir}`);
  }

  private async provisionBedrockServer(
    job: OnboardingJob,
    step: OnboardingStep,
    _signal: AbortSignal
  ) {
    const serverDir = join(this.resRoot, "servers", "bedrock", "bds-ll");
    await mkdir(join(serverDir, "mods"), { recursive: true });
    await mkdir(join(serverDir, "behavior_packs"), { recursive: true });
    await mkdir(join(serverDir, "resource_packs"), { recursive: true });
    await mkdir(join(serverDir, "worlds"), { recursive: true });

    const hasModBinary = existsSync(join(serverDir, "bedrock_server_mod.exe"));
    const hasBinary = this.hasBedrockExecutable(serverDir);
    const hasLeviLamina = this.hasLeviLaminaRuntime(serverDir);
    const manifestPath = join(serverDir, "dynamicx-server.json");
    const existing = readJsonSafe(manifestPath) || {};
    const manifest = {
      ...existing,
      id: "bds-ll",
      edition: "bedrock",
      loader: "levilamina",
      executable: hasModBinary
        ? "bedrock_server_mod.exe"
        : existsSync(join(serverDir, "bedrock_server.exe"))
        ? "bedrock_server.exe"
        : existsSync(join(serverDir, "bedrock_server"))
        ? "bedrock_server"
        : null,
      ready: hasBinary || Boolean(existing.ready),
      binaryPresent: hasBinary,
      leviLaminaPresent: hasLeviLamina,
      updatedAt: new Date().toISOString(),
    };
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
    step.detail = hasBinary
      ? hasModBinary && hasLeviLamina
        ? "Bedrock BDS + LeviLamina runtime verified"
        : "Bedrock BDS executable verified"
      : "Prepared .dynamicx-res/servers/bedrock/bds-ll LeviLamina layout";
    this.appendLog(job, `Prepared Bedrock server directory at ${serverDir}`);
  }

  private async provisionPlugins(
    job: OnboardingJob,
    step: OnboardingStep,
    _signal: AbortSignal
  ) {
    // Stage Bedrock rehearsal plugin into real LeviLamina mod layout:
    // .dynamicx-res/servers/bedrock/bds-ll/mods/DynamicXBedrockRehearsal/{DynamicXBedrockRehearsal.dll, manifest.json}
    const bdsPluginDir = join(
      this.resRoot,
      "servers",
      "bedrock",
      "bds-ll",
      "mods",
      BEDROCK_LL_PLUGIN_NAME
    );
    await mkdir(bdsPluginDir, { recursive: true });

    const artifactDirCandidates = [
      join(
        this.root,
        "native",
        "bedrock-rehearsal",
        "bin",
        BEDROCK_LL_PLUGIN_NAME
      ),
      join(
        this.root,
        ".local",
        "runtimes",
        BEDROCK_LL_RUNTIME_PROFILE,
        "mods",
        BEDROCK_LL_PLUGIN_NAME
      ),
    ];

    let copiedDll = false;
    let copiedManifest = false;
    for (const candidateDir of artifactDirCandidates) {
      const candidateDll = join(candidateDir, BEDROCK_LL_PLUGIN_DLL);
      const candidateManifest = join(candidateDir, BEDROCK_LL_PLUGIN_MANIFEST);
      if (existsSync(candidateDll)) {
        await copyFile(candidateDll, join(bdsPluginDir, BEDROCK_LL_PLUGIN_DLL));
        copiedDll = true;
        if (existsSync(candidateManifest)) {
          await copyFile(
            candidateManifest,
            join(bdsPluginDir, BEDROCK_LL_PLUGIN_MANIFEST)
          );
          copiedManifest = true;
        }
        break;
      }
    }

    if (!copiedManifest) {
      const sourceManifest = join(
        this.root,
        "native",
        "bedrock-rehearsal",
        BEDROCK_LL_PLUGIN_MANIFEST
      );
      if (existsSync(sourceManifest)) {
        await copyFile(
          sourceManifest,
          join(bdsPluginDir, BEDROCK_LL_PLUGIN_MANIFEST)
        );
      } else {
        const pluginManifest = {
          name: BEDROCK_LL_PLUGIN_NAME,
          entry: BEDROCK_LL_PLUGIN_DLL,
          type: "native",
          version: "0.1.0",
          description:
            "DynamicX Bedrock rehearsal plugin manifest (DLL not built yet; build native/bedrock-rehearsal to stage DynamicXBedrockRehearsal.dll).",
          dependencies: [],
          extraInfo: {
            dynamicxProfile: BEDROCK_LL_RUNTIME_PROFILE,
            binaryStaged: copiedDll,
            installedAt: new Date().toISOString(),
          },
        };
        await writeFile(
          join(bdsPluginDir, BEDROCK_LL_PLUGIN_MANIFEST),
          JSON.stringify(pluginManifest, null, 2),
          "utf8"
        );
      }
    }

    const bdsManifestPath = join(
      this.resRoot,
      "servers",
      "bedrock",
      "bds-ll",
      "dynamicx-server.json"
    );
    const bdsManifest = readJsonSafe(bdsManifestPath) || {
      id: "bds-ll",
      edition: "bedrock",
      loader: "levilamina",
    };
    bdsManifest.pluginsInstalled = copiedDll;
    bdsManifest.pluginManifestStaged = true;
    bdsManifest.pluginBinaryStaged = copiedDll;
    await writeFile(
      bdsManifestPath,
      JSON.stringify(bdsManifest, null, 2),
      "utf8"
    );

    // Stage Java rehearsal mod config marker if a Java server directory exists
    const javaServerDir = join(
      this.resRoot,
      "servers",
      "java",
      `${targetInfo(job.version).loader}-${job.version}`
    );
    if (existsSync(javaServerDir)) {
      await mkdir(join(javaServerDir, "mods"), { recursive: true });
      await writeFile(
        join(javaServerDir, "mods", "dynamicx-rehearsal.json"),
        JSON.stringify(
          {
            name: "dynamicx-rehearsal",
            version: "0.1.0",
            installedAt: new Date().toISOString(),
          },
          null,
          2
        ),
        "utf8"
      );
      const javaManifestPath = join(javaServerDir, "dynamicx-server.json");
      const javaManifest = readJsonSafe(javaManifestPath);
      if (javaManifest) {
        javaManifest.pluginsInstalled = true;
        await writeFile(
          javaManifestPath,
          JSON.stringify(javaManifest, null, 2),
          "utf8"
        );
      }
    }

    step.detail = copiedDll
      ? "Staged DynamicXBedrockRehearsal.dll & manifest.json into mods/DynamicXBedrockRehearsal"
      : "Staged DynamicXBedrockRehearsal manifest.json (DynamicXBedrockRehearsal.dll not built yet)";
    this.appendLog(job, step.detail);
  }

  async importApk(input: OnboardingImportApkRequest) {
    const version =
      typeof input.version === "string" &&
      BEDROCK_VERSIONS.includes(input.version as any)
        ? input.version
        : LATEST_VERSION;

    let importSource: string;
    const localPath =
      typeof input.apkPath === "string" && input.apkPath.trim().length > 0
        ? input.apkPath.trim()
        : typeof input.path === "string" && input.path.trim().length > 0
        ? input.path.trim()
        : "";
    if (typeof input.base64 === "string" && input.base64.length > 0) {
      const rawName =
        typeof input.filename === "string" && input.filename.trim()
          ? basename(input.filename.trim())
          : `Minecraft_${version}.apk`;
      const safeName = /\.(apk|zip)$/i.test(rawName)
        ? rawName.replace(/[^a-zA-Z0-9._-]/g, "_")
        : `Minecraft_${version}.apk`;
      const bedrockDir = join(this.resRoot, "resources", "bedrock");
      await mkdir(bedrockDir, { recursive: true });
      const targetFile = join(bedrockDir, safeName);
      await writeFile(targetFile, Buffer.from(input.base64, "base64"));
      importSource = targetFile;
    } else if (localPath) {
      await stat(localPath);
      importSource = localPath;
    } else {
      throw new Error(
        "Provide either a local APK/directory path or base64 archive content"
      );
    }

    const result = await this.resources.import(version, importSource);
    this.onEvent({ type: "resources" });
    const status = this.getStatus();
    this.onEvent({ type: "onboarding", status, job: status.job });
    return {
      ok: true as const,
      result,
      status,
      message: `Imported Bedrock ${version} resources`,
    };
  }
}
