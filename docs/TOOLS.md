# MCP 工具表

本表供维护者核对 55 个工具的职责与行为边界。注册源为 `apps/server/src/catalog.ts`，运行中的 MCP `tools/list` 提供完整 JSON Schema。项目操作使用 `projectId`；提供该参数的资源查询采用持久化项目版本。实体授权采用[使用说明](USAGE.md)中的对话约定，服务不校验授权状态。

## 项目

| 工具 | 用途 |
| --- | --- |
| `project_create` | 创建 Bedrock 建筑项目。省略 version 使用 LATEST_VERSION（当前为 1.26.0.2），显式版本按参数保留。 |
| `project_list` | 列出本机已保存项目。 |
| `project_open` | 读取完整项目；响应大小随项目规模增长，概要可由 project_stats 获取。 |
| `project_save` | 保存项目，可修改名称。每次编辑也会自动原子保存。 |
| `project_delete` | 删除项目及历史；必须传 confirm=true。 |
| `project_validate` | 检查边界、重复坐标、方块/NBT 数据、目标版本方块目录与 Addon 兼容性；缺资源的 ID 标记为无法确认。 |
| `project_stats` | 统计方块、实体、材料用量和边界。 |
| `project_undo` | 撤销最近一次编辑；恢复的快照可能包含实体。 |
| `project_redo` | 重做最近撤销的编辑；恢复的快照可能包含实体。 |
| `project_checkpoint` | 保存带名称的检查点，返回本地备份路径。 |

## 资源

| 工具 | 用途 |
| --- | --- |
| `resource_versions` | 查看目标版本、实际来源 resourceVersion、适配模式 resourceMode 和 recommended 标志；同一官方来源可覆盖多个目标。 |
| `resource_import` | 注册一套本地官方 APK/ZIP 或 resource_packs 分层资源；version 指实际来源版本，多个项目版本会自动共享并选择对应 vanilla 层，不必逐版本导入。不会下载或分发官方资源。 |
| `resource_search` | 按项目版本筛选共享官方资源中的可用方块与纹理。有 projectId 时自动采用项目版本并包含兼容的已启用 Addons；无项目时 version 默认为最新版。 |
| `resource_block` | 获取目标版本方块的 available 状态、各面材质与预览限制。projectId 自动采用项目版本并解析兼容的已启用 Addons；available=null 表示尚无覆盖目标版本的官方资源；resourceVersion 记录真实来源版本。 |

## 预览

| 工具 | 用途 |
| --- | --- |
| `project_preview` | 返回浏览器预览链接、占用方块数与缺失官方材质列表。 |

## 方块

| 工具 | 用途 |
| --- | --- |
| `block_get` | 读取一个坐标的方块与 NBT。 |
| `block_set` | 放置方块，支持完整 Bedrock states 和 typed NBT。 |
| `block_batch` | 原子批量放置方块；单次上限 100000。 |
| `block_remove` | 移除一个方块。 |
| `block_fill` | 填充包含两端的长方体，可为空心；每次体积上限 4000000。 |
| `block_replace` | 替换选区内指定 ID 的方块。 |
| `block_states` | 更新朝向、轴向等 Bedrock 方块状态；保留其余状态。 |

## 区域

| 工具 | 用途 |
| --- | --- |
| `region_copy` | 按 offset 复制选区，保留方块状态和 NBT。 |
| `region_move` | 按 offset 移动选区。 |
| `region_rotate` | 绕选区最小角旋转 Y 轴，并同步常见朝向状态。 |
| `region_mirror` | 镜像选区，调整朝向状态。 |
| `region_stack` | 沿偏移重复选区，适用于楼层、桥梁与重复模块。 |
| `region_clear` | 清空选区内的方块。 |

## 几何

| 工具 | 用途 |
| --- | --- |
| `shape_box` | 构造长方体或空心建筑外壳。 |
| `shape_sphere` | 构造球体或球壳。 |
| `shape_cylinder` | 构造沿指定轴的柱体或管道。 |
| `shape_line` | 连接两点生成离散三维直线。 |
| `shape_arch` | 沿 x/y 构造拱门，沿 z 延伸深度。 |

## 地形

| 工具 | 用途 |
| --- | --- |
| `terrain_heightmap` | 根据 heights[z][x] 高度矩阵从 origin 向上填充地形。 |
| `terrain_noise` | 以确定性 seed 生成平滑噪声地形，支持不同表层材料。 |

## NBT

| 工具 | 用途 |
| --- | --- |
| `nbt_get` | 读取有类型的方块实体 NBT（不是游戏实体）。 |
| `nbt_set` | 设置完整 typed NBT；byte/short/int/long 等保留精确类型。 |
| `nbt_sign` | 写入告示牌正面/背面文字，适配目标版本；每行最多 1024 UTF-8 字节。 |
| `nbt_banner` | 设置旗帜底色与图案序列。 |
| `nbt_container` | 设置箱子等容器的物品，保留槽位与物品 NBT；槽位还受实际容器容量限制。 |

## 实体

| 工具 | 用途 |
| --- | --- |
| `entity_list` | 读取项目实体列表。 |
| `entity_add` | 添加游戏实体。 |
| `entity_update` | 编辑实体的位置、类型或 typed NBT。 |
| `entity_remove` | 按实体 ID 删除实体。 |

## 命令

| 工具 | 用途 |
| --- | --- |
| `command_set` | 设置命令方块模式、朝向、延迟与命令；不执行官方游戏命令。 |

## 模拟

| 工具 | 用途 |
| --- | --- |
| `dry_run` | 在隔离副本运行确定性逻辑子集：平面红石线、开关、电源、延迟中继器、灯与命令链。不是官方 Bedrock 运行时；不支持部分会明确报告。 |
| `dry_run_inspect` | 读取之前的 dry-run 轨迹和限制。 |

## 导出

| 工具 | 用途 |
| --- | --- |
| `export_structure` | 导出 Bedrock 小端 NBT .mcstructure。默认导出空位为空气，includeAir=false 将空位作为结构空位；includeEntities 默认 false。 |
| `export_world` | 导出含 LevelDB、level.dat、结构备份的 .mcworld。支持 -64..319 高度；须在目标 MC 版本验收。 |

## 导入

| 工具 | 用途 |
| --- | --- |
| `import_structure` | 解析并导入 base64 编码 .mcstructure；默认不导入实体。 |

## 标记

| 工具 | 用途 |
| --- | --- |
| `annotation` | 读取用户的单方块/选区标记，或添加、删除标记。标记只表达反馈，不改变建筑。 |

## 资产

| 工具 | 用途 |
| --- | --- |
| `asset_library` | 保存可重复使用的结构到项目或全局资产库；实例化时可旋转/镜像并偏移位置，实体包含范围由 includeEntities 决定。 |

## Addons

| 工具 | 用途 |
| --- | --- |
| `addon_manage` | 注册本地 Addon 目录、.mcpack 或 .mcaddon，按项目启用或禁用。仅启用 min_engine_version 不高于项目版本的 Addon。可渲染自定义 cube 材质；复杂几何/脚本明确标记限制。 |

## 参考图

| 工具 | 用途 |
| --- | --- |
| `reference_image` | 给项目附加本地 PNG/JPEG/WebP 参考图；read 返回 MCP image 内容，不是普通 JSON 工具回执。支持列表和移除。 |

## 协作

| 工具 | 用途 |
| --- | --- |
| `project_context` | 一次读取项目摘要、用户标记、项目资产、全局资产、启用的 Addons 与参考图链接。 |
