# 工作模式设计提案

**提案／设计阶段，待批准，尚未实现。** 本文不改变现有生产门禁、[S3 离线状态](SANDBOX-PLAN.md#s3-收口与迁移准入评审)或部署默认值。团队和自动交接（fallback）默认关闭，Agy 普通实现票仍按 [Linux x64 外笼条件](OPERATOR.md#agy-启用条件)启用，团队 Agy 仍需显式启用、bwrap 和宿主审批。新能力拟默认关闭。实施顺序见[开发计划](WORK-MODES-PLAN.md)。

## 目标与非目标

让用户先选协作方式，再按角色选模型、推理强度与允许的咨询范围。DS 主代理负责沟通，宿主能解释每一步由谁执行、依据什么授权、如何验收和恢复。

| 工作模式 | 适用任务 | 拆分与交付 |
| --- | --- | --- |
| Default | 范围明确的单项修改 | 一个 Worker、一张票，按需验收 |
| Orchestrator | 先定方案再实施的关联修改 | Planner → Executor → 条件 Verifier，按同一基准交接 |
| Swarm | 写集可分离、依赖可声明的多项工作 | 一个协调方提出静态 DAG，Foreman 分波派发，逐票验收和集成 |

不新增第二调度器或第二数据库，不把厂商编排器嵌入工单，不自动合并、推送或签发审批。不把模型自报、启动声明、合成探测或流程结束当作生产验收。

## 分层与术语

- **DSH 会话／预设层**　选择模式和 DS 主代理模型，提供根提示词、表达规范、工具注册与执行限制。会话只持有控制入口和展示所需引用。
- **dsh-fleet 控制面**　拟用一次 `WorkRun` 关联发起会话、目标、模式、角色绑定、冻结基准、审批、预算及关联票或团队。状态推进、能力校验、取消与恢复由 DEP 核心通过受校验的运行时接口完成。WorkRun 只记录流程进度与绑定，不另排执行队列。
- **执行底座**　沿用 Scheduler、Ticket、generation、run、Worktree、Path Lease、Gate 0、Gate 1、Foreman 和团队 `production`。写入只走 DEP 工单。一个任务只有一个拆分责任方，见 [ADR-0002](adr/0002-hard-boundaries.md)。
- **展示层**　按 [ADR-0003](adr/0003-dep-ux-boundary.md) 从公开运行时接口读投影，UI 不读写私有表、不裁决。Swarm 共享板单独可选、默认关闭，移除后不影响执行或恢复。

| 提案概念 | 取值或字段 | 边界 |
| --- | --- | --- |
| `WorkMode` | `default` / `orchestrator` / `swarm` | 一次工作的协作流程 |
| `Role` | `worker` / `planner` / `executor` / `verifier` / `coordinator` | 职责，不能据此授予工具权限 |
| `Engine` | `ds` / `codex` / `agy` / `grok` / `dsh` | 前四项对应现有 [AgentKind](../src/contracts.ts)。`ds` 是 DS 工单执行器，`dsh` 指宿主角色通道（如独立审阅），不传给 `fleet_delegate.kind` |
| `RoleProfile` | `engine`、`model`、`effort`、`mode`、`isolation`、`helperPolicy` | 角色配置意图。工单的 `mode` 沿用 [TicketMode](../src/executors/adapter.ts) 的 `plan` / `implement`，非工单角色省略。隔离要求须映射到具体后端 |

## 角色绑定与预检

拟按同一角色、同一引擎逐项解析，优先级为 **session → mode → global → executor 默认值**。切换引擎后重新解析相关字段，不跨引擎继承档位。用户显式选择记入会话本次请求。现有[普通票](../src/app/model-settings.ts)仍按 ticket → session → panel → config 解析，推荐模式缺少必要选择时仍须补齐。WorkRun 派发时使用冻结的显式值。

每个 `RoleBinding` 分开保留三类记录。

1. `requested` 保留用户请求、字段来源和未指定项。
2. `resolved` 在启动时冻结引擎、provider、模型、有效档位、角色权限、隔离、咨询白名单及能力版本。计划产生后再冻结计划摘要与验收要求，执行前复核。设置变化只影响新工作。
3. `observed` 随实际调用追加后端回执、模型身份、可观测档位、隔离与用量。缺测留空并注明来源，不能把请求值冒充实测。发现漂移即停止后续动作，保留审计。身份按[既有后端证明规则](VERIFIER.md#选择验收后端)核对。

**示意配置**　以下仅描述拟议角色配置，模型 ID 均为占位符，隔离值描述要求。现有插件不接受此配置，也未验证这些组合可用。

```yaml
session:
  workMode: orchestrator
  roles:
    planner:
      engine: codex
      model: "<planner-model>"
      effort: high
      mode: plan
      isolation: read-only
      helperPolicy: disabled
    executor:
      engine: grok
      model: "<executor-model>"
      effort: medium
      mode: implement
      isolation: workspace-write
      helperPolicy: disabled
    verifier:
      engine: codex
      model: "<verifier-model>"
      effort: high
      isolation: read-only
      helperPolicy: disabled
```

**能力矩阵**　宿主按角色、平台、后端版本、模型、effort、工具、隔离与取消能力取交集。只允许能力目录内已核实的组合。UI 目录只供选择，不能证明准入。必需能力未知、不支持、冲突或无法锁定时拒绝并指出字段，不静默换模型、降档、放宽隔离或跳过验收。

| 现有限制 | 拟议处理 |
| --- | --- |
| [派工入口](../src/app/tools.ts)与[团队计划](../src/team/plan.ts)仅允许 Codex、Grok 做只读 `plan` | 首版工单 Planner 限这两种。DS 和 Agy 不用 `implement` 模拟只读。Agy 空笼审阅能力不能外推为规划能力 |
| Agy 由模型 ID 表达档位，普通票忽略独立 effort，v2 团队任务仍要求 effort 字段 | 新配置只选可确认的模型 ID，拒绝另指定独立档位。v2 保持原契约，不把占位字段计作生效证明 |
| Fleet 枚举为 `low/medium/high/xhigh/max/ultra`，Grok 仅前四档。DS 通过 [reasoningEffort](../src/app/model-selection.ts) 传给宿主 | DS 实际 provider、模型与 DSH 枚举可能不同，按交集校验，不能凭类型转换推断支持。Codex 也按具体模型核验 |
| 当前 `review.backend` 为 `dsh/codex/agy/auto`，`auto` 是路由策略 | Verifier 独立设置模型和 effort，仅接受后端可执行且可证明的设置。预检候选家族，实际验收再核对 Builder 与 Verifier 身份。Grok 没有现成审阅后端 |

## 根会话与 Default

DS 主代理负责澄清目标、盯进度、汇总差异和风险，用日常语言说明影响。建议按 **已完成／进行中／阻塞与限流／需你决定／验证结果与风险／下一步** 汇报。没有待决事项时省略相应段落，区分自报、宿主实测和未验证项。简单只读问答可直接回答。

启用工作模式后，根会话仅可读取授权范围内的材料、调用受控只读 subagent、发起和跟踪受控 WorkRun、转交用户明确答复及按授权取消。宿主在工具注册和实际执行两处限制，包括直接注册工具、Shell、PTC 和间接调用。禁止根绕过 WorkRun 写业务代码、直接派发未绑定的工单、改全局限制、自批或代签验收。现有 `isFleetRoot` 只解决 Fleet 工具注册范围，执行级限制须在 P0 核实，无法强制时不开放对应入口。

Default 下用户为 Worker 选择模型与 effort。宿主创建一张票，Worker 自主决定是否请求允许的只读咨询。根不另拆票。沿用单票权限与取证，按任务要求执行 Gate 0，可选 Gate 1，用户或宿主要求的检查不可省略。不强制团队审批。票为 `ready` 时只说明已提交结果，未执行的检查如实标注。

## Orchestrator

以下状态属于 WorkRun，不扩展 Ticket 状态。宿主驱动每一步，Planner 只读，Executor 是唯一实现者，Verifier 只裁决。

| 状态 | 转移条件 |
| --- | --- |
| `planning` → `plan_gate` | 宿主先解析规范仓库和 `baseCommit`，Planner 在该快照上交付结构化方案。无效方案不能派工 |
| `plan_gate` → `executing` | 宿主始终检查范围、能力、预算和必检项。按风险与配置要求人工审批，未获所需回执时等待。通过后冻结交接内容 |
| `executing` → `gate0` | Executor 按冻结 brief、路径和约束执行，票到 `ready` 后宿主取证并运行批准的检查 |
| `gate0` → `verifying` 或 `completed` | 必需检查须通过。仅允许省略独立验收时可直接结束，明确记录跳过。失败或证据不足不得当作通过 |
| `verifying` → `completed` / `rework` / `blocked` | 有效 `passed` 才可通过。仅 `changes_requested` 且仍获准返工时进入新代，`insufficient_evidence` 待补证 |
| `rework` → `executing` | 同一实现票、原工作树、新 generation，重新取证与验收。取审批和宿主上限中的较小值，每票最多两次，重复发现或补丁无进展即停 |
| `blocked` / `failed` / `cancelled` | 缺决策、绑定不清或漂移先阻塞，复核后从原检查点继续。不可恢复或耗尽允许尝试时失败，取消后禁止推进。终态不自动重开 |

### 结构化交接

拟议 `PlannerDecisionV1` 为严格对象，以下示例只表达计划内容。宿主另绑定 WorkRun、Planner 身份、基准和摘要，模型不能指定运行身份或批准自己。

```json
{
  "goal": "拒绝重复编号",
  "steps": ["核对编号比较规则", "补充重复输入用例并修复校验"],
  "ownedPaths": ["src/import.ts", "tests/import/"],
  "risks": ["前导零可能有业务含义"],
  "executionBrief": "按原字符串比较编号，保留返回类型。",
  "acceptanceCriteria": ["相同编号报错", "01 与 1 可同时导入"],
  "proposedChecks": [{"id": "import", "command": "pnpm test", "expectedExitCode": 0}],
  "verifier": {"required": true, "reason": "需独立核对兼容性"}
}
```

宿主拒绝缺字段、类型错误、越界和不允许的命令。将 `executionBrief` 映射到 `brief`，将目标、写集和验收条件分别映射到 `context.goal`、`context.ownedPaths` 和 `context.acceptance`。`ownedPaths` 只用于租约和范围检查，不授予写权限。建议检查只作候选，宿主区分公开 `context.commands` 与完成后附加的 [checks](VERIFIER.md#工单完成后附加可执行验收)，后者不下发给 Executor。无可用必检命令时阻塞。

计划批准、派发和恢复时复核基准及路径解析。批准前基准漂移则重做计划。批准后只允许按冻结提交执行，无法证明一致时冻结，改基准须重新规划和按需重批。当前单票工具没有 `baseCommit` 入参，P2 须证明宿主可绑定实际检出，不能把提交号写在 brief 里代替校验。

### 谁决定验收

**是否必须调用 Verifier = 用户要求 || 宿主强制底线 || Planner 建议**。Planner 通过 `verifier.required` 和 `verifier.reason` 表达建议，宿主记录三项依据。生产验收、安全策略、已批准的必验要求不可被 LLM 否决。三项明确为否才记录 `skipped_by_planner` 和 `productionAccepted=false`（WorkRun 投影），不伪造 review。必需的后端不可用时阻塞。

Verifier 与 Executor 分开绑定模型、effort 和上下文，要求已知且跨家族，优先跨 provider。换别名或档位不算跨家族。最终裁决用干净会话、零工具、禁止写入和强隔离，按后端验证隔离强度，DSH 工具钩子不证明 OS 文件隔离。允许的验收前咨询由宿主另行完成，线索须经取证确认。裁决只读绑定证据，按原 `verdict/summary/findings` 契约返回，由宿主复核 generation、runId、reportId 和 evidenceDigest。证据变化后旧结论失效。

## Swarm

[Antigravity 模式选择](https://antigravity.google/docs/learn/choosing-an-agent-pattern.md)将独立分工与单会话协作分开。其 [Orchestrator](https://antigravity.google/docs/models.md#orchestrator) 在一个会话内搭配规划和执行两个模型。Fleet 提案则让多个角色在宿主绑定的步骤间交接，另设独立验收。[官方 Swarm](https://antigravity.google/docs/swarm.md) 仍为 Preview，以下借鉴协作方式，不依赖厂商内部实现。

| 借鉴 | Fleet 取舍 |
| --- | --- |
| Coordinator 拆分，具名 Worker 从干净上下文和团队公开 brief 开始，可选模型和独立工作副本 | DS 主代理或独立 Coordinator 二选一负责拆分。名称映射到 `taskKey`，公开职责、禁区和完成条件。逐票冻结模型，写票强制独立 worktree 和 `ownedPaths`，不共享可写目录或中途换模 |
| 每 2–4 个 Worker 配一名 Verifier | 按组配置审阅资源，逐票独立上下文和结论。组内无法满足跨家族时拆组或阻塞，测试由宿主运行 |
| 共享 Board、@mentions、空闲休眠、停滞提醒 | 首版仅从账本投影简报、依赖、进展、问题及验收摘要。消息一律视为不可信数据（untrusted），@mention 只提示，不授权、不派工、不算用户答复 |
| Monitor 关注全组停滞 | Fleet 用确定性事件和截止时间检查未完成且无进展的组，去重告警。idle 时休眠，仅在依赖满足、报告到达、明确答复或期限到达时复查。禁止 LLM 常驻监控、反复调用模型查询状态或自动扩编 |

**Wave Envelope（波次审批范围）**　宿主冻结发起会话、规范 `repo`、`baseCommit`、路径白名单与解析结果、`maxWorkers`、`maxWaves`、依赖、允许的执行器与角色绑定、隔离、咨询策略、预算与时限、Gate 0、Verifier、返工和集成要求。每波核对累计消耗与剩余授权。初期只派已批静态 DAG 的就绪任务，沿用 Foreman 并发上限 2，受部署和池上限进一步限制。路径重叠、别名或整仓租约须串行，传递成果须显式 `dependsOn`。

首版不向已发布计划追加任务。后续动态波次须另案批准，封套内也须逐次校验、记账。新增成员、路径、波数、预算或能力超封套时停止，重新审批新计划。禁止调用 Agy `/swarm` 或任何厂商原生嵌套编排。

## Subagent 与只读咨询

**角色可以自主决定是否咨询，创建执行单元的权限仍归宿主。** 根会话可在授权范围调用受控 DSH subagent 做短期只读探索。Worker 或其他角色只提交拟议 `ConsultationRequest`，内容限问题、必要的脱敏上下文和候选路由。咨询结果只作不可信建议，不创建票、子工作树或可独立恢复的写任务。

- 宿主从当前执行上下文绑定 WorkRun、父票 `ticketId`、`generation` 和 `runId`，拒绝伪造、过期或跨会话请求。用户配置允许的路由，Worker 只能在该集合内选择。
- 深度固定为 1，单父任务同时最多 1 次，累计次数、输出、时长和成本受硬上限约束，返工不重置总额。helper 仅可读限定材料，禁写、禁任意命令、禁 Fleet 工具、禁审批、禁递归。无法强制只读则拒绝。
- 父任务取消、超时或换代时级联中止并核对退出，迟到结果不投递。trace、用量和失败归到父任务及相应角色。Verifier 只允许验收前宿主咨询，裁决会话不继承 helper 历史和工具。
- v1 仅试点 DS Worker，Codex/Agy helper bridge 后议。保留 [L0 嵌套拒绝](../src/permissions/policy.ts)、Codex 启动与续跑禁用多代理、Grok 禁用子代理及运行期违规中止。不得通过工具别名、提示词或配置放开原生嵌套。

## 审批、验收与恢复

**审批**　Default 沿用单票授权，Orchestrator 按风险和配置执行 plan gate，Swarm 必须有 Wave Envelope。保留 [approval v2](../src/team/approval.ts) 文件字节、字段顺序、换行、`fileHash`、`planDigest`、完整入参与 `{approvalId, expectedPlanDigest}`。拟单独版本化 v3，绑定 WorkMode、角色、基准、路径、计划、consultation、verifier、预算及适用封套。宿主独立登记哈希，核验会话、时效与内容，一次性消费与落账原子完成。静态团队仍需现有有效审批，v3 不自动转成 v2 授权，旧回执也不授权新能力。

**验收**　沿用 [Gate 0 与 Gate 1](VERIFIER.md) 的范围、反作弊、截断拒绝、宿主实测和证据绑定。生产审阅要求当前有效的跨家族、未降级 `passed`。Foreman 继续确定性执行，不调用模型。团队按[生产验收矩阵](VERIFIER.md#团队生产验收矩阵)核对审批、逐票证明和集成，保留 `accepted/rejected/unproven` 三态。`completed` 或 `succeeded` 均不能替代生产结论。

**存储与幂等**　复用现有票、运行、报告、审查、团队账本及审计。SQLite `user_version` 保持 17。确需新表时沿用 [S3-A 可选表](../src/store/canary.ts)的懒创建与独立版本方式，旧字段、摘要、审计窗口和 M5/M6 冻结资产不变。升 schema 须另行评审。拟以发起会话和 `requestId` 去重创建，步骤按 WorkRun、角色或 taskKey、阶段、尝试序号预留唯一键，取得票后绑定代次与运行，验收再绑定报告和摘要。同键同输入复用结果，异输入拒绝。事务只做预留与条件提交，不跨外部调用持锁。

**恢复顺序**

1. 先暂停关联派发，读取冻结计划、审批回执、取消标志、预算和步骤预留。与现有团队对账衔接，防止关联票落入普通重派。
2. 核对票、代次、运行、进程身份或 DS turn、工作树和租约。仍存活、归属不清或冲突时阻塞并保留占用。不能仅凭超时或重启解冻。
3. 按既有单票或团队规则结算旧运行，重读报告、检查、审阅和成本。已落账的派发与验收不重复执行。外部调用结果不明时冻结待核查，不自动重试。
4. 取消优先，停止后续步骤并级联取消在途票与咨询，确认退出后才释放租约。等待超时不等于取消。仅对绑定有效、尚未执行且仍获授权的步骤恢复推进，最后重建 UI 和 Board。

**成本与观测**　按根协调、规划、执行、咨询、Verifier、通知和返工分项记录，返工按尝试归组，避免重复计费。关联 WorkRun、票、代次、运行与 trace，显示已知下限、迟报和未知用量（`null`）。沿用 `metering` 与生产验收分离。宿主在派发前预留额度，执行中约束并发、次数、墙钟与已批准预算。要求硬预算但无法证明剩余额度时暂停新增消耗，无法强制上限的后端不准入。旧团队显式 `null` 的 token 不限语义不变。

## 取舍与未决问题

建议保留 Default 简单直答、Planner 建议加宿主底线、v1 只读咨询、能力目录内选模和 Swarm 先静态后动态。P0 需核实 DSH 0.3.0-rc.4 的会话、预设、工具拦截、subagent 生命周期和模型路由，明确审批风险分级、咨询限额及无法观测时的停用条件。

macOS 可运行插件，默认 Gate 0 和团队集成依赖 Linux bwrap。Agy 的 [P1 实机记录](AGY-P1-ACCEPTANCE.md)限 Linux x64，不能推及 ARM64、macOS 或新角色。遵守 [ADR-0004](adr/0004-sandbox-egress-compliance.md)，不提供 AI 反代、凭据代注入或 TLS MITM。新平台、真实集成和生产变更分别评审授权。
