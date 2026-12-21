# dsh-fleet 集群架构实施路线图

> 状态：当前实施路线（2026-12-16 DeepSeek / Codex / Agy 三方收敛；2026-12-19、2026-12-20 三方复盘更新后续阶段），基于 dsh-fleet 0.29.28、DSH 0.3.x。**2026-12-20 已按 [架构复盘](reviews/2026-12-20-architecture-review.md) 启动 P0（实验 B 幂等派工与取消围栏；SQLite v16）。**M1–M4、M5、插件精简 P0–P3、M6-A、M6-B 离线准备、成本策略 P0/P1 已完成；阶段 0 已完成证据截断防护与讨论室修复，阶段 1 离线角色闭环已完成（默认 dsh 兼容的多后端 Gate 1、Codex 只读与 Agy bwrap 空笼 Verifier、auto 跨家族路由、Agy bwrap 工作树写笼与静态团队双重显式授权、讨论室 Agy 空笼适配器/自检、根提示词模板与 E2E 清单）。余项为完整 Fleet 真实成果 E2E（个人 OAuth 桥与 Agy 直接冒烟已完成）；随后大型项目体验与按需 M7。团队/Agy/fallback 默认关闭，真实团队/返工 E2E 待宿主单独授权，旧 M6-Pilot 成本比试点降级封存。
> 历史：Stage 0 已冻结（2026-12-13）；Stage 1 / MVP-A 实现与固定评测已完成。
> 架构层名称：**Durable Execution Plane（DEP，持久执行平面）**；**dsh-fleet** 是当前实现。
> 关联文档：[集群协作架构](CLUSTER-ARCHITECTURE.md)、[子代理协作计划](archive/PLAN-subagent-collaboration.md)、[验收流程](VERIFIER.md)、[Stage 1 评测](archive/EVAL-stage1.md)。

## 0. 当前路线结论

当前路线为 `M1 → M2 → M2.5 → M3 → M4 → M5 → M6 → M7`，按阶段退出条件推进，不跳阶段。宿主于 2026-12-16 决定暂缓成本门禁、优先完善架构功能，进入 M3/M4；新能力默认关闭，M4 并发硬上限 2，Agy 继续禁用，成本归因保留，后续再决定是否重跑成本验证：

```text
M1  P0.5 执行器收口（三层关闸、idleTimeoutMs / maxDurationMs、进程组回收、文档口径）
 ↓
M2  Gate 0/1 与并发保护（ownedPaths 租约、独立 worktree 并发边界、反作弊分级、跨家族异构 Verifier、固定评测）
 ↓
M2.5 成本归因与降本 Go/No-Go（保留 1.5× 目标，宿主裁决是否进入团队阶段）
 ↓
M3  Phase 1A 团队状态基础（极简状态机、teamId/taskKey/原子 ledger、fleet_wait、取消传播、重启对账）
 ↓
M4  Phase 1B 受限 Foreman 试点（静态审批派发器，首轮最多两个独立子目录任务并发）
```

现有评测证明独立 Verifier 有价值，但 D 组成本为 C 组的 1.92× 耗时、2.09× token，超过原 1.5× 目标。M2.5 原定为进入 M3/M4 前的硬门槛，宿主已暂缓该门禁；未通过时允许在隔离环境继续降本，不允许默认启用、扩大并发或规模化推广。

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
- 同一 worktree 不并发写入。仅当两个任务位于独立 worktree、读写依赖无冲突、构建/测试缓存与资源独立、验证命令可限定作用域时允许双并发；全量构建/测试和全局差异检查在并发结束后统一执行。
- Gate 0 增量反作弊扫描：高置信信号（新增无因 `.skip`/`.only`、断言骤降、新增 `@ts-ignore`/`@ts-expect-error`/`eslint-disable`）硬阻断；中置信信号交 Gate 1 复核，保留原始差异和判定依据。
- Gate 1 异构校验按实际 provider + 规范化 model family 跨家族判定，生产验证优先跨 provider；身份不可确认时拒绝通过；非生产调试降级需宿主显式签字并写审计，结果不得用于生产验收。
- 沿用固定 8×4×3 评测并分别报告质量与成本结果。

实现说明：当前 Fleet 为每张工单使用独立 worktree，因此并发保护以**仓库级路径独占租约**落地：路径重叠、父子目录、符号链接别名和共享配置自动串行；声明路径完全不相交的工单可在并发与池允许时并行，全量构建/测试与全局差异检查仍在各票取证/审查阶段执行。M3/M4 团队也沿用每票独立 worktree。固定 8×4×3 评测资产及离线注入、跨票回放、P2 readiness/成本测试在 `pnpm check` 中复跑通过（47 个测试文件，840 passed / 4 skipped），质量门槛未削弱；本轮未再次发起 96 次真实模型配对运行，Stage 1 成本记录保持不变并进入 M2.5 成本门禁。

退出条件：路径重叠、父子目录、符号链接、并发竞争与租约回收测试通过；双并发准入与串行回退测试通过；反作弊对抗集与合法重构对照通过；异构身份未知/同家族正确阻断；固定评测完成且不削弱既有质量门槛。

### M2.5｜成本归因与 Go/No-Go（已完成 2026-12-16，决议 No-Go）

**目标**：在进入多数任务编排前证明成本可接受。

交付：

- 按任务、执行阶段和 `requestId` 关联成本，归因 Context Pack、重复读盘、Verifier 上下文重建、重试开销；区分墙钟时间、输入/输出 token 与失败消耗，避免重复计费。
- 优先实施低风险降本：精简 Context Pack、复用未变化证据、diff-only 验证输入、按变更范围分层触发；不通过降低验证强度或删除失败样本来达标。
- 冻结 C 基线与 D 候选、题集、输入、构建配置、并发和重试预算，重复配对测量并报告波动、失败、重试、无改善及退化。
- 保留原 1.5× 目标作为默认口径，耗时和 token 分别评估；当前 1.92× / 2.09× 下，若 C 不变需降低约 21.9% 耗时和 28.2% token。由宿主在质量不退化且满足其批准口径后形成可审计 Go/No-Go 决议；口径变更须留痕并保留原口径对照。

退出条件：分项归因与降本前后同条件对比完成，质量无退化，宿主明确维持或重定义成本口径并签字；通过前不得进入 M3/M4。

实现与决议：SQLite v14 引入成本归因事件（当前 schema v15），按工单/代次/run/`requestId`/阶段记录 builder、retry/fallback、evidence、verifier、review/notification 的耗时、输入输出 token、失败消耗、缓存命中与字节数，并保持 `run_usage` 与回放去重；低风险降本实现 Context Pack 精简（固定样例 447→368 字节）、Verifier 精简/diff-only 输入与全层通过输出省略去重（M2.5-B 后固定样例：纯文档 6881→3649、源码 6878→3648、测试 6884→3653、配置 6878→3648、混合 6896→3665 字节）及按 `docs/tests/source/config/mixed` 的安全分层输入，未绕过任何校验。固定基线脚本显示 D/C 耗时 1.92×、token 2.09×，未达 1.5×。宿主第 2 版真实配对复测 `M25-B-v1-rev2` 已完成 96/96：D 组 24/24 最终成功、0 误通过；D/C 耗时 **2.71×**，token 因 C 组 1 个样本遥测缺测无法正式判定（已知比值 2.48×）；详见 [M25-REV2-RESULTS](../evals/stage1/formal/M25-REV2-RESULTS.md)。按门禁维持 **No-Go**，不进入 M3/M4；累计与独立盲判、附加场景、clean-control 和成本口径调整须在新的宿主批准后另行执行。

### 宿主成本门禁暂缓决议（2026-12-16）

宿主决定：成本问题暂缓，优先按原设计完善完整架构功能。保留 M2.5 原 No-Go 记录、固定基线、第 2 版真实复测数据与 1.5× 口径对照，不修改历史结果；暂不因成本门禁阻断 M3/M4 的功能实现与隔离试点。约束：M3/M4 新功能默认关闭；M4 并发硬上限 2；Agy 继续禁用；不默认启用到生产或扩大并发；继续保留成本归因数据；Gate 2/3（Risk Tier/Critic/Challenger/Integration Worktree/Success Auditor）仍不在本轮范围。后续若要默认启用或规模化推广，仍需重新评估成本并取得新的宿主签字。

### M3｜Phase 1A 团队状态基础（已完成 2026-12-16）

**目标**：建立最小、确定性的多任务状态底座，默认关闭并保持旧接口兼容。

交付：

- 只实现 `queued/running/waiting/succeeded/failed/cancelled/timed_out` 七种状态，定义合法转换，终态不可回退。
- M3 最初以单写者原子替换文件账本。P1-B 起由 SQLite v15 单库事务接管，旧 v1/v2 文件仅作只读导入。`(teamId, taskKey)` 标识逻辑任务，每次执行使用独立 `requestId`，形成 1:N 重试记录并保留各次结果与成本。
- 新增 `fleet_wait` 事件驱动等待，替代轮询；定义等待超时、重复请求和终态幂等语义。
- 父/团队取消级联终止在途执行器，确认退出后释放 `ownedPaths`；宿主重启依据 ledger、进程组和进程启动身份对账孤儿任务与残留租约；身份不明时冻结路径交宿主处理。

退出条件：串行团队任务、重复投递、全部合法/非法状态转换、部分失败、取消传播、等待超时、原子写中断和宿主重启孤儿对账测试通过；旧单票接口 100% 兼容且新功能默认关闭。

实现进度：**M3-A 已完成**（提交 `c0df838`）——新增默认关闭的 `team` 配置（并发硬上限 2）、七状态状态机与合法转换校验、`(teamId, taskKey)` 与唯一 `requestId` 尝试、1:N 重试历史与成本汇总、单写者锁与单文件原子 ledger（临时文件/fsync/rename/目录 fsync、残留恢复、损坏拒绝）；新增 21 项测试，`pnpm check` 901 项通过，旧 10 个工具与单票行为不变。**M3-B 已完成**（提交 `735ab14`）——实现仅在 `team.enabled=true` 时注册的会话隔离事件驱动 `fleet_wait`（等待 ticket/team、超时/abort/重复幂等、无轮询）、团队取消级联（终止执行器并确认停止后才释放 M2 路径租约、终态不覆盖、审计、幂等）、宿主重启对账（同步终态、回收确认停止的孤儿租约、身份/绑定不明时冻结路径并拒绝自动接管、旧 v1 账本兼容）；默认关闭仍保留原 10 个工具与旧恢复行为。新增 25 项测试，合并后 `pnpm check` 926 项通过（4 项跳过）。M3 退出条件已满足。

### M4｜Phase 1B 受限 Foreman 试点（已完成 2026-12-16）

**目标**：验证有边界的多任务协调价值。

交付：

- Foreman 收敛为静态审批派发器：只消费宿主预批准的固定任务清单/DAG，冻结任务内容、依赖、`ownedPaths`、执行器、单票预算、总预算和 `maxConcurrency`（硬上限 2）；只负责依赖就绪派发、`fleet_wait`、预算核算、熔断和失败止损。
- 禁止动态拆票、改写任务或路径、自行扩大授权/路径/执行器/预算、调整执行策略、递归派工或超过双并发。
- 首轮双并发仅选择满足 M2 全部隔离条件的两个独立子目录任务；任一条件不满足即退回串行。
- 并发结束后统一执行集成验证，重新实测包含异构验证、编排、失败及重试的端到端成本，满足宿主批准的质量与成本退出条件后才允许扩大试点。

退出条件：未批准任务/路径/执行器、循环依赖、并发超限、单票及总预算耗尽、失败止损、取消级联均按预期处理；串行与合规双并发对照通过，完整 diff、构建、全量测试及端到端成本报告齐全。

实现进度：**M4-A 已完成**（提交 `09c908f`）——新增仅 `team.enabled=true` 注册的 `fleet_team_start` 静态审批计划（`approval`、固定任务/DAG/路径/执行器/模型/预算、`planDigest` 冻结校验，拒绝 Agy、修改/追加、循环依赖与越界路径）；确定性 Foreman 按依赖顺序派发，仅满足 M2 隔离条件的两个独立任务可双并发、冲突时串行回退并审计；任务/团队预算耗尽、失败、阻塞、取消、越界、冻结路径、绑定异常均失败止损并级联取消、确认停止后释放租约；团队工单禁用自动重试/降级与普通续跑/恢复重写，重启不重派已预留尝试。**M4-B 已完成**（提交 `774b6a1`）——静态计划可冻结集成检查，全部任务成功后基于共同 baseCommit 构建隔离组合快照，在 Bubblewrap 只读离线环境运行宿主白名单检查并记录结果；路径/基准/指纹/共享配置冲突 fail-closed；新增 `fleet_team_report` 汇总任务/尝试/差异/审查引用/成本缺测/并发峰值/串行回退/集成明细；离线同计划串行与双并发对照峰值分别为 1 与 2、组合快照集成均通过。合并后 `pnpm check` 979 项通过（4 项跳过）；真实模型端到端成本复测因宿主暂缓成本门禁未执行，详见 [M4-PILOT-REPORT](archive/M4-PILOT-REPORT.md)。M4 功能架构范围完成；默认关闭、并发上限 2、Agy 禁用，不默认启用或扩大并发；Gate 3 Success Auditor/自动合并/推送不在本轮范围。

### M5｜团队工程可用性与质量/成本闭环（M5-A、M5-B、M5-C1 已完成；M5-C2 已执行 v5，质量/并发通过、团队成本计量不完整）

完整三方复盘与 M5–M7 计划见 [M5-M7-PLAN](M5-M7-PLAN.md)、[Agy 独立评审](archive/reviews/AGY-2026-12-17.md) 与 Codex plan 报告（工单 `#c03389eb`）。

- **M5-A（已完成，提交 `b8dc0a3`）**：下游任务以包含上游已通过变更的受控基线提交创建 worktree，多依赖按拓扑组合、冲突/指纹漂移/Git 检出内容不一致 fail-closed、不自动 merge/push；集成快照按拓扑应用各任务相对各自 base 的变更；支持计划声明的只读依赖层（如 `node_modules`，经安全相对路径校验并只读挂载）与隔离可写缓存环境；放宽未变更的安全基线相对 symlink 与未触碰 submodule；仅 Linux Bubblewrap，缺失/不可用仍 fail-closed；报告/审计记录实际 baseCommit、上游组合与依赖挂载。合并后 `pnpm check` 1003 项通过（4 项跳过）。
- **M5-B（已完成，提交 `702b4e5`、`85a4713`）**：静态计划冻结 `verificationPolicy`（`requireGate0`/`requireVerifier`/`maxReworks:0..2`/`maxRetries:0..1`，默认兼容关闭）；任务 ready 后必须等待并通过对应 Gate 0/1（真实宿主实测、反作弊/范围/完整性、当前代次 `passed` 且 `productionAccepted=true`）才成功，通过后派发下游/集成；支持预算内有限原票返工（复用同一工作树多代）与一次瞬态基础设施重试（新工单/请求 ID、保留旧历史与累计成本），超限/永久错误止损；修复末票/迟到用量预算终态竞态并明确 `lateUsage`；宿主审批改为部署配置登记批准文件 SHA-256 白名单 + 一次性回执，宿主脚本 `scripts/approve-team.ts` 生成只读批准文件，绑定完整计划与会话，拒绝自签/篡改/重放/权限异常；宿主团队恢复异常时隔离团队票与租约，普通单票队列继续恢复和调度；修复评估器根会话遥测缺失/异常分类（096 原始故障码无法确认，SQLite 启动锁竞争已复现）。合并后 `pnpm check` 1072 项通过（4 项跳过）。
- **M5-C1（已完成，提交 `6f1fd56`）**：新增 `m5-metrics.mjs` 与 `M5-METRICS.md`，保留旧 1.5×/No-Go 历史并定义新口径：质量/失败/缺测、单位成功成本（成功数为 0 时 null）、Builder 与编排审查 overhead/重试返工/失败消耗份额、团队并发峰值/串行回退/集成指标；只读重算 rev2（D 成功 24/24，每成功 296,816.375 token、213,159.92 ms，overhead 33.15%，返工 42.30%；缺测与不可判定项保留）。新增 `m5-pilot.mjs` 与 `M5-PILOT.md` 冻结三组小试点（single/serial/dual，固定夹具、模型、预算、验收与记录字段），离线预检通过且 `modelCalls:0`；真实试点未执行，待宿主逐项确认被测提交/模型/预算/隔离/审批并留痕。
- **M5-C2（已执行 M5-C2-v5，结果见 [M5-C2-RESULTS](../evals/stage1/formal/M5-C2-RESULTS.md)）**：三组质量均成功（Gate0+跨家族 Verifier+productionAccepted；团队集成 passed、无冲突），serial/dual 墙钟 143,197/77,157 ms（双并发峰值 2、提速 1.8559×、串行回退 0）；single 成本完整 120,034 token，serial/dual 因 DSH root 内部重试失败尝试无 usage 按修订口径记 `unmeteredAttempts=1`/`meteringComplete=false`/`tokens=null`，仅为已知下限 ≥292,201/≥283,635 token，token 比不可判定；批次预算扣除 2,520,034/3,600,000，无停止/协议偏差。旧 1.5× 与 No-Go 保留，未默认启用；后续需解决 DSH 失败尝试遥测后再做成本评估。

### M6｜安全对齐、运维闭环与最小可观测性

- **M6-A（已完成 2026-12-19，提交 `414fddf`、`c8eb546`、`d440879`）**：单票 Gate 0 Linux Bubblewrap 隔离复用（可配置回退）；Agy fallback 显式 opt-in；DS/PTC 嵌套编排 L0 强阻断；DS/通知/Verifier 缓存 token 与缺测、Judge 用量归属修复；新增 `fleet-ops` 只读诊断、受审计解冻与安全 worktree GC；`fleet_team_report` 增加生产验收三态矩阵；清理失效依赖与文档漂移；`cluster` 兼容参数标记弃用。
- **M6-B（离线准备完成，真实试点待宿主签字）**：已完成 `fleet_team_start` 轻量审批（`5f20824`）、只读 `/fleet/api/teams*`、设置页团队视图与单票 `teamId`；独立 `scripts/discussion-room.mjs`（`7e55834`）及受控只读 Codex/DS 适配器（`25e8ae8`，Agy 禁用）；`evals/m6` 冻结 M6-Pilot 协议/离线预检/运行器（`d6cc135`，hash `28c7c66d…`）及宿主批次批准脚本/严格授权校验（`52488d7`）；离线宿主预检通过且 `modelCalls: 0`。真实 M6-Pilot 尚未执行，需宿主单独签字；真实讨论室适配器认证/权限端到端待验证。
- 可选多模型讨论室 `dsh-discussion-room`（独立插件/脚本，默认关闭；不加入 dsh-fleet 核心）：宿主确定性主持人 + 共享只读 transcript，按固定轮次让 DS/Codex/Agy 互相可见地讨论；Agy 保持单次受控 ACP、禁内部团队编排；讨论无仓库写权限、无派工/审批权，结论仅作建议，不自动生成或改写静态计划；规格见 [M6-DISCUSSION-ROOM](M6-DISCUSSION-ROOM.md)。

### 成本限制重设计 P0/P1（已完成 2026-12-19）

- **P0（`326aa91`）**：订阅制成果优先：单票默认不限 token、低配额不暂停；生产验收与 `metering` 观测解耦；静态团队预算字段支持显式 `null`（无上限），正整数旧语义与旧计划摘要/批准/M5/M6 冻结 hash 不变。M2.5 旧 1.5×/No-Go 仅保留为历史证据，不再作为日常门禁。
- **P1（`7aadc03`、`6ecb7a9`）**：讨论室默认不限 token、缺测继续，轮次 1–6、输出/超时/墙钟上限放宽但保留安全边界；订阅限流/额度错误改为中文人话提示，HostQuota 默认仅警告不阻断，保留显式暂停、熔断与不自动切换。角色闭环与真实适配器验证列为 P2/待宿主验证。

### 2026-12-20 三方复盘新计划（当前，替代下方 12-19 排序）

见 [架构复盘报告](reviews/2026-12-20-architecture-review.md)。**不推倒重来**：保留 DEP 单一执行主权、1 + 1 + N + 3 Gates 与宿主审批的静态 Foreman。先补操作一致性 / 证据完整性 / 可恢复观察，不从 dsh-go 照搬自由群聊、动态派活、多写者任务板或 crdt 裁决。

- **P0（已完成）**：实验 B 已完成（0.29.28）— 首次派工幂等（可选 `requestId`，同会话 + requestId + 规范化输入指纹原票重放，同 ID 异内容 409 `request_conflict`；`fleet_cancel` 增加 `expectedGeneration` / `expectedRunId` / `requestId` 围栏；SQLite v16 `delegation_requests` 与建票同事务）。实验 A 已完成（0.29.29）— 团队报告逐票 `nextResponsible` / `agyIsolationConfirmed`，团队详情展示等待原因、依赖状态、最近运行、证据状态与逐票生产缺口；Agy 隔离回执按 ticketId+runId 精确查询。能力/隔离矩阵已完成：[CAPABILITY-MATRIX.md](CAPABILITY-MATRIX.md)。
- **P1（已完成，0.29.36）**：0.29.30 已加 `fleet_evidence_file` — 按文件列表/行段只读读取全量 patch，绑定 `evidenceDigest`，`expectedEvidenceDigest` 漂移返回 409 `evidence_stale`；不运行宿主命令/模型，不记 evidence 成本。0.29.31 已加 `config.evidence.maxPatchBytes` / `maxReadBytes`（默认 64KiB / 8MiB 不变，readPatch/git 输出/文件读取均按配置；可临时提高上限）。0.29.32 已加命令类工具 `in_progress` 的 idle 宽限（到点延期，工具 completed/failed 后恢复正常计时；maxDurationMs 硬止损不变）。0.29.33 已加可选 `report.body` 长文字段（不受 summary 400 字限制；prompt/Codex schema 同步）。0.29.34 已加 Python/Go/Rust 轻量 skip/ignore 反作弊；0.29.35 已加 `fleet_status` 的 doing/still 展示与 `config.evidence.maxSnapshotBytes`（默认 128MiB）。0.29.36 已加 `context.dependencyPaths`：单票 Gate 0 的 bwrap 对声明依赖目录做只读 fd 挂载（不写入 worktree、重叠/非法路径拒绝，mac host 仅校验）。P1 工程项完成；3–4 并发仍只在真实瓶颈数据后作为实验 D（默认仍 2），macOS 隔离分级由宿主拍板（不得把 host 等同 bwrap 生产验收）。
- **P2（已完成，0.29.39）**：0.29.37 已加 SQLite `change_events` 游标（v17，ticket 变更事务内追加、最近 500 条；GET `/fleet/api/events?after=&limit=&session=` 返回 cursor/latest/oldest/resetRequired/events，过期游标要求重取快照）；未切换 SSE/客户端轮询。P2-B 只读模型已完成（0.29.39）。`fleet_pending({})` 和同源 `GET /fleet/api/pending?session=...` 复用 `needs:true` 的四类判定，按会话每票一项、最旧优先，原状态列表顺序不变。动作提示仅供导航，团队审批仍需宿主签发与一次性回执。DEP/UX 边界已记录在 [ADR-0003](adr/0003-dep-ux-boundary.md)，面板仍沿用现有待处理视图。
- **P3（触发式）**：M7-A 持久化集成 worktree / 人工交付摘要；M7-B Success Auditor 仅在可复现跨票语义漏检后启用。仍永不自 merge/push。
- **明确不做**：无隔离并发写、自由 add/take/drop、失联自动转派、无锁 CRDT 结果裁决、成员自报完成 + 首成员复核、bypass 自动批准、跨设备 Relay / AgentHub、把证据绑定的工单退化为常驻聊天会话。

### 后续计划（2026-12-19 三方复盘，历史）

- **阶段 0（已完成）**：截断/二进制证据不得 passed（409 `evidence_truncated`、团队 `truncated_evidence`）；讨论室适配器代理/技术文本/DS 登录态/受审版本修复；Agy bwrap 空笼帮助探测见 [AGY-BWRAP-PROBE](AGY-BWRAP-PROBE.md)。
- **阶段 1（离线角色闭环已完成 2026-12-19，`03fa54d`、`1f443f9`、`e86bbcf`、`b8a1a47`）**：多后端 Gate 1（默认 dsh 兼容；Codex 只读、Agy bwrap 空笼只读、auto 跨家族路由）；Agy bwrap 工作树写笼与双重授权团队执行（`agy.isolation: bwrap`）；模型身份/隔离审计；团队生产报告 `agy_isolation_unproven`；讨论室显式 Agy 空笼适配器与 `scripts/check-agy-cage.mjs` 自检；`docs/PRESETS.md` 根会话协调提示词与 `docs/STAGE1-E2E-SMOKE.md` 真实 E2E 清单。余项为完整 Fleet 成果导向真实 E2E 冒烟（个人 Google OAuth 桥及 Agy 讨论/只读验收直接冒烟已通过；完整团队/返工链路待宿主授权）。
- **阶段 2（待推进）**：`fleet_evidence_file` 分页、可配置取证/快照/时间上限与流式处理、node_modules 安全挂载、长命令空闲误杀缓解、团队并发 1–4 可配（默认 2）、轻量多语言反作弊。
- **阶段 3（按需）**：M7-A 持久化 Integration Worktree + 人工交付摘要；M7-B Success Auditor 仅在真实跨票语义漏检后启用；永不由 Fleet 自动 merge/push。
- **M6-Pilot 历史封存**：`28c7c66d…` 仅供复现与离线回归，不再作为默认成本比试点或日常门禁；真实验证按成果与安全验收。

### 插件精简 P3-A / P3-B（已完成 2026-12-18）

- **P3-A 已完成（`fe402e0`）**。核心检查使用 `pnpm check`，评测检查独立使用 `pnpm check:eval`，历史文档已归档。
- **P3-B 已完成（`cf2c126`）**。Agy 默认关闭，自动交接须同时启用 Agy 和 fallback。静态团队仍在同包内，默认关闭。
- 旧会话预览参数 `cluster=true` 已弃用。HTTP 仍要求同时指定 `session`，Store 保留分页前的优先排序，供兼容测试覆盖。

### 插件精简 P2（已完成 2026-12-18）

- **P2-A 已完成**：统一收件箱 + 会话顶栏计数入口；移除重复集群/右侧栏详情、宿主标签栏 DOM 补丁、外部进程扫描 `/fleet/api/external`、侧栏额度 footer 与高级设置编辑器；客户端 5,186 → 2,698 行（-48%）；保留核心工单/报告/diff/审查/回答/重试/recheck/健康/暂停与并发控制；服务端 HTTP/配置暂兼容，`pnpm check` 1123 passed / 4 skipped。
- **P2-B 已完成（提交 `be37330`）**：核对 DSH 0.3.0-rc.3 宿主 API 后，移除插件自有额度探测/凭据访问、模型目录 CLI、动态模型/Prompt/Judge 设置与 HTTP API；保留可选额度适配表（缺失告警不阻断）、部署配置驱动模型/Judge、旧 DB 覆盖忽略兼容；无 Web 宿主/旧配置兼容；净减约 2,255 行；1056 passed / 4 skipped。

### 插件精简 P1（已完成 2026-12-18）

- **P1-A 已完成**：删除 L3 专用 DSH 会话 Reviewer（`src/app/reviewer.ts`）并折叠为 Judge 可选无工具第二模型路由；移除根目录六个重复 shim/类型并收敛到 `src/contracts.ts`/`src/app/requests.ts`，解除 tools/HTTP 相互依赖并统一 128 KiB 等请求边界校验；全仓 `pnpm check` 1135 passed / 4 skipped。
- **P1-B 已完成（提交 `375e57d`）**：团队状态 SQLite schema v15 单存储/单事务；审批回执/建队/工单/尝试绑定原子提交；移除文件 `ledger.json` 主写、`.writer.lock`、`bindings.json` 双写与 v1 写入 API；旧 v1/v2 只读导入/fail-closed 隔离，普通单票队列不受损；M5 冻结 hash 与历史结果不变；1148 passed / 4 skipped。
- **P1-C 已完成（提交 `7382e44`）**：统一单票/团队证据绑定、取证/范围/反作弊与用量下限重复逻辑；`db.ts`/`runtime.ts`/`scheduler.ts` 拆分为领域模块并保持单连接事务和公开 API；1152 passed / 4 skipped。

### 插件精简 P0（已完成，2026-12-17，提交 `6fdbf5f`）

三方共识与 P0–P3 计划见 [SIMPLIFICATION-PLAN](SIMPLIFICATION-PLAN.md) 与 [Agy 精简评审](archive/reviews/AGY-2026-12-17-SIMPLIFY.md)（Codex 工单 `#f0eca0bf`）。P0 已落地：自动 `codex → agy` fallback 默认关闭/显式 opt-in；M6 讨论室独立为 `dsh-discussion-room` 或独立脚本；单票 Gate 0 默认对齐 Linux Bubblewrap 只读隔离（隔离失败拒绝，显式 `host` 回退标记 `unisolated` 并绑定缓存/证据/报告/审计）；README/VERIFIER/示例与兼容基线更新。合并后 `pnpm check` 1127 passed，4 skipped。后续单存储与重复逻辑清理见 P1。

### M7｜Gate 3、治理与维护债（按需启动）

- 受控 Integration Worktree 上的 Gate 3 Success Auditor 与人工交付包（仍不自动 merge/push）；`fleet_evidence_file` 分页、配额水位、多语言反作弊、核心代码拆分。

## 2. 本轮不做

- Gate 2 Risk Tier / Critic / Challenger；Gate 3 Integration Worktree / Success Auditor；
- Best-of-N、模型委员会、完整 Quota Governor、`fleet_evidence_file`；
- 厂商受控嵌套、DSH 上游外部任务成员；
- 无界自由 agent 群聊、让讨论室直接执行代码/派工或自动修改计划（M6 讨论室仅受控只读建议）；
- 自动合并或推送、通用多 worktree/容器隔离、动态拆票、超过双并发的调度、外部数据库或分布式编排。

## 3. 已完成基线（Stage 0 / Stage 1）

- Stage 0：ADR-0001（DEP 命名）、ADR-0002（三条硬边界）、术语表、架构基线文档已冻结。
- P0：Context Pack、只读取证、结构化审查、原票返工已实现。
- Stage 1 / MVP-A：Gate 0 宿主可信测试、`integrityMismatch`、写后 `ownedPaths` 范围门、可执行 acceptance checks、Gate 1 独立 Verifier（`fleet_verify` / `fleet_review`、最多两轮返工、防重复 finding、幂等 `requestId`、过期证据 409）已实现。
- 固定评测 8 题 × 4 组 × 3 次共 96 次完成（D 24/24、C 0/24），06/08/11/12 场景验证通过；clean-control 误报 0/9；盲判由用户授权的独立 Codex 完成；`p2-readiness.mjs` 当前输出 `ready: true`。
- M2-A 已实现派工前 `ownedPaths` 租约与共享配置互斥。M2-B 已接入 Gate 0 增量反作弊扫描和 Gate 1 跨家族校验，见[工单验收](VERIFIER.md)。双并发验证覆盖独立 worktree，不覆盖共享写入。固定评测真实复测见 M2.5 rev2，M5-C2-v5 为独立小规模试点。

## 4. 风险与治理约束

- 执行器版本和配置变化可能使关闸失效；能力未知或关闭机制不可验证时停止对应任务，不静默降级。
- 租约过期与执行器退出存在时间差；释放路径前必须确认旧进程退出，防止双写。
- 同 worktree 的路径租约只约束归属，无法自然隔离共享依赖、缓存、构建产物和 Git 状态；无法证明独立性时必须串行。
- 反作弊扫描和异构模型判定均需保留证据与人工复核/签字通道，避免误伤正常重构或伪造达标。
- 成本改善不得通过降低验证强度、删除失败样本、改变题集或隐去重试成本实现；质量与成本结论分开报告。
- 发生越界写入、重复执行、证据错配、孤儿进程或预算失控时停止新增派工，保留现场与 ledger，回退到已验证的单票路径。

## 5. 参考

- [集群协作架构](CLUSTER-ARCHITECTURE.md)
- [P0/子代理协作计划](archive/PLAN-subagent-collaboration.md)
- [验收流程](VERIFIER.md)
- [Stage 1 评测规范](archive/EVAL-stage1.md)
- [P2 readiness](../evals/stage1/formal/P2-READINESS.md)

## 一句话

> **先把执行器边界、验证和成本工程化，再逐步引入团队协作。**
