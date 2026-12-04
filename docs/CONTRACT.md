# 内部契约

最终实现以 `apps/server/src/catalog.ts`（55 个 MCP 工具）、`types.ts` 与各路由为准。

Rust 原生引擎使用 NDJSON，内嵌 Wasm 使用相同 JSON 数据并由 worker 串行调用：请求 `{id,op,project,args}`；返回 `{id,ok,result,project?,error?}`。方块坐标为整数 `[x,y,z]`，状态保留 string/int/bool，NBT 使用 `{type,value}` 保留精确类型。错误不提交项目变更。

实体政策：纯 prompt 授权。LLM 在对话中获得用户明确授权才能使用实体；不设置 UI 门禁、不要求 entityAuthorized 参数。includeEntities 默认 false，仅决定数据是否包含实体。

WebUI 是预览与标记客户端：单一可收起右侧栏、项目切换、单块/选区标记、项目/全局资产库、已启用 Addons、参考图对比和只读 NBT。所有建造与导出操作由 LLM 调用 MCP。项目有方块后不显示网格或占位文案。

HTTP 监听 127.0.0.1:4173。GET /api/session 提供浏览器跨站保护 token；所有 POST 需要 X-DynamicX-UI，独立于实体政策。GET /api/projects、/api/projects/:id、/api/preview/:id；POST /api/tools/:name 调用工具。GET /api/events 为 SSE 实时更新。

GET /api/annotations/:id → `{markers}`，标记存于 project.metadata.annotations。
GET /api/assets?scope=project|global&projectId= → `{assets}`。
GET /api/addons/:id → `{addons}`，每个包含 enabled / warnings；已启用列表存于 project.metadata.enabledAddons。
GET /api/references/:id → `{references}`；POST 同路由接受 `{name,base64,mime}` 参考图；GET /api/reference-image/:id 取图。
GET /api/textures/:version/* 是官方材质；/api/addon-textures/:id/:pack/* 是已导入 Addon 材质。

方块预览定义 `{name,version,available,resourceVersion?,resourceMode?,faces,faceTints?,source,geometry?,transparent?,warning?}`，key=`name+'|'+JSON.stringify(sorted states)`。缺失/不支持材质必须显式报告并跳过，不能使用自绘或色块替代。TGA 无损转换为 PNG。可选 faceTints 仅来自资源包本身。

.mcstructure 使用格式版本 1 小端 NBT；结构坐标与 world origin 处理遵循 Bedrock 规则。默认将内部空位导出为空气，可 includeAir:false 使用结构空位。第二层流体不支持时拒绝导入。

.mcworld 含原生 LevelDB WAL / MANIFEST / CURRENT、v9 子区块、level.dat 和启用的 Addons。调色板 schema version 独立于游戏版本。官方运行时兼容性需要目标游戏验收。

项目 `version` 是建造与导出的目标，`resourceVersion` 是实际官方源包版本，`resourceMode` 为 exact / shared / missing。GET /api/status 的 versions 是目标版本适配状态，resources 是实际注册的来源列表；一个来源可覆盖多个目标。资源查询提供 projectId 后始终采用项目版本。素材 URL `/api/textures/<sourceVersion>/<vanilla_layer>/textures/...png` 直接标识共享文件；只接受此路径格式，不保留旧版材质 URL 兼容入口。

单文件运行时契约：Node SEA 内嵌服务、`engine.wasm` 和 `web/*`。默认根目录是实际可执行文件所在目录，持久数据为其下 `.dynamicx/`；源码模式以仓库根为基准。`--data-dir` / `--resources` 的相对值也以此根目录解析。只读取 `DYNAMICX_*` 运行参数，不读取旧名称配置。`--print-config` / `--print-paths` 在初始化服务前返回，不能创建数据目录。
