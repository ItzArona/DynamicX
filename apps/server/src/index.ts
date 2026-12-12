import { randomUUID } from "node:crypto";
import { catalog } from "./catalog.js";
import { Service } from "./service.js";
import { createHttp } from "./http.js";
import { startMcp } from "./mcp.js";
import {
  applicationVersion,
  embedded,
  licenseText,
  mcpConfiguration,
  runtimeOptions,
} from "./runtime.js";

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      `DynamicX ${applicationVersion}\nMinecraft Bedrock MCP 建造与预览\n\n用法: dynamicx [--http | --stdio] [选项]\n  --http              启动本机 WebUI（默认）\n  --stdio             MCP stdio，同时提供 WebUI\n  --port <1024..65535> 监听端口，默认 4173\n  --data-dir <路径>   数据目录，默认程序旁 .dynamicx\n  --resources <路径>  官方资源目录，默认程序旁 MinecraftBE-Resources\n  --print-config      输出本程序的 MCP 配置\n  --print-paths       输出实际路径，不创建目录\n  --version           显示版本\n  --licenses          显示版权与第三方许可证\n\n相对路径以程序所在目录为基准，不使用 AppData、HOME 或当前工作目录。\n`
    );
    return;
  }
  if (args.includes("--version")) {
    process.stdout.write(`DynamicX ${applicationVersion}\n`);
    return;
  }
  if (args.includes("--licenses")) {
    process.stdout.write(licenseText() + "\n");
    return;
  }
  const options = runtimeOptions(args),
    { root, data, port, mode } = options;
  if (args.includes("--print-config")) {
    process.stdout.write(
      JSON.stringify(mcpConfiguration(options), null, 2) + "\n"
    );
    return;
  }
  if (args.includes("--print-paths")) {
    process.stdout.write(
      JSON.stringify({ ...options, embedded }, null, 2) + "\n"
    );
    return;
  }
  process.env.DYNAMICX_RESOURCES = options.resources;
  const stdio = mode === "stdio",
    base = `http://127.0.0.1:${port}`;
  let service: Service | undefined,
    server: ReturnType<typeof createHttp> | undefined;
  let call: (name: string, args: unknown) => Promise<any>, existing: any;
  const mcpId = randomUUID();
  let remoteToken = "";
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const sessionUpdate = async (action = "heartbeat") => {
    if (service) {
      if (action === "close") service.activity.disconnect(mcpId);
      else service.activity.heartbeat(mcpId);
      return;
    }
    await fetch(base + "/api/mcp-session", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-DynamicX-UI": remoteToken,
      },
      body: JSON.stringify({ id: mcpId, action }),
      signal: AbortSignal.timeout(3000),
    });
  };
  try {
    const response = await fetch(base + "/api/status", {
      signal: AbortSignal.timeout(1500),
    });
    if (response.ok) existing = await response.json();
  } catch {}
  if (existing) {
    if (
      existing.name !== "dynamicx" ||
      existing.root !== root ||
      existing.data !== data
    )
      throw new Error("端口已被其他实例占用，请使用 --port 指定其他端口");
    if (!stdio) {
      process.stderr.write(`DynamicX 已在 ${base} 运行\n`);
      return;
    }
    const session = (await (await fetch(base + "/api/session")).json()) as {
      token: string;
    };
    remoteToken = session.token;
    call = async (name, args) => {
      const response = await fetch(
        base + "/api/mcp-tools/" + encodeURIComponent(name),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-DynamicX-UI": session.token,
            "X-DynamicX-MCP": mcpId,
          },
          body: JSON.stringify(args),
        }
      );
      const value = (await response.json()) as any;
      if (!response.ok) throw new Error(value.error || "服务调用失败");
      return value;
    };
  } else {
    service = new Service(root, data, port);
    server = createHttp(service);
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(port, "127.0.0.1", resolve);
    });
    try {
      await service.init();
    } catch (error) {
      await service.close();
      server.close();
      server.closeAllConnections();
      throw error;
    }
    call = (name, args) => service!.callMcp(mcpId, name, args);
    process.stderr.write(
      `DynamicX WebUI: ${base}\n${catalog.length} MCP tools · 数据目录 ${data}\n`
    );
  }
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    clearInterval(heartbeat);
    server?.close();
    server?.closeAllConnections();
    void (async () => {
      await sessionUpdate("close").catch(() => {});
      await service?.close();
    })().then(
      () => process.exit(0),
      (error) => {
        process.stderr.write(`DynamicX shutdown: ${String(error)}\n`);
        process.exitCode = 1;
      }
    );
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (stdio) {
    const mcp = await startMcp(call, port, () => {
      void sessionUpdate().catch(() => {});
      heartbeat = setInterval(
        () => void sessionUpdate().catch(() => {}),
        10000
      );
    });
    mcp.server.onclose = shutdown;
    process.stdin.on("end", shutdown);
  }
}
void main().catch((error) => {
  process.stderr.write(
    `DynamicX: ${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exitCode = 1;
});
