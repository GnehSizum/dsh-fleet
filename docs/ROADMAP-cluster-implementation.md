# dsh-fleet 集群架构实施路线图

> 状态：当前实施路线（2026-12-16 DeepSeek / Codex / Agy 三方收敛），基于 dsh-fleet 0.29.15、DSH 0.3.0-rc.2。M1、M2、M2.5 已实现并验证（2026-12-16）；M2.5 宿主 Go/No-Go 决议为 **No-Go**，不进入 M3/M4。
> 历史：Stage 0 已冻结（2026-12-13）；Stage 1 / MVP-A 实现与固定评测已完成。
> 架构层名称：**Durable Execution Plane（DEP，持久执行平面）**；**dsh-fleet** 是当前实现。
> 关联文档：[集群协作架构](CLUSTER-ARCHITECTURE.md)、[子代理协作计划](PLAN-subagent-collaboration.md)、[验收流程](VERIFIER.md)、[Stage 1 评测](EVAL-stage1.md)。

## 0. 当前路线结论

当前路线收敛为 `M1 → M2 → M2.5 → M3 → M4`，按阶段退出条件推进，不跳阶段：

```text
M1  P0.5 执行器收口（三层关闸、idleTimeoutMs / maxDurationMs、进程组回收、文档口径）
 ↓
M2  Gate 0/1 与并发保护（ownedPaths 租约、同 worktree 并发边界、反作弊分级、跨家族异构 Verifier、固定评测）
 ↓
M2.5 成本归因与降本 Go/No-Go（保留 1.5× 目标，宿主裁决是否进入团队阶段）
 ↓
M3  Phase 1A 团队状态基础（极简状态机、teamId/taskKey/原子 ledger、fleet_wait、取消传播、重启对账）
 ↓
M4  Phase 1B 受限 Foreman 试点（静态审批派发器，首轮最多两个独立子目录任务并发）
```

现有评测证明独立 Verifier 有价值，但 D 组成本为 C 组的 1.92× 耗时、2.09× token，超过原 1.5× 目标。因此 M2.5 是进入 M3/M4 前的硬门槛；未通过时允许在隔离环境继续降本，不允许默认启用、扩大并发或规模化推广。

## 1. 阶段目标与退出条件

### M1｜P0.5 执行器收口（已完成 2026-12-16）

**目标**：建立可强制、可验证的执行器边界与超时治理，并修正文档口径。

交付：

- 执行器嵌套编排采用三层关闸：①硬开关（Codex 仅允许禁用 `multi_agent` / `multi_agent_v2` 并能由能力探测确认；Agy 通过 L0 工具白名单/拒绝列表拒绝 `swarm`、`teamwork`、`workflow`、`subagent` 等编排工具）；②启动期能力探测按 CLI 版本与配置指纹缓存，无法确认限制生效时拒绝派发（fail-closed）；③执行期检测与事后审计，发现违规嵌套调用即失败并记录审计/trace。
- 实现 `idleTimeoutMs`：只有结构化工具事件、实际文件差异变化和合法状态推进重置空闲计时；普通 stdout、重复消息、心跳和无变化事件不重置。
- 实现独立的 `maxDurationMs` 总时限；`timeoutMs` 保留为旧配置兼容别名。超时分类区分 `idle_timeout` 与 `timeout`，记录停止原因及证据。
- 超时停止流程为 SIGTERM、限时收集脱敏证据、随后对进程组发送 SIGKILL 并确认退出。
- 修正 CLUSTER-ARCHITECTURE、EVAL、P2-READINESS 等文档的过期状态。

退出条件：默认关闸、能力不支持或未知时拒绝派发、违规嵌套审计、有效进展不被误杀、超过 idleTimeoutMs / maxDurationMs 被正确回收、子进程组与锁完全释放、既有单票回归全部通过。

### M2｜Gate 0/1 与并发保护（已完成 2026-12-16）

**目标**：补齐事前路径保护、反作弊分层和 Verifier 异构强制，为团队写入打基础。

交付：

- `ownedPaths` 规范化、冲突检查和独占租约，包含 TTL 与续租；正常结束、取消、崩溃和超时统一回收，释放前先确认旧执行器停止。
- 共享配置文件（`package.json`、lockfile、`tsconfig` 等）默认只读或全局互斥。
- 同一 worktree 默认串行；仅当两个任务位于独立子目录、读写依赖无冲突、构建/测试缓存与资源独立、验证命令可限定作用域时允许双并发；全量构建/测试和全局差异检查在并发结束后统一执行。
- Gate 0 增量反作弊扫描：高置信信号（新增无因 `.skip`/`.only`、断言骤降、新增 `@ts-ignore`/`@ts-expect-error`/`eslint-disable`）硬阻断；中置信信号交 Gate 1 复核，保留原始差异和判定依据。
- Gate 1 异构校验按实际 provider + 规范化 model family 跨家族判定，生产验证优先跨 provider；身份不可确认时拒绝通过；非生产调试降级需宿主显式签字并写审计，结果不得用于生产验收。
- 沿用固定 8×4×3 评测并分别报告质量与成本结果。

实现说明：当前 Fleet 为每张工单使用独立 worktree，因此并发保护以**仓库级路径独占租约**落地：路径重叠、父子目录、符号链接别名和共享配置自动串行；声明路径完全不相交的工单可在并发与池允许时并行，全量构建/测试与全局差异检查仍在各票取证/审查阶段执行。同 worktree 内多任务共享写入属于 M3/M4 团队能力，届时沿用同一租约边界。固定 8×4×3 评测资产及离线注入、跨票回放、P2 readiness/成本测试在 `pnpm check` 中复跑通过（47 个测试文件，840 passed / 4 skipped），质量门槛未削弱；本轮未再次发起 96 次真实模型配对运行，Stage 1 成本记录保持不变并进入 M2.5 成本门禁。

退出条件：路径重叠、父子目录、符号链接、并发竞争与租约回收测试通过；双并发准入与串行回退测试通过；反作弊对抗集与合法重构对照通过；异构身份未知/同家族正确阻断；固定评测完成且不削弱既有质量门槛。

### M2.5｜成本归因与 Go/No-Go（已完成 2026-12-16，决议 No-Go）

**目标**：在进入多数任务编排前证明成本可接受。

交付：

- 按任务、执行阶段和 `requestId` 关联成本，归因 Context Pack、重复读盘、Verifier 上下文重建、重试开销；区分墙钟时间、输入/输出 token 与失败消耗，避免重复计费。
- 优先实施低风险降本：精简 Context Pack、复用未变化证据、diff-only 验证输入、按变更范围分层触发；不通过降低验证强度或删除失败样本来达标。
- 冻结 C 基线与 D 候选、题集、输入、构建配置、并发和重试预算，重复配对测量并报告波动、失败、重试、无改善及退化。
- 保留原 1.5× 目标作为默认口径，耗时和 token 分别评估；当前 1.92× / 2.09× 下，若 C 不变需降低约 21.9% 耗时和 28.2% token。由宿主在质量不退化且满足其批准口径后形成可审计 Go/No-Go 决议；口径变更须留痕并保留原口径对照。

退出条件：分项归因与降本前后同条件对比完成，质量无退化，宿主明确维持或重定义成本口径并签字；通过前不得进入 M3/M4。

实现与决议：追加 SQLite v14 成本归因事件，按工单/代次/run/`requestId`/阶段记录 builder、retry/fallback、evidence、verifier、review/notification 的耗时、输入输出 token、失败消耗、缓存命中与字节数，并保持 `run_usage` 与回放去重；低风险降本实现 Context Pack 精简（固定样例 447→368 字节）、Verifier 精简/diff-only 输入与全层通过输出省略去重（M2.5-B 后固定样例：纯文档 6881→3649、源码 6878→3648、测试 6884→3653、配置 6878→3648、混合 6896→3665 字节）及按 `docs/tests/source/config/mixed` 的安全分层输入，未绕过任何校验。固定基线脚本显示 D/C 耗时 1.92×、token 2.09×，未达 1.5×；本轮未重跑 96 次真实配对。宿主选择维持 1.5× 目标并判定 **No-Go**，详见 [M25-COST](../evals/stage1/formal/M25-COST.md)；固定配对复测方案见 [M25-REMEASURE](../evals/stage1/formal/M25-REMEASURE.md)，执行器首发样本触限后宿主已授权第 2 版修订（被测提交 `b563aee`、worker Codex gpt-6.3-astra/xhigh、根与 Verifier DS deepseek-flash/max、Agy 禁用、单次 45 分钟/60 万 token、整批 3000 万 token/36 小时），新批次 `M25-B-v1-rev2` 按 96 个样本位执行；不进入 M3/M4。

### M3｜Phase 1A 团队状态基础

**目标**：建立最小、确定性的多任务状态底座，默认关闭并保持旧接口兼容。

交付：

- 只实现 `queued/running/waiting/succeeded/failed/cancelled/timed_out` 七种状态，定义合法转换，终态不可回退。
- 单写者、单文件原子替换 ledger；`(teamId, taskKey)` 标识逻辑任务，每次执行使用独立 `requestId`，形成 1:N 重试记录并保留各次结果与成本。
- 新增 `fleet_wait` 事件驱动等待，替代轮询；定义等待超时、重复请求和终态幂等语义。
- 父/团队取消级联终止在途执行器，确认退出后释放 `ownedPaths`；宿主重启依据 ledger、进程组和进程启动身份对账孤儿任务与残留租约；身份不明时冻结路径交宿主处理。

退出条件：串行团队任务、重复投递、全部合法/非法状态转换、部分失败、取消传播、等待超时、原子写中断和宿主重启孤儿对账测试通过；旧单票接口 100% 兼容且新功能默认关闭。

### M4｜Phase 1B 受限 Foreman 试点

**目标**：验证有边界的多任务协调价值。

交付：

- Foreman 收敛为静态审批派发器：只消费宿主预批准的固定任务清单/DAG，冻结任务内容、依赖、`ownedPaths`、执行器、单票预算、总预算和 `maxConcurrency`（硬上限 2）；只负责依赖就绪派发、`fleet_wait`、预算核算、熔断和失败止损。
- 禁止动态拆票、改写任务或路径、自行扩大授权/路径/执行器/预算、调整执行策略、递归派工或超过双并发。
- 首轮双并发仅选择满足 M2 全部隔离条件的两个独立子目录任务；任一条件不满足即退回串行。
- 并发结束后统一执行集成验证，重新实测包含异构验证、编排、失败及重试的端到端成本，满足宿主批准的质量与成本退出条件后才允许扩大试点。

退出条件：未批准任务/路径/执行器、循环依赖、并发超限、单票及总预算耗尽、失败止损、取消级联均按预期处理；串行与合规双并发对照通过，完整 diff、构建、全量测试及端到端成本报告齐全。

## 2. 本轮不做

- Gate 2 Risk Tier / Critic / Challenger；Gate 3 Integration Worktree / Success Auditor；
- Best-of-N、模型委员会、完整 Quota Governor、`fleet_evidence_file`；
- 厂商受控嵌套、DSH 上游外部任务成员；
- 自动合并或推送、通用多 worktree/容器隔离、动态拆票、超过双并发的调度、数据库或分布式编排。

## 3. 已完成基线（Stage 0 / Stage 1）

- Stage 0：ADR-0001（DEP 命名）、ADR-0002（三条硬边界）、术语表、架构基线文档已冻结。
- P0：Context Pack、只读取证、结构化审查、原票返工已实现。
- Stage 1 / MVP-A：Gate 0 宿主可信测试、`integrityMismatch`、写后 `ownedPaths` 范围门、可执行 acceptance checks、Gate 1 独立 Verifier（`fleet_verify` / `fleet_review`、最多两轮返工、防重复 finding、幂等 `requestId`、过期证据 409）已实现。
- 固定评测 8 题 × 4 组 × 3 次共 96 次完成（D 24/24、C 0/24），06/08/11/12 场景验证通过；clean-control 误报 0/9；盲判由用户授权的独立 Codex 完成；`p2-readiness.mjs` 当前输出 `ready: true`。
- M2-A 已实现派工前 `ownedPaths` 租约与共享配置互斥。M2-B 已接入 Gate 0 增量反作弊扫描和 Gate 1 跨家族校验，见[工单验收](VERIFIER.md)。同 worktree 双并发和固定评测复测仍需独立验收。

## 4. 风险与治理约束

- 执行器版本和配置变化可能使关闸失效；能力未知或关闭机制不可验证时停止对应任务，不静默降级。
- 租约过期与执行器退出存在时间差；释放路径前必须确认旧进程退出，防止双写。
- 同 worktree 的路径租约只约束归属，无法自然隔离共享依赖、缓存、构建产物和 Git 状态；无法证明独立性时必须串行。
- 反作弊扫描和异构模型判定均需保留证据与人工复核/签字通道，避免误伤正常重构或伪造达标。
- 成本改善不得通过降低验证强度、删除失败样本、改变题集或隐去重试成本实现；质量与成本结论分开报告。
- 发生越界写入、重复执行、证据错配、孤儿进程或预算失控时停止新增派工，保留现场与 ledger，回退到已验证的单票路径。

## 5. 参考

- [集群协作架构](CLUSTER-ARCHITECTURE.md)
- [P0/子代理协作计划](PLAN-subagent-collaboration.md)
- [验收流程](VERIFIER.md)
- [Stage 1 评测规范](EVAL-stage1.md)
- [P2 readiness](.../evals/stage1/formal/P2-READINESS.md)

## 一句话

> **先把执行器边界、验证和成本工程化，再逐步引入团队协作。**
