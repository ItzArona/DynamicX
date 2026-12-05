# 真实运行时预演：实施进度与证据审计

日期：2026-12-05。状态：第一批 M0/M1 基础模块并行实施中，**不是完整里程碑验收，也不是真实 Minecraft 预演已可用**。

历史设计和验收标准见 [REHEARSAL_PLAN.md](REHEARSAL_PLAN.md)。本文件只追加本轮实际交付、证据与缺口，不改写该历史设计稿。

## 1. 本轮范围与验证等级

| 责任 | 允许改动 | 本轮边界 |
| --- | --- | --- |
| rehearsal-core | `apps/server/src/rehearsal/**` | 独立的 profile、固定输入、任务/协议/有界记录和 mock runner 基础；不接入现有 Service、MCP、HTTP 或 WebUI。 |
| runtime-poc | `scripts/rehearsal-*.mjs`、`native/bedrock-rehearsal/**` | 默认只读的工具/版本探测与原生插件骨架；安装、编译、真服行为只能按真实执行结果记账。 |
| rehearsal-verify | `tests/rehearsal*.test.ts`、`tests/support/rehearsal*`、本文件 | 独立测试、安全审查和同一集成 tree 的构建/回归证据；不补写 core/runtime 业务。 |

证据等级必须分开：

- **源码/环境已验证**：只表示本轮读到的源码、固定依赖信息或真实探测输出；不等于已安装匹配运行时。
- **mock/故障注入已验证**：只表示 Node 测试 runner、合成输入和本地文件生命周期符合断言；不代表游戏逻辑、原版兼容性或真实 tick 精度。
- **官方真服未验证**：没有匹配 BDS/LeviLamina 的实际启动、握手、独立小场景采集与原版对照证据，就保持此状态。不能从 TypeScript/Rust 构建成功推导真服通过。

本轮不新增可用 MCP 工具、不增加项目目标版本、不改原项目/存档、不接入回放 UI、不把旧 `dry_run` 当真服后备、不提供可用的实时 step。

## 2. 需求—证据矩阵

以下矩阵为验收待办，不是通过声明。测试仅针对成员实际交付的 API，不虚构真服结果。

| ID | 需求与风险 | 独立验证方法/预期证据 | 当前状态与边界 |
| --- | --- | --- | --- |
| Q01 | 工具、BDS/LL 与版本事实不能靠推断 | 默认只读探测 JSON、固定 source/commit/版本、缺组件理由；用隔离 fixture 测可用/不可用分支。 | 待 runtime API/提交；本工作树不含被忽略的上游源码。 |
| Q02 | 固定输入不可变，失败不写原项目 | 修改调用方嵌套对象/返回快照；比较保存输入/hash；原项目文件、修订、历史的磁盘 before/after；成功与失败均验证。 | 待 core API/提交；不宣称现有 Service 已集成。 |
| Q03 | profile 必须合法、精确匹配且不自动降级 | 合法 mock profile；非法 ID/版本/edition/能力/来源以及不匹配输入拒绝；不替换现有项目目标。 | 待 core API/提交。 |
| Q04 | 单并发且运行任务不阻塞 caller | 受控 runner gate、active/maxActive 计数；start 在 gate 释放前返回；排队任务不提前执行；状态/取消仍可调用。 | 待 core API/提交；只验证独立 manager，不代表 Service 编辑队列已接线。 |
| Q05 | 状态机、runner 抛错与异常收尾 | 采集合法状态序列；非法跃迁明确拒绝；runner throw 收敛 failed，后续任务可继续；终态不被覆盖。 | 待 core API/提交。 |
| Q06 | queued/running 重复取消安全 | 多次 cancel 返回一致终态/取消请求；保留诊断，后续任务能执行；只操作本轮临时 fixture。 | 待 core API/提交；不验证进程树终止。 |
| Q07 | 服务重启识别遗留任务 | 隔离目录构造持久化 nonterminal；新 manager init 后为 interrupted；已结束任务保持；核对磁盘 JSON。 | 待 core API/提交；不盲杀 PID。 |
| Q08 | runId/path traversal 与危险路径 | `..`、分隔符、绝对路径、编码、Windows 特殊路径等；拒绝且根外哨兵文件不变。 | 待 core API/提交。 |
| Q09 | 协议/记录顺序、tick/phase/payload 合法 | 合法 envelope；错误 protocol/runId/seq/tick/phase/payload/不实来源拒绝；并发 append 仍保持连续顺序。 | 待 core API/提交；不声称 subTick 是整 tick-end。 |
| Q10 | 记录有界，溢出/写盘故障不得伪装完整 | 实际文件字节/分片大小、分页上限/游标与 seq；超过限制显式 overflow/incomplete；I/O 故障保留失败证据且不假称通过。 | 待 core API/提交；只按实际支持的界限测试。 |
| Q11 | 故障不能污染原始数据或拖死调度 | runner throw、无效状态/seq、记录 I/O 故障；输入/哨兵磁盘 before/after；故障后第二个 job 能执行。 | 待 core API/提交。 |
| Q12 | mock 与真实来源必须区分 | `executionStatus`、`verdict`、`observationCompleteness`、`engineProvenance` 分离；mock 始终标识 mock，不允许提交伪官方来源；缺数据不得自动 pass。 | 待 core API/提交；官方真服未验证。 |
| Q13 | 同一树的集成回归 | 全部成员提交进入同一验证分支后记录 commit/tree；targeted、server/full build、Rust check 与 `test:ci` 的实际命令/退出码/计数；隔离 `CARGO_TARGET_DIR`。 | 待全部成员提交；初始基线 `2625096f193d47521840ab090fd9caf94b2cb583`。 |
| Q14 | 骨架不冒充 native/真服验收 | 区分 stub/compiled/loaded/handshaken/observed；保留工具缺失与未执行的原始诊断，列出后续验收。 | 官方真服未验证；native 构建结果待 runtime 报告。 |

## 3. 已执行检查与命令台账

### 初始化事实

- QA 工作树基线 commit：`2625096f193d47521840ab090fd9caf94b2cb583`；tree：`0bf74e5ff9439b5ebf78c31d535940f59515300b`。
- 已读：`docs/REHEARSAL_PLAN.md`、根/server `package.json`、server `tsconfig.json`、`scripts/run-tests.mjs`、`scripts/build-wasm.mjs`、`tests/support/environment.ts` 与现有测试样式。
- 在本工作树搜索 `AGENTS.md` 未发现；没有假定其他工作树或被忽略的 `.local` 内容可用。
- 本次环境命令实际输出：Node `v26.12.1`，npm `11.18.0`，cargo `1.99.1 (5f94df478 2026-08-27)`，rustc `1.99.1 (58cf8f9c3 2026-10-13)`。
- runner 自动发现 `tests/*.test.(ts|mjs)`，server `tsconfig` 包含 `src/**/*.ts`；本轮不修改 package/test runner。
- session TODO 工具返回 `No active session found`，改用团队共享任务逐项记录。QA-1 为矩阵；QA-2 为独立测试；QA-3 为实际构建/故障验证；QA-4 为最终证据与后续路线。

### 集成命令（待执行，不是已通过）

最终使用 QA 工作树内 `target/rehearsal-verify` 作为 `CARGO_TARGET_DIR`，避免碰用户主工作树的运行中 engine/构建锁。不杀无关进程，不按 Node/Java/BDS 名称批量终止，不 push。

| 命令/检查 | 实际结果 | 证据范围 |
| --- | --- | --- |
| targeted rehearsal tests | 待 core/runtime 可测提交与实际命令 | 独立模块、mock、故障注入。 |
| `npm run build` | 待全部成员提交同一 tree 后执行 | Rust release + server TypeScript + web 构建，不含 native 构建。 |
| `cargo fmt --all --check` | 待执行 | Rust 格式。 |
| `cargo clippy --workspace --all-targets -- -D warnings` | 待执行 | Rust 静态检查。 |
| `npm run test:ci` | 待全部成员提交同一 tree 后执行 | 合成资源、Rust/native/Wasm/JS 回归，不代表官方真服。 |
| native/plugin 构建与真实启动 | 未验证 | 需要匹配 SDK/编译工具、BDS/LL、握手与场景证据；不能用 mock 替代。 |

最终结果必须填入真实退出码、测试数、失败/跳过原因和验证 tree；不引用其他 tree 的历史通过结果作为本轮集成通过。

## 4. 完整后续路线待办

本轮目标是交付第一批可测基础，不承诺一次完成设计中约 65–110 人日的 M0–M6。以下未勾选项均不是已完成功能。

### M0：环境与 Bedrock 真服 PoC

- [ ] 固定并核实 BDS `1.26.60.6` / LeviLamina `26.60.13` 与 runtime-data 的真实解析版本、摘要和来源。
- [ ] 补齐 xmake/LLVM/SDK；在隔离目录编译原生插件，记录真实编译命令/输出。
- [ ] 启动匹配真服，验证 load/enable/disable、独立世界、仅本机握手、断开和退出。
- [ ] 实测 engine tick/subTick 对应关系、采样阶段、服务器线程调度、输入时序与预热边界。
- [ ] 观察拉杆/按钮、方块、容器/NBT-only 与实体；保存初始状态、序号变化及最终快照。
- [ ] 与同版本原版 BDS 对照；证明原项目/原存档不变，再讨论新增正式项目目标。

### M1：通用任务与记录

- [ ] 验证本轮实际交付的 profile、不可变输入、单并发 manager、状态/取消/恢复、mock 与记录界限；按实际结果更新矩阵。
- [ ] 如本轮未交付：真实 localhost TCP/NDJSON IPC、随机握手、身份/版本核验与控制通道背压。
- [ ] 如本轮未交付：启动/运行/收尾分段超时、watchdog、真实进程身份与仅本任务进程树清理。
- [ ] 如本轮未交付：真实 keyframe/diff 采集、随机跳转重建、类型化 NBT/64 位精度、观察缺口与 assertion inconclusive。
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
