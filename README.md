<p align="center"><img src="apps/web/public/dynamicx.svg" width="76" height="76" alt="DynamicX" /></p>

# DynamicX

为 AI 提供 Minecraft Bedrock 与 Java（NeoForge / Forge）建造能力的本地 MCP 工具。Rust 引擎负责几何、地形与 NBT，TypeScript 服务通过 MCP 提供建造工具，完整清单以 `tools/list` 为准，WebUI 用于官方材质预览、动画与逻辑回放、只读检查和人类标注。

单文件版本内嵌 Node.js、Rust WebAssembly 引擎和 WebUI，运行 DynamicX 本体无需另装 Node.js 或 Rust；真实游戏预演另需安装匹配的 Minecraft 专用服务器、加载器/插件，以及 Java 项目所需的 Java。资产采用 Brotli 压缩并校验 SHA-256，不加密或混淆代码。**默认构建不包含 Minecraft 官方材质；本机私有构建可通过 `--resource-config` 可选内嵌已授权资源包。**

## 启动

将对应平台的构建产物放入可写目录，解压后运行：

```sh
# Linux / macOS
chmod +x dynamicx
./dynamicx --http
```

Windows 使用 `dynamicx.exe --http`。打开 **http://127.0.0.1:4173** 项目与缓存默认写入可执行文件旁的 `.dynamicx/`，不依赖启动时的工作目录。

### 资源目录、共享回退与 WebUI 引导

资源与外部运行目录统一收敛到 `.dynamicx-res/`（可通过环境变量 `DYNAMICX_RES_ROOT` 覆盖），同时向后兼容旧目录 `MinecraftJava-Resources/`、`MinecraftBE-Resources/` 与 `--resources`：

```text
.dynamicx-res/
├── resources/
│   ├── java/       # Java 原版客户端资源与方块注册表
│   └── bedrock/    # Bedrock 官方 APK 或解包资源（可选）
├── servers/
│   ├── java/       # 已安装的 Forge / NeoForge 专用服务器
│   └── bedrock/    # bds-ll/：BDS + LeviLamina + DynamicX 原生插件
└── cache/
    └── downloads/  # 下载缓存
```

- **WebUI 自动检测与 Onboarding 引导**：打开 WebUI 时自动检测本地资源与服务端状态；缺少资源时弹出引导窗口，支持在 **BMCLAPI**（镜像）与 **Official**（Mojang 官方）源间一键下载安装，也可按需导入 Bedrock APK。下载不强制使用本机 7890 代理：显式 `DYNAMICX_PROXY_URL` 优先，否则按 URL 使用 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 与 `NO_PROXY`（兼容小写），均未配置则直连，不改系统代理。后端提供 `/api/onboarding/status`、`/api/onboarding/install`（别名 `/api/onboarding/start`）、`/api/onboarding/jobs/:id`、`/api/onboarding/cancel`、`/api/onboarding/import-apk` 接口，并通过 `/api/events`（SSE）推送实时进度。Java 安装实际执行安装器、核验启动文件并自动写入 `eula=true`，取消会停止本次任务拥有的下载与安装进程。
- **Java-to-Bedrock 共享资源回退（`resourceMode: "java-shared"`）**：只需导入一套 Java 原版客户端资源，即可同时启用 Java 与 Bedrock 项目的纹理预览与编辑，无需准备 Bedrock APK；仍支持可选导入 Bedrock 官方 APK（如 `1.26.62.1_v8a.apk`）或已解包 `.brarchive` 资源以使用 Bedrock 原生分层材质。
- **支持的目标版本**：Bedrock 支持 **1.26.62.1**（新建默认）、**1.26.0.2** 和 **1.20.12.01**（单一最新官方分层资源可按项目版本适配）；Java 支持 **NeoForge 1.21.1（21.1.x）** 与 **Forge 1.20.1（47.x）**（源码环境亦可运行 `node scripts/fetch-java-resources.mjs --reports` 拉取并校验资源，详见[Java 支持](docs/USAGE.md#java-neoforge--forge)）。

## 接入 MCP

```sh
./dynamicx --print-config
```

把输出加入 MCP 客户端配置即可。客户端通过 `--stdio` 启动服务，同时提供 WebUI；不需要单独启动网页服务。

```json
{
  "mcpServers": {
    "dynamicx": {
      "command": "/absolute/path/dynamicx",
      "args": ["--stdio"]
    }
  }
}
```

Windows 的 `command` 使用 `dynamicx.exe` 绝对路径。路径与端口选项见[使用说明](docs/USAGE.md)。

## 功能与边界

- 方块朝向、区域变换、几何与地形生成、分页查询（`block_query`）与原子几何批处理（`project_batch`）、有类型 NBT、结构资产复用、Addon / Java Mod 资源、Bedrock `.mcstructure` / `.mcworld` 与 Java `.nbt` / Anvil 世界 `.zip` 导出。
- 人类在 WebUI 切换项目、查看施工状态铭牌（`WORKING` / `IDLE` / `INACTIVE`）与紧凑方块统计铭牌（如 `1.1K`）、使用无字播放/暂停按钮预览流体/矿车/实体动态与 Bedrock 逻辑回放、标注方块或区域、比较参考图；建造与编辑由 LLM 调用 MCP。
- 原版方块优先使用目标版本原生纹理，缺失时仅对无状态原版完整立方体执行保守的 JE/BE 纹理回退（不跨版混用注册表、状态或 NBT）；无 WebGL 时提供同材质的静态等角预览。
- 实体操作采用对话授权：MCP 提醒调用方取得用户明确同意，服务不设置额外授权按钮或令牌。
- MCP 工具描述、参数提示、agent instructions、建造指南与服务诊断统一使用英文，WebUI 保持中文。
- `dry_run` 使用本机已安装且版本完全匹配的 Bedrock / Forge / NeoForge 专用服务器，在独立临时世界和自有进程内实际执行，不再使用逻辑 mock。通过 `dry_run_inspect` 读取持久化观测与日志，`dry_run_cancel` 取消任务；无匹配安装时明确报错。支持自然游戏刻和有限位置/命令证据，不提供确定性步进或完整事件认证；配置见[真实服务器 Dry-run](docs/USAGE.md#真实服务器-dry-run)。

## 平台

以下是已配置的原生 CI 构建目标；具体版本以其构建和冒烟检查结果为准。

| 平台             | 架构       | 交付与限制                                                    |
| ---------------- | ---------- | ------------------------------------------------------------- |
| Linux（glibc）   | x64、arm64 | 单文件产物；不适用于 Alpine / musl                            |
| Windows          | x64        | `dynamicx.exe`                                                |
| macOS            | arm64      | 单文件产物；未承诺 macOS x64 支持                             |
| Android / Termux | arm64      | 本机构建；依赖 Termux 系统共享库，不作为独立 Android 应用分发 |

可从成功的[构建工作流](.github/workflows/build.yml)下载对应平台的 artifact，或[自行构建](docs/PACKAGING.md)。各平台的验证结果以对应提交的构建日志为准。

## 文档

[使用与资源](docs/USAGE.md) · [MCP 工具](docs/TOOLS.md) · [开发与测试](docs/DEVELOPMENT.md) · [单文件打包](docs/PACKAGING.md) · [架构与协议](docs/ARCHITECTURE.md) · [真实运行时预演计划](docs/REHEARSAL_PLAN.md) · [预演实施进度](docs/REHEARSAL_PROGRESS.md)

Mojang / Microsoft 的原版资源不随源码、公开构建产物或世界导出分发；本机私有 `--resource-config` 内嵌资源不授予再分发许可；用户显式启用的 Addon 按其授权随世界打包。本项目不是 Mojang 或 Microsoft 官方产品。

## 版权与许可

Copyright 2026 ItzArona. **All rights reserved.** DynamicX 自有代码与素材保留所有权利，具体条款见 [LICENSE](LICENSE)。第三方组件保留各自版权与许可证；分发包附带 `THIRD-PARTY-NOTICES.txt`，也可运行 `dynamicx --licenses` 查看完整许可文本。
