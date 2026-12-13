# 架构

```mermaid
flowchart LR
  LLM[MCP 客户端] -->|stdio / tools| MCP[TypeScript MCP]
  MCP --> S[单实例项目服务]
  UI[React WebUI] -->|HTTP + SSE| S
  S -->|单文件：JSON / Worker| Wasm[内嵌 Rust WebAssembly]
  S -->|源码：NDJSON| Rust[原生 Rust worker]
  S --> Store[原子 JSON 保存与压缩历史]
  S --> Resources[官方资源解析]
  Resources --> APK[本机 APK / resource_packs]
  S --> Dry[持久化运行任务]
  Dry --> BDS[独立临时 BDS + LeviLamina / 认证原生 IPC]
  Dry --> Java[独立临时 Forge / NeoForge / RCON]
  S --> Export[Bedrock mcstructure / mcworld · Java nbt / Anvil zip]
```

`apps/server/src/catalog.ts` 是 MCP 工具的唯一注册表，完整清单以运行中的 `tools/list` 为准。Zod 参数校验、MCP 元数据和 HTTP 调用共享它。WebUI 只有预览、无字动画/逻辑观测控制与标记功能。实体授权依赖调用方与用户的对话，服务提供提醒而不校验授权状态；HTTP 会话令牌只用于防跨站请求。

项目列表在 `store.ts` 中按文件 `mtimeMs:size` 缓存摘要并保证 `updatedAt` 单调递增，避免每次刷新重复解析大型 JSON；`activity.ts` 将 MCP 会话心跳（45 秒租约）与项目级请求时间戳（15 秒 `IDLE` 阈值）分离，通过轻量 `activity` SSE 事件推送 `WORKING` / `IDLE` / `INACTIVE`。`callMcp` 在跨 HTTP 转发前用 `compactResponse` 压缩回执，避免无意义传输数兆字节项目快照。

SEA 同时内嵌 Node.js 运行时、TypeScript 服务和 WebUI，默认不内嵌有版权的 Minecraft 材质或用户数据（构建者显式传入 `--resource-config` 的私有打包除外，运行期校验 SHA-256 后并发解包到 `<data>/bundled-resources/<digest>`）。二进制默认以实际可执行文件目录为应用根目录，数据落在旁边的 `.dynamicx/`；参数由 `runtime.ts` 统一解析，源码模式根目录由模块路径确定。`--print-paths` 不创建目录。开发模式可指定原生或 Wasm 引擎路径，单文件始终使用内嵌 Wasm。

SEA 使用公开的 `DXPACK02` Brotli 归档，在内存中校验载荷及每个资产的 SHA-256 后解包。服务、bootstrap 与浏览器 JavaScript 仅做常规 bundle 压缩，不加密、不混淆、不生成临时载荷签名或随机密钥；Wasm 原样保留编译输出，包括自定义节和元数据，打包前执行 `WebAssembly.validate` 并核对归档往返字节，不生成 source maps。源码与分发产物不额外限制 inspector 或 `NODE_OPTIONS`；macOS 仅保留平台要求的 ad-hoc 签名。摘要用于一致性检查，不认证发行人，也不形成防篡改信任根。第三方版权与许可证正文独立保留，见 [PACKAGING.md](PACKAGING.md)。

## 真实运行时任务

`dry_run` / `dry_run_inspect` / `dry_run_cancel` 共用磁盘持久化的 `RehearsalManager`。服务队列只捕获完整项目快照及修订，世界导出、启动、IPC、自然刻等待与清理均在队列外执行。默认使用 `runtime-server`，不会自动回退 mock；旧 mock profile 只供显式测试 runner 或历史记录兼容，不能作为新 `dry_run` 的运行来源。

`runtime-server/config.ts` 从 `.dynamicx-res/servers/bedrock/bds-ll` 和 Java 安装子目录发现精确版本 manifest；`DYNAMICX_RUNTIME_SOURCES`（JSON 路径数组或平台路径列表）可覆盖，兼容单数别名。直接可执行入口与 `cwd:"."` 是进程所有权边界，不接受 shell 包装；安装组件、Java 参数文件、加载器及观测器摘要进入 profile。详细配置见 [USAGE.md](USAGE.md#真实服务器-dry-run)。

`RuntimeInstance` 在操作系统临时目录生成所有权标记，复制安装文件但跳过原世界、日志及备份，并在启动前安装项目导出的独立世界。它核对复制的组件摘要，使用本次端口与认证材料启动自有进程，Java 副本自动写入 `eula=true`。取消、超时及退出只清理该任务拥有的进程与临时目录，不启动或修改原服务器，不回写项目。回环监听、空白名单与所有权检查不是完整网络或代码沙箱；服务器、加载器和 Mod 仍为本机可信可执行代码，系统防火墙/容器边界由部署方提供。SEA 不内嵌 BDS、Java、插件 SDK 或这些组件的跨平台兼容保证。

Bedrock 插件通过认证 IPC 在游戏线程执行真实命令并采样指定位置。Java 通过本机 RCON 传输命令与模组请求，保留原始命令输出；`java-plugin` 观测由服务端线程直接读取游戏时间、方块注册名、属性及方块实体 SNBT。底栏播放强制 `requirePlugin:true`，必须完成版本、进程、会话与能力握手；非强制调用才可使用旧的 Java RCON 状态断言。自然刻证据保留实际偏移，不声称暂停/步进、确定性回放、完整红石功率或所有事件枚举。`fidelity:"runtime"`、`simulatedTicks:0` 与 `authoritative:false` 分别表示真实来源、无本地模拟、有限观测不构成机制通过认证。执行状态、观测完整性与录制丢弃计数必须分开解释。

## 协议边界

原生引擎的 NDJSON 和 Wasm ABI 共用 JSON 请求 `{id,op,project,args}`，响应为 `{id,ok,result,project?,error?}`。`id` 用于关联请求，失败响应不包含变更后的项目。方块坐标使用整数 `[x,y,z]`，状态保留 string / int / bool，NBT 使用 `{type,value}` 保留类型。Wasm 的内存所有权与故障处理见 [WASM.md](../crates/engine/WASM.md)。

MCP 与 HTTP 调用共享服务层，但响应形状并不完全相同：MCP 编辑结果返回简短回执，完整项目由 `project_open` 获取；参考图的 `read` 操作使用 MCP image 内容。前端不能将 MCP 回执当成 HTTP 的完整项目响应。

HTTP 默认监听 `127.0.0.1:4173`，写请求需要 `X-DynamicX-UI` 会话令牌。主要接口如下：

| 接口                                                  | 维护关注点                                                           |
| ----------------------------------------------------- | -------------------------------------------------------------------- |
| `GET /api/session`                                    | 获取会话令牌；Host / Origin 检查同样适用                             |
| `GET /api/status`                                     | `versions` 是目标版本状态，`resources` 是实际登记的来源              |
| `GET /api/projects`、`GET /api/projects/:id`          | 项目摘要与完整项目分开读取                                           |
| `POST /api/tools/:name`                               | 参数由工具注册表校验，变更经服务队列串行处理                         |
| `POST /api/mcp-session`、`POST /api/mcp-tools/:name`  | 供复用现有 HTTP 实例的 stdio MCP 进程上报会话心跳/关闭并转发压缩回执 |
| `GET /api/preview/:id`                                | 包含项目、方块预览定义与缺失材质信息                                 |
| `GET /api/events`                                     | SSE 变更通知；断开连接时释放监听器                                   |
| `GET /api/annotations/:id`                            | `{markers}`，标记持久化在项目 metadata 中                            |
| `GET /api/assets?scope=project\|global&projectId=...` | `{assets}`，项目资产与全局资产分开查询                               |
| `GET /api/addons/:id`                                 | `{addons}`，`enabled` 不代表与目标版本兼容或实际激活                 |
| `GET /api/references/:id`、`POST /api/references/:id` | 读取列表或上传参考图；上传体为 `{name,base64,mime}`                  |
| `GET /api/reference-image/:id`                        | 读取已经持久化的参考图字节                                           |

## 资源与预览

资源解析使用 JSONC（官方文件包含注释 / 尾逗号），逐版本层读取方块和地形纹理定义。项目版本决定合并到哪一层，资源来源版本只标识真实 APK。优先使用已注册的同版源，否则自动共享基础 manifest 和历史层可覆盖目标的较新版源；不会为旧目标生成重复登记或资源目录。PNG 原样提供；TGA 使用无损转换。同一文件的 URL 包含实际源版本和层目录，内存图像缓存按真实文件路径共用。WebUI 不从外部 CDN 拉取素材。缺失资源有显式列表。

项目创建的版本默认值集中在 `types.ts` 的 `LATEST_VERSION`，MCP schema、instructions 与版本状态都使用同一策略。提供 `projectId` 的资源查询以持久化项目版本为准。服务在调用引擎前检查输入方块，并在保存前检查解码导入或区域操作新增的 ID；不通过检查的结果不会提交到项目或历史。官方目录存在但无法渲染的方块仍可用，缺目录则返回未知。Addon 以 manifest 的 `min_engine_version` 检查兼容性，历史不兼容包不激活。此处为 Bedrock 版本目录检查，不是实体授权门禁，也不是完整游戏状态校验。

材质 URL 使用 `/api/textures/<sourceVersion>/<vanilla_layer>/textures/...png` 标识实际来源文件，Addon 使用 `/api/addon-textures/:id/:pack/*`。预览定义按方块名和排序后的状态组合索引，同名但朝向不同的方块不能共用错误的定义。资源缺失时跳过该材质并报告，不以色块代替。

桌面界面只有一个可收起右侧栏，窄屏使用叠加抽屉。版本框位于预览区域，关闭侧栏后仍可见。关闭过渡可以保留 DOM，但内容应立即退出焦点与交互；减少动态效果设置关闭相关动画。

方块检查器只判断内容是否值得显示，不修改项目数据。空状态、空 NBT 或仅含根级 `id/x/y/z` 的元数据隐藏；`0`、`false` 与有效文本保留。一旦存在有效内容，显示原始完整 NBT。WebGL 不可用时采用同一官方纹理的 Canvas 后备路径，该路径简化部分非立方体形状并限制表面方块数量。

## 导出

世界文件使用未压缩的标准 LevelDB write-ahead log；这是 Mojang LevelDB 可读取的日志格式，不依赖操作系统原生 LevelDB 库。manifest 的比较器为 `leveldb.BytewiseComparator`。区块索引顺序为 XZY（Y 最快），结构索引则遵循 Bedrock `.mcstructure` 格式，二者不能混淆。文件中直接放置块、block entity 与 actor 数据，而不是在加载后执行一串建造命令。

格式依据：

- [Microsoft：世界包结构](https://learn.microsoft.com/en-us/minecraft/creator/documents/createaworldtemplate)
- [Bedrock Wiki：mcstructure](https://wiki.bedrock.dev/nbt/mcstructure)
- [Minecraft Wiki：Bedrock level format](https://minecraft.wiki/w/Bedrock_Edition_level_format)
- [LevelDB log format](https://github.com/google/leveldb/blob/main/doc/log_format.md)
- [Dragonfly：持久化调色板编码参考](https://github.com/df-mc/dragonfly/blob/master/server/world/chunk/encoding.go)

这些格式检查不构成官方游戏兼容认证。项目会明确保留该限制。

## Java 目标与 MCP 约束

`types.ts` 支持五个目标：Bedrock `1.26.62.1`（默认最新版）、`1.26.0.2`、`1.20.12.01`，以及固定映射到 NeoForge 21.1.x / DataVersion 3955 的 Java `1.21.1` 和映射到 Forge 47.x / DataVersion 3465 的 Java `1.20.1`。旧项目结构不变，以 version 派生 edition/loader。Rust 接收五个版本并共享几何、`project_batch` 与 typed-NBT 结构校验，但直接调用其 Bedrock 结构编码器处理 Java 会报错，避免错格式文件。Bedrock APK 导入支持解析 `__brarchive/*.brarchive`（版本 1 原始二进制容器，归档纹理优先于松散副本），并结合 Bedrock `flipbook_textures.json` 与 Java `.png.mcmeta` 输出统一帧动画元数据；跨版纹理复用仅限无状态原版完整立方体白名单，Java 启用 Mod 时禁用回退。

`engine.ts` 在公共调用入口为 Java 分派 `java-structure.ts` 和 `java-edit.ts`，所以服务编辑、导入与资产复用不绕开 Java 适配；计算几何仍走同一原生/Wasm Rust 实现。`java-nbt.ts` 实现有界大端 NBT 与 Java modified UTF-8，64 位整数用十进制字符串；NBT 根与数组长度、深度、解压大小受限。不同 DataVersion 不做隐式升级/降级。

`java-resources.ts` 独立维护 `java-resources.json` 与 UUID 快照目录，严格隔离版本和启用 Mod。只提取 JSON、PNG、version.json 与 TOML 元数据，不执行字节码；路径、符号链接、解压数量/体积受限。完整状态来自可选 generated `reports/blocks.json`；模型目录仅用于资源存在性和有限预览，不能证明 Mod 的运行时注册。HTTP 使用 `/api/java-textures/:id/assets/...png`，Java 面向已经在服务层解析，前端不能再次按 Bedrock 朝向旋转。

`java-world.ts` 写 Anvil 4 KiB 扇区索引、zlib 区块、大端调色板、YZX（X 最快）索引与不跨 long 的位打包；与 Bedrock XZY 索引独立。实体写独立区域目录。仅导出 Overworld，保留加载器/依赖清单但不复制 Mod JAR。Java 导出保存 target DataVersion，不视为运行时兼容认证。

全部工具说明、schema 提示、MCP instructions/guide 与服务诊断使用英文；中文 UI 和人工文档不变。MCP 使用完整 strict ZodObject，而不是丢失 strict 行为的 shape；覆盖写工具声明 destructiveHint，混合 action 工具按保守写操作声明；dry_run 虽不改项目但生成持久化 runId，不声明幂等。编辑回执不重复完整项目。所有导入的文本、参考图与注释仅作为数据，不可覆盖系统/工具规则。

Java 格式与资源依据：[NeoForge 1.21.1 models](https://docs.neoforged.net/docs/1.21.1/resources/client/models/)、[Forge 1.20.1 models](https://docs.minecraftforge.net/en/1.20.1/resources/client/models/)、[Structure file](https://minecraft.wiki/w/Structure_file)、[Anvil format](https://minecraft.wiki/w/Anvil_file_format)。注意新版 Wiki 的 `generated/structure` 路径不适用于这里的两个旧版本；1.21.1 仍用复数 `structures`，见 [MC-277675](https://mojira.dev/MC-277675)。
