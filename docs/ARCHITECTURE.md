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

`apps/server/src/catalog.ts` 是 55 个工具的唯一注册表。Zod 参数校验、MCP 元数据和 HTTP 调用共享它。WebUI 只有预览与标记功能。实体授权依赖调用方与用户的对话，服务提供提醒而不校验授权状态；HTTP 会话令牌只用于防跨站请求。

Rust 核心是无文件访问需求的纯计算模块。单文件分发使用 Node SEA 内嵌的 Wasm，放在 worker_threads 中执行；源码开发默认使用原生 NDJSON worker。两种入口共用 Rust 操作实现与 JSON 协议，编辑成功后返回新项目，失败不修改已有数据。服务层串行处理变更，确保同一建筑不会被交错覆盖。相同应用目录、数据目录与端口的 MCP 客户端复用一个 HTTP 服务；输出协议与日志分开。

项目保存使用临时文件与 rename；撤销快照使用 gzip，保留 20 步。大项目的全量 JSON 传递和快照会增加内存与 CPU 开销，操作体积和载荷限制用于控制资源消耗。允许的最大规模不代表设备能够流畅预览的规模。

SEA 同时内嵌 Node.js 运行时、TypeScript 服务和 WebUI，不内嵌有版权的 Minecraft 材质或用户数据。二进制默认以实际可执行文件目录为应用根目录，数据落在旁边的 `.dynamicx/`；参数由 `runtime.ts` 统一解析，源码模式根目录由模块路径确定。`--print-paths` 不创建目录。开发模式可指定原生或 Wasm 引擎路径，单文件始终使用内嵌 Wasm。

SEA 载荷在构建时通过 AES-256-GCM 加密，启动时在内存中解包，校验临时 Ed25519 签名与摘要。签名私钥不落盘，解密所需材料随可执行文件内嵌；这提供载荷完整性检查和分析成本提升，不提供外部发行人身份认证。服务、bootstrap 与浏览器 JavaScript bundle 经混淆，包含打包进来的 npm 依赖；独立的 Three.js vendor chunk 仅压缩。Wasm 全部自定义节被剥离，不生成 source maps；第三方版权与许可证正文独立保留。源码开发保留正常调试能力。保护格式与第三方许可保留要求见 [PACKAGING.md](PACKAGING.md)。

## 协议边界

原生引擎的 NDJSON 和 Wasm ABI 共用 JSON 请求 `{id,op,project,args}`，响应为 `{id,ok,result,project?,error?}`。`id` 用于关联请求，失败响应不包含变更后的项目。方块坐标使用整数 `[x,y,z]`，状态保留 string / int / bool，NBT 使用 `{type,value}` 保留类型。Wasm 的内存所有权与故障处理见 [WASM.md](../crates/engine/WASM.md)。

MCP 与 HTTP 调用共享服务层，但响应形状并不完全相同：MCP 编辑结果返回简短回执，完整项目由 `project_open` 获取；参考图的 `read` 操作使用 MCP image 内容。前端不能将 MCP 回执当成 HTTP 的完整项目响应。

HTTP 默认监听 `127.0.0.1:4173`，写请求需要 `X-DynamicX-UI` 会话令牌。主要接口如下：

| 接口 | 维护关注点 |
| --- | --- |
| `GET /api/session` | 获取会话令牌；Host / Origin 检查同样适用 |
| `GET /api/status` | `versions` 是目标版本状态，`resources` 是实际登记的来源 |
| `GET /api/projects`、`GET /api/projects/:id` | 项目摘要与完整项目分开读取 |
| `POST /api/tools/:name` | 参数由工具注册表校验，变更经服务队列串行处理 |
| `GET /api/preview/:id` | 包含项目、方块预览定义与缺失材质信息 |
| `GET /api/events` | SSE 变更通知；断开连接时释放监听器 |
| `GET /api/annotations/:id` | `{markers}`，标记持久化在项目 metadata 中 |
| `GET /api/assets?scope=project\|global&projectId=...` | `{assets}`，项目资产与全局资产分开查询 |
| `GET /api/addons/:id` | `{addons}`，`enabled` 不代表与目标版本兼容或实际激活 |
| `GET /api/references/:id`、`POST /api/references/:id` | 读取列表或上传参考图；上传体为 `{name,base64,mime}` |
| `GET /api/reference-image/:id` | 读取已经持久化的参考图字节 |

## 资源与预览

资源解析使用 JSONC（官方文件包含注释 / 尾逗号），逐版本层读取方块和地形纹理定义。项目版本决定合并到哪一层，资源来源版本只标识真实 APK。优先使用已注册的同版源，否则自动共享基础 manifest 和历史层可覆盖目标的较新版源；不会为旧目标生成重复登记或资源目录。PNG 原样提供；TGA 使用无损转换。同一文件的 URL 包含实际源版本和层目录，内存图像缓存按真实文件路径共用。WebUI 不从外部 CDN 拉取素材。缺失资源有显式列表。

项目创建的版本默认值集中在 `types.ts` 的 `LATEST_VERSION`，MCP schema、instructions 与版本状态都使用同一策略。提供 `projectId` 的资源查询以持久化项目版本为准。服务在调用引擎前检查输入方块，并在保存前检查解码导入或区域操作新增的 ID；不通过检查的结果不会提交到项目或历史。官方目录存在但无法渲染的方块仍可用，缺目录则返回未知。Addon 以 manifest 的 `min_engine_version` 检查兼容性，历史不兼容包不激活。此处为版本目录检查，不是实体授权门禁，也不是完整游戏状态校验。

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
