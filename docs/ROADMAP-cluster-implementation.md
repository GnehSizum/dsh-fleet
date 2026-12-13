# dsh-fleet 集群架构实施路线图

> 状态：实施路线（Stage 0 已完成，2026-12-13），基于 dsh-fleet 0.26.0、DSH 0.3.0-rc.1。
> 架构层名称：**Durable Execution Plane（DEP，持久执行平面）**；**dsh-fleet** 是当前实现。
> 关联文档：[集群协作架构](CLUSTER-ARCHITECTURE.md)、[P0/子代理协作计划](PLAN-subagent-collaboration.md)、[验收流程](VERIFIER.md)。
> 本文只定义推进顺序与验收门槛，不代表已实现；产品代码未因本文修改。

## 0. 推荐结论

**先做“验证垂直切片”，不要先做 Foreman、Teamwork 或厂商嵌套。**

新架构的质量杠杆在“可信验证”，不在“更多 agent”。

```text
阶段 0：冻结架构语言与边界
  ↓
阶段 1：MVP-A 可信验证闭环（Gate 0 + 独立 Verifier + 评测）
  ↓（达标才继续）
阶段 2：MVP-B 受控多票 + 串行集成 + 受限 Foreman
  ↓
阶段 3：风险分级审查 + Best-of-N / 模型委员会 + 配额治理
  ↓
阶段 4：受控厂商嵌套 + DSH 上游原生成员
```

## 阶段 0：冻结架构语言（已完成 2026-12-13）

### 目标

- 文档统一：Root Main Loop / Durable Execution Plane / Local Delegation / Verification Gates。
- 明确三条硬边界：
  1. DEP 是唯一执行与写入主权；
  2. 一个任务只有一个拆分责任方；
  3. 厂商内部集群默认关闭。
- 把上述写成 ADR 或架构决策记录，避免后续实现中漂移。

### 交付（已完成）

- [x] [ADR-0001](adr/0001-durable-execution-plane.md)：层名使用 **Durable Execution Plane（DEP）**，`dsh-fleet` 保留为实现名；本阶段不做代码级 rename。
- [x] [ADR-0002](adr/0002-hard-boundaries.md)：三条硬边界及例外流程。
- [x] [GLOSSARY.md](GLOSSARY.md)：术语表（主循环、DEP、本地委派、验证门、角色、任务状态）。
- [x] [CLUSTER-ARCHITECTURE.md](CLUSTER-ARCHITECTURE.md)：架构图、命名、硬边界和 ADR 链接。
- [x] [ROADMAP-cluster-implementation.md](ROADMAP-cluster-implementation.md)：阶段 0 完成；阶段 1 实现完成，真实评测待跑。
- [x] 明确 `dsh-fleet` 是 DEP 的当前实现，不改变包名、数据库表、工具名或客户端文案。

### 阶段 0 验收

- 文档中不再把“Fleet”作为架构层名；指代层时使用 DEP，指代实现/工具/面板时使用 `dsh-fleet` / Fleet。
- 三条硬边界有独立 ADR，并明确例外需要 ADR + 人工批准。
- 后续设计/实现讨论以 [GLOSSARY.md](GLOSSARY.md) 的术语为准。

## 阶段 1：MVP-A —— 可信验证闭环（实现已完成 2026-12-13；真实评测待跑）

> 已落地 1A/1B：Gate 0、ownedPaths/范围门、审计快照、fleet_verify 独立 Verifier、返工护栏、`docs/EVAL-stage1.md`。已完成 3 任务 × 4 组（12 次）pilot；简单任务出现 ceiling；merge 任务暴露“相邻”验收歧义，pilot 不足以判断 Context/Verifier 增益。正式 12 题 × 3 次配对评测需先冻结可执行验收。

这是当前最值得做的一步，直接补 P0 的最大缺口：**DEP 仍然信任 worker 自报测试**。

### 交付 1：Gate 0 可信测试执行器

- 从 Context Pack 的 `commands` 或票级验证配置中读取白名单命令；
- 由 DEP 宿主在隔离 worktree/临时副本中实际执行，限制网络、超时、资源；
- 记录 `hostVerifiedTests`、真实退出码、输出摘要、内容哈希；
- 与 worker 自报 `tests` 对比，不一致标记 `integrity_mismatch`；
- 扫描 `.skip`、删除测试、`ts-ignore`、异常删除等反作弊信号；
- 结果进入 `fleet_evidence`，并冻结本次审计快照，避免审查期间审计变化导致无意义 409。

### 交付 2：`ownedPaths` 与范围门

- Context Pack 增加 `ownedPaths` / `nonGoals`；
- 写后确定性检查实际 diff 是否越界；
- 同仓库多票派工前做路径交集校验，重叠则拒绝或串行；
- 为后续 team 并发打基础。

### 交付 3：独立 Verifier 闭环

- 由根会话或受控流程启动 **spawn 干净上下文**的只读 Verifier；
- 优先异构模型：Codex 写 → Agy/DS 审，Agy 写 → Codex/DS 审；
- 只读 `fleet_evidence`，逐条 AC 输出 `met/unmet/unverified` + findings；
- 调用 `fleet_review`；仅 blocker/major 触发原票返工；
- 单票自动返工 ≤2 轮；同根因重复、补丁震荡、预算耗尽 → withheld + blocked + 人工。

### 交付 4：评测基线

- 固定 10–15 题：单文件、多模块、隐藏缺陷、需求歧义、跨票依赖；
- 对比：单主循环 / 现有 P0 / P0+Gate0 / P0+Gate0+Verifier；
- 晋级门槛建议：同预算下最终真实通过率 +5 个百分点，或通过率不降、单成功任务成本 −15%；
- 达不到就保留试验状态，不进入 team 阶段。

### 阶段 1 退出条件

- 隐藏缺陷检出率明显提升；
- 虚假测试无法通过；
- 返工收敛；
- 没有重复派工/通知。

## 阶段 2：MVP-B —— 受控多票与 Foreman（约 2–3 周）

只有阶段 1 达标后再做：

- `teamId` + `taskKey` 幂等 + `ownedPaths` + `team ledger`；
- 串行 Integration Worktree：逐票合入、回归、Success Gate；
- `fleet_wait` 事件驱动等待，替代轮询；
- 受限 Foreman：
  - 真实根会话归属；
  - 只给 delegate/status/collect/evidence/review/wait；
  - 仓库、票数、预算、写集全部宿主授权；
  - 短生命周期，完成一轮即退出；
  - 默认不常驻、不空转。

### 阶段 2 退出条件

- 多票任务的编排开销比可控；
- 集成冲突率下降；
- Foreman 离线不影响工单；
- 人工协调次数减少。

## 阶段 3：风险分级审查与多样性（约 2 周）

- Risk Tier 1/2/3：
  - Tier 1：只 Gate 0；
  - Tier 2：Gate 0 + 独立 Verifier；
  - Tier 3：+ Critic / Challenger / Success Auditor。
- Best-of-N（N=2）：仅在有客观测试/评分器时；
- 模型委员会：仅架构/安全/迁移决策，异构模型盲审；
- Quota Governor：绿/黄/红水位，嵌套票权重、预算预留；
- `fleet_evidence_file`：大补丁按文件分页取证。

## 阶段 4：受控厂商嵌套与上游

- Codex Ultra：只在显式授权、只读、线程数受限、可观测时试点；
- Agy `/run-workflow`：作为受控票内批处理试点；`/swarm`、`/teamwork` 仍默认禁止嵌套；
- 每条嵌套能力必须声明：最大深度、成员数、用量覆盖、整组取消、退出确认；
- 证明不了边界，就继续禁用；
- 最后再推动 DSH 上游的持久外部任务成员 / adopt-attach / 消息能力协商。

## 现在就能定的几个决策

1. **不做**：Foreman、Teamwork、Best-of-N、DAG、自动 merge/push。
2. **默认关闭**：Codex 内部 subagent、Agy swarm/teamwork、任何厂商嵌套。
3. **默认保留**：主循环、DEP 单票、独立只读 Verifier、Gate 0。
4. **先解决**：真实测试执行、范围越界、审计快照、返工震荡。

## 风险与需要拍板的事项

| 事项 | 需要决定 | 默认建议 |
| --- | --- | --- |
| 可信测试执行 | 哪些命令允许宿主执行？是否禁网？超时/资源上限 | 仓库白名单 + 禁网 + 严格超时 |
| 验证模型 | 用哪个异构模型审查？成本上限 | 按厂商配额选，Codex/Agy/DS 交叉 |
| ownedPaths | 路径规范化、目录包含、重命名如何处理 | 无法可靠判断时整仓独占 |
| 评测集 | 用哪些真实任务？验收标准谁定 | 10–15 题，人工先确认 AC |
| 返工上限 | 每票自动返工次数 | 2 轮；同根因重复即停 |
| 嵌套试点 | 是否允许 Codex/Agy 内部集群 | 默认关闭，先只读、限额、trace |

## 一句话

> **先把“实现者不能自己证明自己正确”这件事工程化，再谈集群智能。**

阶段 1 的 Gate 0 + 独立 Verifier，是投入产出比最高、风险最低、也最符合 Anthropic“先量测再折叠/保留”原则的下一步。
