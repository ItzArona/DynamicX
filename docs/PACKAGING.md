# 单文件构建

## 产物包含什么

DynamicX 使用 Node.js SEA（Single Executable Application），内嵌打包后的 TypeScript 服务、Rust `wasm32-unknown-unknown` 引擎，以及 WebUI 文件。Wasm 在 Node worker 中运行，不依赖外部 Rust worker、WASI 或原生 LevelDB 库。

**不内嵌 Minecraft 官方 APK、纹理、用户项目或 Addon。** 官方资源由使用者另行提供；所有项目、缓存与导出默认写入可执行文件旁 `.dynamicx/`。`--data-dir` 可覆盖位置；`--print-paths` 可检查实际路径。单文件不是静态链接承诺，操作系统的标准运行库仍需存在。

## 本机构建

需要 Node.js 24+、Rust stable、npm 和本平台链接工具：

```sh
npm ci
rustup target add wasm32-unknown-unknown
npm run build:binary
npm run test:binary
```

`build:binary` 依次构建 Wasm、WebUI、SEA 服务与可执行文件，使用当前 Node.js 二进制作为运行时。Wasm 本身不含主机导入；构建脚本检查 ABI。macOS 构建会移除旧签名，并给最终产物添加本地临时签名；不等同于 Apple 公证。

| 文件 | 用途 |
| --- | --- |
| `dist/dynamicx` 或 `dist/dynamicx.exe` | 平台可执行文件 |
| 对应的 `.sha256` | 可执行文件 SHA-256 |
| `dist/build-info.json` | 版本、平台、架构、Node 版本、大小和摘要 |

对同一个目录的 `build:binary` 应串行运行；不同操作系统 / 架构应使用各自原生运行环境。CI 不通过给构建脚本传平台名称来假装交叉编译。

## 平台矩阵

| 目标 | GitHub runner | 范围 |
| --- | --- | --- |
| Linux x64 glibc | `ubuntu-22.04` | 使用官方 Node 24 与系统标准运行库 |
| Linux arm64 glibc | `ubuntu-24.04-arm` | 原生 arm64 构建与冒烟检查 |
| Windows x64 | `windows-2022` | 原生 `.exe`；不提供 Windows arm64 声明 |
| macOS arm64 | `macos-15` | 验证 runner 实际架构；不包含 macOS x64 |
| Android arm64 Termux | 本地设备 | 本机封装、隔离 MCP / HTTP 与整体搬迁检查通过；依赖 Termux 系统共享库 |

这些是构建目标，不是尚未运行的 workflow 的测试证明。实际发布版本以每个平台的构建日志和 `test:binary` 成功结果为准。Linux 产物不适用于 musl / Alpine；Android 产物不是普通 APK，不宣称脱离 Termux 独立运行。

## Termux 的 Wasm 路径

Termux 提供的 Rust 可能没有 rustup 预编译 Wasm 标准库。`scripts/build-wasm.mjs` 会尝试可用 target；缺失时从官方 `rust-src` 下载与当前编译器匹配的源码并验证发布的 SHA-256，将源码和中间产物放入 `target/wasm-build/`，再本地构建标准库。

该过程可能需要网络、`tar` 的 xz 支持和 `wasm-ld`。已有匹配源码可用 `DYNAMICX_RUST_SRC=/absolute/path/to/rust/library` 指定。脚本不写系统 Rust sysroot，也不改 HOME。详细约定见 [WASM.md](../crates/engine/WASM.md)。

```sh
npm ci
npm run build:wasm
npm run build:binary
npm run test:binary
```

当前 Android arm64 本机使用 Node 24.22.3 完成约 46.1 MiB SEA 封装，并通过 `test:binary` 隔离与搬迁检查。专用注入器保留 ELF 布局并处理 Bionic 加载器差异，只接受明确识别的 AArch64 编译布局，遇到未知 Node 布局会报错而非猜测修改。检查覆盖仅复制可执行文件、无关工作目录启动、MCP 与内嵌 HTTP、Wasm 编辑和导出，以及整目录移动后资源与项目继续可用。产物无需另装 Node.js、npm 或 Rust，但仍依赖 Termux 系统共享库，不是可在任意 Android 环境运行的静态文件。

## CI 与发布

[ci.yml](../.github/workflows/ci.yml) 在 PR 和分支提交中运行 Rust 格式、Clippy、测试，以及 npm 类型检查和无官方素材的 `test:ci`。

[build.yml](../.github/workflows/build.yml) 在各原生 runner 使用 Node 24、Rust stable 与 Wasm target，依次运行 `npm ci`、`npm run build:binary`、`npm run test:binary`。成功后把可执行文件、`.sha256`、`build-info.json` 打成平台归档并上传 artifact，归档也提供 SHA-256。

普通提交与手动运行只生成 artifacts。推送与 `package.json` 版本一致的 `v*` 标签时，所有矩阵构建成功后才进入 release job；它将归档与归档校验文件作为 Release 附件。添加工作流本身不会发布版本。本次工作未推送标签或创建 Release。

Release 不包含版权材质、测试夹具目录、项目数据或构建缓存。不要把现有工作区直接整体压缩作为用户安装包。
