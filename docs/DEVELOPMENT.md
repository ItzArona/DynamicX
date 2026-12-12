# 开发与测试

## 工具链

源码开发需要 Node.js **24.7.0+**、npm、Rust stable 与对应平台的 C/C++ 链接工具。单文件分发的使用者无需安装这些开发工具。

```sh
npm ci
npm run build
npm start
```

`npm run build` 构建原生 Rust worker、TypeScript 服务和 WebUI。浏览器打开 `http://127.0.0.1:4173`。开发热更新分别运行：

```sh
npm run build:engine
npm run dev
# 另一个终端
npm run dev:web
```

Vite 监听 `127.0.0.1:5173` 并代理 `/api` 到 4173。生产预览由本地 HTTP 服务提供。

## 源码 MCP

编译后运行：

```sh
node apps/server/dist/index.js --print-config
```

生成的配置用 Node.js 加服务入口绝对路径启动 `--stdio`。MCP 客户端解析 stdout 上的协议消息，因此服务日志写入 stderr，启动命令直接使用 Node.js，避免 npm 的脚本提示混入协议。`node scripts/mcp-config.mjs` 也可生成源码配置。

## 检查

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
npm run typecheck
npm run test:ci
```

`test:ci` 依次运行 Rust 测试、构建原生与 Wasm 引擎、执行 TypeScript 测试（支持通过 `CARGO_TARGET_DIR` 隔离构建输出，避免 Windows 上已运行的原生引擎占用默认 `target/`）。它使用可公开分发的合成资源（含 `vanilla_1.26.62` 分层），验证解析、版本隔离、大型项目分页/批处理、`.brarchive` 解包、动画/轨道路径、资源包去重解包、格式和协议，不验证官方材质的视觉效果。资源隔离方式见 [tests/support/README.md](../tests/support/README.md)。

开发机有官方资源时可执行 `npm test`。两种模式共用测试集，涵盖失败后不提交项目、撤销与重做、版本资源隔离、独立 NBT / LevelDB 解码，以及原生与 Wasm 引擎结果一致性。引擎故障测试同时覆盖立即重试和旧实例迟到事件，避免并发请求被错误清理。

单文件的隔离检查使用实际产物：

```sh
npm run build:binary
npm run test:binary
```

`test:binary` 仅复制可执行文件到临时目录，从无关工作目录启动 MCP 和内嵌 WebUI，并检查关键工具（包括 `dry_run_cancel`）存在、工具名唯一且提供对象 schema，以及编辑、导出、数据目录和整目录搬迁；不将工具总数写死。若 `dist/build-info.json` 声明内嵌了 `--resource-config` 资源包，还会在无外部资源目录的独立沙盒中验证冷启动自动解包与目标版本材质加载。该检查能发现对源码、node_modules 或外部引擎文件的意外依赖。平台构建差异见[打包文档](PACKAGING.md)。

## 浏览器与游戏验收

浏览器检查使用已经安装的 `amv-playwright` 和兼容 Chromium，脚本不安装依赖或下载浏览器：

```sh
npm start
# 另一个终端；有本机官方资源时执行
npm run test:browser
```

该脚本检查官方纹理、项目版本与共享资源、键盘选择器、参考图、标注、只读检查器、移动端布局和 reduced-motion，并清理它创建的测试项目。报告与截图写入 `.dynamicx/qa/`。`DYNAMICX_URL` 可指定已运行服务，默认 `http://127.0.0.1:4173`。

浏览器检查需要已有 `amv-playwright`、兼容 Chromium 及官方资源，不属于使用合成资源的通用 CI。报告中的 `renderer` 区分 WebGL 与 Canvas 后备路径；后备路径通过不能证明 Three.js 渲染正确。维护渲染代码时，两条路径需要分别验收。

通用格式测试和无官方素材 CI 不替代实际游戏验收。`dry_run` 已接入真实专用服务器：按 [USAGE.md](USAGE.md#真实服务器-dry-run) 安装精确版本和加载器，验证项目世界在独立临时进程中启动、命令与方块证据、取消/超时清理，以及原安装目录不变。Java 安装和临时副本保留 `eula=true` 自动接受。自然游戏刻不是暂停/步进；`completed` 代表执行结束，不是完整机制或事件覆盖的通过判定。`.mcstructure` / `.mcworld` 的导入、方块状态、实体与红石行为仍应关联目标版本的实测证据。

独立 LevelDB 读取检查可以针对解压后的世界副本运行：

```sh
cargo run -p dynamicx-engine --example verify_leveldb -- /temporary/world-copy/db
```

读取器会执行数据库恢复，可能改写日志和清单，检查对象应为可丢弃副本。发布验证结果需关联提交、平台、工具链和实际渲染路径，便于区分格式检查、浏览器检查与游戏验收。

## 目录与职责

| 目录                | 职责                                               |
| ------------------- | -------------------------------------------------- |
| `crates/engine`     | 原生 / Wasm 共用的 Rust 几何、地形、NBT 和结构操作 |
| `apps/server/src`   | MCP、HTTP、存储、资源、Addon、dry-run 和世界导出   |
| `apps/web/src`      | 官方纹理预览、人类标记和只读检查                   |
| `tests`             | 协议、格式、资源版本、UI 可见性及引擎测试          |
| `scripts`           | Wasm、SEA 打包、配置和冒烟检查                     |
| `.github/workflows` | 源码检查与原生平台单文件构建                       |

工具以 `apps/server/src/catalog.ts` 为唯一注册源。[工具表](TOOLS.md)记录职责，[架构文档](ARCHITECTURE.md)记录协议和跨模块约束；接口改动时需要同步这两处说明。资源、项目和导出由 `.gitignore` 排除。

## 引擎调试

源码默认使用 `target/release/dynamicx-engine`，不存在时回退 debug。可设置 `DYNAMICX_ENGINE` 指向调试原生程序，或 `DYNAMICX_ENGINE_WASM` 指向已构建的 Wasm；这些是开发选项。单文件产物直接使用内嵌 Wasm。源码和单文件产物均不额外限制 inspector 或 `NODE_OPTIONS`，可使用常规 Node / 浏览器调试工具。

Wasm ABI 和内存边界见 [crates/engine/WASM.md](../crates/engine/WASM.md)。项目提交位于服务层，引擎错误不能产生部分持久化结果。方块是否可用由目标版本目录决定，缺失模型材质单独报告，不应通过修改版本目录来处理渲染缺失。

## 注释维护

源码注释记录代码本身不易表达的设计理由、适用范围、需求和注意点，例如资源归属、失败后的原子性、NBT 空值含义，以及 ABI 的内存所有权。能从函数名、类型和相邻语句直接读出的处理步骤无需再逐行解释。

修改相关代码时同步核对这些约束。二进制格式、指令偏移、特殊字段编码等约定需要保留依据；构建经过、会话计划和临时验收结果不写入源码注释。

## 维护许可与压缩封装

DynamicX 自有部分采用保留所有权利声明，见 [LICENSE](../LICENSE)；第三方组件保持各自许可。新增或更新依赖时，检查构建生成的 `THIRD-PARTY-NOTICES.txt`，确认内嵌 `--licenses` 输出与归档中的两份法律文件完整。服务、启动器与浏览器 JavaScript 只做常规 bundle 压缩，不加密或混淆。Wasm 保持编译产物原始字节，包括自定义节和元数据；打包前执行 `WebAssembly.validate`，并校验归档往返字节和 SHA-256。第三方版权与许可证正文独立保留，压缩不能替代这些许可要求。

Brotli 归档、SHA-256 校验及大小上限的范围见 [PACKAGING.md](PACKAGING.md)。修改相关代码时，注释应解释载荷格式、校验顺序和失败边界，不能将内嵌摘要描述为发行人身份认证或代码保密。修改归档访问器时必须保留 `get(name)` 返回 `Buffer` 副本的合同。

## Java 资源与回归

`node scripts/fetch-java-resources.mjs --reports` 下载并校验 Mojang 1.20.1 / 1.21.1 官方资源，用 Java 21 运行官方数据生成器。生成器必须输出到单独临时目录，再复制 reports/blocks.json；Minecraft datagen 会清理输出目录中的非生成文件，不能让其直接写入客户端 assets 目录。资源留在 Git 忽略的 MinecraftJava-Resources，不参与 CI 分发。

`tests/java.test.ts` 使用自建的 PNG、模型、注册表和 Forge/NeoForge TOML JAR，不含 Mojang 资源。测试 Java NBT 大端/modified UTF-8/long、结构往返与错误原子性、版本隔离、状态默认值/组合、NBT helper、Mod 启停、资产、Anvil 负坐标与位序、MCP 英文描述。Rust 与 Wasm 测试补充 Java 朝向/连接变换和误用 Bedrock 编码器的拒绝行为。真实资源冒烟和游戏内 Forge/NeoForge 验收需分别记录，不能以合成格式通过代替后者。
