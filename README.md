# MCBuild MCP

面向 AI 建造的 Minecraft Bedrock 工作台：Rust 几何 / NBT 引擎、TypeScript MCP 服务、官方材质 WebUI。**55 个 MCP 工具**，本机运行，不需要 API Key。

## 启动

需要 Node.js 22+、Rust stable、npm，以及自己提供的 Minecraft 官方资源。Termux 可直接编译。

```sh
npm ci
npm run build
npm start
```

打开 **http://127.0.0.1:4173**。WebUI 只用于预览、标记和只读检查。项目创建、建造、编辑、模拟和导出全部由 LLM 通过 MCP 完成。桌面只保留可收起的右侧栏，预览中不显示占位网格。

开发模式：`npm run dev` 启动服务，另开终端执行 `npm run dev:web`。Vite 使用 `127.0.0.1:5173`，代理 `/api` 到服务端。

## MCP 接入

先执行 `npm run build`，在 MCP 客户端中配置以下 stdio 服务。将路径改为本机项目的绝对路径；当前工作目录不影响资源定位。

```json
{
  "mcpServers": {
    "mcbuild": {
      "command": "node",
      "args": ["/absolute/path/mcbuild-mcp/apps/server/dist/index.js", "--stdio"]
    }
  }
}
```

`node scripts/mcp-config.mjs` 会输出适用于当前目录的完整配置。不要直接使用 `npm run mcp` 作为 MCP 命令，因为 npm 自身的输出可能影响某些 stdio 客户端。服务日志始终写入 stderr。

stdio 会自动启动 WebUI；如果同一工作目录的服务已经在运行，会连接该服务。这样 MCP 修改和浏览器预览使用同一份项目、历史和用户标记。

推荐给 LLM 的任务说明：

> 先调用 resource_versions；除非我明确指定其他版本，project_create 省略 version 使用最新支持版本。若我指定旧版，保持该版本，从现有官方分层资源自适应取用。用 resource_search {projectId} 查询该项目可用方块。先确定建筑分区和材料，以 block_batch、shape_*、terrain_* 与 region_stack 分批建造。通过 project_preview 让我检查，导出前执行 project_validate。只有在对话中得到我明确授权后才能使用实体。不要把 dry_run 的子集结果当作官方游戏验证。

## 官方资源与版本

支持的目标配置：**1.26.0.2**、**1.20.12.01**。最新推荐版本为 **1.26.0.2**；LLM 创建项目时可指定 `version`，省略即采用最新版。只有用户明确要求其他版本时才应选旧版。项目目标版本与资源来源版本分开：一套官方分层资源可以服务多个目标版本，无需逐版本存储副本。

- 默认识别 `MinecraftBE-Resources/resource_packs`，对应本仓库已有的 `Minecraft_1.26.0.2.apk`。
- 也可直接放置官方 APK；启动时只在现有资源无法覆盖目标版本时提取所需资源。多个项目版本共用已解包目录。
- `resource_import {version,path}` 注册官方 APK / ZIP / 已解包目录，`version` 表示真实来源版本。按文件大小与修改时间复用未变化的已提取 APK；更新后替换服务自身创建的旧提取目录，不删除用户原始资源。
- 现有 **1.26.0.2** APK 已包含 `vanilla`、`vanilla_1.20.0`、`vanilla_1.20.10` 等历史层。**1.20.12.01 项目可直接建造、预览与导出，无需额外旧版资源包**；新版层中的 `copper_bulb`、`pale_oak_planks` 等不会开放给旧版项目。
- 以项目版本和各层 manifest 的最低版本选择 `vanilla` 层，再合并 `blocks.json` 与 `terrain_texture.json`。同一个实际贴图文件使用相同 URL 和缓存，不按项目版本复制。支持 PNG 与无损 TGA→PNG 转换。像素来自原始资源，不生成替代贴图，不用色块代替方块。
- 普通方块、原木轴向、楼梯和半砖等有预览支持。箱子、旗帜等特殊实体式渲染模型若未解析完整会明确报告；NBT 与导出功能不受预览限制影响。

`resource_versions` 返回目标 `version`、实际来源 `resourceVersion`、`resourceMode`（exact / shared / missing）、`recommended` 与资源可用状态；`project_create` 和 `project_context` 返回 `versionInfo`。`resource_search` / `resource_block` 提供 `projectId` 后自动采用项目版本，无需重复填写 `version`，并只合并兼容的已启用 Addon。查询结果分别返回目标版本和来源版本。来源相同不改变项目的可用方块、Addon 最低版本检查或导出目标。用户若主动提供了匹配目标版本的独立资源，则优先使用；未提供时自动共享可覆盖目标的分层源。

例如创建 `{name:"旧版小屋",version:"1.20.12.01"}` 后，服务返回 `version:"1.20.12.01"`、`resourceVersion:"1.26.0.2"`、`resourceMode:"shared"`。使用的是现有官方资源的历史层；导出的结构调色板与世界元数据仍采用 1.20.12.01。

方块的 `available` 与是否能渲染分开：`true` 表示 ID 在该版本官方目录（或兼容启用的 Addon）中，`false` 表示不在可用目录中，`null` 表示没有可覆盖目标版本的资源而无法确认。来源的基础 manifest 和版本层决定覆盖范围；缺少历史分层的任意平铺包不会被当成完整旧版目录。批量建造、地形、区域复制、结构导入与资产实例化在保存前检查新方块；不可用或无法确认时整体失败。缺少箱子、旗帜等特殊模型贴图不会阻止合法 ID 的使用。已有项目仍可检查、删除问题方块；`project_validate` 返回 `unavailableBlocks` 和 `unknownBlocks`，导出前也检查 ID。此检查不能代替完整游戏状态注册表。

Mojang / Microsoft 的原版资源不包含在源码、npm 包或 Git 提交中，也不会写入导出世界；用户显式启用的 Addon 文件会随世界打包。请自行提供拥有使用权的官方文件。本项目不是 Mojang 或 Microsoft 官方产品。

## 建造与数据

坐标为 Minecraft `x,y,z`，长方体范围包含两端。项目采用稀疏方块模型；支持最多 100 万个方块，单次区域体积最多 400 万格。大建筑按楼层、区块或模块拆分，避免一次传递巨大 JSON。

- 方块设置、批处理、填充、替换和状态更新。
- 选区复制、移动、旋转、镜像、堆叠和清空。旋转同时更新常见 Bedrock 朝向、柱轴、楼梯和旗帜方向状态。
- 长方体、球体、圆柱、直线、拱门、高度图和确定性噪声地形。
- 自动原子保存、20 步撤销 / 重做、命名检查点。
- 方块实体 NBT 保留类型；支持告示牌文字、旗帜图案、箱子物品、命令方块。

NBT 采用显式类型，避免损失 `byte` / `short` / `long` 精度：

```json
{
  "CustomName": {"type":"string","value":"仓库"},
  "Items": {"type":"list","value":[
    {"type":"compound","value":{
      "Name":{"type":"string","value":"minecraft:diamond"},
      "Count":{"type":"byte","value":16},
      "Slot":{"type":"byte","value":0},
      "Damage":{"type":"short","value":0}
    }}
  ]}
}
```

`long` 和 `longArray` 可以使用十进制字符串表示超出 JavaScript 安全整数范围的值。

## WebUI 与 AI 协作

界面为人类提供预览与反馈，不提供材料选择、填充、建造控制台、NBT 编辑或强制授权按钮。

- 单方块标记、点击两个角点形成选区、文字修改意见；LLM 通过 `annotation` 或 `project_context` 读取。
- 多项目切换，分别保存进度与标记。常驻版本显示框随项目更新，展示推荐状态与官方资源状态；版本由 LLM 创建项目时确定，界面只读。
- 项目资产库和全局资产库；LLM 通过 `asset_library` 保存、查询、旋转 / 镜像 / 偏移复用建筑模块，保留 NBT。
- 已启用 Addons 列表；`addon_manage` 导入本地目录、`.mcpack`、`.mcaddon` 并按项目启用。根据 `min_engine_version` 筛选目标版本可用的扩展，不兼容包无法启用；历史记录中的不兼容包显示停用原因，不参与材质查询或世界打包。支持带贴图的 cube 方块与可解析状态条件；复杂自定义几何和 Molang 明确报告限制。导出世界会附带启用的用户 Addon 原文件及 UUID 绑定。
- 参考图上传与并排 / 透明叠加对照。LLM 可通过 `reference_image` 附加本地图像，`project_context` 读取链接。
- 点击方块只读检查状态与有类型 NBT。
- 自定义项目与参考图选择器支持方向键、Home / End、Enter、Escape、Tab 和文字定位。侧栏、折叠区、参考图、消息与按钮响应用户操作并提供过渡动画；遵循系统“减少动态效果”设置。
- 无 WebGL 的浏览器自动切换官方纹理等距预览，支持缩放、平移、旋转视角、剖层与选取；部分非立方体几何简化，最多显示 40000 个表面方块，界面明确提示。

## 实体授权

**使用实体前，LLM 必须通过对话获得用户明确授权，不得自行假定用户已授权。** 此规则写入 MCP 服务 instructions、实体工具描述、结果提示和工作指南。

按需求采用**纯 prompt 授权**：没有授权按钮、授权令牌、有效期、`entityAuthorized` 参数或强制技术门禁。实体接口可以直接执行，授权是否已得到由 LLM 根据对话判断。`includeEntities` 默认 false，仅用于选择是否导入 / 导出实体，不是授权证明。

HTTP 仍绑定 `127.0.0.1` 并使用 Host / Origin / 会话令牌防护跨站请求；这个浏览器安全措施与实体授权无关。

## Dry-run 的实际能力

dry-run 在项目副本中执行，不会修改建筑，也不会偷偷启动 Minecraft。输出 `authoritative:false`、逐刻轨迹、命令执行记录和未支持项。

目前模拟：

- 同层红石线、15 级信号及衰减。
- 红石块、拉杆 / 按钮的外部输入序列。
- 定向中继器及 1–4 红石刻延迟（1 红石刻 = 2 游戏刻）。
- 红石灯的输入状态、脉冲 / 重复 / 连锁命令方块、链方向和条件执行。
- 命令子集：`say`、`setblock`、`fill`、`testforblock`、`execute if/unless block ... run ...`。支持绝对和 `~` 相对坐标。

**不是完整 Bedrock 仿真器**：活塞、观察者、比较器、红石火把、坡面布线、中继器侧锁、强弱充能、液体、实体 AI、随机刻、区块加载、复杂命令语法等不受支持。识别到这些行为会报告 `incomplete`；即使 `completed` 也只表示子集运行结束，不表示游戏逻辑已获证明。脉冲按钮不会自动复位，应通过 inputs 指定断电刻。单次最多 1200 刻，命令执行最多 10000 次。

大型红石机器和完整命令方块组应导出到**对应版本的官方 Minecraft** 中最终验收。这个工作区没有运行官方 Bedrock 游戏引擎。

## 导出和兼容边界

- `.mcstructure`：Bedrock 格式版本 1、小端未压缩 NBT，调色板、状态、双索引数组和方块实体数据；支持导入、坐标偏移、授权实体。
- `.mcworld`：真正包含原生 LevelDB 日志 / MANIFEST / CURRENT、v9 调色板子区块、方块实体、授权实体 actor 记录、`level.dat`、名称和结构备份的 ZIP。不是把 `.mcstructure` 改后缀。
- 世界高度限定 `-64..319`，最多 4096 个占用区块。世界按稀疏区块导出；总边界超过 400 万格时省略额外的 `.mcstructure` 备份，完整方块仍保存在世界数据库和项目 JSON。单独导出 `.mcstructure` 时需将超大范围分区导出。建筑较高或坐标不合适时可先 `region_move`。
- **目前为单层方块模型**，不支持独立的第二层流体 / 含水方块；导入不能无损表达的第二层会报错，不静默丢失。
- 按目标版本资源目录检查方块 ID，但该目录不是完整的 Bedrock 方块状态注册表；未列入目录的 ID 不开放建造。已列入 ID 的任意 state 组合也不保证被游戏接受，最终由目标游戏确认。
- 所有导出都需要在目标 Minecraft 版本做导入与游戏行为验收，本地格式测试不能代替官方运行时。

## 测试

```sh
npm test
npm run typecheck
npm run build
```

测试覆盖 Rust 几何 / NBT、逻辑子集、实体 prompt 授权策略与默认导出行为、LevelDB CRC32C / 日志分片、子区块顺序、TGA 像素保真，以及 MCP 与 HTTP 的完整调用。浏览器测试使用现有 Playwright / amv-playwright：先 `npm start`，再 `npm run test:browser`。测试不会下载浏览器。

详细工具表见 [docs/TOOLS.md](docs/TOOLS.md)，架构见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，实际验证范围见 [docs/VALIDATION.md](docs/VALIDATION.md)。

## 配置

| 环境变量 | 默认 | 用途 |
| --- | --- | --- |
| `MCBUILD_ROOT` | 从入口路径推导项目根目录 | 源码和前端构建位置 |
| `MCBUILD_DATA` | `<root>/.mcbuild` | 项目、历史、导出和资源缓存 |
| `MCBUILD_RESOURCES` | `<root>/MinecraftBE-Resources` | 默认官方资源目录 |
| `MCBUILD_ENGINE` | `target/release/mcbuild-engine`，再回退 debug | Rust 可执行文件 |
| `MCBUILD_PORT` | `4173` | 本机 HTTP 端口 |

持久数据位于 `.mcbuild`，已被 Git 忽略。不要删除该目录，除非确实要清除项目和导出文件。
