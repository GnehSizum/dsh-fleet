# 术语表

> Stage 0 冻结。层名与产品名分离：**Durable Execution Plane（DEP）** 是架构层，**dsh-fleet** 是当前实现。

## 架构层

| 术语 | 英文 | 定义 |
| --- | --- | --- |
| **主循环** | Root Main Loop / Lead | 持有用户目标、授权、拆解决策、验收取舍和最终答复的认知循环。默认自己规划，不轻易把顺序任务拆成多阶段 subagent。 |
| **持久执行平面** | Durable Execution Plane（DEP） | 唯一拥有持久工单、worktree、代次、运行、报告、审查、预算、审计和恢复的执行/治理层。当前实现为 `dsh-fleet`。 |
| **本地委派** | Local Delegation | 通过 DSH `ctx.subagents` 启动的本地 subagent（spawn/fork）；有独立上下文，可继续、可消息，但不承载长期写入。 |
| **验证门** | Verification Gates | Gate 0 确定性检查、Gate 1 独立 Verifier、Gate 2 Critic/Challenger、Gate 3 集成/Success Auditor。 |
| **厂商编排** | Vendor Orchestration | Codex 内部 subagent、Agy Swarm/Teamwork/Workflow 等由厂商进程内部管理的多 agent 行为；默认关闭，DEP 只能看到父进程。 |

## 角色

| 角色 | 定义 |
| --- | --- |
| **Foreman** | 可选的多票协调者；短生命周期，使用受限 DEP 工具，工单归属真实根会话。不是默认角色。 |
| **Explorer** | 只读探索者；适合读入远大于结论、需要独立上下文的调查。 |
| **Builder** | 在独立 worktree 中实现的 DEP worker（Codex/Agy/DS）。 |
| **Verifier** | 干净上下文、通常异构模型的独立验收者；逐条核对 AC 和真实证据。 |
| **Critic** | 高风险改动中审查设计、兼容性和遗漏；默认折叠进 Verifier。 |
| **Challenger** | 构造边界输入、反例和失败路径，要求可复现证据；仅高风险启用。 |
| **Auditor** | 检查证据完整性、测试真实性和合规性；确定性检查优先，语义争议才用独立 agent。 |
| **Monitor** | 确定性 watchdog：超时、空闲、停滞、配额、重复派工；绝不常驻 LLM 轮询。 |

## 任务与状态

| 术语 | 定义 |
| --- | --- |
| **工单 / Ticket** | DEP 的持久任务单位，绑定仓库、worktree、分支、发起会话、模式、预算和代次。 |
| **代次 / Generation** | 同一工单的一次执行或续跑版本；重试、追加、回答和返工都会产生新代次。 |
| **运行 / Run** | 某个代次的一次实际执行，带 runId、执行器、模型、进程身份和结果。 |
| **Context Pack** | 派工时传递的结构化上下文：目标、约束、决策、验收标准、文件、命令、已知坑、待确认项。 |
| **Evidence** | 绑定代次/运行/报告的只读证据：patch、文件、报告、测试、审计摘要和 evidenceDigest。 |
| **Review** | 独立验收结论：passed / changes_requested / insufficient_evidence + findings。 |
| **Rework** | 将 changes_requested 的 findings 追加到原工单，生成新代次。 |
| **ownedPaths** | 一张工单独占的可写路径集合；用于并发冲突和写入越界检查。 |
| **TaskKey** | 业务幂等键；同一逻辑任务重放不得创建第二张工单。 |
| **Team Ledger** | 多票团队的持久账本（brief/plan/ledger），独立于用户仓库。 |
| **Integration Worktree** | 多票串行合入、回归和 Success Gate 的隔离工作树；最终由人审阅合并。 |

## 硬边界

1. **单一执行主权**：DEP 是唯一持久执行与写入状态主体。
2. **单一拆分责任方**：一个任务只能有一个实体决定如何拆分子任务。
3. **厂商编排默认关闭**：任何嵌套能力必须声明、授权、限额、可观测才可试点。

详见 [ADR-0002](adr/0002-hard-boundaries.md)。