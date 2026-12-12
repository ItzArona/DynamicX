# 单文件构建

## 产物包含什么

DynamicX 使用 Node.js SEA（Single Executable Application），内嵌打包后的 TypeScript 服务、Rust `wasm32-unknown-unknown` 引擎，以及 WebUI 文件。Wasm 在 Node worker 中运行，不依赖外部 Rust worker、WASI 或原生 LevelDB 库。

**默认构建不内嵌 Minecraft 官方 APK、纹理、用户项目或 Addon。** 官方资源默认由使用者另行提供；本机私有构建若确需随二进制携带已授权材质，可显式传入 `--resource-config <config.json>`（见下节）。所有项目、缓存与导出默认写入可执行文件旁 `.dynamicx/`。`--data-dir` 可覆盖位置；`--print-paths` 可检查实际路径。单文件不是静态链接承诺，操作系统的标准运行库仍需存在。

内嵌 Node.js 和 Wasm 不等于内嵌 Minecraft 专用服务器。真实 `dry_run` 需要另行安装精确版本的 BDS + LeviLamina + DynamicX 原生插件，或 Forge / NeoForge 服务端与对应 Java。`--resource-config` 只携带白名单静态资源，不携带这些可执行组件、SDK 或用户世界。构建 DynamicX 单文件不需要游戏 SDK；构建原生 Bedrock 插件需要其支持版本的 LeviLamina/BDS 工具链及运行环境，不能因 SEA 冒烟通过而推断其他平台的原生预演可用。配置和隔离边界见 [USAGE.md](USAGE.md#真实服务器-dry-run)。

## 本机构建

需要 Node.js 24.7.0+、Rust stable、npm 和本平台链接工具。Rustup 环境同时安装与编译器匹配的 `rust-src`，用于收集标准库版权与许可正文：

```sh
npm ci
rustup target add wasm32-unknown-unknown
rustup component add rust-src
npm run build:binary
npm run test:binary
```

`build:binary` 依次构建 Wasm、WebUI、SEA 服务与可执行文件，使用当前 Node.js 二进制作为运行时。Wasm 本身不含主机导入；构建脚本检查 ABI。macOS 构建会移除旧签名，并给最终产物添加本地临时签名；不等同于 Apple 公证。

| 文件                                   | 用途                                              |
| -------------------------------------- | ------------------------------------------------- |
| `dist/dynamicx` 或 `dist/dynamicx.exe` | 平台可执行文件                                    |
| 对应的 `.sha256`                       | 可执行文件 SHA-256                                |
| `dist/build-info.json`                 | 版本、平台、架构、Node 版本、大小、摘要和封装格式 |
| `dist/LICENSE`                         | DynamicX 自有代码与素材的保留所有权利声明         |
| `dist/THIRD-PARTY-NOTICES.txt`         | 随产物提供的第三方版权与许可证正文                |

若需在私有构建中随二进制一并打包官方或自有静态资源，可编写配置文件并运行：

```sh
node scripts/build-binary.mjs --resource-config ./local-resources.json
```

配置文件必须显式声明 `"acknowledgeAssetLicenses": true` 并提供 1..5 个受支持目标的 `packs`（`edition`、`version`、`path`）。打包器按文件内容 SHA-256 去重，仅收录白名单静态模型/纹理/定义文件（拒绝 `.class`、JAR 可执行代码与符号链接），压缩包上限 96 MiB、唯一原始字节上限 256 MiB，并以 `resources/bundle.zip` 封入压缩载荷，`build-info.json` 的 `resources` 字段记录目标与统计信息（默认构建为 `null`）。运行时首次启动在 `<data>/bundled-resources/<sha256>` 验证摘要后并发解包并自动注册尚未就绪的目标版本。**此确认仅用于构建者自持资源的私有打包，不授予任何 Minecraft / Mojang 素材再分发权利。**

若本机已有运行中的 `dynamicx-engine` 锁住默认 `target/`，可指定独立 `CARGO_TARGET_DIR`（如 `target/batch-qa`）构建 Wasm 与运行打包脚本。

对同一个目录的 `build:binary` 应串行运行；不同操作系统 / 架构应使用各自原生运行环境。CI 不通过给构建脚本传平台名称来假装交叉编译。

## 压缩封装与完整性边界

单文件构建将 `app.cjs`、`engine.wasm`、`web/` 和 `legal/` 资产封入 **Brotli 压缩的公开归档**，启动时在内存中解包。载荷整体及每个资产使用 **SHA-256** 检查字节一致性；解包同时验证资产名称、重复条目、大小、文件数量和展开上限，不将运行时代码提取到磁盘。`Symbol.for('dynamicx.payload')` 的 `get(name)` 始终返回独立 `Buffer` 副本，包括应用 bundle、引擎、WebUI 和法律文件。

构建只进行常规 JavaScript bundle 压缩，不加密代码、不生成临时签名或随机密钥、不做 JavaScript 混淆。Wasm 按编译输出逐字节封装，保留自定义节和元数据；打包前执行 `WebAssembly.validate`，并随其他资产校验 SHA-256，不额外剥离或改写模块。产物不包含 source maps。相同输入的资产归档可重复生成，但完整可执行文件是否逐字节相同仍取决于 Node、平台注入器和签名工具。

分发产物不额外禁止 inspector、`NODE_OPTIONS` 或 Unix 调试信号，遵循 Node SEA 的正常诊断行为。能控制本机进程或可执行文件的人也能读取和修改代码；SHA-256 不是发行人身份签名或防篡改信任根。macOS 为满足平台加载要求保留 ad-hoc 代码签名，它不代表 Apple 公证。归档和可执行文件的 SHA-256 只用于核对字节一致性，不能单独证明发布来源。

封装不引入在线激活、联网授权、设备绑定或许可服务器，也不加密用户项目。IPC 认证、路径校验及资源大小限制是独立的安全边界，不能随代码混淆一起移除。

`build-info.json` 记录以下封装格式，CI 在归档前核对它：

```json
{
  "packaging": {
    "format": 2,
    "compression": "Brotli",
    "integrity": "SHA-256",
    "encryption": false,
    "signature": false,
    "javascript": "minified",
    "wasm": "exact-compiled",
    "sourceMaps": false
  }
}
```

`dynamicx --licenses` 输出内嵌的 DynamicX `LICENSE` 与 `THIRD-PARTY-NOTICES.txt` 正文，不依赖旁边的文档文件。归档仍附带这两份文本，便于维护者在不启动程序时检查。版权保留声明仅适用于 DynamicX 自有部分，第三方许可各自有效；压缩封装不能替代第三方许可要求。修改依赖或打包方式时，需要同步核对内嵌许可与归档副本。

## 平台矩阵

| 目标                 | GitHub runner      | 范围                                   |
| -------------------- | ------------------ | -------------------------------------- |
| Linux x64 glibc      | `ubuntu-22.04`     | 使用官方 Node 24 与系统标准运行库      |
| Linux arm64 glibc    | `ubuntu-24.04-arm` | 原生 arm64 构建与冒烟检查              |
| Windows x64          | `windows-2022`     | 原生 `.exe`；不提供 Windows arm64 声明 |
| macOS arm64          | `macos-15`         | 验证 runner 实际架构；不包含 macOS x64 |
| Android arm64 Termux | 本地设备           | 本机构建；依赖 Termux 系统共享库       |

每个平台的构建日志和 `test:binary` 结果分别记录该产物的验证情况，单个平台的结果不能代表其他目标。Linux 产物不适用于 musl / Alpine；Android 产物不是普通 APK，运行依赖 Termux 环境。

## Termux 的 Wasm 路径

Termux 提供的 Rust 可能没有 rustup 预编译 Wasm 标准库。`scripts/build-wasm.mjs` 会尝试可用 target；缺失时从官方 `rust-src` 下载与当前编译器匹配的源码并验证发布的 SHA-256，将源码和中间产物放入 `target/wasm-build/`，再以 `--locked` 本地构建标准库。nightly / beta 缓存键包含编译器日期，避免跨工具链复用同名归档或已解包的源码。

该过程可能需要网络、`tar` 的 xz 支持和 `wasm-ld`。已有匹配源码可用 `DYNAMICX_RUST_SRC=/absolute/path/to/rust/library` 指定。脚本不写系统 Rust sysroot，也不改 HOME。详细约定见 [WASM.md](../crates/engine/WASM.md)。

```sh
npm ci
npm run build:wasm
npm run build:binary
npm run test:binary
```

Android 专用注入器保留 ELF 布局并处理 Bionic 加载器差异，只接受明确识别的 AArch64 编译布局。更新 Node 版本后如遇到布局错误，需要重新核对回调指令和程序头布局，再运行 `test:binary`；放宽字节匹配可能产生无法启动的产物。产物无需另装 Node.js、npm 或 Rust，但仍依赖 Termux 系统共享库。

## CI 与发布

[ci.yml](../.github/workflows/ci.yml) 在 PR 和分支提交中运行 Rust 格式、Clippy、测试，以及 npm 类型检查和无官方素材的 `test:ci`。

[build.yml](../.github/workflows/build.yml) 在各原生 runner 使用 Node 24、Rust stable、Wasm target 与 `rust-src`，依次运行 `npm ci`、`npm run build:binary`、`npm run test:binary`。成功后核对可执行文件摘要、封装格式和两份许可正文，将可执行文件、`.sha256`、`build-info.json`、`LICENSE`、`THIRD-PARTY-NOTICES.txt` 打成平台归档并上传 artifact，归档也提供 SHA-256。

普通提交与手动运行只生成 artifacts。推送与 `package.json` 版本一致的 `v*` 标签时，所有矩阵构建成功后才进入 release job；它将归档与归档校验文件作为 Release 附件。

发布归档仅包含可执行文件、摘要、构建信息与许可文本。版权材质、测试夹具、项目数据及构建缓存均不属于分发内容；工作流从 `dist/` 选择产物文件，避免把开发目录中的这些文件带入安装包。
