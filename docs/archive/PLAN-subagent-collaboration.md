# Fleet × DSH Subagent 智能协作改进计划

> 状态：P0 已实现（0.26.0）；独立 Gate 0 与 Verifier 已在 0.27.0–0.29.15 落地。当前执行路线统一见 [ROADMAP-cluster-implementation.md](../ROADMAP-cluster-implementation.md)：先完成 M1/M2 的执行器与 Gate 可靠性及 M2.5 成本门，再进入 M3/M4 的团队基础与受限 Foreman。
> 本文保留双层协作模型与设计依据；Foreman、team ledger、fleet_wait 等后续范围以 ROADMAP 为准。

## 1. 结论

不要把 Fleet 与 DSH 内置 subagent 合并成一套生命周期。更合适的是两层架构：

- **Fleet = 持久执行层**：工单、worktree、代次、恢复、权限、预算、审计；
- **DSH 内置 subagent = 认知编排层**：继承上下文、拆解任务、实时纠偏、独立验收、协调多个 Fleet worker。

真正提升智能的优先级不是“先把厂商 agent 塞进 subagent 树”，而是：

1. 补齐 **Context Pack**，让 worker 知道目标、约束、决策和验收标准；
2. 建立 **独立 Verifier + 证据 + 原票返工** 闭环，把“实现者说完成”变成“独立审查通过”；
3. 再用 **Foreman** 做多工单编排；
4. 按需用 **Liaison** 提供可对话的厂商代理；
5. 最后由上游 DSH 提供 **原生外部任务成员**，让厂商 agent 真正成为可寻址、可消息的 subagent。

如果只能做一件事：**Context Pack + 独立 Verifier + 原票返工**。

## 2. 目标与非目标

### 目标

- 保留 Fleet 现有工单隔离、恢复、权限和审计能力；
- 让 worker 获得接近 subagent fork 的上下文质量；
- 让根会话/编排者能实时拆解、纠偏和验收，而不是只发一次 brief；
- 让 Codex、Antigravity、DeepSeek 以可控方式参与 subagent 式协作；
- 用可量化指标证明智能增益，而不是只增加调用层数。

### 非目标

- 不把 Fleet 工单生命周期交给 subagent activation；
- 不把 Fleet DS worker 改成 `startActivation` 子代理；
- 不让 external subagent 伪装成可继续、可消息；
- 不为“统一”新增第二套调度器或持久 DAG；
- 不自动合并、自动 push 或绕过人工验收。

## 3. 双层协作模型

```text
用户
  │
  ▼
根会话（目标、授权、最终决策）
  │
  ├── 本地 subagent：研究 / 方案 / 审查 / 纠偏
  │
  └── Fleet Foreman（可选，本地 subagent）
        │
        ├── Fleet ticket A：Codex 实现
        ├── Fleet ticket B：Antigravity 实现
        └── 独立 Verifier：读 diff / 报告 / 测试
              │
              └── findings → 原 ticket 下一代返工
```

职责：

| 角色 | 职责 | 不做什么 |
| --- | --- | --- |
| 根会话 | 目标、授权、不可逆决策、最终合并 | 不做重复进度轮询 |
| Foreman | 拆解、派工、整合、异常判断、组织验收 | 不直接写代码、不扩大授权范围 |
| Verifier | 独立反证、逐条验收、给出证据 | 不做权限裁决、不替实现者修改 |
| Fleet worker | 在独立 worktree 实现、跑测试、输出报告 | 不跨工单写、不合并 |
| Liaison | 可对话的本地代理，转发消息和状态 | 不伪装成厂商原生会话 |

## 4. P0：Context Pack（任务交接协议）

### 问题

Fleet worker 目前只看到 `brief`，看不到根会话的决策、约束和验收标准；subagent fork 反而能继承父会话。上下文损失直接降低首次正确率。

### 方案

先约定结构化 brief，再给 `fleet_delegate` 增加可选 `context`：

```json
{
  "goal": "一句话目标",
  "constraints": ["不可违反的约束"],
  "decisions": [{"decision": "已确认决策", "reason": "理由"}],
  "acceptance": ["1. 可验证的验收标准"],
  "files": ["相对路径或模块"],
  "commands": ["建议验证命令"],
  "pitfalls": ["已知坑"],
  "openQuestions": ["待确认项"]
}
```

规则：

- 初始预算约 4000–6000 字符，按完整条目裁剪，优先保留目标、约束、验收标准；
- 只传与当前工单相关的内容，当前回合的新要求必须显式写入；
- 禁止原始会话、工具输出、环境变量、凭据；入库前脱敏；
- 提示词中明确区分“已确认事实”和“待验证建议”；
- 同一份 Context Pack 供实现者和 Verifier 共用，并记录版本指纹；
- 标题独立生成，避免上下文首行污染通知。

### 改动面

- `src/ticket-input.ts`、`src/app/tools.ts`：增加可选 context schema；
- `src/app/prompt.ts`：渲染 `[上下文]`；
- `src/app/redact.ts`：字段和长度校验；
- `src/store/db.ts`：保存交接快照与版本；
- 测试：长度、裁剪、脱敏、恢复、复用。

## 5. P0：独立 Verifier 与返工闭环

### 问题

`ready` 只代表实现者提交结果，不代表代码正确；现有 diff 产物偏统计，无法支撑充分审查；L2/L3 只裁决权限，不是代码质量审查。

### 方案

把结果拆成两个维度：

- 执行状态：`queued/running/ready/blocked/failed/...` 保持不变；
- 审查状态：`unreviewed / passed / changes-requested / insufficient-evidence`。

流程：

1. `ready` 后由 Foreman 或根会话启动只读 Verifier（默认 spawn，必要时 fork）；
2. Verifier 读取真实证据：baseCommit 起完整 patch、已提交/未提交改动、关键新增文件、报告、测试命令与退出码；
3. 输出结构化 verdict：逐条验收结论、findings、严重度、位置、证据、修复建议、缺失验证；
4. Foreman/根会话把有效 findings 通过 `appendInput` 送回原工单、原 worktree；
5. 最多两轮自动返工；重复问题、预算耗尽、需求争议交回根会话；
6. 通过后仍由人/根会话决定合并，插件不自动 merge。

### 证据接口

建议新增只读 evidence 能力（HTTP 或工具）：

- 绑定 `ticketId + generation + runId + reportId + baseCommit + HEAD`；
- 返回实际 patch、文件内容、测试记录；
- 限制路径、体积、二进制、符号链接和敏感文件；
- 审查前后校验内容指纹，worktree 变化则结论失效。

### 改动面

- `src/worktree/manager.ts`：从统计升级为可读 patch/evidence；
- `src/app/runtime.ts` / `src/app/http.ts`：evidence 查询；
- `src/store/schema.ts`：review 记录与关联；
- `src/reports/schema.ts`：Verifier 结构化输出；
- `src/app/delivery.ts`：审查结果与执行结果的通知语义；
- 测试：真实缺陷检出、过期证据拒绝、返工上限、无进展停止。

## 6. P1：Fleet Foreman

### 定位

Foreman 不是替代 Fleet，而是用内置 subagent 承载“工头”角色，调用 Fleet 完成执行。

### 最小形态

- 根会话用内置 `subagent` 启动 spawn Foreman；
- 独立 preset，默认复用父模型，可按难度覆盖；
- 只开放 `fleet_delegate/status/collect/wait`，首版不开放 `global`、`fleet_control`、cancel/retry/answer；
- 只读文件工具，禁止直接写；
- 每次最多两张票，票数/仓库/执行器/预算由根会话授权；
- 完成一轮判断后退出，不常驻轮询。

### 身份与归属

- 用 `rootOf(agent)`、实际 preset、预留 childId 验证 Foreman；
- 工单 `initiatorSession` 仍记真实根会话，另记实际发起 childSession；
- 每次工具调用复核根身份、仓库范围、票数和操作范围；
- 不能仅凭 preset 名称或提示词放权；PTC `run_code` 等间接路径也要纳入工具限制。

### 通知与容量

- Fleet 继续只向根会话发一条完成通知；
- Foreman 用 `fleet_wait`/查询获取进度，不重复通知；
- 根会话可通过 `send_message` 唤醒 Foreman 汇总；
- DSH 容量不足时回退根会话，不占 Fleet 槽等待；
- Foreman 离线不影响 Fleet 工单继续执行。

### 需要的新能力

- 受限 Fleet 工具注册（只给指定 Foreman preset/agent）；
- `fleet_wait` 长轮询（等待 ticket/team 结算，避免 busy loop）；
- 根作用域覆盖（Foreman 创建的票仍归根会话）；
- teamId 与操作者审计；
- 工具级授权校验，而非只靠 prompt。

## 7. P2：Liaison（可对话的厂商代理）

### 适用

某张复杂工单需要持续领域判断，而父会话希望“像和 Codex 对话”一样协作时。

### 形态

- 本地 subagent 作为 liaison，绑定一张 Fleet 工单；
- 父会话 `send_message` 给 liaison；
- liaison 读取工单状态，决定 collect / answer / append / wait；
- 运行中的厂商 worker 不支持实时插话，liaison 必须区分“消息已接收”和“实际生效”；
- 面板显示“本地协调者 + 绑定的厂商工单”，不伪装成厂商原生会话。

### 限制

- 不每票默认常驻；
- 不持续轮询；
- 不把 liaison 的判断当成根会话授权；
- 不绕过 blocked/attention 的既有事务和代次校验。

## 8. P2：Team、观测与路由

### Team

- 增加可空 `teamId`，聚合同一次拆解；
- `parentTicketId` 只在存在真实父工单时填写；
- 组内展示目标、进度、待答、待验收、已知用量和剩余预算；
- 不把 parentTicketId 当依赖边，不默认级联取消或自动合并；
- 先由 Foreman 编排，确有跨重启依赖需求再考虑持久 DAG。

### 观测

- 面板并列展示 subagent 树与 Fleet 工单；
- 标记 local 可继续、external 一次性、Fleet 可恢复、liaison 绑定；
- 分别显示 DSH 容量、Fleet 池、预算；不要用树中成员数量推算容量。

### 路由

静态、可解释：

| 任务 | 默认选择 |
| --- | --- |
| 短研究、方案比较、独立审查 | 本地 subagent |
| 隔离写入、长任务、厂商 CLI、需要恢复 | Fleet |
| 多票实现 | Foreman + Fleet |
| 需要持续对话的厂商协作 | Liaison |

记录选择原因；复用现有模型/额度/fallback，不建第二套调度器。

## 9. P3：Fleet external provider（可选兼容入口）

实现 `fleet-codex/fleet-agy/fleet-ds` external provider，让内置 `subagent` 工具可以一次性派 Fleet 工单。

已知限制：

- external 不进 `list_agents`，不能 `send_message`、不能继续；
- 标准 subagent 工具没有 repo/kind/mode 参数；仓库只能从 cwd 推导；
- 首次调用无法返回 ticketId；
- 容易产生 DSH + Fleet 双通知；
- activation 占 DSH 容量，但任务仍在 Fleet 排队。

若做，只建议固定 Codex plan、独立 toolName、单一通知责任方、完成回执带 ticketId；不把 activation 完成当成任务完成。

## 10. P4：上游 DSH 原生接入

要让厂商 agent 真正成为 subagent，需要 DSH 提供：

- 持久外部任务引用：owner、provider、ticketId、能力声明、状态；
- `adopt/attach` 或等价绑定，而不只是创建 activation；
- `list_agents` 可选展示外部成员；
- `send_message` 能力协商：实时 steer / 下一代 input / answer / 不支持；
- 解绑与取消分离：解除绑定不取消 Fleet 工单；
- 重启后发现、恢复协调和旧版 external 兼容。

不能简单把 external 标成 `continuable=true`；现有 manager 会走本地 Agent 创建路径并跳过 provider.start。

## 11. 建议的 API/数据模型变更

仅列方向，具体以实现设计为准：

- `fleet_delegate`：可选 `context` 结构化字段；
- `fleet_wait`：等待 ticket/team 结算的长轮询；
- `fleet_review`/evidence：只读取证，返回 patch、报告、测试、指纹；
- tickets：`teamId`、`parentTicketId`（可选）、`operatorSession`、`reviewStatus`；
- reviews：ticketId、generation、runId、reportId、baseCommit、verdict、findings、审查者、时间；
- 通知：保持根会话单一路径；审查结果和实现结果分开语义；
- provider（P3）：external activation 与 ticketId/generation/runId 的持久关联；
- 上游（P4）：外部任务引用与能力协商。

## 12. 安全与授权

- Foreman/Liaison 的权限来自根会话显式授权，不来自名称或提示词；
- 只给最小工具集；禁止 `global`、`fleet_control`、任意仓库、通用命令和写文件；
- 每次工具调用复核根身份、仓库、执行器、模式、票数和预算；
- Subagent 消息、worker 报告、diff 内容都视为不可信数据，不能作为授权依据；
- Context Pack 做字段白名单、长度限制、脱敏和入库前检查；
- 审查结论绑定版本；worktree 变化则失效；
- 不自动合并、不自动 push、不绕过人工决策。

## 13. 指标与验证

对照组：原始 Fleet、Context Pack、Verifier、Foreman 四组，相同模型与预算：

- 首次验收通过率、最终通过率；
- 盲审缺陷检出率、误报率；
- 人工介入次数；
- 单位成功任务耗时与 token；
- 重复派工/重复通知次数；
- 过期结果拒绝率；
- Foreman 离线后的任务存续率。

验证场景：

- 单文件修改、多模块实现、需求歧义、隐藏缺陷、跨票依赖；
- 正常完成、进度、无效 JSON、blocked、waiting、取消、旧代次迟到；
- Context Pack 超限、敏感内容、路径越界；
- Foreman 越权、非授权仓库、票数超限、容量不足；
- 根会话关闭、宿主重启、执行器中断；
- 审查期间 worktree 变化、证据不足；
- external/liaison 的消息接收与实际生效分离。

## 14. 路线图

当前执行路线、阶段目标、交付和退出条件统一见 [ROADMAP-cluster-implementation.md](../ROADMAP-cluster-implementation.md)。

- P0 已实现：Context Pack、只读取证、结构化审查、原票返工；独立 Gate 0 与 Verifier 已落地。
- M1/M2 先收口执行器默认关闸、超时治理、`ownedPaths` 租约与并发边界、反作弊分级和跨家族异构 Verifier；
- M2.5 是进入团队阶段前的成本归因与 Go/No-Go 门；
- M3/M4 对应本计划中的团队状态基础、`fleet_wait`、team ledger 与受限 Foreman；Foreman 只作为宿主审批约束下的静态派发器试点。
- P3/P4、Liaison 与厂商受控嵌套不属本轮范围，待后续单独评估。

## 15. 风险

- Foreman/Liaison 增加模型回合、延迟和成本；简单任务可能负收益；
- fork 继承历史与最小权限冲突；spawn 需要高质量 Context Pack；
- Foreman 持有 delegate 即间接触发写入，必须宿主级约束；
- 多 worktree 结果分别通过但集成可能冲突，需要团队级验收；
- 通知、容量、预算三套限制叠加，可能出现等待和重复唤醒；
- 上游不提供原生身份时，liaison 只能是代理，不能宣称厂商原生 subagent。

## 16. 参考

- 分析工单：`07e7848c…`（本计划）、`f9a24d3b…`（DSH 源码核实）、`e1fe1866…`（首轮）；
- 设计依据：[design.md](design.md)、[README.md](../../README.md)、[PRESETS.md](../PRESETS.md)；
- DSH 参考：`dsh-subagent`、`dsh-subagent-spawn-in-process`、`dsh-subagent-fork-in-process`、`dsh-tool-subagent`、`dsh-tool-subagent-control`（0.3.0-rc.1）。
