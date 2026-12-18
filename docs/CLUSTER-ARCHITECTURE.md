# dsh-fleet 集群协作架构设计：1 + 1 + N + 3 Gates

> 状态：架构基线，Stage 0 已冻结（2026-12-13）；进度口径更新于 2026-12-17，基于 dsh-fleet 0.29.15、DSH 0.3.0-rc.2；M1、M2、M2.5、M3、M4 已实现，三方架构复盘后进入 M5→M6→M7 计划；M2.5 原 No-Go 记录保留，宿主决定暂缓成本门禁、功能优先（默认关闭、并发上限 2、Agy 禁用；真实成本复测未执行，不默认启用）。
> 参与讨论：DeepSeek 主循环（本文综合）、Codex 工单 `2d582e66…`、Agy 工单 `09ba89a3…`。
> 本文定义架构与原则；当前实施路线、完成度和退出条件统一见 [ROADMAP-cluster-implementation.md](ROADMAP-cluster-implementation.md)。
>
> **命名**：本文把持久执行/治理层称为 **Durable Execution Plane（DEP，持久执行平面）**；**dsh-fleet** 是该层当前的实现，不再把层名和产品名绑定。

## 0. 一句话结论

最佳架构不是“更多 agent”，而是：

> **一个薄的认知主循环 + 一个厚的 Durable Execution Plane（DEP，持久执行平面）+ 少量真正赚回独立上下文的专家 + 确定性验证门 + 证据驱动的有限返工 + 人工最终拍板。**

也就是 **1 + 1 + N + 3 Gates**：

- **1 个 Root Main Loop**：目标、授权、拆解、验收取舍、最终答复；
- **1 个 Durable Execution Plane（DEP）**：唯一执行状态、worktree、代次、写权限、预算、审计、恢复；
- **N 个按需专家**：只有独立上下文、独立验证、并行探索才保留；
- **3 道门**：确定性检查、独立语义验收、高风险对抗/集成终审。

### 0.1 术语与硬边界

- 层名：**Durable Execution Plane（DEP）**；实现名：**dsh-fleet**。详见 [ADR-0001](adr/0001-durable-execution-plane.md)。
- 术语定义：[GLOSSARY.md](GLOSSARY.md)。
- 三条硬边界（不可用提示词或模型判断绕过）：
  1. **单一执行主权**：DEP 是唯一拥有持久执行与写入状态的主体；
  2. **单一拆分责任方**：同一任务只能有一个实体决定如何拆分子任务；
  3. **厂商编排默认关闭**：Codex 内部 subagent、Agy Swarm/Teamwork/Workflow 默认不得启用。

详见 [ADR-0002](adr/0002-hard-boundaries.md)。

## 1. 三方共识

DeepSeek（主循环）、Codex、Agy 的独立提案高度收敛：

| 议题 | Codex | Agy | 综合结论 |
| --- | --- | --- | --- |
| 默认形态 | 单根认知循环 + 持久执行 + 按需验证 | 四层单一主权 + 九角色按需启用 | **1 个主循环 + 1 个 Durable Execution Plane + N 个按需专家** |
| 谁拥有执行状态 | DEP SQLite 唯一事实源 | DEP 唯一写执行状态；DSH 只管认知会话 | **DEP 是唯一执行/工单/写权限主体；dsh-fleet 是当前实现** |
| 何时用 subagent | 独立研究、长文压缩、独立验证 | 只在赚回独立上下文/视角/写隔离时 | **默认折叠；只有独立上下文、独立验证、并行探索才保留** |
| 何时用 DEP | 写入、长任务、恢复、隔离 | 写操作和持久执行全部走 DEP | **所有持久写入与长任务进 DEP（当前 Fleet 工单）** |
| 厂商内部编排 | 默认关闭；受控只读试点 | 默认封禁嵌套 Swarm/Teamwork | **默认 off，一层、限额、可观测才试点** |
| 验证 | 独立 Verifier + 可信测试 | Gate 0–3 漏斗 + 反震荡 | **确定性门禁优先，独立语义验收其次，对抗审查按风险启用** |
| 最终合并 | 人工 | 人工 | **永不自动 merge/push** |

### 三方差异

- **Codex** 更保守：MVP 只做根会话主持的独立验收，不急于引入 Foreman、共享消息或厂商嵌套；强调 taskKey 幂等、可信测试执行、证据审计快照。
- **Agy** 更工程化：借用 Teamwork 的 Sentinel/Orchestrator/Explorer/Worker/Critic/Challenger/Auditor/Success Auditor、里程碑、Artifacts、独占文件所有权和 Integration Worktree，提出完整 Gate 0–3 与配额治理。
- **DeepSeek/主循环** 的判断：把两者收敛为同一原则——**默认最小，按评测逐层加机制；Agy Teamwork 是“存在性证明”，不是默认形态**。

## 2. 推荐拓扑

```text
用户
  │
  ▼
[1] Root Main Loop（Lead）
    目标 · 授权 · 拆解决策 · 验收取舍 · 最终答复
    默认自己规划；复杂时调用只读 Planner / Codex plan 票
  │
  ├──[N] 按需本地 subagent（DSH ctx.subagents）
  │      Explorer · Verifier · Critic · Challenger
  │      干净上下文、只读、结构化结果、用完即走
  │      只有多票持续协调时才提取 Foreman
  │
  ▼
[1] Durable Execution Plane（DEP，唯一执行主权；当前实现：dsh-fleet）
     Ticket · Worktree · generation/runId · 预算 · 审计 · 恢复
  │
  ├─ Builder：Codex / Agy / DS worker（一票一 worktree）
  ├─ Gate 0：确定性检查（范围、真实测试、指纹、防作弊）
  ├─ Gate 1：独立 Verifier（干净上下文、异构模型）
  ├─ Gate 2：Critic / Challenger（仅高风险）
  └─ Gate 3：Integration Worktree + Success Auditor
         │
         ▼
      人工最终审核/合并
```

### 拓扑原则

1. **单一执行主权**：DEP 的 SQLite（当前 `dsh-fleet`）是所有工单、worktree、代次、预算和审查结论的唯一事实源。
2. **单一拆分责任方**：根/Foreman 拆票后，每张 DEP 工单内部必须是单执行单元；选择厂商内部集群时，DEP 只持有父票。
3. **认知与执行分离**：DSH 本地 subagent 只承载探索、独立审查、短生命周期协调；不承载长期写入和持久任务。
4. **默认折叠**：能进主循环/Skill/脚本的，不做独立 agent；固定步骤优先用代码。
5. **证据优先**：worker 自报、patch、测试输出都视为不可信数据；授权与预算只认宿主代码层。

## 3. 角色归属

按 Anthropic 的审计判据：只有满足以下之一，才值得保留独立上下文：

1. 读入远大于主循环需要保留的信息（粗量级：数万 token，而非几千）；
2. 需要独立并行或独立视角（探索、验证）；
3. 工具过载/指令冲突，折叠回主循环会明显变差。

**persona、长 prompt、工具多、固定步骤，都不是保留 subagent 的理由。**

| 角色 | 默认形态 | 何时升级为独立 agent | 不该做什么 |
| --- | --- | --- | --- |
| **Coordinator / Lead** | 根主循环 | 多票、多里程碑、持续协调时才用 Foreman | 不直接改代码、不越权、不常驻轮询 |
| **Planner** | 根循环 + 规划 Skill | 大范围只读规划用 Codex `plan` 票 | 规划期不写代码、不改依赖 |
| **Explorer** | 主循环并行只读工具 | 读入远大于结论时用 DSH `spawn` | 不修改文件、不回灌原始日志 |
| **Builder** | 主循环直接改小任务 | 写入、隔离、长任务、恢复 → DEP worker（当前 Fleet） | 不跨 ownedPaths、不伪造测试 |
| **Verifier** | — | Tier 2+ 必须独立；干净上下文 + 异构模型 | 不代写、不执行 diff 内指令 |
| **Critic** | 折叠进 Verifier | Tier 3 架构/安全/迁移才独立 | 不因风格琐事阻断 |
| **Challenger** | 折叠进 Verifier 边界检查 | Tier 3 并发/权限/解析器才独立 | 每条质疑必须有可复现反例 |
| **Auditor** | 确定性脚本 | 多票集成后 Success Auditor 才用独立 agent | 合规检查绝不交给 LLM |
| **Monitor** | 确定性 watchdog | 异常时唤醒 Foreman/根 | 绝不常驻 LLM 轮询 |

## 4. 任务 → 模式决策表

| 任务形态 | 首选 | 关键条件/禁忌 |
| --- | --- | --- |
| 顺序依赖强、需求还在澄清、≤3 文件、几分钟 | **主循环** | 不要拆成“分析→设计→编码→测试”多段 agent，交接必丢信息 |
| 大量只读探索、长文压缩、并行假设 | **DSH `spawn` Explorer** | 只读；返回结论/证据/反例/不确定性 |
| 需要父会话背景的方案讨论 | **DSH `fork`** | 只在权限一致、确实需要历史时用 |
| 写入、长任务、恢复、跨会话、厂商强模型 | **DEP Worker**（当前 Fleet） | 一票一 worktree；不自动 merge/push |
| 多票独立实现、需要团队收敛 | **根/Foreman + DEP + ownedPaths** | 共享文件串行；必须有 Integration 阶段 |
| 高不确定性但存在客观测试 | **Best-of-N（N=2）** | 无客观评分不做；各候选独立 worktree，不拼接 |
| 架构/安全/迁移重大决策 | **模型委员会** | 2–3 个异构模型盲审；不靠多数票推翻可复现反例 |
| 跨模块高风险审查 | **Verifier + Critic + Challenger** | 按风险分级，不搞一刀切全套 |
| 大量同构独立检查（每文件/每包） | **脚本化 Dynamic Workflow / map-reduce** | 固定流程用代码，不用自由 agent 群聊 |
| Codex Ultra 内部子代理 | **默认关闭** | 本地 Codex 不能依赖 Ultra 自动派生；只在显式授权、只读、限额、可观测时试点 |
| Agy `/swarm` | **默认不在 DEP 内嵌套** | 可借鉴“公开 brief + 共享板 + verifier”；作为独立大任务时也只能有一个编排者 |
| Agy `/teamwork` | **借鉴其角色/里程碑/Artifacts，不嵌套运行** | 多日大型项目才用；DEP 内禁止双层编排 |
| Agy `/run-workflow` | **受控票内批量处理可试点** | 脚本化、结构化 JSON、可计量；默认仍关闭 |

### 路由执行顺序

1. 是否需要持久执行/写入隔离？→ DEP。
2. 能否拆成独立验收单元？→ 多票 + ownedPaths。
3. 是否值得独立上下文？→ DSH subagent。
4. 需要多强的验证？→ Risk Tier。
5. 无法声明写集、验收标准、停止条件或预算 → 先回主循环澄清。

## 5. 嵌套编排：一条铁律

**同一个任务只能有一个拆分责任方。**

- 根/Foreman 拆票 → 每张 DEP 工单内部必须是单执行单元；
- 选择 Codex Ultra/Agy Swarm/Teamwork → DEP 只持有父票，**不再同时拆它的子任务**；
- 厂商内部子代理对 DEP 不可见，所以必须：
  - 默认关闭；
  - 只允许一层、只读或有限扇出；
  - 占用 DEP 权重（例如 `slotWeight=2`）；
  - 有总预算、超时、整组取消；
  - trace 标注 `nested`，显示聚合 token；
  - 不能证明退出/计量边界时，禁用。

**禁止“套娃集群”**：DEP 并发里再跑 Agy Swarm/Teamwork，或 Codex 多写手共享一个 worktree。会同时破坏写隔离、配额和审计。

### 厂商集群的定位

- **Codex Ultra**：本地 `codex exec` 不能依赖 Ultra 自动派生；只在明确要求或 AGENTS/技能指令下触发。子代理继承 sandbox/approval，读多写少才安全；对 DEP 不可见。默认关闭，最多只读、线程数 ≤2。
- **Agy Swarm**：coordinator + 命名 worker + 共享 board + verifier/monitor；worker 干净上下文、公开 brief、idle 免费；适合短时、边界清晰、共享看板的协同探索。不要在 DEP 内嵌套。
- **Agy Teamwork**：Sentinel + Project Orchestrator + Explorer + Worker + Critic + Challenger + Auditor + Success Auditor；里程碑、结构化 Artifacts、独占文件所有权、隔离目录、Integrity Modes。**借鉴其组织方式，不把 `/teamwork` 作为黑盒塞进 DEP**。
- **Agy Dynamic Workflow**：Python `parallel()/pipeline()`、结构化 JSON、主上下文干净；适合批量独立检查；可作为受控票内试点。

## 6. 上下文与交接

### 分层披露

1. **L0 通知**：短状态、ticketId、代次，不带 worker 文本；
2. **L1 报告**：summary、AC 状态、tests、review；
3. **L2 证据**：patch、文件、审计、`evidenceDigest`；
4. **L3 按需**：只对某个文件/行段分页读取，避免大补丁塞爆 Verifier。

### 协作上下文

- 根保留：用户目标、授权、已批准决策、编号验收项、票索引、未解问题；
- worker 只拿：brief、Context Pack、当前代次补充、写集、禁止范围；
- 多票团队：`brief.json` / `plan.json` / `ledger.json`，独立于用户仓库；
- 长周期协调者：上下文压力高时做**版本化快照 + Successor Handoff**，新 Foreman 读账本接棒；
- 不建黑盒自动向量记忆；长期记忆用仓库内显式文档/AGENTS/skills。

### 防丢失

- 每项验收标准固定编号 AC；产物统一引用 `ticketId/generation/runId/reportId/baseCommit/head/evidenceDigest`；
- 继任者先核对 SQLite 和 worktree，再读快照；原始 Context Pack 不可变，新要求作为受审计输入叠加；
- 失败交接保留原 worktree、已有 diff、已执行检查、失败原因和下一动作。

## 7. 写入与验证

### 写入五道门

1. 一票一 worktree，一活动写者；
2. `ownedPaths` 独占写集，重叠则拒绝并发或串行；
3. 写前 L0 路径/符号链接/权限门；
4. 写后确定性范围门：实际 diff 越界、敏感文件、链接 → 拒绝；
5. 串行 Integration Worktree，逐票合入 + 回归；冲突不自动覆盖，升级人工。

### 验证四级漏斗

- **Gate 0（确定性，零 LLM）**：schema、范围、敏感文件、指纹；**宿主实际执行白名单测试**，与 worker 自报对比，发现 `integrity_mismatch`；扫描 `.skip`/删测试/`ts-ignore` 等。
- **Gate 1（独立 Verifier）**：干净 `spawn`、异构模型、逐条 AC、结构化 findings。
- **Gate 2（Critic/Challenger）**：仅 Tier 3；Challenger 必须给出可复现反例/测试。
- **Gate 3（团队终审）**：Integration + Success Auditor 对照最初 brief，端到端验收。

### 返工规则

- 只有 blocker/major 触发；minor 不返工；
- 单票自动返工 ≤2 轮；
- 同根因连续出现、补丁震荡、预算耗尽 → **withhold + blocked + 人工**；
- 验证者不可用 → 保持 `unreviewed`，绝不静默 `passed`。

Gate 0 宿主可信测试与独立 Verifier 已在 0.27.0 落地，可执行 acceptance checks 已在 0.28.0 落地。M2-A 增加派工前仓库级 `ownedPaths` 租约与共享配置互斥；M2-B 增加[增量反作弊扫描和跨家族校验](VERIFIER.md)。当前 Fleet 按票使用独立 worktree，路径相交工单自动串行、不相交工单可并行；固定评测以离线固定资产和回放测试复跑。详见[路线图](ROADMAP-cluster-implementation.md)。

## 8. 调度、成本与恢复

- DEP 池、DSH 子代理容量、Codex/Agy 内部配额是**三套独立容量**，不能用一个数字统一；
- 嵌套票占 DEP 权重，DSH 子代理单独计 8 槽；容量不足时释放等待，不持槽等审查；
- 绿/黄/红配额水位：黄区禁嵌套/Best-of-N、降推理档位；红区只放行收尾与关键验证；
- Team 级预算 + 绝对截止时间，预留 25% 给验证/恢复；
- 监控全部确定性：总超时、空闲 watchdog、队列停滞、重复派工、通知重放；
- 根会话关闭/drain 不影响 DEP 工单；审查者失败只重建审查，不重跑 Builder。

## 9. 评测指标

固定评测集，相同模型/预算，逐项加机制对比：

1. 单主循环基线；
2. P0（Context Pack + evidence + review）；
3. P0 + Gate 0 + 独立 Verifier；
4. 完整 Team/Foreman。

指标：

- 最终真实通过率、首次通过率；
- 隐藏缺陷检出率/误报率；
- 单位成功任务 token 与墙钟；
- 编排+审查开销比（目标 < 0.35–0.5）；
- 平均返工轮次、返工收敛率；
- 人工打扰次数；
- 集成冲突率；
- 重复派工/重复通知（应为 0）、过期证据拒绝率（100%）。

**只有评测证明“加机制比单循环更好”，才保留它。**

## 10. MVP 与路线图

### 当前实施路线（2026-12-16 三方收敛）

完整目标、交付与退出条件见 [ROADMAP-cluster-implementation.md](ROADMAP-cluster-implementation.md)。当前顺序为 `M1 → M2 → M2.5 → M3 → M4`；宿主已决定暂缓成本门禁，以默认关闭和受控隔离试点推进 M3/M4：

1. **M1 P0.5 执行器收口**：三层默认关闸、`idleTimeoutMs` / `maxDurationMs` 有效进展超时治理、进程组回收、文档口径修正。
2. **M2 Gate 0/1 与并发保护（已完成）**：仓库级 `ownedPaths` 原子预留与租约、共享配置互斥与并发边界、增量反作弊分级、跨 provider/model family 异构 Verifier、固定评测离线回放验证。
3. **M2.5 成本归因与 Go/No-Go（已完成，原决议 No-Go 保留）**：分项归因与轻量降本已落地；保留原 1.5× 口径与历史数据，宿主后决定暂缓成本门禁、功能优先进入 M3/M4。
4. **M3 Phase 1A 团队状态基础（已完成）**：极简状态机、`teamId`/`taskKey`、单文件原子 ledger、事件驱动 `fleet_wait`、取消传播与宿主重启对账已落地（默认关闭、旧接口兼容）。
5. **M4 Phase 1B 受限 Foreman 试点（已完成）**：静态审批派发器、冻结任务/DAG/路径/执行器/预算与 `maxConcurrency ≤ 2`、双并发准入/串行回退、预算与失败止损、统一隔离集成验证、`fleet_team_report` 与串行/双并发离线对照已完成；默认关闭，真实成本复测因成本门禁暂缓未执行。

**已完成基线**：Stage 0 文档冻结；P0 Context Pack / evidence / review；P0.5 的 Gate 0 可信测试、可执行 checks、Gate 1 独立 Verifier 与返工护栏；固定 8×4×3 评测及 P2 readiness。

**本轮不做**：Gate 2 Risk Tier/Critic/Challenger、Gate 3 Integration Worktree/Success Auditor、Best-of-N、模型委员会、完整 Quota Governor、`fleet_evidence_file`、厂商受控嵌套、DSH 上游外部任务成员、自动合并或推送。

**M5–M7 后续计划（2026-12-17）**：三方复盘结论与分阶段计划见 [M5-M7-PLAN](M5-M7-PLAN.md) 与 [Agy 独立评审](archive/reviews/AGY-2026-12-17.md)；M5-A、M5-B、M5-C1 已完成；M5-C2 小规模真实试点已执行 v5（三组质量通过、双并发峰值 2/提速 1.8559×，团队成本因 DSH 重试失败尝试无 usage 计量不完整），结果见 [M5-C2-RESULTS](../evals/stage1/formal/M5-C2-RESULTS.md)；M6（安全与运维闭环；讨论室按精简评审改为独立插件/脚本 [dsh-discussion-room](M6-DISCUSSION-ROOM.md)，不进入 dsh-fleet 核心）与插件精简计划 [SIMPLIFICATION-PLAN](SIMPLIFICATION-PLAN.md)（P0 已完成 `6fdbf5f`；P1-A/P1-B/P1-C 已完成；P2-A/P2-B 已完成；P3-A/P3-B 已完成）并行推进，按指标启动 M7（Gate 3 等）。

## 11. 明确不要做

- 不把顺序任务拆成多阶段 subagent 流水线；
- 不为了“统一”把 Fleet DS worker 塞进 DSH activation 树；
- 不在 Fleet 并发内嵌套 Agy Swarm/Teamwork 或 Codex 多写手；
- 不用常驻 LLM 做监控/轮询；
- 不自动 merge/push；
- 不提前造持久 DAG/第二调度器；
- 不把 worker 报告、patch、测试输出当授权依据；
- 不为“显得智能”保留负收益角色。

## 12. 参考来源

### 外部

- Anthropic, [Building agents: When to fold subagents into your main agent loop](https://claude.com/resources/articles/building-agents-when-to-fold-subagents-into-your-main-agent-loop)
- Anthropic, [single-agent-loop-kit](https://github.com/anthropics/single-agent-loop-kit)
- OpenAI, [子智能体（Codex）](https://learn.chatgpt.com/zh-Hans/docs/agent-configuration/subagents)
- OpenAI, [模型与 Ultra](https://learn.chatgpt.com/zh-Hans/docs/models)
- Google Antigravity, [Swarm](https://antigravity.google/docs/swarm), [Teamwork](https://antigravity.google/docs/teamwork), [Dynamic Workflows](https://antigravity.google/docs/dynamic-workflows)
- Google Codelabs, [五种智能体编排模式](https://codelabs.developers.google.com/agent-orchestration-patterns-antigravity)

### 内部

- Codex 架构提案：Fleet 工单 `2d582e66…`
- Agy 架构提案：Fleet 工单 `09ba89a3…`
- DSH 0.3.0-rc.1 `dsh-subagent` / `dsh-tool-subagent` / `dsh-tool-subagent-control` 源码与 README
- [P0/子代理协作计划](archive/PLAN-subagent-collaboration.md)、[实施路线图](ROADMAP-cluster-implementation.md)、[验收流程](VERIFIER.md)、[术语表](GLOSSARY.md)、[ADR](adr/README.md)、[设计文档](archive/design.md)
