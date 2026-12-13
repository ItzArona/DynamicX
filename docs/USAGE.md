# 使用 DynamicX

## 启动与路径

单文件产物内嵌 Node.js 运行时、Rust 引擎和 WebUI；真实游戏预演另需匹配的外部专用服务器与加载器/插件，Java 项目还需要对应 Java。把产物放在有写入权限的目录，运行 `dynamicx --http`，打开 `http://127.0.0.1:4173`；Windows 可执行文件名为 `dynamicx.exe`。DynamicX HTTP 服务只监听本机回环地址。

默认目录如下：

```text
DynamicX/
├── dynamicx                 # Windows 为 dynamicx.exe
├── MinecraftBE-Resources/   # 用户提供的官方 APK / resource_packs
└── .dynamicx/               # 项目、历史、导出、参考图、资源缓存
```

`--print-paths` 输出实际解析后的路径，不创建目录。相对路径基于可执行文件所在目录；源码运行则基于仓库根目录。解析不依赖当前工作目录、HOME 或 AppData。

| 参数                                  | 用途                                           |
| ------------------------------------- | ---------------------------------------------- |
| `--http`                              | 启动本地 WebUI，默认模式                       |
| `--stdio`                             | MCP stdio 服务，同时提供 WebUI                 |
| `--port 4173`                         | HTTP 端口，允许 `1024..65535`                  |
| `--data-dir ./data`                   | 项目与持久数据位置，默认 `.dynamicx`           |
| `--resources ./MinecraftBE-Resources` | 官方资源所在目录                               |
| `--print-config`                      | 输出当前可执行文件的 MCP 配置                  |
| `--print-paths`                       | 查看实际应用根目录、数据、资源、端口与运行模式 |
| `--licenses`                          | 输出内嵌的 DynamicX 与第三方许可正文           |
| `--version` / `--help`                | 查看版本或用法                                 |

`DYNAMICX_PORT`、`DYNAMICX_DATA`、`DYNAMICX_RESOURCES` 提供对应默认值，命令行参数优先。不读取旧品牌名称的环境变量、数据或配置。

```sh
./dynamicx --http --port 4180 --data-dir ./project-data --resources ./MinecraftBE-Resources
./dynamicx --print-paths --data-dir ./project-data
```

`.dynamicx/` 包含持久数据，删除它会丢失保存的项目与导出。备份前停止实例，再复制数据目录；官方原始资源可单独备份。

移动安装位置时，把可执行文件、`.dynamicx/` 和旁边的官方资源目录一起移动。程序目录内的资源登记保存为相对路径，项目、资产、已导入 Addon 与参考图随目录保留。显式引用安装目录之外的资源使用绝对路径，需要继续保留该位置或重新导入。移动后重新运行 `--print-config` 更新 MCP 客户端中的可执行文件路径。

## 引导下载与代理

WebUI 引导按需安装官方资源和实际服务端；只有下载完成、安装器执行成功且启动文件、依赖与 manifest 检查通过，才将安装标记为就绪，不把安装器 JAR 或占位 JSON 当作完整服务器。Java 保留自动生成 `eula=true`，无需手动接受开关。安装完成并不等于游戏逻辑已验收，也不会自动启动用户的原服务器。

下载默认不强制连接 `127.0.0.1:7890`。代理优先级如下，均只影响当前进程的引导下载，不修改系统设置：

1. 显式 `DYNAMICX_PROXY_URL` 覆盖后续自动选择；支持 HTTP(S) 代理 URL，显式空值表示直连。
2. 未覆盖时先检查 `NO_PROXY` / `no_proxy`，支持主机、域名后缀、端口与 `*` 绕过。
3. 根据目标 URL 使用 `HTTPS_PROXY` / `https_proxy` 或 `HTTP_PROXY` / `http_proxy`，再回退 `ALL_PROXY` / `all_proxy`；均无配置则直连。重定向后重新检查目标地址。

取消引导任务会中止本次下载和安装器，清理本次未完成的 staging/partial 文件；不会删除用户已有安装、资源或 SDK。源站错误、摘要错误与安装失败均保留诊断，不用 mock 文件伪装安装成功。

## MCP 配置

执行 `dynamicx --print-config` 取得绝对路径配置。自定义数据、资源和端口会一起写入输出，例如 `dynamicx --print-config --data-dir ./project-data --port 4180`。也可在客户端配置中指定这些参数：

```json
{
  "mcpServers": {
    "dynamicx": {
      "command": "/absolute/path/dynamicx",
      "args": ["--stdio", "--data-dir", "./project-data", "--port", "4180"]
    }
  }
}
```

服务日志写入 stderr，stdout 保留 MCP 协议。如果同一应用目录、同一数据目录的服务已占用指定端口，stdio 客户端复用它；其他实例占用时请指定不同端口。MCP 连接结束会关闭它自己启动的服务，不应依赖浏览器标签维持实例生命周期。

维护 MCP 集成时，可从 `resource_versions` 检查资源登记，从 `project_context` 检查项目标记与资产，再用 `project_validate` 定位方块或 NBT 问题。完整参数由 `tools/list` 提供，工具职责见[工具表](TOOLS.md)。

## Bedrock：一套官方资源，多个项目目标

Bedrock 支持目标 `1.26.62.1`、`1.26.0.2` 与 `1.20.12.01`，默认最新版本 `1.26.62.1`。`project_create.version` 决定建筑与导出的目标版本，WebUI 只读显示。

默认检测 `MinecraftBE-Resources/resource_packs`、其中的官方 APK，或程序目录根下的 `<version>_v8a.apk`（如 `1.26.62.1_v8a.apk`）。也可用 `resource_import {version,path}` 导入 APK、ZIP 或已解包目录；此处 `version` 必须填写文件的**真实来源版本**。导入器支持新版 APK 中的 `.brarchive` 纹理容器（归档条目优先于同名松散副本，并通过 `extractionFormat: 2` 自动升级旧提取缓存）。资源留在本机，不会联网下载 Minecraft 材质。

`1.26.62.1` / `1.26.0.2` 官方源内包含 `vanilla`、`vanilla_1.20.0`、`vanilla_1.20.10`、`vanilla_1.26.62` 等历史层。旧项目只合并截至目标版本的层，同一个实际文件共用路径、URL 和缓存；无需另备独立旧版 APK，也不会为每个目标复制一份材质。来源大小、修改时间和提取格式版本未变化的 APK 复用已有提取结果；更新仅清理服务自己生成的旧提取目录，保留用户原始文件。

| 字段                    | 含义                                                   |
| ----------------------- | ------------------------------------------------------ |
| `version`               | 项目目标版本                                           |
| `resourceVersion`       | 实际官方来源版本                                       |
| `resourceMode: exact`   | 来源与目标版本匹配                                     |
| `resourceMode: shared`  | 使用较新来源中可覆盖目标的历史层                       |
| `resourceMode: missing` | 没有可覆盖目标的资源                                   |
| `available`             | 资源或方块在目标版本是否可用；方块为 `null` 时无法确认 |

`resource_search` / `resource_block` 传入 `projectId` 后自动使用项目版本及兼容 Addon。旧版可使用 `stone`、`cherry_planks`，不能因共享新源而使用 `copper_bulb`。任意没有历史分层的平铺包不视为完整旧版目录。方块 ID 校验不同于渲染能力：合法箱子等特殊模型无法完整预览时仍可建造；不能确认或不支持的 ID 会在保存前拒绝。状态组合仍需目标游戏验收。

PNG 使用官方字节；TGA 转为 PNG 时保留像素。未解析的特殊模型显示缺失提示，不使用自绘贴图或色块作为替代。可选草色等 tint 来自资源包。官方原版材质不写入导出世界。

## Java NeoForge / Forge

| project_create.version | 游戏目标              | 加载器系列      | 游戏 Java 版本 | DataVersion |
| ---------------------- | --------------------- | --------------- | -------------- | ----------- |
| `1.21.1`               | Minecraft Java 1.21.1 | NeoForge 21.1.x | 21             | 3955        |
| `1.20.1`               | Minecraft Java 1.20.1 | Forge 47.x      | 17             | 3465        |

同一套 MCP 工具按项目版本分派，完整清单和参数以运行中的 `tools/list` 为准，不需给旧项目补字段。默认仍是 Bedrock `1.26.62.1`；用户指定 Java 时必须显式选择上表版本。项目列表、上下文和版本状态均返回 edition / loader 信息，WebUI 显示对应加载器。

### 官方资源与安全材质复用

Java 注册表、方块状态与 NBT 不共享 Bedrock，也不跨 Java 版本混用。通过 `resource_import {version,path}` 导入对应客户端 JAR、ZIP，或包含 `version.json` 与 `assets/` 的解包目录（同时保留 `.png.mcmeta` 帧动画元数据）。必须匹配 `version.json.id` 与 `world_version`，拒绝冒用版本。来源只读；导入的 JSON / PNG / `.png.mcmeta` 快照写入数据目录，不执行 JAR 字节码。若目标原生材质缺失，仅对少量无状态原版完整立方体（如 `stone`、`cobblestone`、`glass` 等白名单）允许从本机另一版已就绪官方资源回退预览贴图，并在存在已启用 Java Mod 时自动停用该回退以免掩盖 Mod 覆盖。

源码环境可运行：

```sh
# 下载两个版本的 Mojang 官方客户端，验证下载大小和 SHA-1
node scripts/fetch-java-resources.mjs
# 推荐：另用官方服务端的数据生成器生成 reports/blocks.json（本机需 Java 21）
node scripts/fetch-java-resources.mjs --reports
# 也可只获取一个版本
node scripts/fetch-java-resources.mjs 1.20.1 --reports
```

默认发现 `MinecraftJava-Resources/<version>/` 或 `<version>.jar`；可用 `DYNAMICX_JAVA_RESOURCES` 指定绝对目录。下载脚本是显式开发工具，服务本身不会联网下载资源。官方素材不加入 Git、不随单文件或世界导出分发。

`reports/blocks.json` 提供原版真实 ID、完整属性取值与默认状态。`resource_block` 返回 `defaultStates`、`stateValues`、`stateSchemaSource`（`reports` 或 `assets`）；有注册表时补齐默认状态，并在编辑、导入、资产复用、校验与导出中检查状态组合。仅有 blockstates 模型时，属性信息不完整，不等于运行时注册表。

### Mod 资源与限制

在 Java 项目使用 `addon_manage {projectId,action:"import",path:"/absolute/mod.jar"}`。Forge 读取 `META-INF/mods.toml`，NeoForge 读取 `META-INF/neoforge.mods.toml`；检查 JavaFML、Minecraft 版本范围与加载器系列。其他 Mod 依赖保留在 metadata 中供调用方检查，不自动安装，也不保证其运行时兼容性。仅支持显式数字 Maven 范围；不认识的范围会报错，不猜测兼容。

导入后按项目启用；不同目标不能互相启用，重复 modId 会拒绝。`remove` 和 `disable` 都只解除该项目的启用关系，不删除全局资源快照。只提取资源，不执行或导出 `.class` / JAR；游戏中须安装对应加载器、原 Mod 与依赖。

预览解析继承模型和纹理引用、常见方块面的方向及固定默认生物群系 tint。当前仅显示可解析完整立方体；multipart、非完整立方体、自定义模型加载器、动态方块实体渲染和特殊 UV 会明确跳过，方块与 NBT 仍保留在导出中。Java 的方块状态使用 `facing`、`axis`、`half` 等原生键，存储为字符串；不是 Bedrock 的 `facing_direction`。

### NBT 与导出

`nbt_sign` 生成 `front_text` / `back_text`，`nbt_banner` 按版本区分旧 `Patterns` 和新 `patterns`。容器物品在 1.20.1 使用 `id` / `Count` / `tag`；1.21.1 使用 `id` / `count` / `components`。`nbt_container.items[].components` 是有类型 Tag 映射，不能将旧版 tag 自动当作新版组件。Java 命令方块不支持 Bedrock tickDelay，必须为 0。

- `export_structure`：gzip 大端 Java NBT `.nbt`，包含目标 DataVersion、字符串 Properties、相对位置与可选实体。`includeAir=false` 省略空位；默认将选区空位导出为空气。Java 单个结构最多序列化 100 万格（含空气），超过时拆分或设 includeAir=false；世界区块导出仍是稀疏的，超限只省略结构备份。
- `import_structure`：接受 gzip 或未压缩 `.nbt`；要求 DataVersion 与项目完全相同，不内置 DataFixer。跨版本须先在目标游戏转换；不支持多调色板结构，也不隐式转换 Bedrock。
- `asset_library`：使用 Java `.nbt`，支持同版本模块保存、旋转、镜像、复用与撤销。跨目标资产必须显式转换。
- `export_world`：ZIP 内为真实 Anvil `region/*.mca`、独立 `entities/*.mca`、gzip `level.dat` 与项目备份。解压为 `.minecraft/saves` 下的世界目录再打开；高度 -64..319，最多 4096 个非空/出生点区块。新生成区域为无结构的虚空超平坦，灯光和高度图由游戏重算。
- 结构备份还写入 `generated/dynamicx/structures/building.nbt`（这两个版本均为复数；1.21 的单数改名只影响 datapack），可用 `dynamicx:building` 加载。

Java `dry_run` 使用已安装且版本完全一致的 Forge / NeoForge 专用服务器，在独立世界副本中实际执行；安装与参数见下文。自定义维度、动态注册表及 Mod 行为取决于实际安装的服务端与 Mod，不从资源预览推断。实体 Passengers / Leash 引用因无法安全重建 UUID/坐标会拒绝而非静默损坏；文件格式测试与资源检查不等于在游戏内验收。Java `waterlogged` 作为原生属性保留，Bedrock 独立第二流体层限制不适用于这一属性。

## 预览、标注与复用

WebUI 为人类提供单一可收起右侧栏、项目选择与双铭牌（施工状态 `WORKING` / `IDLE` / `INACTIVE` + 四舍五入紧凑方块数如 `1.1K` / `1M`）、底栏播放/停止按钮、单块与区域标记、只读方块检查、项目 / 全局资产库、Addon 状态、参考图并排或透明叠加对照。建造、版本选择、NBT 编辑和导出通过 MCP 完成。

施工状态基于关联到该项目的活跃 MCP 会话：15 秒内有针对该项目的 MCP 请求显示 `WORKING`，超过 15 秒无新请求但会话心跳仍存活（45 秒租约）显示 `IDLE`，无关联活跃会话显示 `INACTIVE`。状态变更通过轻量 SSE 事件局部刷新，不会触发完整场景重载。

底栏播放是 WebUI 唯一的演练入口。点击后按当前项目修订启动真实服务器任务（40 个自然刻，默认不导入实体），再次点击停止并取消。切换项目会取消原任务。底栏可展开查看运行来源、方块状态、原始事件 / NBT 与日志。视口动画仅在对应修订的服务端运行期间显示，不是完整世界回放。缺失服务器或插件时显示错误，不回退到本地模拟。

无 WebGL 时使用同样官方纹理的等角预览，支持平移、缩放、旋转、剖层与选取；部分非立方体形状简化，最多显示 40000 个表面方块，不支持材质/实体动态与逻辑回放预览。它不改变项目数据。

## NBT、实体与规模

坐标为 `[x,y,z]`，长方体范围包含两端。上限为 100 万个占用方块、单次区域操作 400 万格；大建筑应使用 `block_query` 分页读取（默认省略 NBT）和 `project_batch` 原子几何批处理（最多 32 步、单次请求网格工作量上限 1600 万格，合并为一次保存与一步撤销），并通过 `expectedUpdatedAt` 防止过期修订覆盖。编辑自动原子保存，保留 20 步撤销 / 重做，支持命名检查点。

NBT 使用 `{type,value}`，以下为 Bedrock 示例（Java 使用上一节的版本专属字段）：

```json
{
  "CustomName": { "type": "string", "value": "仓库" },
  "Items": {
    "type": "list",
    "value": [
      {
        "type": "compound",
        "value": {
          "Name": { "type": "string", "value": "minecraft:diamond" },
          "Count": { "type": "byte", "value": 16 },
          "Slot": { "type": "byte", "value": 0 },
          "Damage": { "type": "short", "value": 0 }
        }
      }
    ]
  }
}
```

`long` / `longArray` 可用十进制字符串保留超出 JavaScript 安全整数范围的值。告示牌、旗帜、容器和命令方块有专用工具。

实体操作采用对话授权，要求调用方获得用户明确同意。服务在 MCP instructions、工具说明和结果中提供提醒，不校验授权令牌，也不设置授权按钮或有效期。`includeEntities` 默认 false，只决定是否包含数据，不是授权证明。HTTP 的 Host / Origin / 会话令牌检查用于防跨站请求，与实体政策无关。

## 真实服务器 Dry-run

`dry_run` 捕获项目修订，导出世界，再复制已安装的匹配专用服务器到操作系统临时目录，使用独立端口、独立世界和本次任务拥有的进程实际执行。Bedrock 通过 LeviLamina 原生插件的认证 IPC 提交命令并读取方块；Java Forge / NeoForge 通过本机 RCON 传输命令和插件请求，模组在游戏线程直接读取游戏时间、方块注册名、属性与方块实体 SNBT。原服务端目录不会被启动，原世界不会被复制或改写；运行结束、超时或取消后清理本次临时副本，不回写项目。

### 安装发现与配置

先使用 WebUI 引导安装服务端，或提供自己已完整安装的服务端目录。默认发现 `.dynamicx-res/servers/bedrock/bds-ll` 与 `.dynamicx-res/servers/java/` 下的非隐藏子目录；`DYNAMICX_RES_ROOT` 可覆盖资源根目录。无显式来源时也检查 `.local/runtimes/bedrock-bds-1.26.60.6-ll-26.60.13`。每次发起任务时刷新安装信息。

`DYNAMICX_RUNTIME_SOURCES` 可显式覆盖发现目录，值为 JSON 路径数组，或以平台路径分隔符分隔的路径列表（Windows 为 `;`，Unix 为 `:`）。兼容单数别名 `DYNAMICX_RUNTIME_SOURCE`，复数优先。相对路径以应用根目录为基准。Windows PowerShell 示例：

```powershell
$env:DYNAMICX_RUNTIME_SOURCES = '[".dynamicx-res/servers/bedrock/bds-ll"]'
.\dynamicx.exe --http
```

每个安装根目录提供 `dynamicx-runtime.json`，也兼容 `dynamicx-server.json` 和 `dynamicx-bedrock-runtime.json`（按此顺序选取）。manifest 必须声明**实际安装的精确游戏版本**，不能将较新服务器登记为旧版；只会选择与 `project.version` 完全一致的 profile。Bedrock 示例：

```json
{
  "kind": "bedrock-ll",
  "gameVersion": "1.26.0.2",
  "installed": true,
  "launch": {
    "command": "bedrock_server_mod.exe",
    "args": [],
    "cwd": "."
  },
  "plugin": "mods/DynamicXBedrockRehearsal/DynamicXBedrockRehearsal.dll"
}
```

当前 BDS 插件面向 Windows x64 的 BDS 1.26.60.6 + LeviLamina 26.60.13。安装目录须包含匹配的可执行文件、`mods/LeviLamina/LeviLamina.dll` 和加载器清单。将 `DynamicXBedrockRehearsal.dll` 与同一构建的 `manifest.json`（0.2.0）放在 `DYNAMICX_REHEARSAL_PLUGIN_DIR` 指定的目录，或使用内嵌插件、源码构建目录 `native/bedrock-rehearsal/bin/DynamicXBedrockRehearsal`、服务器已安装的同名插件。外部插件只在临时副本内加载，不能用旧版 DLL 配新版清单。

Java manifest 使用 `kind:"java"`、精确 `gameVersion`、`loader` 和 `loaderVersion`（例如 `neoforge` 和 `21.1.268`），以及安装器生成的直接 `launch` 配置。`launch.command` 为 Java 可执行文件绝对路径、安装内路径，或经 PATH 解析的 `java` / `java.exe`；`launch.args` 包含安装器生成的 `@libraries/...` 参数文件，并保留 JVM 参数、加载器入口和 `nogui`。只能省略 `cwd` 或设为 `"."`，不接受 `.cmd` / `.bat` / `.ps1` / `.sh` 包装脚本。Forge 1.20.1 使用 Java 17，NeoForge 1.21.1 使用 Java 21；Mod 与其依赖须实际安装在服务端内，不从材质资源导入中生成。安装引导及隔离 Java 副本继续自动写入 `eula=true`，无需额外确认开关；使用者仍须遵守 Minecraft EULA。

Java 观测模组按加载器分别构建，不能互换：

- NeoForge 1.21.1（JDK 21）：`npm run build:plugin:neoforge -- "已安装的 NeoForge 服务端目录"`，使用安装器生成的 `libraries` 编译 `dynamicx-rehearsal-neoforge-1.21.1.jar`。
- Forge 1.20.1（JDK 17、Gradle 8）：`npm run build:plugin:forge`，使用 ForgeGradle 生成生产映射的 `dynamicx-rehearsal-forge-1.20.1.jar`。

产物位于 `native/java-rehearsal/build/libs`。也可用 `DYNAMICX_JAVA_PLUGIN_DIR` 指定产物目录。引导中的“演练插件”会为所选版本的受管 Java 安装暂存 JAR；外部安装可在 `mods` 中放置对应文件，或由程序复制到临时副本。`npm run build:binary` 只内嵌打包时已有的自有插件，不含 Minecraft、Java 或加载器。安装就绪与握手成功是两件事。
`GET /api/status` 的 `dryRun.profiles` 提供发现的版本、加载器和运行文件 SHA-256，`dryRun.diagnostics` 提供缺失组件诊断。没有匹配安装时返回 `RUNTIME_UNAVAILABLE`；不会启动占位程序，也不会用旧子集模拟成功结果。安装 manifest 和摘要用于选择与核对本机组件，不是来源认证；只应使用可信的服务器、Mod 和插件。回环端口、空白名单、临时目录与进程所有权是防误用边界，不是操作系统级代码沙箱，也不保证原生服务器及 Mod 无法联网；需要完整网络隔离时由使用者配置防火墙或容器等系统边界。

### 调用、检查与取消

- `dry_run`：必填 `projectId`，`ticks` 为 1..1200（默认 40），`timeoutMs` 为 1000..300000（默认 180000）。可传 `expectedUpdatedAt` 固定项目修订，或用 `profileId` 选择已发现的匹配安装。 WebUI 固定发送 `requirePlugin:true`；API 调用方也可指定该参数以强制校验插件、版本、进程和会话。若仅有普通 Java RCON 则返回 `RUNTIME_PLUGIN_REQUIRED`。
- `commands:[{tick,command}]` 在相对游戏刻执行实际命令；`inputs:[{pos,powered,tick}]` 将已有拉杆、按钮或红石块输入转换为实际 `setblock` 命令。两类合计最多 256 项，`tick` 必须小于请求刻数。按钮复位需要显式时序输入，不能把输入视作玩家交互的精确复刻。
- `observe` 最多指定 64 个方块坐标，省略时观察项目最前面的至多 64 个方块。返回实际采样，不伪造未知方块、功率或完整事件流。`includeEntities` 默认 false；导入实体或执行影响实体的命令前，调用方须取得对话授权。
- `wait:false` 立即返回持久化 `runId`；`dry_run_inspect {projectId,runId,afterSequence,limit,logOffset}` 分页读取事件和有界日志，记录跨服务重启保留。`dry_run_cancel {projectId,runId}` 取消该项目任务，只停止其拥有的隔离服务器，不影响其他实例。长任务不会占用全局编辑队列。

服务器按自然游戏刻运行，不提供暂停/步进或确定性回放；请求刻偏移与实际执行刻均保留，不能承诺精确墙钟时序。结果 `fidelity:"runtime"`、`simulatedTicks:0` 表示证据来自实际运行；`authoritative:false` 表示有限观测不构成所有机制通过的认证。`executionStatus` / `status` 的 `completed` 只表示执行结束，须同时检查观测完整性、命令输出、`blockObservation`、日志和运行来源。Java 的 `java-plugin` 样本来自真实方块；`java-rcon` 表示普通命令输出或非强制调用下的兼容断言。

## 导出限制

`.mcstructure` 使用 Bedrock 小端未压缩 NBT 格式 1，支持状态、调色板、方块实体及可选实体。`.mcworld` 包含原生 LevelDB 日志 / MANIFEST / CURRENT、子区块、`level.dat`、实体数据和结构备份，并非修改文件后缀。世界高度 `-64..319`，最多 4096 个占用区块；总边界超过结构体积限制时省略额外结构备份，数据库仍保留建筑。

当前模型不支持独立第二层流体 / 含水数据，无法无损表达的导入会失败。目录检查不是完整 Bedrock 状态注册表，独立 NBT / LevelDB 测试也不代替官方运行时。**最终导入、方块状态、红石、命令和实体行为须在目标 Minecraft 中验收。**

## 许可文本

DynamicX 自有部分为 Copyright 2026 ItzArona，All rights reserved，条款见仓库 [LICENSE](../LICENSE) 或分发包同名文件。第三方组件继续适用各自的版权与许可证，正文收录在 `THIRD-PARTY-NOTICES.txt`。单文件提供 `dynamicx --licenses`，可在没有旁边文档副本时读取内嵌许可。

分发产物无需在线激活或许可服务器，不加密或混淆代码。资产采用 Brotli 压缩与 SHA-256 完整性校验；封装、诊断和信任边界见[打包文档](PACKAGING.md)。
