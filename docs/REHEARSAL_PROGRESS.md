# 真实运行时预演：实施进度与证据审计

日期：2026-12-11（历史 M0/M1 基础审计基线：2026-12-05）。状态：Bedrock M0 原生插件关键能力（opt-in `LoopbackGuard` 与本机认证 `IpcServer`）已在真实 BDS `1.26.60.6` + LeviLamina `26.60.13` 上完成实测并合并到 `main`，`.dynamicx-res/` 目录收敛、Java-to-Bedrock 共享资源回退与 WebUI Onboarding 引导亦已合并。**当前仍不是完整 M0–M7 里程碑验收：`RehearsalManager` 仍为 `mock-v1`（`kind: 'mock'`），`stepping: false`，Bedrock M2/M3 runner 接线与 Java M4/M5 观测 Mod 均未实现，MCP 保持 57 个工具不变。**

历史设计和验收标准见 [REHEARSAL_PLAN.md](REHEARSAL_PLAN.md)。本文件按时间顺序记录已验证交付、实测证据与诚实边界。

## 0. 2026-12-11 增量进展（已合并至 `main`）

### 0.1 Bedrock M0 原生插件真服实测（BDS `1.26.60.6` + LeviLamina `26.60.13`）

- **Opt-in `LoopbackGuard`**（`native/bedrock-rehearsal/src/LoopbackGuard.h` / `.cpp`）：
  - 通过环境变量 `DYNAMICX_REHEARSAL_LOOPBACK_ONLY=1` 按需开启（未设置时保持 inert）；在 BDS 网络初始化前通过 LeviLamina `ll::memory::hook` 挂钩 `ws2_32!bind`，将通配符地址绑定改写为回环地址。
  - 在真实 BDS `1.26.60.6` + LeviLamina `26.60.13` 上完成 A/B 对照实测：
    - `inert` 组绑定 `UDP 0.0.0.0:7551` 与 `[::]:7551`；
    - `active` 组将全部 4 次通配符绑定改写为 `UDP [::1]:7551`，`nonLoopbackBindings=[]`，`rewrittenCount=4`，`blockedCount=0`，卸载时 `unhook=true` 干净恢复。
  - **边界说明**：`LoopbackGuard` 仅隔离服务端监听/绑定套接字；`online-mode=true` 下的出站网络流量属于独立维度，不由此 Hook 拦截。
- **Opt-in 本机认证 `IpcServer`**（`native/bedrock-rehearsal/src/IpcServer.h` / `.cpp`）：
  - 仅在同时设置 `DYNAMICX_REHEARSAL_IPC_PORT` 与 `DYNAMICX_REHEARSAL_IPC_TOKEN` 时启用（缺任一项或非法配置时保持禁用并记错）；仅监听 `127.0.0.1` 并启用 `SO_EXCLUSIVEADDRUSE`，采用常量时间令牌校验与 NDJSON 协议 v1。
  - 已实现并验证 `handshake`、`ping`、`get_spawn`、`get_block` 命令；世界读取操作通过 `ll::thread::ServerThreadExecutor` 派发至服务端主线程执行；未加载区块诚实返回 `CHUNK_UNLOADED`，不强制触发区块生成。
  - 已在真实 BDS `1.26.60.6` + LeviLamina `26.60.13` 上完成实测，并通过 20/20 单元测试。
  - `native/bedrock-rehearsal/manifest.json` 能力声明为 `ipc=opt-in;handshake=opt-in;blockObservation=opt-in;loopbackGuard=opt-in;realExecution=false;stepping=false`。

### 0.2 `.dynamicx-res/` 资源收敛、共享资源回退与 WebUI Onboarding

- **统一目录布局**：新增 `.dynamicx-res/`（可用 `DYNAMICX_RES_ROOT` 覆盖），划分 `resources/java/`、`resources/bedrock/`、`servers/java/`、`servers/bedrock/`、`cache/downloads/`；保留对旧目录 `MinecraftJava-Resources/` 与 `MinecraftBE-Resources/` 的向后兼容。
- **Java-to-Bedrock 共享资源适配器**：引入 `resourceMode: "java-shared"` 回退，导入一套 Java 原版客户端资源后即可同时支持 Java 与 Bedrock 的纹理预览与编辑，无需 Bedrock APK（仍支持可选导入官方 APK）。
- **WebUI 自动检测与 Onboarding 弹窗**（`apps/server/src/onboarding.ts`、`apps/web/src/components/OnboardingModal.tsx`）：支持 `Official` 与 `BMCLAPI` 下载源，进程内代理读取 `DYNAMICX_PROXY_URL`（默认 `http://127.0.0.1:7890`），通过 `/api/onboarding/status`、`/api/onboarding/install`（`/api/onboarding/start`）、`/api/onboarding/jobs/:id`、`/api/onboarding/cancel`、`/api/onboarding/import-apk` 与 `/api/events`（SSE）驱动引导安装与进度展示。

### 0.3 当前诚实边界（未改变）

- `stepping: false`：尚未实现真实 tick 边界暂停或单步推进。
- `RehearsalManager` 仍仅接入 `mock-v1`（`kind: 'mock'`），尚未将 BDS/LL 原生 IPC 或进程生命周期接到 `RehearsalManager` / `Service`。
- Bedrock M2/M3 场景运行与回放接线、Java M4/M5 真实引擎观测 Mod（NeoForge 1.21.1 / Forge 1.20.1）均尚未实现。
- MCP 工具目录保持 **57 个工具**不变，未新增 `runtime_manage` / `rehearsal_*` 工具。

---

以下第 1–3 节保留 2026-12-05 首轮 M0/M1 基础模块与独立 QA 审计记录。

## 1. 本轮范围与验证等级

| 责任                                   | 允许改动                                                       | 本轮边界                                                                                         |
| -------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| rehearsal-core                         | `apps/server/src/rehearsal/**`                                 | 独立 profile、固定输入、任务/协议/有界记录和 mock runner 基础；不接现有 Service/MCP/HTTP/WebUI。 |
| runtime-poc                            | `scripts/rehearsal-*.mjs`、`native/bedrock-rehearsal/**`       | 默认只读工具/版本探测和原生生命周期骨架；未安装、未编译插件、未开真服。                          |
| rehearsal-verify -> rehearsal-final-qa | `tests/rehearsal*.test.ts`、`tests/support/rehearsal*`、本文件 | 独立真实磁盘/故障测试、同一集成 tree 的构建/回归证据和本记录；不改 core/runtime/package 业务。   |
| rehearsal-final-audit                  | 只读独立审计                                                   | 识别发布崩溃、读取竞态、跨页完整性问题，交 core 修复；不把内存 probe 当磁盘/真服验收。           |

证据等级必须分开：

- **源码/环境已验证**：只表示本轮读到的源码、固定依赖信息或真实探测输出；不等于已安装匹配运行时。
- **mock/故障注入已验证**：只表示 Node 测试 runner、合成输入和本地文件生命周期符合断言；不代表游戏逻辑、原版兼容性或真实 tick 精度。
- **官方真服未验证**：没有匹配 BDS/LeviLamina 的实际启动、握手、独立小场景采集与原版对照证据，就保持此状态。不能从 TypeScript/Rust 构建成功推导真服通过。

本轮不新增可用 MCP 工具、不增加项目目标版本、不改原项目/存档、不接入回放 UI、不把旧 `dry_run` 当真服后备、不提供可用的实时 step。

## 2. 需求—证据矩阵

矩阵按本工作树实际执行的测试与日志记账，不把源码/metadata/mock 等同于真服。原候选第三轮与新增回归的失败日志保留；下列结果对应最终冻结代码 commit `0f3a43ab9437a81925e67ef368a2da5fcf3ac22d`、tree `bf03e61706030012c469680860431c578035e2a0`：targeted 125/125、CI Rust 14/14 与 JS/TS 204/204，以及 build/fmt/clippy 均 exit 0。只表示本轮基础模块和旧功能回归，不是完整 M0-M7 验收。

| ID  | 需求与风险                                | 独立验证方法/实际证据                                                                                                                           | 最终状态与边界                                                                                                                                             |
| --- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q01 | 版本/工具发现不能当安装或启动证明         | runtime 测试固定候选、只读 fs、缺组件、匹配合成 metadata/hash、路径/输入界限和 CLI；本 worktree 默认/strict 原始 JSON。                         | 最终 targeted/CI 通过；本地 source/SDK/runtime missing，真实能力 false。fingerprint 不是 artifact provenance。                                             |
| Q02 | 固定输入不可变，原始数据不污染            | input 测试修改调用方/返回 snapshot，核对 input/hash/typed long；共享 fixture 比较原 project/history/world 全文件 SHA-256/长度 before/after。    | 最终 targeted/CI 通过；成功/故障/取消/恢复后原始哨兵均未变。仅独立 manager，不证明 Service 或真服存档集成。candidate 只保存。                              |
| Q03 | profile/输入契约明确且不降级              | input 拒绝不可用 profile、runner/provenance override、错 ID/修订、非法 JSON/limits；MOCK_PROFILE 深冻。                                         | 最终通过；唯一 `mock-v1`，无真实 edition/精确版本 profile 或完整 Minecraft schema，不自动改变项目目标。                                                    |
| Q04 | 单并发且 caller 不被长 runner 阻塞        | jobs gate、active/maxActive、start/list/inspect/records/queued 响应；取消未 settle 保留槽位；实际预算回调门控。                                 | 最终通过；只验证 manager，不能替代 Service 编辑队列/真实游戏进程、native watchdog 或 tick 精度。                                                           |
| Q05 | 状态/runner 异常和终态一致                | jobs 捕获真实 writeTask 顺序，runner throw/非法 phase/提前 return 后 failed，下一 job 继续，terminal cancel 不改 completed。                    | 最终通过；metadata 状态机，不是 native load/enable 或游戏行为证据。                                                                                        |
| Q06 | queued/active 重复取消不破坏单并发        | 并发重复 cancel、AbortSignal/run_closed、cancelled/inconclusive 持久化，后续 job 等 settle 才执行。                                             | 最终通过；没有 BDS/Java 进程树清理。fixture child 自行退出，无按 name kill。                                                                               |
| Q07 | 重启恢复与发布崩溃安全                    | 真实 child queued/running+stale lock 恢复 interrupted；腐坏 summary/provenance 拒绝；四阶段 legacy UUID 和实际 input 已落盘/task 未发布 child。 | 原失败已红 -> 绿；最终通过。新 staging 整目录原子 publish；缺 task/staging 只诊断并保留/忽略，不删除未知 bytes。                                           |
| Q08 | 严格 runId/安全文件路径                   | recording 对各 reader/cancel 的 traversal/Windows 特殊路径；records junction 指向原哨兵仍 unsafe_path，原 SHA 不变。                            | 最终通过；仅在测试新建 fixture 注入，不碰用户目录；unsafe_path 不被伪装成功。                                                                              |
| Q09 | header/sequence/tick/payload 与全记录语义 | 合法并发 append/分页；错 protocol/header/phase/payload/tick/after final；页大小 1/2/3/直接 cursor2 的 tick 回退和无 final boundary。            | 原跨页/终态腐坏红 -> 绿，最终通过。流式审计整段而只保留有界页；坏记录 storage 拒绝且 summary/disk incomplete/inconclusive，不改已 completed 的 procedure。 |
| Q10 | 记录/日志/查询有界，缺失不装完整          | 文件 count/bytes、overflow/drops、UTF-8 截断、page/游标/bytes；真缺段 incomplete；active 旧 file list gate；已知 drops 残段仍可读。             | 最终通过；竞态红 -> 绿，旧 list 不再与新 complete count 比较产生永久假缺段；真 overflow/drop 不强行要求 final 或宣称 complete。                            |
| Q11 | 故障不污染输入或毒化后续调度              | throw、非法状态/seq、真实 records/task 路径 I/O 故障，原 project/history/world snapshot 不变，后续 job 完成。                                   | 最终通过；注入只破坏独立 fixture，没有执行 candidate，不验证真服退出/完整 watchdog。                                                                       |
| Q12 | 完成/观察/判定/来源分开                   | completed != pass、scope=mock-metadata、authoritative=false；伪官方 provenance 拒绝；overflow/无观察/腐坏后 inconclusive。                      | 最终通过；record-corrupt 检出后已持久化 incomplete/inconclusive。没有 pass verdict，不等于 Minecraft 结果可信。                                            |
| Q13 | 同一完整树可追溯构建/回归                 | 冻结 `0f3a43ab...` / `bf03e617...`；五命令实际 exit 0，targeted125/125，CI Rust14/14 + JS/TS204/204，D 盘隔离日志/target/temp。                 | 最终基础集成回归通过，原 core/runtime 均为祖先且内容 exact 一致；之后仅本 docs 改动。不是旧 worktree 结果或真服 M0-M7 验收。                               |
| Q14 | native stub/compiled/loaded/observed 分层 | 源码/manifest/xmake 一致性、精确 `=26.60.13`、能力禁用和真实环境 blockers；既有 MCP schema/stdio 工具数量回归。                                 | 源码一致性通过；Bedrock native 未编译/未加载/未握手/未采集，BDS/Java 真服未启动。原 MCP 57 工具不变。                                                      |

## 3. 已执行检查与命令台账

### 初始化事实

- QA 工作树基线 commit：`2625096f193d47521840ab090fd9caf94b2cb583`；tree：`0bf74e5ff9439b5ebf78c31d535940f59515300b`。
- 已读：`docs/REHEARSAL_PLAN.md`、根/server `package.json`、server `tsconfig.json`、`scripts/run-tests.mjs`、`scripts/build-wasm.mjs`、`tests/support/environment.ts` 与现有测试样式。
- 在本工作树搜索 `AGENTS.md` 未发现；没有假定其他工作树或被忽略的 `.local` 内容可用。
- 本次环境命令实际输出：Node `v26.12.1`，npm `11.18.0`，cargo `1.99.1 (5f94df478 2026-08-27)`，rustc `1.99.1 (58cf8f9c3 2026-10-13)`。
- runner 自动发现 `tests/*.test.(ts|mjs)`，server `tsconfig` 包含 `src/**/*.ts`；本轮不修改 package/test runner。
- session TODO 工具返回 `No active session found`，改用团队共享任务逐项记录。QA-1 为矩阵；QA-2 为独立测试；QA-3 为实际构建/故障验证；QA-4 为最终证据与后续路线。

### 接续独立 QA 的实际树与已执行命令

接续验证 worktree：`D:\workon\DynamicX\.snow\worktrees\team-1796453762853\rehearsal-final-qa`。本轮授权的本地 fast-forward、cherry-pick、定向 tests commit 和原成员祖先合并均已执行，无冲突、无 push：

| 阶段                       | 实际 commit / tree                                                                                    | 说明                                                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 保存全实现候选             | `b0edf676304633787802975c9385eef2f47b34fa` / `171b7e0ddb82f237e9414a7cd75d13ee9c945e64`               | 完整 core/runtime/四 tests/四 support/docs 的旧 QA 保存提交；第三轮和红色回归基线。                                     |
| 原 core 限定修复           | `85b06ca405b6d3c9e241d5d1d7c55192fb0d27fe`；QA cherry-pick `0131155023d27bde22df1ca8fef65d0bad041d6c` | 只改 manager/storage；恢复原子 publish、旧列表竞态与整记录审计。                                                        |
| QA tests 冻结              | `bafb3ec8aec9c095a704c222b2eb24a0f4944597` / `bf03e61706030012c469680860431c578035e2a0`               | 只改 jobs/recording/crash-child；post-fix125 通过后定向提交。                                                           |
| 原成员祖先集成、五命令冻结 | `0f3a43ab9437a81925e67ef368a2da5fcf3ac22d` / `bf03e61706030012c469680860431c578035e2a0`               | 正常 merge 原 core85b06ca 与 runtime `64cc87730bf51c4ff82639c8b119ec5df61494dd`；前后业务 exact diff exit0，tree 未变。 |
| 结果文档追加               | 此文件最后追加，独立 docs-only commit                                                                 | 不写自身提交 SHA；相对冻结 commit 的差异只能是此文件，代码/测试不再改。                                                 |

本轮新增代码树（23 文件；历史设计稿和原有 package/Service/catalog 不改）：

```text
apps/server/src/rehearsal/{index,manager,mock-runner,profiles,recording,storage,types,validation}.ts
scripts/rehearsal-probe.mjs
native/bedrock-rehearsal/{.gitignore,manifest.json,xmake.lua,src/NativePlugin.cpp,src/NativePlugin.h}
tests/rehearsal-{input,jobs,recording,runtime}.test.ts
tests/support/rehearsal-{api,crash-child,fixtures,probe}.ts
docs/REHEARSAL_PROGRESS.md
```

日志精确根目录：`D:\workon\DynamicX\.snow\worktrees\team-1796453762853\rehearsal-final-qa\target\rehearsal-final-qa\logs`。下表文件名均相对此目录；每个命令旁保存 `.exit.txt`，`frozen-tree.txt` 记录代码树和隔离环境，`checksums.txt` 保存原始日志字节 SHA-256。日志在忽略的 target 中，不作为 Git 产物加入；原红色日志不覆盖。
归档存放位置：上述 worktree 日志路径为执行时路径；lead 在 cleanup 前将 26 份日志归档到主目录忽略路径 `D:\workon\DynamicX\target\rehearsal-qa-20261205`（相对主目录 `target/rehearsal-qa-20261205`），cleanup 后请在此查找；原始日志字节与 `checksums.txt` 校验值保持不变。

`CARGO_TARGET_DIR` 是本 worktree `target/rehearsal-final-qa/cargo/` 的绝对路径，`TEMP`/`TMP` 都是 `target/rehearsal-final-qa/tmp/` 的绝对路径，全部 D 盘。复用已有 workspace node_modules 解析和本地 Wasm std，没有 npm ci、大型工具安装、BDS/SDK 下载、清理用户数据/其他 worktree、按进程名终止或 push。故障 child 仅自行退出；CI 资源是合成格式 fixture，没有 Minecraft APK/Mojang 美术或真服。

四文件 targeted 命令：

```powershell
node --import tsx --test --test-reporter=tap tests/rehearsal-input.test.ts tests/rehearsal-jobs.test.ts tests/rehearsal-recording.test.ts tests/rehearsal-runtime.test.ts
```

原候选新回归命令（PowerShell 正则 OR 位于代码围栏，不是表格分列）：

```powershell
node --import tsx --test --test-reporter=tap --test-name-pattern='execution budget|recovery preserves partial|active file snapshot|corrupt record ordering|rejects malformed protocol|missing initial/final observations|event/byte/count overflow' tests/rehearsal-jobs.test.ts tests/rehearsal-recording.test.ts
node --import tsx --test --test-reporter=tap --test-name-pattern='after persisted input before task publication' tests/rehearsal-jobs.test.ts
```

| 命令/阶段                                               | 实际结果                                                                                                                           | 日志 / 证据范围                                                                                                                                                              |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 第三轮四文件，b0edf67 未改 tests                        | exit **1**；113 tests / 106 pass / 7 fail / 0 cancelled / 0 skipped；137193.3353ms。                                               | `targeted-round3.log`；5 叶+2 父失败，runtime 全通过，旧腐坏 summary/事件 8 叶通过。                                                                                         |
| 原候选 + QA 修正/新增回归过滤                           | exit **1**；40 tests / 29 pass / 11 fail / 0 cancelled / 0 skipped；3455.1587ms。                                                  | `regression-before-fix.log`；旧断言/预算门控绿，新三类业务与无 final 语义红。                                                                                                |
| 发布前实际写阶段 child crash 过滤                       | exit **1**；1 test / 0 pass / 1 fail；633.1302ms；child 自行 exit **0**。                                                          | `publish-crash-before-fix.log`；真实 input 已落盘且 SHA 核对后 root reopen 报 not_found。                                                                                    |
| 新 fix + QA tests post-fix 四文件初检                   | exit **0**；125 tests / 125 pass / 0 fail / 0 cancelled / 0 skipped；5232.975ms。                                                  | `targeted-post-fix.log`；同一完整实现，未冻结 tests 初检，随后定向 commit。                                                                                                  |
| 冻结集成 tree 四文件最终 targeted                       | exit **0**；125 tests / 125 pass / 0 fail / 0 cancelled / 0 skipped；5400.983ms。                                                  | `targeted-final.log`，SHA-256 `fa6f0833b0b1d3ef2557bea72f0424e1b466003934d6d0734638b9a85d036687`。                                                                           |
| `npm run build`                                         | exit **0**；Rust release17.67s、server tsc、web tsc/Vite45modules 通过。                                                           | `build-final.log`，SHA-256 `c6d6224b0e35edefb25ce73b8a1d9e79bb50d8a6dc3cee1705227ddde8dc1b61`。不编译 Bedrock 插件。                                                         |
| `cargo fmt --all --check`                               | exit **0**，无输出。                                                                                                               | `fmt-final.log`，空文件 SHA-256 `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`。                                                                         |
| `cargo clippy --workspace --all-targets -- -D warnings` | exit **0**；全目标 dev 检查 8.40s 通过。                                                                                           | `clippy-final.log`，SHA-256 `c174ef9f08bee26561f6589865f7a0e1696e55cf28bf89f11492836a44e182b7`。                                                                             |
| `npm run test:ci`                                       | exit **0**；Rust14/14pass，bin/doc 各 0；22 份 JS/TS 共 204tests/204pass/0fail/0cancelled/0skipped；JS duration10534.5107ms。      | `test-ci-final.log`，SHA-256 `6631f85d0323f12cc14f171950734e6044f65b5ae96cd62820983e55e1230417`；Wasm520021bytes、no host imports、ABI1；既有 MCP stdio 握手/schema57 通过。 |
| `node scripts/rehearsal-probe.mjs`                      | exit **0**；source/SDK/runtime missing，xmake/clangCl/cl/cmake/ninja 未发现；Node 可用，lip 仅路径发现未执行。全部真实能力 false。 | `probe-default.json`，SHA-256 `f0be759b9aefb33b031e2af39d08b8bea7c4d45eb39a70221a6885e7f989e54d`。只有本隔离 worktree 环境事实。                                             |
| `node scripts/rehearsal-probe.mjs --strict`             | exit **1**，预期“未编译/未运行”诊断，**不是测试失败**。                                                                            | `probe-strict.json`，SHA-256 `6a8cf4c987c96ab962d6da7e21c8733e5038cfa5a03b4922b72f4730fdc04dfc`。                                                                            |
| Bedrock native 编译/加载/握手/真服场景                  | **未执行、未验证**。                                                                                                               | 源码一致性测试和 DynamicX Rust native-engine 构建不等于 Bedrock 插件编译或 BDS 启动。                                                                                        |

非阻塞诊断：build/CI 中 Cargo Windows bin/lib 产生 `dynamicx_engine.pdb` 输出同名碰撞 warning；实际退出码仍 0，不改原 package/engine 来消除历史警告。发布崩溃测试中的 `DYNAMICX_REHEARSAL_UNPUBLISHED_RUN` 是预期诊断；orphan/staging 内容保留的断言通过。PowerShell 对原生命令 stderr 附带的 `NativeCommandError` 包装不等同进程失败，以上按真实 LASTEXITCODE 记账。

第三轮旧测试修正：fractional sequence 按更早协议边界返回 `invalid_event`；duplicate fixture 改为合法初始 header 的 sequence 重放以单独验证 `invalid_sequence`；缺 final 实际 reason 为 `final-keyframe-missing`；100ms 预算改为 runner gate 后触发 manager 实际预算 callback，辅助 deadline 保持真实，不用慢盘 IO 衡量 native tick/watchdog 精度。没有为旧断言回改业务。

独立 disk 回归红 -> 绿：P1 四阶段 legacy UUID 和实际 input 落盘/task 未发布 child 不再阻断 root；P2 active 旧列表读取在 runner 完成后重新获取稳定列表，不再永久假缺段；P2 跨页 tick 回退/合法 header 但无 final 边界，无论页大小或直接 cursor 均 storage 拒绝且持久 summary 为 record-corrupt/incomplete/inconclusive，仍保留 procedure completed。已知 overflow/drop 残段可读但 incomplete；真正缺 segment 也持久 incomplete，不能把“检出坏记录”写成“记录完整”。

原始数据实证：`tests/support/rehearsal-fixtures.ts` 将 `original/project.json`、`original/history.json`、`original/world/level.dat` 和 `original/world/db/CURRENT` 全部按长度+SHA-256 快照。成功、失败、取消、重启、写盘故障及路径攻击测试结束后比较 before/after，最终 targeted 和 CI 均通过原始哨兵未变断言。这只证明本轮独立 fixture，不冒充现有 Service/真实存档接线。

### 当前实际 API 与使用边界

- `apps/server/src/rehearsal/index.ts` 导出 `RehearsalManager`、`MOCK_PROFILE`、`createMockRunner`、`RehearsalError`、`DEFAULT_LIMITS` 及类型。使用 `await RehearsalManager.open({ dataRoot, runner?, limits? })`；`dataRoot` 必须是调用方明确选择的独立数据根。
- 唯一可用 profile 是 `mock-v1`：`kind=mock`、`gameVersion=not-applicable`、`digestScope=mock-descriptor`、`loader=null`、`authoritative=false`；录制 true，replay/realTime/step false。摘要是 mock 描述，不是 BDS/loader/binary 摘要。
- `start({ profileId, projectId, expectedUpdatedAt, projectSnapshot, candidateOperations, scenario })` 校验一致的 snapshot ID/修订和非空 version，接受 canonical JSON，首次 await 前深拷贝/冻结；返回 queued summary，不等待长 runner。`candidateOperations` **只保存，不执行、不模拟、不 apply**；项目版本不会自动提升为候选 BDS 版本，也没有完整 Minecraft schema/edition 校验。
- `inspect(runId)`、`list({ offset?, limit? })`、`cancel(runId)`、`readInput(runId)`、`readEvents(runId, { afterSequence?, limit? })`、`readLogs(runId, { offset?, limit? })`、`close()` 是独立 manager API。结束的 snapshot 可见后还有短持久化队列；测试通过幂等 terminal `cancel` 等待冲刷，不能把首次见到 terminal 当成 fsync 承诺。
- 状态为 queued -> preparing -> starting -> loading -> running -> collecting -> completed，另有 failed/cancelled/interrupted。单并发槽位和 root lock 在不合作 runner 真正 settle 前保留；取消/超时/close 可先更新终态，不承诺停止外部游戏进程。`close()` 的 `shutdownGraceMs` 只限制等待，不强杀任意 PID。
- 输入与记录在 `dataRoot/rehearsals/`：创建时先在 `.dynamicx-rehearsal-staging-*` 写完整 input/task/records 后整目录 rename publish 到 runId；遗留 staging/缺 task 的 legacy UUID 目录保留并警告，不删除未知数据。已发布目录含不可变 `input.json`、原子替换 `task.json`、`records/<12 位 sequence>.json` 和有界 `diagnostics.ndjson`。runId 严格 UUID；普通目录/文件与链接检查，不提供任意路径访问。JSON typed 64 位值按 decimal string 原样保存，不是 NBT 解释器。
- event 固定 8 字段：protocolVersion/runId/requestId/sequence/tick/phase/type/payload；初始与 final 为 keyframe，delta 只含唯一 key/before/after 的 changes。`readEvents` 无论 cursor/page 大小均流式校验整份有界记录，但只保留请求页；终态先冲刷短队列，active 旧列表跨完成时刷新，不阻塞长 runner。mock tick 仅合成 marker；不存在真实 localhost IPC、握手、游戏采集或状态重建/seek API。
- `executionStatus` 与 `observationCompleteness`、`verdict`、`engineProvenance` 分离。正常 mock 可为 `completed + complete(mock-metadata) + not-evaluated`，溢出/缺帧/故障 incomplete/inconclusive；后来检出磁盘腐坏短队列持久化 record-corrupt，不改 procedure 已完成事实。**没有 pass verdict**，不提供真服替代成功。
- 默认限制：输入 4 MiB / 1000 operations，1000 runs / 100 queued，10000 events / 每事件 64 KiB / 录制 64 MiB，log 1 MiB / 单条 4096 bytes / 1000 条，page 上限 100 项 / 1 MiB，pending 8，maxRunMs 60000 / shutdownGraceMs 1000。只允许下调；查询默认 limit 50。
- 从项目根运行只读 probe：`node scripts/rehearsal-probe.mjs`；可选 `--project-root`、`--source-root`、`--sdk-root`、`--runtime-root`、`--cache-root`、`--strict`、`--help`。根参数只读现有路径，不自动 prepare/install/download。候选固定 BDS `1.26.60.6` / LL `26.60.13` / runtime-data `26.60.6-server.20` / LL source `b6b6bbf005203eea9eace18ce3e5967970a6795d`，fingerprint `243f9cf4c155cd1e7d9c5a9c6d76cccbbb5bcdfdb225080a75f2b6a82296c133` 仅 expected identity。
- probe 即使合成 metadata、headers、hash 全匹配，也只输出 `metadata-match-unverified`，不是编译或真实启动。native manifest 的精确 LL 依赖是 `=26.60.13`；xmake 源码是 Windows/x64 生命周期骨架，不是已编译二进制。
- 以上未接现有 Service、HTTP、MCP、SSE 或 WebUI；没有新增 `runtime_manage/rehearsal_*` 工具，原 MCP catalog **57 工具不变**。当前命令没有开启 Minecraft 真服。

## 4. 完整后续路线待办

本轮目标是交付第一批可测基础，不承诺一次完成设计中约 65–110 人日的 M0–M6。以下未勾选项均不是已完成功能。

### M0：环境与 Bedrock 真服 PoC

- [x] 固定并核实 BDS `1.26.60.6` / LeviLamina `26.60.13` 组合，完成原生插件编译并在真服加载/启用/卸载验证。
- [x] 验证仅本机隔离与控制通道：opt-in `LoopbackGuard`（`DYNAMICX_REHEARSAL_LOOPBACK_ONLY=1`，4/4 通配符绑定改写为 `[::1]:7551`、`unhook=true`）与 opt-in 本机认证 `IpcServer`（`127.0.0.1` + `SO_EXCLUSIVEADDRUSE`、NDJSON v1、`handshake`/`ping`/`get_spawn`/`get_block`、`ServerThreadExecutor` 派发、`CHUNK_UNLOADED` 诚实返回）。
- [ ] 实测 engine tick/subTick 对应关系、采样阶段、输入时序与预热边界。
- [ ] 观察拉杆/按钮、方块变更流、容器/NBT-only 与实体；保存初始状态、序号变化及最终快照。
- [ ] 与同版本原版 BDS 对照；证明原项目/原存档不变，再讨论新增正式项目目标。

### M1：通用任务与记录

- [x] 独立 mock 基础：profile、不可变输入、单并发 manager、状态/取消/恢复、记录界限、发布崩溃/读取竞态/跨页完整性与现有功能合成回归已验证；详见 Q01-Q14。此勾选不代表完整 M1 或真服已接入（`RehearsalManager` 仍为 `kind: 'mock'`）。
- [ ] 仍未交付：Node 侧客户端接入真实 localhost TCP/NDJSON IPC、控制通道背压与 `RehearsalManager` 真服 runner 接线（原生插件侧已具备 `handshake`/`ping`/`get_spawn`/`get_block`）。
- [ ] 仍未交付：启动/运行/收尾分段超时、完整 watchdog、真实进程身份与仅本任务进程树清理；现有 mock 单预算不替代。
- [ ] 仍未交付：真实 keyframe/diff 采集、随机跳转重建、类型化 NBT/64 位精度语义、观察缺口与 assertion inconclusive；现有 JSON 原样保存不替代。
- [ ] 后续接入 Service 时证明编辑、查询、取消不被游戏运行占用全局队列；不能只以独立 manager 测试替代。

### M2：Bedrock 场景运行

- [ ] 精确项目版本集成、项目副本转换与装载，加载区/ROI/缓冲区/越界证据。
- [ ] 固定预热、规则、天气、时序输入和实体策略，确认 tick 0。
- [ ] 真服验收活塞门、观察者/中继、漏斗/容器、流水/重力、命令链、实体/矿车六类场景。
- [ ] 层、NBT/容器、实体生命周期、命令结果、基础断言与 incomplete/inconclusive。

### M3：草案、MCP 与回放 UI

- [ ] 复用副本变换验证，不另写方块合法性；显式 apply 校验原修订和草案 hash。
- [ ] `runtime_manage` / `rehearsal_start` / `rehearsal_inspect` / `rehearsal_cancel` / `rehearsal_apply` 的真实集成与 schema/catalog/安全元数据回归。
- [ ] 有界查询、SSE、只读回放、时间线、关键帧/差分、失败和观测缺口提示。
- [ ] 不覆盖原项目，不将状态重建 UI 宣称为官方客户端画面。

### M4 / M5：Java 后端

- [ ] M4：Java 21 + NeoForge `1.21.1`，精确 loader/Mod，真实输入/观察与 tick 完成确认。
- [ ] M5：Java 17 + Forge `1.20.1`，独立兼容适配；不使用该版本不存在的原生 `/tick`。

### M6：日用闭环

- [ ] 一键准备/缓存/重试、可信本地运行环境诊断与记录清理；不在每次运行自动升级。
- [ ] MCP 关键帧与本机资源接入；连续运行、故障、缺资源/版本和旧编辑/导出/dry-run 回归。
- [ ] 启动超时、端口占用、进程崩溃、MCP/控制通道断开、写盘失败/满队列及服务退出/重启验收。

### M7：可选安全实时单步

- [ ] 独立控制推进与真实 tick 边界 gate；暂停时查询/取消仍响应。
- [ ] 多次 step 增量与异步任务/watchdog 验收；未通过前只提供录制后逐帧查看，不宣称可用单步。
