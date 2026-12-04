# 架构

```mermaid
flowchart LR
  LLM[MCP 客户端] -->|stdio / 55 tools| MCP[TypeScript MCP]
  MCP --> S[单实例项目服务]
  UI[React WebUI] -->|HTTP + SSE| S
  S -->|单文件：JSON / Worker| Wasm[内嵌 Rust WebAssembly]
  S -->|源码：NDJSON| Rust[原生 Rust worker]
  S --> Store[原子 JSON 保存与压缩历史]
  S --> Resources[官方资源解析]
  Resources --> APK[本机 APK / resource_packs]
  S --> Dry[隔离的逻辑子集]
  S --> Export[mcstructure / mcworld]
```

`apps/server/src/catalog.ts` 是 55 个工具的唯一注册表。Zod 参数校验、MCP 元数据和 HTTP 调用共享它。WebUI 只有预览与标记功能。实体授权只通过对话确认，MCP 提示词提醒 LLM 获得用户明确授权，不存在强制门禁。

Rust 核心是无文件访问需求的纯计算模块。单文件分发使用 Node SEA 内嵌的 Wasm，放在 worker_threads 中执行；源码开发默认使用原生 NDJSON worker。两种入口共用 Rust 操作实现与 JSON 协议，请求包含操作、参数与项目，成功后返回新项目，失败不修改已有数据。服务层串行处理变更，确保同一建筑不会被交错覆盖。所有 MCP 客户端使用同一个 HTTP 服务；输出协议与日志分开。

项目保存使用临时文件与 rename；撤销快照使用 gzip，保留 20 步。大项目的全量 JSON 传递和快照有成本，后续可升级为分块存储 / 变更集，目前已通过操作体积和载荷限制控制内存。不要把最大上限当作每台手机都能流畅预览的性能承诺。

SEA 同时内嵌 Node.js 运行时、TypeScript 服务和 WebUI，不内嵌有版权的 Minecraft 材质或用户数据。二进制默认以实际可执行文件目录为应用根目录，数据落在旁边的 `.dynamicx/`；参数由 `runtime.ts` 统一解析，源码模式根目录由模块路径确定。`--print-paths` 不创建目录。开发模式可指定原生或 Wasm 引擎路径，单文件始终使用内嵌 Wasm。

资源解析使用 JSONC（官方文件包含注释 / 尾逗号），逐版本层读取方块和地形纹理定义。项目版本决定合并到哪一层，资源来源版本只标识真实 APK。优先使用已注册的同版源，否则自动共享基础 manifest 和历史层可覆盖目标的较新版源；不会为旧目标生成重复登记或资源目录。PNG 原样提供；TGA 使用无损转换。同一文件的 URL 包含实际源版本和层目录，内存图像缓存按真实文件路径共用。WebUI 不从外部 CDN 拉取素材。缺失资源有显式列表。

项目创建的版本默认值集中在 `types.ts` 的 `LATEST_VERSION`，MCP schema、instructions 与版本状态都使用同一策略。提供 `projectId` 的资源查询以持久化项目版本为准。服务在调用引擎前检查输入方块，并在保存前检查解码导入或区域操作新增的 ID；不通过检查的结果不会提交到项目或历史。官方目录存在但无法渲染的方块仍可用，缺目录则返回未知。Addon 以 manifest 的 `min_engine_version` 检查兼容性，历史不兼容包不激活。此处为版本目录检查，不是实体授权门禁，也不是完整游戏状态校验。

世界文件使用未压缩的标准 LevelDB write-ahead log；这是 Mojang LevelDB 可读取的日志格式，不依赖操作系统原生 LevelDB 库。manifest 的比较器为 `leveldb.BytewiseComparator`。区块索引顺序为 XZY（Y 最快），结构索引则遵循 Bedrock `.mcstructure` 格式，二者不能混淆。文件中直接放置块、block entity 与 actor 数据，而不是在加载后执行一串建造命令。

格式依据：

- [Microsoft：世界包结构](https://learn.microsoft.com/en-us/minecraft/creator/documents/createaworldtemplate)
- [Bedrock Wiki：mcstructure](https://wiki.bedrock.dev/nbt/mcstructure)
- [Minecraft Wiki：Bedrock level format](https://minecraft.wiki/w/Bedrock_Edition_level_format)
- [LevelDB log format](https://github.com/google/leveldb/blob/main/doc/log_format.md)
- [Dragonfly：持久化调色板编码参考](https://github.com/df-mc/dragonfly/blob/master/server/world/chunk/encoding.go)

这些格式检查不构成官方游戏兼容认证。项目会明确保留该限制。
