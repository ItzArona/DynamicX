<p align="center"><img src="apps/web/public/dynamicx.svg" width="76" height="76" alt="DynamicX" /></p>

# DynamicX

为 AI 提供 Minecraft Bedrock 建造能力的本地 MCP 工具。Rust 引擎负责几何、地形与 NBT，TypeScript 服务提供 **55 个工具**，WebUI 用于官方材质预览、只读检查和人类标注。

单文件版本内嵌 Node.js、Rust WebAssembly 引擎和 WebUI，运行时无需另装 Node.js 或 Rust。**Minecraft 官方材质由用户提供，不包含在可执行文件中。**

## 启动

将对应平台的构建产物放入可写目录，解压后运行：

```sh
# Linux / macOS
chmod +x dynamicx
./dynamicx --http
```

Windows 使用 `dynamicx.exe --http`。打开 **http://127.0.0.1:4173**。项目与缓存默认写入可执行文件旁的 `.dynamicx/`，不依赖启动时的工作目录。

将自己的官方 APK 或已解包资源放入旁边的 `MinecraftBE-Resources/`，也可指定 `--resources /path/to/MinecraftBE-Resources`。支持目标版本 **1.26.0.2** 和 **1.20.12.01**：一套最新官方分层资源即可按项目版本适配，保留单一来源，无需为旧项目复制目录。新项目默认采用最新支持版本。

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

- 方块朝向、区域变换、几何与地形生成、有类型 NBT、结构资产复用、Addon、`.mcstructure` / `.mcworld` 导出。
- 人类在 WebUI 切换项目、预览、标注方块或区域、比较参考图；建造与编辑由 LLM 调用 MCP。
- 原版方块使用本机官方纹理，缺失材质明确提示；无 WebGL 时提供同材质的等角预览。
- **LLM 使用实体前必须在对话中获得用户明确授权。** 此规则通过 MCP 提示表达，不设置实体授权按钮或技术门禁。
- dry-run 只模拟部分红石和命令逻辑，**不是官方 Bedrock 运行时**。导出文件及游戏行为仍需在目标 Minecraft 版本验收。

## 平台

以下是已配置的原生 CI 构建目标；具体版本以其构建和冒烟检查结果为准。

| 平台 | 架构 | 交付与限制 |
| --- | --- | --- |
| Linux（glibc） | x64、arm64 | 单文件产物；不适用于 Alpine / musl |
| Windows | x64 | `dynamicx.exe` |
| macOS | arm64 | 单文件产物；未承诺 macOS x64 支持 |
| Android / Termux | arm64 | 本机单文件与搬迁检查通过；依赖 Termux 系统共享库，不作为独立 Android 应用分发 |

本仓库提供[构建工作流](.github/workflows/build.yml)，不表示已有可下载的 Release。首次发布前可从成功的 workflow run 下载对应 artifact，或[自行构建](docs/PACKAGING.md)。

## 文档

[使用与资源](docs/USAGE.md) · [55 个 MCP 工具](docs/TOOLS.md) · [开发与测试](docs/DEVELOPMENT.md) · [单文件打包](docs/PACKAGING.md) · [架构](docs/ARCHITECTURE.md) · [验证范围](docs/VALIDATION.md)

DynamicX 不读取旧名称的环境变量、数据目录或配置。Minecraft **1.20.12.01 目标支持仍然保留**。Mojang / Microsoft 的原版资源不随源码、构建产物或世界导出分发；用户显式启用的 Addon 按其授权随世界打包。本项目不是 Mojang 或 Microsoft 官方产品。
