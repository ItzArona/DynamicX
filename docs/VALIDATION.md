# 验证记录

日期：2026-12-04。环境：Android / Termux，Node.js、Rust、本机 amv-playwright 与 Chromium。未下载或安装浏览器。

## 已完成

| 检查 | 结果 |
| --- | --- |
| Rust release 构建、TypeScript 类型检查、Vite 生产构建 | 通过 |
| Rust 几何、坐标变换、NBT、实体 prompt 策略、结构往返测试 | 12 项通过 |
| TypeScript 单元与集成测试 | 33 项通过 |
| Rust Clippy，所有 target，warnings 作为错误 | 通过 |
| MCP SDK 真实 stdio 握手、55 工具列表、默认最新版、显式旧版、建造与读取 | 通过 |
| 不同版本独立方块目录、缺资源 unknown、批量 / 地形 / 导入 / 资产失败不提交 | 通过 |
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
- 常驻版本框随项目切换显示 1.26.0.2 推荐版本或 1.20.12.01 资源缺失，关闭侧栏仍可见。
- 项目与参考图使用自定义选择器；方向键、Home / End、Enter、Escape、Tab、焦点恢复与外点关闭通过。
- 侧栏和折叠区关闭时隐藏内容立即退出交互；关闭过渡、滑块样式与系统减少动态效果设置通过。
- 测试创建的项目、资产和参考图在结束时清理。

浏览器报告和截图保留在本机 `.mcbuild/qa/`，未提交到 Git：`browser-report.json`、`desktop.png`、`desktop-review.png`、`desktop-clean.png`、`mobile.png`、`mobile-sidebar.png`。

## 验证边界

本机 Chromium 未提供可用 WebGL，上述视觉验收使用官方纹理 Canvas 等距后备渲染。Three.js 三维路径完成类型检查和生产构建，尚未在支持 WebGL 的浏览器中进行视觉验收。后备预览中的部分非立方体会简化，界面有提示。

工作区没有运行官方 Bedrock 游戏引擎。独立 LevelDB 读取和 NBT 校验只验证文件格式，不证明游戏中所有方块状态、实体、红石或命令执行正确。`.mcworld` 和 `.mcstructure` 仍需导入对应版本 Minecraft 验收。

目前仅有 1.26.0.2 官方资源；1.20.12.01 保留目标配置与资源导入能力，尚缺该版本资源和游戏验收。旧版目录隔离测试使用明确标注的小型独立 fixture，未把新版资源冒充旧版；真实旧版新增方块须先导入对应资源。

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

独立数据库检查：先把导出的 `.mcworld` 解压到临时目录，再运行 `cargo run -p mcbuild-engine --example verify_leveldb -- /temporary/world/db`。读取器会执行 LevelDB 恢复流程，因此只对副本运行。
