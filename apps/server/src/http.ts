import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { join, resolve, sep, extname } from "node:path";
import { timingSafeEqual } from "node:crypto";
import type { Service } from "./service.js";
import { LATEST_VERSION, targetInfo } from "./types.js";
import { embedded, embeddedAsset } from "./runtime.js";
import { OnboardingConflictError } from "./onboarding.js";

function json(res: ServerResponse, status: number, value: unknown) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}
async function body(req: IncomingMessage): Promise<any> {
  if (!req.headers["content-type"]?.startsWith("application/json"))
    throw new Error("请求必须使用 application/json");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const part of req) {
    size += part.length;
    if (size > 128 * 1024 * 1024) throw new Error("请求超过 128 MiB 限制");
    chunks.push(part);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
function trusted(req: IncomingMessage, port: number) {
  const host = req.headers.host || "";
  if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) return false;
  const origin = req.headers.origin;
  if (
    origin &&
    ![
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      "http://127.0.0.1:5173",
      "http://localhost:5173",
    ].includes(origin)
  )
    return false;
  return req.headers["sec-fetch-site"] !== "cross-site";
}
export function createHttp(service: Service) {
  const server = http.createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; object-src 'none'; frame-ancestors 'none'"
    );
    try {
      if (!trusted(req, service.port)) {
        json(res, 403, { error: "仅允许本机工作台访问" });
        return;
      }
      const url = new URL(req.url || "/", `http://127.0.0.1:${service.port}`),
        path = decodeURIComponent(url.pathname);
      if (req.method === "POST") {
        const token = req.headers["x-dynamicx-ui"];
        if (
          typeof token !== "string" ||
          Buffer.byteLength(token) !==
            Buffer.byteLength(service.sessionToken) ||
          !timingSafeEqual(
            Buffer.from(token),
            Buffer.from(service.sessionToken)
          )
        ) {
          json(res, 403, { error: "缺少工作台会话令牌" });
          return;
        }
        if (path.startsWith("/api/references/")) {
          const projectId = path.slice("/api/references/".length);
          await service.store.get(projectId);
          const data = await body(req);
          if (
            typeof data.base64 !== "string" ||
            data.base64.length > 14 * 1024 * 1024 ||
            typeof data.name !== "string"
          )
            throw new Error("参考图上传参数无效");
          const result = await service.collaboration.addReference(
            projectId,
            data.name,
            Buffer.from(data.base64, "base64"),
            data.mime
          );
          service.emit("change", { type: "references", projectId });
          json(res, 200, result);
          return;
        }
        if (path === "/api/mcp-session") {
          const data = await body(req);
          if (data.action === "close") service.activity.disconnect(data.id);
          else service.activity.heartbeat(data.id);
          json(res, 200, { ok: true });
          return;
        }
        if (path.startsWith("/api/mcp-tools/")) {
          const id = req.headers["x-dynamicx-mcp"];
          if (typeof id !== "string") throw new Error("Missing MCP session ID");
          json(
            res,
            200,
            await service.callMcp(
              id,
              path.slice("/api/mcp-tools/".length),
              await body(req)
            )
          );
          return;
        }
        if (
          path === "/api/onboarding/install" ||
          path === "/api/onboarding/start"
        ) {
          const data = await body(req);
          try {
            const job = service.onboarding.startInstall(data);
            json(res, 200, { job, status: service.onboarding.getStatus() });
          } catch (error) {
            if (error instanceof OnboardingConflictError) {
              json(res, 409, {
                error: error.message,
                job: error.job,
                status: service.onboarding.getStatus(),
              });
              return;
            }
            throw error;
          }
          return;
        }
        if (path === "/api/onboarding/cancel") {
          const data = await body(req);
          const job = service.onboarding.cancelJob(
            typeof data?.jobId === "string" ? data.jobId : undefined
          );
          json(res, 200, {
            ok: true,
            job,
            status: service.onboarding.getStatus(),
          });
          return;
        }
        if (path === "/api/onboarding/import-apk") {
          const data = await body(req);
          const result = await service.onboarding.importApk(data);
          json(res, 200, result);
          return;
        }
        if (path.startsWith("/api/tools/")) {
          json(
            res,
            200,
            await service.call(
              path.slice("/api/tools/".length),
              await body(req)
            )
          );
          return;
        }
      }
      if (req.method !== "GET") {
        json(res, 405, { error: "不支持的 HTTP 方法" });
        return;
      }
      if (path === "/api/session") {
        json(res, 200, { token: service.sessionToken });
        return;
      }
      if (path === "/api/onboarding/status") {
        json(res, 200, service.onboarding.getStatus());
        return;
      }
      if (path.startsWith("/api/onboarding/jobs/")) {
        const jobId = path.slice("/api/onboarding/jobs/".length);
        const job = service.onboarding.getJob(jobId);
        if (!job) {
          json(res, 404, { error: "任务不存在" });
          return;
        }
        json(res, 200, { job });
        return;
      }
      if (path === "/api/status") {
        json(
          res,
          200,
          service.status(url.searchParams.get("projectId") || undefined)
        );
        return;
      }
      if (path === "/api/projects") {
        json(res, 200, await service.projects());
        return;
      }
      if (path.startsWith("/api/annotations/")) {
        json(
          res,
          200,
          service.collaboration.annotations(
            await service.store.get(path.slice("/api/annotations/".length))
          )
        );
        return;
      }
      if (path === "/api/assets") {
        const scope = url.searchParams.get("scope");
        if (scope !== "global" && scope !== "project")
          throw new Error("scope 必须是 project/global");
        json(
          res,
          200,
          await service.collaboration.assets(
            scope,
            url.searchParams.get("projectId") || undefined
          )
        );
        return;
      }
      if (path.startsWith("/api/mods/")) {
        json(
          res,
          200,
          await service.mods(
            await service.store.get(path.slice("/api/mods/".length))
          )
        );
        return;
      }
      if (path.startsWith("/api/addons/")) {
        json(
          res,
          200,
          await service.addonsForProject(
            await service.store.get(path.slice("/api/addons/".length))
          )
        );
        return;
      }
      if (path.startsWith("/api/references/")) {
        const projectId = path.slice("/api/references/".length);
        await service.store.get(projectId);
        json(res, 200, await service.collaboration.references(projectId));
        return;
      }
      if (path.startsWith("/api/reference-image/")) {
        const r = await service.collaboration.reference(
          path.slice("/api/reference-image/".length)
        );
        res.writeHead(200, {
          "Content-Type": r.meta.mime,
          "Cache-Control": "private, max-age=3600",
        });
        res.end(r.bytes);
        return;
      }
      if (path.startsWith("/api/addon-textures/")) {
        const pieces = path.slice("/api/addon-textures/".length).split("/"),
          id = pieces.shift()!;
        const bytes = await service.addons.texture(id, pieces.join("/"));
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Cache-Control": "private, max-age=3600",
        });
        res.end(bytes);
        return;
      }
      if (path.startsWith("/api/projects/")) {
        const project = await service.store.get(
          path.slice("/api/projects/".length)
        );
        const info = targetInfo(project.version);
        json(res, 200, {
          ...project,
          edition: info.edition,
          ...(info.edition === "java" ? { loader: info.loader } : {}),
        });
        return;
      }
      if (path === "/api/resources/blocks") {
        const offset = Math.max(0, Number(url.searchParams.get("offset") || 0)),
          limit = Math.min(
            200,
            Math.max(1, Number(url.searchParams.get("limit") || 120))
          );
        json(
          res,
          200,
          await service.searchResources(
            url.searchParams.get("version") || LATEST_VERSION,
            url.searchParams.get("q") || "",
            offset,
            limit,
            url.searchParams.get("projectId") || undefined
          )
        );
        return;
      }
      if (path === "/api/resources/block") {
        const projectId = url.searchParams.get("projectId"),
          name = url.searchParams.get("name") || "",
          states = JSON.parse(url.searchParams.get("states") || "{}");
        json(
          res,
          200,
          projectId
            ? await service.definition(
                await service.store.get(projectId),
                name,
                states
              )
            : await service.resources.definition(
                url.searchParams.get("version") || LATEST_VERSION,
                name,
                states
              )
        );
        return;
      }
      if (path.startsWith("/api/preview/")) {
        json(
          res,
          200,
          await service.preview(
            await service.store.get(path.slice("/api/preview/".length))
          )
        );
        return;
      }
      if (path.startsWith("/api/java-textures/")) {
        const parts = path.slice("/api/java-textures/".length).split("/"),
          id = parts.shift()!;
        const bytes = await service.resources.java.texture(id, parts.join("/"));
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Cache-Control": "private, max-age=3600",
        });
        res.end(bytes);
        return;
      }
      if (path.startsWith("/api/textures/")) {
        const parts = path.slice("/api/textures/".length).split("/"),
          version = parts.shift()!;
        const bytes = await service.resources.texture(version, parts.join("/"));
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=3600",
        });
        res.end(bytes);
        return;
      }
      if (path.startsWith("/api/download/")) {
        const file = await service.download(
          path.slice("/api/download/".length)
        );
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="building.${extname(
            file.filename
          ).slice(1)}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
        });
        res.end(file.bytes);
        return;
      }
      if (path === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        const onChange = (event: any) =>
          res.write("data: " + JSON.stringify(event) + "\n\n");
        service.on("change", onChange);
        const heartbeat = setInterval(
          () => res.write(": heartbeat\n\n"),
          20000
        );
        req.on("close", () => {
          clearInterval(heartbeat);
          service.off("change", onChange);
        });
        return;
      }
      if (path === "/api" || path.startsWith("/api/")) {
        json(res, 404, { error: "接口不存在" });
        return;
      }
      const contentType: Record<string, string> = {
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".ico": "image/x-icon",
        ".json": "application/json; charset=utf-8",
        ".webp": "image/webp",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".txt": "text/plain; charset=utf-8",
        ".woff2": "font/woff2",
      };
      if (embedded) {
        if (path.includes("..") || path.includes("\\")) {
          json(res, 403, { error: "非法文件路径" });
          return;
        }
        let key = "web" + (path === "/" ? "/index.html" : path),
          content = embeddedAsset(key);
        if (!content && !extname(path)) {
          key = "web/index.html";
          content = embeddedAsset(key);
        }
        if (!content) {
          json(res, 404, { error: "文件不存在" });
          return;
        }
        res.writeHead(200, {
          "Content-Type":
            contentType[extname(key)] || "application/octet-stream",
        });
        res.end(content);
        return;
      }
      const dist = resolve(service.root, "apps/web/dist"),
        requested = resolve(dist, "." + (path === "/" ? "/index.html" : path));
      if (!requested.startsWith(dist + sep)) {
        json(res, 403, { error: "非法文件路径" });
        return;
      }
      let file = requested;
      try {
        if (!(await stat(file)).isFile()) throw new Error();
      } catch {
        if (extname(path)) {
          json(res, 404, { error: "文件不存在" });
          return;
        }
        file = join(dist, "index.html");
      }
      const content = await readFile(file);
      res.writeHead(200, {
        "Content-Type":
          contentType[extname(file)] || "application/octet-stream",
      });
      res.end(content);
    } catch (e) {
      if (!res.headersSent) json(res, 400, { error: (e as Error).message });
      else res.end();
    }
  });
  server.requestTimeout = 180000;
  server.headersTimeout = 10000;
  return server;
}
