# 验证记录

日期：2026-12-04。环境：Android / Termux，Node.js、Rust、本机 amv-playwright 与 Chromium。未下载或安装浏览器。

## 已完成

| 检查 | 结果 |
| --- | --- |
| Rust release 构建、TypeScript 类型检查、Vite 生产构建 | 通过 |
| Rust 几何、坐标变换、NBT、实体 prompt 策略、结构往返测试 | 13 项通过 |
| TypeScript 单元与集成测试 | 51 项通过（真实资源与 CI 合成资源两种模式） |
| Rust Clippy，所有 target，warnings 作为错误 | 通过 |
| 原生与 Wasm 故障 / 超时后立即重试，并发请求清理与旧实例事件隔离 | 4 项通过 |
| MCP SDK 真实 stdio 握手、55 工具列表、默认最新版、显式旧版、建造与读取 | 通过 |
| 共享官方源按项目版本选择方块目录、完全缺源 unknown、失败不提交 | 通过 |
| 相同贴图 URL / 缓存复用、APK 重复导入不重复提取、更新清理自有旧目录 | 通过 |
| 独立 NBT / WAL 解码确认共享源不改变旧版结构和世界目标 | 通过 |
| Addon 最低版本、禁用历史不兼容包、同名方块覆盖与分页 | 通过 |
| MCP 参考图 `read` 返回 image 内容，字节与原 PNG 一致 | 通过 |
| 独立 rusty-leveldb 读取导出世界 | 270 条记录、10 个区块、240 个子区块可恢复 |
| 官方 PNG 字节比对、TGA 无损转换、草方块官方材质 | 通过 |
| Addon 目录、嵌套包、跨包材质、启停、原包随世界导出 | 通过 |
| `.mcstructure` 导出 / 导入与容器 NBT 保留 | 通过 |
| 远距离建筑群超过结构体积限制时导出 `.mcworld` | 通过，保留数据库和项目 JSON |

通过 amv-playwright 完成了 1440×1000 桌面、390×844 与 320×740 手机浏览器检查：

- 界面只有预览按钮和可收起右侧栏，无材料列表、建造控制台、NBT 编辑或实体授权按钮。
- 官方贴图请求全部成功，浏览器没有页面脚本错误。
- 单方块标记、选区文字反馈写入项目，LLM 可通过 `project_context` 读取。
- 多项目切换、项目 / 全局资产列表、只读 NBT、参考图并排与叠加对照可用。
- 侧栏可以收起；手机布局没有页面横向溢出。
- 常驻版本框显示项目目标与实际来源：1.20.12.01 项目显示共享 1.26.0.2 官方资源，关闭侧栏仍可见。
- 旧版项目实际放置 stone / cherry_planks，六面官方材质请求成功；copper_bulb 不可用且拒绝放置。只有一个真实资源源，无额外旧版资源副本。
- 项目与参考图使用自定义选择器；方向键、Home / End、Enter、Escape、Tab、焦点恢复与外点关闭通过。
- 侧栏和折叠区关闭时隐藏内容立即退出交互；关闭过渡、滑块样式与系统减少动态效果设置通过。
- DynamicX Logo、favicon 和页面标题一致；空状态与空 NBT 静默隐藏，`0` / `false` 和有效告示牌文本保留，检查不改变原始数据。
- 本轮浏览器检查直接访问内嵌 WebUI 的单文件服务，10 次官方贴图请求均成功，页面脚本错误为 0。
- 测试创建的项目、资产和参考图在结束时清理。

浏览器报告和截图保留在本机 `.dynamicx/qa/`，未提交到 Git：`browser-report.json`、`desktop.png`、`desktop-shared-resources.png`、`desktop-review.png`、`desktop-clean.png`、`mobile.png`、`mobile-sidebar.png`。

## 验证边界

本机 Chromium 未提供可用 WebGL，上述视觉验收使用官方纹理 Canvas 等距后备渲染。Three.js 三维路径完成类型检查和生产构建，尚未在支持 WebGL 的浏览器中进行视觉验收。后备预览中的部分非立方体会简化，界面有提示。

工作区没有运行官方 Bedrock 游戏引擎。独立 LevelDB 读取和 NBT 校验只验证文件格式，不证明游戏中所有方块状态、实体、红石或命令执行正确。`.mcworld` 和 `.mcstructure` 仍需导入对应版本 Minecraft 验收。

目前一套 1.26.0.2 官方源已经服务 1.26.0.2 和 1.20.12.01 两个目标版本。旧版项目使用源包内截至 1.20.12.01 的 vanilla 历史层，无需额外独立资源；真实资源已通过建造、材质字节、浏览器预览和导出目标版本检查。历史层适配不代表运行过旧版官方游戏，目录也不是完整的游戏状态注册表。

dry-run 是确定性的逻辑子集，始终返回 `authoritative:false`。不支持的红石物理、复杂命令、Addon 自定义几何与 Molang 会明确报告，不能把 `completed` 当作官方行为证明。

## 复现命令

```sh
npm run build
npm test
cargo clippy --workspace --all-targets -- -D warnings
npm start
# 另一个终端，使用已有 amv-playwright：
npm run test:browser
```

独立数据库检查：先把导出的 `.mcworld` 解压到临时目录，再运行 `cargo run -p dynamicx-engine --example verify_leveldb -- /temporary/world/db`。读取器会执行 LevelDB 恢复流程，因此只对副本运行。


## 单文件与跨平台构建状态

2026-12-04，Android arm64 / Termux，Node.js **24.22.3**：`npm run build:binary` 与 `npm run test:binary` 已通过。单文件约 **46.1 MiB**，内嵌 Node 运行时、Rust Wasm 和 WebUI，不含官方材质。检查包括：

- 只复制可执行文件到临时目录；旁边没有应用源码、node_modules、原生 Rust worker 或提取后的网页。
- 从无关工作目录运行 `--version`、`--help`、`--print-paths` 与 `--print-config`，信息命令不创建数据目录。
- MCP SDK 完成真实 stdio 握手、55 个工具列表与工作指南读取。
- HTTP 提供内嵌 WebUI、DynamicX Logo、favicon 及 JS/CSS，缺失静态资源返回 404。
- Rust Wasm 完成建造、容器 NBT、结构导出及含 LevelDB 的世界导出。
- 数据默认写入可执行文件旁 `.dynamicx/`，不会落入启动工作目录。
- 整体移动可执行文件、数据与合成资源目录后，项目、NBT、资产、参考图及共享资源登记继续可用；同一来源服务两个 Minecraft 目标版本。
- 未把 Wasm、JavaScript、HTML 或原生模块释放到持久数据目录。

这项隔离检查使用可分发合成夹具，不把它当作官方纹理视觉验收。产物仍依赖 Termux 系统共享库，不是任意 Android 可运行的静态文件；专用注入器只接受明确识别的 AArch64 Node 编译布局。

`npm test`（真实资源）与 `npm run test:ci`（合成夹具）均完成 **13 项 Rust、51 项 TypeScript** 测试。合成夹具只用于测试格式与协议，不用于产品材质渲染。

GitHub CI 与原生平台 Build 工作流已配置 Linux x64 / arm64 glibc、Windows x64、macOS arm64。**这些 GitHub runner 尚未在本工作区实际执行**，不能将 Android 本机结果推广为桌面平台已验收。工作流会为每个产物运行 `test:binary`，并仅上传通过检查的可执行文件、摘要和构建信息。本轮没有创建 Release 或推送发布标签。
