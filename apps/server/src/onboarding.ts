import { createHash, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import {
  createWriteStream,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
} from "node:fs";
import { mkdir, rm, stat, writeFile, copyFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net, { isIP } from "node:net";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import tls from "node:tls";
import yauzl from "yauzl";
import { embeddedAsset } from "./runtime.js";
import { javaPluginBytes, javaPluginName } from "./runtime-server/plugins.js";
import type { Resources } from "./resources.js";
import {
  BEDROCK_VERSIONS,
  JAVA_VERSIONS,
  LATEST_VERSION,
  targetInfo,
} from "./types.js";

// Empty means direct; environment proxy selection is performed for each URL.
export const DEFAULT_PROXY_URL = "";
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
  availableBedrockVersions: string[];
  defaultBedrockVersion: string;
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
      installed: boolean;
      launchReady: boolean;
      runtimeReady: boolean;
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
    options: { proxy?: string; signal?: AbortSignal; timeoutMs?: number }
  ): Promise<any>;
  downloadFile(
    url: string,
    destPath: string,
    options: {
      proxy?: string;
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

function checkCancelled(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("Download cancelled");
  }
}

function bypassesProxy(target: URL, noProxy: string): boolean {
  const hostname = target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  return noProxy.split(/[\s,]+/).some((entry) => {
    if (!entry) return false;
    if (entry === "*") return true;
    let host = entry.toLowerCase();
    let requiredPort = "";
    const match = host.match(/^(\[[^\]]+\]|[^:]+):(\d+)$/);
    if (match) [, host, requiredPort] = match;
    if (requiredPort && requiredPort !== port) return false;
    host = host.replace(/^\[|\]$/g, "").replace(/^\*?\./, "");
    return hostname === host || hostname.endsWith(`.${host}`);
  });
}

export function resolveOnboardingProxy(
  targetUrl: string,
  override?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const target = new URL(targetUrl);
  if (!["http:", "https:"].includes(target.protocol)) {
    throw new Error(`Unsupported download protocol: ${target.protocol}`);
  }
  // An explicit override (including an empty one) is intentional, not a default.
  if (override !== undefined) return override.trim();
  if (env.DYNAMICX_PROXY_URL !== undefined)
    return env.DYNAMICX_PROXY_URL.trim();
  if (bypassesProxy(target, env.no_proxy || env.NO_PROXY || "")) return "";
  const protocolProxy =
    target.protocol === "https:"
      ? env.https_proxy || env.HTTPS_PROXY
      : env.http_proxy || env.HTTP_PROXY;
  return (protocolProxy || env.all_proxy || env.ALL_PROXY || "").trim();
}

function displayProxy(value: string): string {
  if (!value) return "direct";
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return "configured proxy (invalid URL)";
  }
}

function parseProxy(value: string): URL {
  let proxy: URL;
  try {
    proxy = new URL(value);
  } catch {
    throw new Error("Invalid onboarding proxy URL (credentials redacted)");
  }
  if (!["http:", "https:"].includes(proxy.protocol))
    throw new Error(
      `Unsupported proxy protocol: ${proxy.protocol}; use an HTTP(S) proxy`
    );
  return proxy;
}

export async function createInstallerNetworking(
  override?: string,
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
  onLog: (message: string) => void = () => {}
) {
  checkCancelled(signal);
  // Java ignores HTTP_PROXY/HTTPS_PROXY. A job-scoped bridge preserves the same
  // credentials, TLS-to-proxy and port-scoped NO_PROXY behavior as Node downloads.
  const selectionEnv = { ...env };
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv))
    if (/^(?:dynamicx_proxy_url|https?_proxy|all_proxy|no_proxy)$/i.test(key))
      delete childEnv[key];
  const forced = override ?? selectionEnv.DYNAMICX_PROXY_URL;
  const allDirect =
    forced !== undefined
      ? !forced.trim()
      : (selectionEnv.no_proxy || selectionEnv.NO_PROXY || "")
          .split(/[\s,]+/)
          .includes("*");
  const candidates = allDirect
    ? []
    : forced !== undefined
    ? [forced]
    : [
        selectionEnv.http_proxy ||
          selectionEnv.HTTP_PROXY ||
          selectionEnv.all_proxy ||
          selectionEnv.ALL_PROXY ||
          "",
        selectionEnv.https_proxy ||
          selectionEnv.HTTPS_PROXY ||
          selectionEnv.all_proxy ||
          selectionEnv.ALL_PROXY ||
          "",
      ];
  for (const candidate of candidates)
    if (candidate.trim()) parseProxy(candidate.trim());
  const directArgs = [
    "-Djava.net.useSystemProxies=false",
    "-DsocksProxyHost=",
    "-Dhttp.proxyHost=",
    "-Dhttps.proxyHost=",
    "-Dhttp.nonProxyHosts=",
  ];
  if (!candidates.some((candidate) => candidate.trim()))
    return { args: directArgs, env: childEnv, close: async () => {} };

  const sockets = new Set<net.Socket>();
  const requests = new Set<http.ClientRequest>();
  const transfers = new Set<AbortController>();
  const pending = new Set<Promise<unknown>>();
  const watch = (socket: net.Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    return socket;
  };
  const redact = (message: string) =>
    message.replace(/(https?:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, "$1[redacted]@");
  const server = http.createServer((request, response) => {
    const controller = new AbortController();
    transfers.add(controller);
    const abort = () => controller.abort();
    response.once("close", abort);
    const action = (async () => {
      if (request.method !== "GET" && request.method !== "HEAD")
        throw new Error("Installer proxy only supports HTTP downloads");
      const target = new URL(request.url || "");
      if (target.protocol !== "http:")
        throw new Error("Use CONNECT for HTTPS installer downloads");
      const scope = transferScope(controller.signal, 180000);
      try {
        const upstream = await requestStream(
          target,
          resolveOnboardingProxy(target.toString(), override, selectionEnv),
          scope.signal
        );
        const headers = { ...upstream.headers };
        delete headers["proxy-authenticate"];
        response.writeHead(upstream.statusCode || 502, headers);
        await pipeline(upstream, response);
      } finally {
        scope.dispose();
      }
    })()
      .catch((error) => {
        onLog(`Java installer proxy: ${redact((error as Error).message)}`);
        if (!response.headersSent) response.writeHead(502);
        response.end("Installer proxy request failed");
      })
      .finally(() => {
        transfers.delete(controller);
        response.removeListener("close", abort);
      });
    pending.add(action);
    void action.then(() => pending.delete(action));
  });
  server.on("connection", watch);
  server.on("connect", (request, rawClient, head) => {
    const client = rawClient as net.Socket;
    let upstream: net.Socket | undefined;
    let active: http.ClientRequest | undefined;
    const fail = (error: Error) => {
      onLog(`Java installer proxy: ${redact(error.message)}`);
      active?.destroy();
      upstream?.destroy();
      client.destroy();
    };
    client.on("error", () => {
      upstream?.destroy();
      active?.destroy();
    });
    client.once("close", () => {
      upstream?.destroy();
      active?.destroy();
    });
    const connected = (socket: net.Socket, upstreamHead?: Buffer) => {
      socket.setTimeout(0);
      upstream = watch(socket);
      socket.on("error", fail);
      socket.once("close", () => client.destroy());
      if (client.destroyed) return void socket.destroy();
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (upstreamHead?.length) client.write(upstreamHead);
      if (head.length) socket.write(head);
      client.pipe(socket).pipe(client);
    };
    try {
      const target = new URL(`https://${request.url || ""}`);
      if (
        target.username ||
        target.password ||
        target.pathname !== "/" ||
        target.search ||
        target.hash
      )
        throw new Error("Invalid installer CONNECT authority");
      const value = resolveOnboardingProxy(
        target.toString(),
        override,
        selectionEnv
      );
      const host = target.hostname.replace(/^\[|\]$/g, "");
      const port = Number(target.port || 443);
      if (!value) {
        upstream = watch(net.connect({ host, port }));
        upstream.setTimeout(30000, () =>
          fail(new Error("Installer direct CONNECT timed out"))
        );
        upstream.once("error", fail);
        upstream.once("connect", () => connected(upstream!));
      } else {
        const proxy = parseProxy(value);
        const proxyHost = proxy.hostname.replace(/^\[|\]$/g, "");
        const headers: http.OutgoingHttpHeaders = {
          Host: `${target.hostname}:${port}`,
        };
        if (proxy.username || proxy.password)
          headers["Proxy-Authorization"] = `Basic ${Buffer.from(
            `${decodeURIComponent(proxy.username)}:${decodeURIComponent(
              proxy.password
            )}`
          ).toString("base64")}`;
        active = (proxy.protocol === "https:" ? https : http).request({
          hostname: proxyHost,
          port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
          servername: isIP(proxyHost) ? "" : proxyHost,
          method: "CONNECT",
          path: `${target.hostname}:${port}`,
          headers,
          agent: false,
        });
        requests.add(active);
        const outbound = active;
        outbound.once("close", () => requests.delete(outbound));
        outbound.once("error", fail);
        outbound.once("connect", (response, socket, upstreamHead) => {
          if (response.statusCode !== 200) {
            socket.destroy();
            return fail(
              new Error(
                `Installer proxy CONNECT failed with HTTP ${response.statusCode}`
              )
            );
          }
          connected(socket, upstreamHead);
        });
        outbound.once("response", (response) => {
          response.destroy();
          fail(
            new Error(
              `Installer proxy CONNECT failed with HTTP ${response.statusCode}`
            )
          );
        });
        outbound.setTimeout(30000, () =>
          fail(new Error("Installer proxy CONNECT timed out"))
        );
        outbound.end();
      }
    } catch (error) {
      fail(error as Error);
    }
  });
  let closing: Promise<void> | undefined;
  const close = () => {
    if (closing) return closing;
    signal?.removeEventListener("abort", abort);
    closing = new Promise<void>((ok) => server.close(() => ok()));
    for (const controller of transfers) controller.abort();
    for (const request of requests) request.destroy();
    for (const socket of sockets) socket.destroy();
    closing = Promise.all([closing, Promise.allSettled([...pending])]).then(
      () => {}
    );
    return closing;
  };
  const abort = () => {
    void close();
  };
  await new Promise<void>((ok, bad) => {
    server.once("error", bad);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", bad);
      ok();
    });
  });
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) {
    await close();
    checkCancelled(signal);
  }
  const port = (server.address() as net.AddressInfo).port;
  return {
    args: [
      ...directArgs,
      "-Dhttp.proxyHost=127.0.0.1",
      `-Dhttp.proxyPort=${port}`,
      "-Dhttps.proxyHost=127.0.0.1",
      `-Dhttps.proxyPort=${port}`,
    ],
    env: childEnv,
    close,
  };
}

function transferScope(signal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error("Download cancelled"));
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    },
  };
}

function requestStream(
  target: URL,
  proxyValue: string,
  signal: AbortSignal
): Promise<http.IncomingMessage> {
  checkCancelled(signal);
  return new Promise((ok, bad) => {
    let response: http.IncomingMessage | undefined;
    let activeRequest: http.ClientRequest | undefined;
    let tunnel: tls.TLSSocket | undefined;
    let tunnelAgent: https.Agent | undefined;
    const cleanup = () => {
      signal.removeEventListener("abort", abort);
      tunnelAgent?.destroy();
      tunnel?.destroy();
    };
    const fail = (error: Error) => {
      activeRequest?.destroy(error);
      response?.destroy(error);
      cleanup();
      bad(error);
    };
    const abort = () =>
      fail(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("Download cancelled")
      );
    const receive = (res: http.IncomingMessage) => {
      response = res;
      // A response can fail between receipt of headers and attachment of pipeline.
      res.on("error", () => {});
      res.once("close", cleanup);
      if (signal.aborted) abort();
      else ok(res);
    };
    const headers: http.OutgoingHttpHeaders = {
      Host: target.host,
      "User-Agent": "DynamicX-Onboarding/0.1",
      Accept: "*/*",
      Connection: "close",
    };
    if (target.username || target.password) {
      headers.Authorization = `Basic ${Buffer.from(
        `${decodeURIComponent(target.username)}:${decodeURIComponent(
          target.password
        )}`
      ).toString("base64")}`;
    }
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (!proxyValue) {
        activeRequest = (target.protocol === "https:" ? https : http).request(
          target,
          { headers, agent: false },
          receive
        );
      } else {
        const proxy = parseProxy(proxyValue);
        const proxyClient = proxy.protocol === "https:" ? https : http;
        const proxyHeaders: http.OutgoingHttpHeaders = {};
        if (proxy.username || proxy.password) {
          proxyHeaders["Proxy-Authorization"] = `Basic ${Buffer.from(
            `${decodeURIComponent(proxy.username)}:${decodeURIComponent(
              proxy.password
            )}`
          ).toString("base64")}`;
        }
        const proxyHostname = proxy.hostname.replace(/^\[|\]$/g, "");
        const endpoint = {
          hostname: proxyHostname,
          port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
          // HTTPS must verify the proxy, not infer SNI from the origin Host header.
          servername: isIP(proxyHostname) ? "" : proxyHostname,
          agent: false as const,
        };
        if (target.protocol === "http:") {
          const absoluteTarget = new URL(target);
          absoluteTarget.username = "";
          absoluteTarget.password = "";
          absoluteTarget.hash = "";
          activeRequest = proxyClient.request(
            {
              ...endpoint,
              method: "GET",
              path: absoluteTarget.toString(),
              headers: { ...headers, ...proxyHeaders },
            },
            receive
          );
        } else {
          const authority = `${target.hostname}:${target.port || 443}`;
          activeRequest = proxyClient.request({
            ...endpoint,
            method: "CONNECT",
            path: authority,
            headers: { ...proxyHeaders, Host: authority },
          });
          activeRequest.once("connect", (res, socket, head) => {
            socket.on("error", fail);
            if (signal.aborted || res.statusCode !== 200) {
              socket.destroy();
              fail(
                signal.aborted
                  ? new Error("Download cancelled")
                  : new Error(
                      `Proxy CONNECT failed with HTTP ${res.statusCode}`
                    )
              );
              return;
            }
            if (head.length) socket.unshift(head);
            const hostname = target.hostname.replace(/^\[|\]$/g, "");
            tunnel = tls.connect({
              socket,
              host: hostname,
              servername: isIP(hostname) ? undefined : hostname,
            });
            tunnel.on("error", fail);
            tunnelAgent = new https.Agent({ keepAlive: false });
            tunnelAgent.createConnection = () => tunnel!;
            activeRequest = https.request(
              target,
              {
                headers,
                agent: tunnelAgent,
              },
              receive
            );
            activeRequest.on("error", fail);
            activeRequest.end();
          });
          activeRequest.once("response", (res) => {
            res.resume();
            fail(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
          });
        }
      }
      activeRequest.on("error", fail);
      activeRequest.end();
      if (signal.aborted) abort();
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

async function openDownloadStream(
  url: string,
  proxy: string | undefined,
  signal: AbortSignal
): Promise<http.IncomingMessage> {
  let target = new URL(url);
  for (let redirects = 0; redirects <= 10; redirects++) {
    checkCancelled(signal);
    const res = await requestStream(
      target,
      resolveOnboardingProxy(target.toString(), proxy),
      signal
    );
    const code = res.statusCode || 0;
    if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
      res.destroy();
      // Parse outside the response event callback so malformed Location rejects.
      target = new URL(res.headers.location, target);
      continue;
    }
    if (code < 200 || code >= 300) {
      res.destroy();
      throw new Error(`HTTP ${code} from ${target.host}${target.pathname}`);
    }
    return res;
  }
  throw new Error("Too many redirects while downloading");
}

export const defaultOnboardingTransport: OnboardingTransport = {
  async fetchJson(url, { proxy, signal, timeoutMs = 30000 }) {
    const scope = transferScope(signal, timeoutMs);
    let stream: http.IncomingMessage | undefined;
    try {
      stream = await openDownloadStream(url, proxy, scope.signal);
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of stream) {
        checkCancelled(scope.signal);
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > 32 * 1024 * 1024)
          throw new Error("JSON response exceeded 32 MiB limit");
        chunks.push(buf);
      }
      checkCancelled(scope.signal);
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } finally {
      stream?.destroy();
      scope.dispose();
    }
  },
  async downloadFile(
    url,
    destPath,
    { proxy, signal, timeoutMs = 180000, onProgress }
  ) {
    const scope = transferScope(signal, timeoutMs);
    const tmpPath = `${destPath}.${randomUUID()}.tmp`;
    let stream: http.IncomingMessage | undefined;
    try {
      checkCancelled(scope.signal);
      await mkdir(dirname(destPath), { recursive: true });
      stream = await openDownloadStream(url, proxy, scope.signal);
      const total = Number(stream.headers["content-length"] || 0);
      const sha1 = createHash("sha1");
      const sha256 = createHash("sha256");
      let bytes = 0;
      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          try {
            checkCancelled(scope.signal);
            bytes += chunk.length;
            sha1.update(chunk);
            sha256.update(chunk);
            onProgress?.(bytes, total);
            checkCancelled(scope.signal);
            callback(null, chunk);
          } catch (error) {
            callback(error as Error);
          }
        },
      });
      // pipeline observes file errors even before the first write or backpressure.
      await pipeline(
        stream,
        meter,
        createWriteStream(tmpPath, { flags: "wx" }),
        {
          signal: scope.signal,
        }
      );
      checkCancelled(scope.signal);
      // No async gap between the final cancellation check and publication.
      renameSync(tmpPath, destPath);
      return { bytes, sha1: sha1.digest("hex"), sha256: sha256.digest("hex") };
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {});
      if (scope.signal.aborted) checkCancelled(scope.signal);
      throw error;
    } finally {
      stream?.destroy();
      scope.dispose();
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

function publishJavaClient(
  staging: string,
  destination: string,
  signal?: AbortSignal
) {
  const backup = `${destination}.backup-${randomUUID()}`;
  assertNoLinks(destination);
  checkCancelled(signal);
  let backedUp = false;
  try {
    if (pathPresent(destination)) {
      renameSync(destination, backup);
      backedUp = true;
    }
    // All publication operations are synchronous: cancellation cannot interleave.
    checkCancelled(signal);
    renameSync(staging, destination);
  } catch (error) {
    if (backedUp) {
      try {
        renameSync(backup, destination);
      } catch (restoreError) {
        throw new AggregateError(
          [error, restoreError],
          `Java resource publication failed; previous resources retained at ${backup}`
        );
      }
    }
    throw error;
  }
  return backedUp ? backup : undefined;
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
                  pipeline(stream, createWriteStream(target, { flags: "wx" }), {
                    signal,
                  }).then(res, rej);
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
    checkCancelled(signal);
    await mkdir(dirname(destDir), { recursive: true });
    const backup = publishJavaClient(staging, destDir, signal);
    if (backup)
      await rm(backup, { recursive: true, force: true }).catch((error) =>
        process.stderr.write(
          `Could not remove previous Java resources: ${error.message}\n`
        )
      );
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

const ONBOARDING_OWNER = ".dynamicx-onboarding.json";

function pathPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function assertNoLinks(path: string) {
  let current = resolve(path);
  while (true) {
    if (pathPresent(current) && lstatSync(current).isSymbolicLink()) {
      throw new Error(`Refusing linked onboarding directory: ${current}`);
    }
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

function assertOwnedServer(dir: string, jobId: string) {
  assertNoLinks(join(dir, ONBOARDING_OWNER));
  const owner = readJsonSafe(join(dir, ONBOARDING_OWNER));
  if (owner?.managedBy !== "dynamicx-onboarding" || owner.jobId !== jobId) {
    throw new Error("Installer directory is not owned by this onboarding job");
  }
}

function regularArtifact(path: string): boolean {
  assertNoLinks(path);
  if (!pathPresent(path)) return false;
  const info = lstatSync(path);
  if (!info.isFile() || info.size === 0) {
    throw new Error(
      `Expected a non-empty regular onboarding artifact: ${path}`
    );
  }
  return true;
}

function javaLayout(
  dir: string,
  loader: string,
  loaderVersion: string,
  version: string
) {
  try {
    assertNoLinks(dir);
    assertNoLinks(join(dir, "libraries"));
    assertNoLinks(join(dir, "eula.txt"));
    const libraryVersion =
      loader === "neoforge" ? loaderVersion : `${version}-${loaderVersion}`;
    if (!/^[a-zA-Z0-9.+_-]+$/.test(libraryVersion)) return null;
    const argsFile = join(
      "libraries",
      "net",
      loader === "neoforge" ? "neoforged" : "minecraftforge",
      loader,
      libraryVersion,
      process.platform === "win32" ? "win_args.txt" : "unix_args.txt"
    );
    const script = process.platform === "win32" ? "run.bat" : "run.sh";
    const inside = (file: string) => {
      const path = join(dir, file);
      assertNoLinks(path);
      const canonical = realpathSync(path);
      return (
        canonical.startsWith(realpathSync(dir) + sep) &&
        statSync(path).isFile() &&
        statSync(path).size > 0
      );
    };
    if (!inside(script) || !inside(argsFile) || !inside("user_jvm_args.txt"))
      return null;
    let budget = 20000;
    const hasLibrary = (folder: string, depth = 0): boolean => {
      if (depth > 16) return false;
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (--budget < 0) return false;
        if (entry.isSymbolicLink()) continue;
        const path = join(folder, entry.name);
        if (entry.isDirectory() && hasLibrary(path, depth + 1)) return true;
        if (
          entry.isFile() &&
          /\.jar$/i.test(entry.name) &&
          statSync(path).size > 0
        )
          return true;
      }
      return false;
    };
    return hasLibrary(join(dir, "libraries"))
      ? { argsFile: argsFile.split(sep).join("/"), script }
      : null;
  } catch {
    return null;
  }
}

async function validateInstaller(path: string, signal: AbortSignal) {
  checkCancelled(signal);
  await new Promise<void>((ok, bad) => {
    yauzl.open(
      path,
      { lazyEntries: true, strictFileNames: true },
      (error, zip) => {
        if (error || !zip)
          return bad(error || new Error("Invalid installer JAR"));
        let found = false;
        zip.on("error", bad);
        zip.on("entry", (entry) => {
          if (entry.fileName === "META-INF/MANIFEST.MF") found = true;
          zip.readEntry();
        });
        zip.on("end", () =>
          found
            ? ok()
            : bad(new Error("Installer JAR is missing META-INF/MANIFEST.MF"))
        );
        zip.readEntry();
      }
    );
  });
  checkCancelled(signal);
}

async function stopInstallerTree(child: ChildProcess) {
  const pid = child.pid;
  if (
    !pid ||
    pid === process.pid ||
    child.exitCode !== null ||
    child.signalCode !== null
  )
    return;
  if (process.platform === "win32") {
    // Scope termination to the exact process we spawned and its descendants.
    await new Promise<void>((ok, bad) => {
      const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.once("error", bad);
      killer.once("close", (code) => {
        if (
          code !== 0 &&
          child.exitCode === null &&
          child.signalCode === null
        ) {
          child.kill("SIGKILL");
        }
        ok();
      });
    });
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
}

async function executeInstaller(options: {
  command: string;
  prefixArgs: string[];
  cwd: string;
  installerName: string;
  jobId: string;
  signal: AbortSignal;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  onLog: (line: string) => void;
}) {
  const {
    command,
    prefixArgs,
    cwd,
    installerName,
    jobId,
    signal,
    env,
    timeoutMs,
    onLog,
  } = options;
  checkCancelled(signal);
  assertOwnedServer(cwd, jobId);
  const child = spawn(
    command,
    [...prefixArgs, "-jar", installerName, "--installServer"],
    {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  let failure: Error | undefined;
  let stopping: Promise<void> | undefined;
  const stop = (error: Error) => {
    failure ||= error;
    stopping ||= stopInstallerTree(child);
    // The close handler awaits this promise; prevent an interim unhandled rejection.
    void stopping.catch(() => {});
  };
  const onAbort = () => stop(new Error("Java installation cancelled"));
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => stop(new Error(`Java installer timed out after ${timeoutMs}ms`)),
    timeoutMs
  );
  const log = (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").slice(0, 8192).split(/\r?\n/)) {
      if (line.trim()) onLog(line.slice(0, 1000));
    }
  };
  child.stdout?.on("data", log);
  child.stderr?.on("data", log);
  try {
    const code = await new Promise<number | null>((ok, bad) => {
      child.once("error", bad);
      child.once("close", ok);
      if (signal.aborted) onAbort();
    });
    if (stopping) await stopping;
    if (failure) throw failure;
    checkCancelled(signal);
    if (code !== 0) throw new Error(`Java installer exited with code ${code}`);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    if (stopping) await stopping;
  }
}

function readFileSafe(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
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
  private work = new Map<Promise<unknown>, AbortController>();
  private closed = false;
  private closePromise?: Promise<void>;

  constructor(
    private root: string,
    private resources: Resources,
    private onEvent: (event: { type: string; [key: string]: unknown }) => void,
    private options: {
      transport?: OnboardingTransport;
      proxy?: string;
      javaCommand?: string;
      javaArgs?: string[];
      installerTimeoutMs?: number;
    } = {}
  ) {
    this.transport = options.transport || defaultOnboardingTransport;
  }

  get proxy(): string {
    return displayProxy(
      resolveOnboardingProxy(
        "https://piston-meta.mojang.com",
        this.options.proxy
      )
    );
  }

  private get transportProxy(): string | undefined {
    // Leave undefined so redirects re-evaluate protocol-specific env and NO_PROXY.
    return this.options.proxy ?? process.env.DYNAMICX_PROXY_URL;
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
    const statuses = candidates
      .filter((c) => pathPresent(join(serversDir, c.id)))
      .map((c) => {
        const dir = join(serversDir, c.id);
        const manifest = readJsonSafe(join(dir, "dynamicx-server.json"));
        const layout = javaLayout(
          dir,
          c.loader,
          manifest?.loaderVersion || "",
          c.version
        );
        const installed = Boolean(
          layout &&
            manifest?.installed &&
            manifest?.managedBy === "dynamicx-onboarding"
        );
        const launchReady =
          installed &&
          manifest?.launch?.cwd === "." &&
          typeof manifest?.launch?.command === "string" &&
          Array.isArray(manifest?.launch?.args) &&
          manifest.launch.args.includes(`@${layout!.argsFile}`) &&
          readFileSafe(join(dir, "eula.txt")) === "eula=true\n";
        let pluginsReady = false;
        if (launchReady) {
          try {
            pluginsReady = Boolean(javaPluginBytes(this.root, c.version, dir));
          } catch {
            // A linked, malformed or wrong-loader JAR is not an installed observer.
          }
        }
        return {
          state: (launchReady ? "ready" : "partial") as OnboardingItemState,
          label: `Java ${c.loader} ${c.version}`,
          detail: launchReady
            ? pluginsReady
              ? "Java rehearsal mod installed. Playback will verify its live handshake."
              : "Java launch files verified. Install a matching rehearsal mod or supply its build for the isolated copy."
            : "Incomplete or unmanaged installation; installer JAR / JSON markers alone are not ready.",
          versions: [c.version],
          path: dir,
          ready: launchReady,
          installed,
          launchReady,
          runtimeReady: false,
          id: c.id,
          version: c.version,
          loader: c.loader,
          pluginsReady,
          pluginsInstalled: pluginsReady,
          legacyDetected: false,
        };
      });
    if (statuses.length) return statuses.find((s) => s.ready) || statuses[0];
    const legacyDir = join(this.root, ".local", "runtimes", "java");
    const legacyDetected = existsSync(legacyDir);
    return {
      state: (legacyDetected ? "partial" : "missing") as OnboardingItemState,
      label: "Java NeoForge / Forge",
      detail: legacyDetected
        ? "Legacy runtime detected; not modified or verified by onboarding"
        : "Not installed yet",
      versions: [],
      path: legacyDetected ? legacyDir : undefined,
      ready: false,
      installed: false,
      launchReady: false,
      runtimeReady: false,
      id: "neoforge-1.21.1",
      version: null,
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
    let hasDll = false,
      hasManifest = false;
    try {
      hasDll = regularArtifact(join(pluginDir, BEDROCK_LL_PLUGIN_DLL));
      if (regularArtifact(join(pluginDir, BEDROCK_LL_PLUGIN_MANIFEST))) {
        const manifest = readJsonSafe(
          join(pluginDir, BEDROCK_LL_PLUGIN_MANIFEST)
        );
        hasManifest =
          manifest?.name === BEDROCK_LL_PLUGIN_NAME &&
          manifest.entry === BEDROCK_LL_PLUGIN_DLL &&
          manifest.type === "native";
      }
    } catch {
      // Linked, empty or non-file entries cannot establish plugin readiness.
    }
    return { pluginDir, hasDll, hasManifest, ready: hasDll && hasManifest };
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
      const ready = hasBinary;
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
      ready: false,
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
      availableBedrockVersions: [...BEDROCK_VERSIONS],
      defaultBedrockVersion: LATEST_VERSION,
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

  private track<T>(
    controller: AbortController,
    action: () => Promise<T>
  ): Promise<T> {
    const pending = Promise.resolve().then(action);
    this.work.set(pending, controller);
    const finished = () => {
      this.work.delete(pending);
    };
    void pending.then(finished, finished);
    return pending;
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    // Keep cancelled work tracked until filesystem rollback and child-tree cleanup finish.
    this.closePromise = Promise.allSettled([...this.work.keys()]).then(
      () => {}
    );
    this.cancelJob();
    for (const controller of this.work.values()) controller.abort();
    return this.closePromise;
  }

  startInstall(input: OnboardingInstallRequest = {}): OnboardingJob {
    if (this.closed) throw new Error("Onboarding manager is closed");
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
    const controller = new AbortController();
    this.abortController = controller;
    // Register before notifying observers, which may cancel or close synchronously.
    this.track(controller, () => this.runJob(job, controller.signal));
    this.appendLog(
      job,
      `Starting onboarding (${source}, Java ${version}) via proxy ${this.proxy}`
    );
    this.emitJob(job);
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
      proxy: this.transportProxy,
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
      proxy: this.transportProxy,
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
      proxy: this.transportProxy,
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

    checkCancelled(signal);
    await this.resources.java.import(job.version, destDir);
    checkCancelled(signal);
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
    checkCancelled(signal);
    const loader = targetInfo(job.version).loader;
    const serverId = `${loader}-${job.version}`;
    const parent = join(this.resRoot, "servers", "java");
    const serverDir = join(parent, serverId);
    assertNoLinks(parent);
    if (pathPresent(serverDir)) {
      throw new Error(
        `Refusing to overwrite or execute an existing server directory: ${serverDir}`
      );
    }
    let loaderVersion = "";
    let installerUrl = "";
    const selectLatest = (values: unknown[]) =>
      values
        .filter(
          (value): value is string =>
            typeof value === "string" && /^\d+(?:\.\d+)+(?:-beta)?$/.test(value)
        )
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .at(-1) || "";
    if (loader === "neoforge") {
      if (job.source === "bmclapi") {
        const list = await this.transport.fetchJson(
          `https://bmclapi2.bangbang93.com/neoforge/list/${job.version}`,
          { proxy: this.transportProxy, signal }
        );
        loaderVersion = selectLatest(
          Array.isArray(list) ? list.map((item) => item?.version) : []
        );
        installerUrl = `https://bmclapi2.bangbang93.com/neoforge/version/${loaderVersion}/download/installer.jar`;
      } else {
        const meta = await this.transport.fetchJson(
          "https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge",
          { proxy: this.transportProxy, signal }
        );
        loaderVersion = selectLatest(
          Array.isArray(meta?.versions)
            ? meta.versions.filter(
                (v: unknown) => typeof v === "string" && v.startsWith("21.1.")
              )
            : []
        );
        installerUrl = `https://maven.neoforged.net/releases/net/neoforged/neoforge/${loaderVersion}/neoforge-${loaderVersion}-installer.jar`;
      }
    } else if (job.source === "bmclapi") {
      const list = await this.transport.fetchJson(
        `https://bmclapi2.bangbang93.com/forge/minecraft/${job.version}`,
        { proxy: this.transportProxy, signal }
      );
      loaderVersion = selectLatest(
        Array.isArray(list) ? list.map((item) => item?.version) : []
      );
      installerUrl = `https://bmclapi2.bangbang93.com/forge/download?mcversion=${job.version}&version=${loaderVersion}&category=installer&format=jar`;
    } else {
      const promos = await this.transport.fetchJson(
        "https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json",
        { proxy: this.transportProxy, signal }
      );
      loaderVersion =
        promos?.promos?.[`${job.version}-recommended`] ||
        promos?.promos?.[`${job.version}-latest`] ||
        "";
      installerUrl = `https://maven.minecraftforge.net/net/minecraftforge/forge/${job.version}-${loaderVersion}/forge-${job.version}-${loaderVersion}-installer.jar`;
    }
    checkCancelled(signal);
    if (
      !/^\d+(?:\.\d+)+(?:-beta)?$/.test(loaderVersion) ||
      (loader === "neoforge" && !loaderVersion.startsWith("21.1."))
    ) {
      throw new Error(`No valid ${loader} release found for ${job.version}`);
    }
    const staging = join(parent, `.${serverId}.install-${job.id}`);
    await mkdir(parent, { recursive: true });
    assertNoLinks(parent);
    await mkdir(staging); // Exclusive: never run an installer in a pre-existing directory.
    try {
      await writeFile(
        join(staging, ONBOARDING_OWNER),
        JSON.stringify({
          managedBy: "dynamicx-onboarding",
          jobId: job.id,
        }),
        { flag: "wx" }
      );
      checkCancelled(signal);
      const installerName = `${loader}-${loaderVersion}-installer.jar`;
      const installerPath = join(staging, installerName);
      step.detail = `Downloading ${installerName}`;
      step.progress = 30;
      this.recalcProgress(job);
      this.appendLog(job, `Downloading installer from ${installerUrl}`);
      this.emitJob(job);
      const download = await this.transport.downloadFile(
        installerUrl,
        installerPath,
        {
          proxy: this.transportProxy,
          signal,
        }
      );
      checkCancelled(signal);
      await validateInstaller(installerPath, signal);
      const javaCommand =
        this.options.javaCommand ||
        process.env.DYNAMICX_JAVA ||
        (process.env.JAVA_HOME
          ? join(
              process.env.JAVA_HOME,
              "bin",
              process.platform === "win32" ? "java.exe" : "java"
            )
          : "java");
      step.detail =
        "Executing installer --installServer in a new job-owned directory";
      step.progress = 55;
      this.recalcProgress(job);
      this.emitJob(job);
      const installerLog = (line: string) =>
        this.appendLog(job, `[installer] ${line}`);
      const networking = await createInstallerNetworking(
        this.options.proxy,
        signal,
        process.env,
        installerLog
      );
      try {
        await executeInstaller({
          command: javaCommand,
          prefixArgs: [...(this.options.javaArgs || []), ...networking.args],
          env: networking.env,
          cwd: staging,
          installerName,
          jobId: job.id,
          signal,
          timeoutMs: this.options.installerTimeoutMs ?? 10 * 60 * 1000,
          onLog: installerLog,
        });
      } finally {
        await networking.close();
      }
      checkCancelled(signal);
      assertOwnedServer(staging, job.id);
      const layout = javaLayout(staging, loader, loaderVersion, job.version);
      if (!layout)
        throw new Error(
          "Installer exited without generated launch scripts, argument files and libraries"
        );
      assertNoLinks(join(staging, "mods"));
      await mkdir(join(staging, "mods"), { recursive: true });
      checkCancelled(signal);
      assertNoLinks(join(staging, "eula.txt"));
      // Keep the existing automatic EULA behavior; no manual consent gate is added.
      await writeFile(join(staging, "eula.txt"), "eula=true\n", "utf8");
      checkCancelled(signal);
      const manifest = {
        id: serverId,
        managedBy: "dynamicx-onboarding",
        jobId: job.id,
        edition: "java",
        version: job.version,
        minecraftVersion: job.version,
        loader,
        loaderVersion,
        installer: installerName,
        sha256: download.sha256,
        source: job.source,
        installedAt: new Date().toISOString(),
        installed: true,
        installationStatus: "installed",
        launchReady: true,
        ready: true,
        runtimeReady: false,
        pluginsInstalled: false,
        launch: {
          command: javaCommand,
          args: [
            ...(this.options.javaArgs || []),
            "@user_jvm_args.txt",
            `@${layout.argsFile}`,
            "nogui",
          ],
          cwd: ".",
        },
      };
      await writeFile(
        join(staging, "dynamicx-server.json"),
        JSON.stringify(manifest, null, 2),
        { flag: "wx" }
      );
      checkCancelled(signal);
      assertOwnedServer(staging, job.id);
      if (pathPresent(serverDir))
        throw new Error(
          "Server destination became occupied during installation"
        );
      // Publish synchronously after the final check; cancellation cannot interleave.
      renameSync(staging, serverDir);
      step.detail =
        "Installed launch files and libraries; runtime not started or verified";
      this.appendLog(
        job,
        `Installed Java server at ${serverDir}; playback verifies the plugin in a private copy.`
      );
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  private async provisionBedrockServer(
    job: OnboardingJob,
    step: OnboardingStep,
    signal: AbortSignal
  ) {
    checkCancelled(signal);
    const parent = join(this.resRoot, "servers", "bedrock");
    const serverDir = join(parent, "bds-ll");
    assertNoLinks(parent);
    await mkdir(parent, { recursive: true });
    assertNoLinks(parent);
    if (!pathPresent(serverDir)) {
      await mkdir(serverDir); // Exclusive: onboarding never adopts an existing user server.
      await writeFile(
        join(serverDir, ONBOARDING_OWNER),
        JSON.stringify({
          managedBy: "dynamicx-onboarding",
          jobId: job.id,
        }),
        { flag: "wx" }
      );
    } else if (
      readJsonSafe(join(serverDir, ONBOARDING_OWNER))?.managedBy !==
      "dynamicx-onboarding"
    ) {
      throw new Error(
        `Refusing to modify an existing unmanaged Bedrock server directory: ${serverDir}`
      );
    }
    assertNoLinks(serverDir);
    checkCancelled(signal);
    for (const folder of [
      "mods",
      "behavior_packs",
      "resource_packs",
      "worlds",
    ]) {
      const path = join(serverDir, folder);
      assertNoLinks(path);
      checkCancelled(signal);
      await mkdir(path, { recursive: true });
    }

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
      ready: hasBinary,
      binaryPresent: hasBinary,
      leviLaminaPresent: hasLeviLamina,
      updatedAt: new Date().toISOString(),
    };
    checkCancelled(signal);
    assertNoLinks(manifestPath);
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
    step.detail = hasBinary
      ? "Bedrock executable files detected; runtime has not been started or verified"
      : "Prepared .dynamicx-res/servers/bedrock/bds-ll LeviLamina layout";
    this.appendLog(job, `Prepared Bedrock server directory at ${serverDir}`);
  }

  private async provisionJavaPlugin(job: OnboardingJob, signal: AbortSignal) {
    const { version } = job;
    const loader = targetInfo(version).loader;
    const dir = join(this.resRoot, "servers", "java", loader + "-" + version);
    if (!pathPresent(dir)) return "Java server not installed";
    const manifestPath = join(dir, "dynamicx-server.json");
    assertNoLinks(manifestPath);
    const meta = readJsonSafe(manifestPath);
    if (meta?.managedBy !== "dynamicx-onboarding" || !meta.jobId || !meta.installed ||
        meta.loader !== loader || meta.minecraftVersion !== version ||
        !javaLayout(dir, loader, meta.loaderVersion, version))
      throw new Error("Refusing to modify an unmanaged or incomplete Java server");
    assertOwnedServer(dir, meta.jobId);
    const mods = join(dir, "mods");
    const name = javaPluginName(version);
    const destination = join(mods, name);
    assertNoLinks(destination);
    const installed = javaPluginBytes(this.root, version, dir);
    const bytes = javaPluginBytes(this.root, version);
    if (!bytes) {
      if (installed) return "Java rehearsal mod already installed";
      if (process.env.DYNAMICX_JAVA_PLUGIN_DIR?.trim())
        throw new Error("DYNAMICX_JAVA_PLUGIN_DIR is missing " + name);
      return "Java rehearsal mod not built: " + name;
    }
    if (installed?.equals(bytes)) return "Java rehearsal mod already installed";
    checkCancelled(signal);
    await mkdir(mods, { recursive: true });
    const staging = join(mods, ".dynamicx-" + randomUUID() + ".tmp");
    try {
      await writeFile(staging, bytes, { flag: "wx" });
      checkCancelled(signal);
      assertOwnedServer(dir, meta.jobId);
      assertNoLinks(destination);
      renameSync(staging, destination);
    } finally {
      await rm(staging, { force: true });
    }
    return "Installed Java rehearsal mod: " + name;
  }

  private async provisionPlugins(
    job: OnboardingJob,
    step: OnboardingStep,
    signal: AbortSignal
  ) {
    checkCancelled(signal);
    const serverDir = join(this.resRoot, "servers", "bedrock", "bds-ll");
    if (!pathPresent(serverDir))
      await this.provisionBedrockServer(job, step, signal);
    if (
      readJsonSafe(join(serverDir, ONBOARDING_OWNER))?.managedBy !==
      "dynamicx-onboarding"
    ) {
      throw new Error(
        "Refusing to modify plugins in an unmanaged Bedrock server directory"
      );
    }
    assertNoLinks(serverDir);
    assertNoLinks(join(serverDir, "dynamicx-server.json"));
    checkCancelled(signal);
    const bdsPluginDir = join(serverDir, "mods", BEDROCK_LL_PLUGIN_NAME);
    assertNoLinks(bdsPluginDir);
    assertNoLinks(join(bdsPluginDir, BEDROCK_LL_PLUGIN_DLL));
    assertNoLinks(join(bdsPluginDir, BEDROCK_LL_PLUGIN_MANIFEST));
    await mkdir(bdsPluginDir, { recursive: true });

    const configuredPluginDir =
      process.env.DYNAMICX_REHEARSAL_PLUGIN_DIR?.trim();
    const artifactDirCandidates = [
      ...(configuredPluginDir ? [resolve(this.root, configuredPluginDir)] : []),
      join(
        this.root,
        "native",
        "bedrock-rehearsal",
        "bin",
        BEDROCK_LL_PLUGIN_NAME
      ),
      join(
        this.root,
        "native",
        "bedrock-rehearsal",
        ".build",
        "windows",
        "x64",
        "release"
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
    if (!configuredPluginDir) {
      const prefix = "plugins/" + BEDROCK_LL_PLUGIN_NAME + "/";
      const dll = embeddedAsset(prefix + BEDROCK_LL_PLUGIN_DLL);
      const descriptor = embeddedAsset(prefix + BEDROCK_LL_PLUGIN_MANIFEST);
      if (dll && descriptor) {
        await writeFile(join(bdsPluginDir, BEDROCK_LL_PLUGIN_DLL), dll);
        await writeFile(join(bdsPluginDir, BEDROCK_LL_PLUGIN_MANIFEST), descriptor);
        copiedDll = copiedManifest = true;
      }
    }
    for (const candidateDir of artifactDirCandidates) {
      if (copiedDll) break;
      assertNoLinks(candidateDir);
      if (pathPresent(candidateDir) && !lstatSync(candidateDir).isDirectory()) {
        throw new Error(
          `Expected an onboarding artifact directory: ${candidateDir}`
        );
      }
      const candidateDll = join(candidateDir, BEDROCK_LL_PLUGIN_DLL);
      const candidateManifest = join(candidateDir, BEDROCK_LL_PLUGIN_MANIFEST);
      if (!regularArtifact(candidateDll)) {
        if (configuredPluginDir && candidateDir === artifactDirCandidates[0]) {
          throw new Error(
            "DYNAMICX_REHEARSAL_PLUGIN_DIR must contain the rehearsal DLL, not only a manifest"
          );
        }
        continue;
      }
      const hasManifest = regularArtifact(candidateManifest);
      if (hasManifest) {
        const manifest = readJsonSafe(candidateManifest);
        if (
          manifest?.name !== BEDROCK_LL_PLUGIN_NAME ||
          manifest.entry !== BEDROCK_LL_PLUGIN_DLL ||
          manifest.type !== "native"
        ) {
          throw new Error(
            `Invalid Bedrock rehearsal plugin manifest: ${candidateManifest}`
          );
        }
      }
      checkCancelled(signal);
      await copyFile(candidateDll, join(bdsPluginDir, BEDROCK_LL_PLUGIN_DLL));
      copiedDll = true;
      if (hasManifest) {
        checkCancelled(signal);
        await copyFile(
          candidateManifest,
          join(bdsPluginDir, BEDROCK_LL_PLUGIN_MANIFEST)
        );
        copiedManifest = true;
      }
      this.appendLog(job, `Staged rehearsal plugin from ${candidateDir}`);
      break;
    }

    if (!copiedManifest) {
      const sourceManifest = join(
        this.root,
        "native",
        "bedrock-rehearsal",
        BEDROCK_LL_PLUGIN_MANIFEST
      );
      if (regularArtifact(sourceManifest)) {
        const manifest = readJsonSafe(sourceManifest);
        if (
          manifest?.name !== BEDROCK_LL_PLUGIN_NAME ||
          manifest.entry !== BEDROCK_LL_PLUGIN_DLL ||
          manifest.type !== "native"
        ) {
          throw new Error(
            `Invalid Bedrock rehearsal plugin manifest: ${sourceManifest}`
          );
        }
        checkCancelled(signal);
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
        checkCancelled(signal);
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
    checkCancelled(signal);
    await writeFile(
      bdsManifestPath,
      JSON.stringify(bdsManifest, null, 2),
      "utf8"
    );

    checkCancelled(signal);
    const java = await this.provisionJavaPlugin(job, signal);
    checkCancelled(signal);
    step.detail = (copiedDll ? "Staged Bedrock DLL and manifest" :
      "Staged Bedrock plugin manifest only (DLL not built)") + "; " + java;
    this.appendLog(job, step.detail);
  }

  async importApk(input: OnboardingImportApkRequest) {
    if (this.closed) throw new Error("Onboarding manager is closed");
    const controller = new AbortController();
    return this.track(controller, () =>
      this.runImportApk(input, controller.signal)
    );
  }

  private async runImportApk(
    input: OnboardingImportApkRequest,
    signal: AbortSignal
  ) {
    checkCancelled(signal);
    if (
      input.version !== undefined &&
      !BEDROCK_VERSIONS.includes(input.version as any)
    ) {
      throw new Error(
        `Unsupported Bedrock APK version: ${String(input.version)}`
      );
    }
    const version = input.version ?? LATEST_VERSION;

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
      checkCancelled(signal);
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

    checkCancelled(signal);
    const result = await this.resources.import(version, importSource);
    checkCancelled(signal);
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
