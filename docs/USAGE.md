# 使用 DynamicX

## 启动与路径

单文件产物内嵌运行时、引擎和 WebUI。把它放在有写入权限的目录，运行 `dynamicx --http`，打开 `http://127.0.0.1:4173`；Windows 可执行文件名为 `dynamicx.exe`。服务只监听本机回环地址。

默认目录如下：

```text
DynamicX/
├── dynamicx                 # Windows 为 dynamicx.exe
├── MinecraftBE-Resources/   # 用户提供的官方 APK / resource_packs
└── .dynamicx/               # 项目、历史、导出、参考图、资源缓存
```

`--print-paths` 输出实际解析后的路径，不创建目录。相对路径基于可执行文件所在目录；源码运行则基于仓库根目录。解析不依赖当前工作目录、HOME 或 AppData。

| 参数 | 用途 |
| --- | --- |
| `--http` | 启动本地 WebUI，默认模式 |
| `--stdio` | MCP stdio 服务，同时提供 WebUI |
| `--port 4173` | HTTP 端口，允许 `1024..65535` |
| `--data-dir ./data` | 项目与持久数据位置，默认 `.dynamicx` |
| `--resources ./MinecraftBE-Resources` | 官方资源所在目录 |
| `--print-config` | 输出当前可执行文件的 MCP 配置 |
| `--print-paths` | 查看实际应用根目录、数据、资源、端口与运行模式 |
| `--licenses` | 输出内嵌的 DynamicX 与第三方许可正文 |
| `--version` / `--help` | 查看版本或用法 |

`DYNAMICX_PORT`、`DYNAMICX_DATA`、`DYNAMICX_RESOURCES` 提供对应默认值，命令行参数优先。不读取旧品牌名称的环境变量、数据或配置。

```sh
./dynamicx --http --port 4180 --data-dir ./project-data --resources ./MinecraftBE-Resources
./dynamicx --print-paths --data-dir ./project-data
```

`.dynamicx/` 包含持久数据，删除它会丢失保存的项目与导出。备份前停止实例，再复制数据目录；官方原始资源可单独备份。

移动安装位置时，把可执行文件、`.dynamicx/` 和旁边的官方资源目录一起移动。程序目录内的资源登记保存为相对路径，项目、资产、已导入 Addon 与参考图随目录保留。显式引用安装目录之外的资源使用绝对路径，需要继续保留该位置或重新导入。移动后重新运行 `--print-config` 更新 MCP 客户端中的可执行文件路径。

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

## 一套官方资源，多个项目目标

支持目标 `1.26.0.2` 与 `1.20.12.01`，默认最新版本 `1.26.0.2`。`project_create.version` 决定建筑与导出的目标版本，WebUI 只读显示。

默认检测 `MinecraftBE-Resources/resource_packs` 或其中的官方 APK。也可用 `resource_import {version,path}` 导入 APK、ZIP 或已解包目录；此处 `version` 必须填写文件的**真实来源版本**。资源留在本机，不会联网下载 Minecraft 材质。

1.26.0.2 官方源内包含 `vanilla`、`vanilla_1.20.0`、`vanilla_1.20.10` 等历史层。旧项目只合并截至目标版本的层，同一个实际文件共用路径、URL 和缓存；无需另备独立旧版 APK，也不会为每个目标复制一份材质。来源大小和修改时间未变化的 APK 复用已有提取结果；更新仅清理服务自己生成的旧提取目录，保留用户原始文件。

| 字段 | 含义 |
| --- | --- |
| `version` | 项目目标版本 |
| `resourceVersion` | 实际官方来源版本 |
| `resourceMode: exact` | 来源与目标版本匹配 |
| `resourceMode: shared` | 使用较新来源中可覆盖目标的历史层 |
| `resourceMode: missing` | 没有可覆盖目标的资源 |
| `available` | 资源或方块在目标版本是否可用；方块为 `null` 时无法确认 |

`resource_search` / `resource_block` 传入 `projectId` 后自动使用项目版本及兼容 Addon。旧版可使用 `stone`、`cherry_planks`，不能因共享新源而使用 `copper_bulb`。任意没有历史分层的平铺包不视为完整旧版目录。方块 ID 校验不同于渲染能力：合法箱子等特殊模型无法完整预览时仍可建造；不能确认或不支持的 ID 会在保存前拒绝。状态组合仍需目标游戏验收。

PNG 使用官方字节；TGA 转为 PNG 时保留像素。未解析的特殊模型显示缺失提示，不使用自绘贴图或色块作为替代。可选草色等 tint 来自资源包。官方原版材质不写入导出世界。

## 预览、标注与复用

WebUI 为人类提供单一可收起右侧栏、项目选择、单块与区域标记、只读方块检查、项目 / 全局资产库、Addon 状态、参考图并排或透明叠加对照。建造、版本选择、NBT 编辑、dry-run 和导出通过 MCP 完成。

坐标始终显示；空状态与没有有意义内容的 NBT 静默隐藏，`0` / `false` 等有效数据保留。LLM 通过 `annotation` 与 `project_context` 读取人类反馈。项目和参考图选择器支持键盘操作，动画尊重系统减少动态设置。

Addon 可由 `addon_manage` 导入本地目录、`.mcpack` 或 `.mcaddon`。最低引擎版本高于项目的 Addon 不激活，历史记录中这类包显示停用原因。预览支持可解析 cube 材质和状态条件，复杂几何 / Molang 明确报告限制。导出世界包含实际启用且兼容的用户 Addon 原文件和 UUID 绑定。

无 WebGL 时使用同样官方纹理的等角预览，支持平移、缩放、旋转、剖层与选取；部分非立方体形状简化，最多显示 40000 个表面方块。它不改变项目数据。

## NBT、实体与规模

坐标为 `[x,y,z]`，长方体范围包含两端。上限为 100 万个占用方块、单次操作 400 万格；大建筑应分区处理。编辑自动原子保存，保留 20 步撤销 / 重做，支持命名检查点。

NBT 使用 `{type,value}`，例如：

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

`long` / `longArray` 可用十进制字符串保留超出 JavaScript 安全整数范围的值。告示牌、旗帜、容器和命令方块有专用工具。

实体操作采用对话授权，要求调用方获得用户明确同意。服务在 MCP instructions、工具说明和结果中提供提醒，不校验授权令牌，也不设置授权按钮或有效期。`includeEntities` 默认 false，只决定是否包含数据，不是授权证明。HTTP 的 Host / Origin / 会话令牌检查用于防跨站请求，与实体政策无关。

## Dry-run 与导出限制

`dry_run` 在项目副本中运行，始终返回 `authoritative:false`；不修改项目，也不启动 Minecraft。

支持同层红石线、信号衰减、电源及手动输入、定向中继延迟、红石灯、部分命令链，以及 `say`、`setblock`、`fill`、`testforblock`、`execute if/unless block ... run ...` 命令。支持绝对和 `~` 坐标；单次最多 1200 刻、10000 次命令执行。

活塞、观察者、比较器、火把、坡面布线、侧锁、强弱充能、流体、实体 AI、随机刻、区块加载和复杂命令语法不受完整模拟。不支持项报告为 `incomplete`；`completed` 仅表示子集运行结束。按钮自动复位也需通过输入时序明确指定。

`.mcstructure` 使用 Bedrock 小端未压缩 NBT 格式 1，支持状态、调色板、方块实体及可选实体。`.mcworld` 包含原生 LevelDB 日志 / MANIFEST / CURRENT、子区块、`level.dat`、实体数据和结构备份，并非修改文件后缀。世界高度 `-64..319`，最多 4096 个占用区块；总边界超过结构体积限制时省略额外结构备份，数据库仍保留建筑。

当前模型不支持独立第二层流体 / 含水数据，无法无损表达的导入会失败。目录检查不是完整 Bedrock 状态注册表，独立 NBT / LevelDB 测试也不代替官方运行时。**最终导入、方块状态、红石、命令和实体行为须在目标 Minecraft 中验收。**

## 许可文本

DynamicX 自有部分为 Copyright 2026 ItzArona，All rights reserved，条款见仓库 [LICENSE](../LICENSE) 或分发包同名文件。第三方组件继续适用各自的版权与许可证，正文收录在 `THIRD-PARTY-NOTICES.txt`。单文件提供 `dynamicx --licenses`，可在没有旁边文档副本时读取内嵌许可。

分发产物的保护不需要在线激活或许可服务器。维护者需要了解的加密、混淆与完整性校验边界见[打包文档](PACKAGING.md)。
