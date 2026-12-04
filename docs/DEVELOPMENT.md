# 开发与测试

## 工具链

源码开发需要 Node.js **24+**、npm、Rust stable 与对应平台的 C/C++ 链接工具。单文件分发的使用者无需安装这些开发工具。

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

生成的配置用 Node.js 加服务入口绝对路径启动 `--stdio`。不要把 npm 脚本输出混入 MCP stdout。`node scripts/mcp-config.mjs` 也可生成源码配置。

## 检查

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm run typecheck
npm run test:ci
```

`test:ci` 使用可公开分发的测试夹具，不要求仓库包含 Minecraft APK 或材质。夹具仅验证解析、版本隔离、格式和协议，不用作产品渲染的替代材质。与真实官方资源有关的本机检查仍需要用户提供资源。

开发机有官方资源时可执行 `npm test`。Wasm 与单文件验证见[打包文档](PACKAGING.md)。未实际运行的跨平台工作流不得写成“已验证”；测试记录见 [VALIDATION.md](VALIDATION.md)。

浏览器检查使用已经安装的 `amv-playwright` 和兼容 Chromium，脚本不安装依赖或下载浏览器：

```sh
npm start
# 另一个终端；有本机官方资源时执行
npm run test:browser
```

该脚本检查官方纹理、项目版本与共享资源、键盘选择器、参考图、标注、只读检查器、移动端布局和 reduced-motion，并清理它创建的测试项目。它不属于无官方素材的通用 CI，不要求为不支持 Playwright 的环境安装它。

## 目录与职责

| 目录 | 职责 |
| --- | --- |
| `crates/engine` | 原生 / Wasm 共用的 Rust 几何、地形、NBT 和结构操作 |
| `apps/server/src` | MCP、HTTP、存储、资源、Addon、dry-run 和世界导出 |
| `apps/web/src` | 官方纹理预览、人类标记和只读检查 |
| `tests` | 协议、格式、资源版本、UI 可见性及引擎测试 |
| `scripts` | Wasm、SEA 打包、配置和冒烟检查 |
| `.github/workflows` | 源码检查与原生平台单文件构建 |

工具以 `apps/server/src/catalog.ts` 为唯一注册源。接口改动同时更新 [TOOLS.md](TOOLS.md) 与 [CONTRACT.md](CONTRACT.md)。资源、项目和导出不提交到 Git。

## 引擎调试

源码默认使用 `target/release/dynamicx-engine`，不存在时回退 debug。可设置 `DYNAMICX_ENGINE` 指向调试原生程序，或 `DYNAMICX_ENGINE_WASM` 指向已构建的 Wasm；这些是开发选项。单文件产物直接使用内嵌 Wasm。

Wasm ABI 和内存边界见 [crates/engine/WASM.md](../crates/engine/WASM.md)。异常操作应返回错误而不提交项目；避免为了通过预览检查而放宽版本目录或替换缺失官方纹理。
