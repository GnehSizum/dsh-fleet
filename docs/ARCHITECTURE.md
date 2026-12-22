# 执行架构

根会话负责拆分、授权和最终决策。Fleet 的持久执行平面（DEP）接收单票，在独立 Git worktree 中运行执行器，保存报告、证据与审查记录。它不自动合并或推送。

## 运行路径

工具与 HTTP 在[请求边界](../src/app/requests.ts)校验输入。独立工作树隔离变更，路径租约协调并发，执行器自身的沙箱和工具策略约束实际权限。未确认进程退出前不能把写权限交给下一执行器。

维护单票与团队行为时，沿用三个入口。每个运行时只创建一个调度器，工单与团队共用同一 SQLite 连接。

- [FleetRuntime](../src/app/runtime.ts) 组装宿主服务。单票和团队共用[工作树双遍取证](../src/worktree/evidence.ts)与[证据绑定](../src/app/evidence-binding.ts)。团队按缓存重建摘要，[团队门禁](../src/team/verification.ts)另行校验必选检查和独立审查回执。
- [Scheduler](../src/app/scheduler.ts) 负责队列、并发和取消。[执行与结算](../src/app/scheduler-execution.ts)在同一任务上处理重试及显式启用的交接，等待重新准入时保留路径租约。
- [TicketStore](../src/store/db.ts) 通过[运行与租约](../src/store/runs.ts)及[记录与事务](../src/store/records.ts)操作同一账本。[成本汇总](../src/store/cost.ts)保留两种预算口径。单票按步骤优先使用已报总数，团队逐次取总数与已知分项之和的较大值，并计入验收、通知等用量。缺测与实测零值分开记录。

## 沙箱策略与可观测性

[统一沙箱 S1](SANDBOX-PLAN.md)把审批与隔离分开。工具策略、Judge、CLI approval 和 autoReview 控制动作审批，均不改变沙箱等级。[规划器](../src/app/sandbox.ts)优先采用满足要求的原生配置。Linux Codex/Grok 使用原生 CLI，Agy 按部署选择 ACP 工具策略或 bwrap，DS 留在宿主工具策略层。外笼失效时拒绝该启动。

[只读报告](OPERATOR.md#沙箱策略报告)复用启动能力声明，独立检查依赖。调度器按 runId 保存 `sandbox_launch` v1，取证快照在截取最近 20 条前排除该事件。默认计划、预检和启动回执均不能替代 Gate 0 或团队隔离证据。

## 验收与恢复

实现报告进入 ready 后，Gate 0 在宿主控制的隔离环境运行检查，Gate 1 对绑定到当前代次的证据作独立审查。变更证据后须重新取证。详见[验证契约](VERIFIER.md)。团队报告的 `production` 是对已记录工程证据的只读三态判定（accepted/rejected/unproven），调度 `succeeded` 不等于生产验收；`metering` 是独立的只读观测字段，用量缺测不阻断质量验收。顶层证据 `truncated:true`（补丁截断/二进制差异）不能通过审阅，手动/自动 passed 均返回 409 `evidence_truncated`；团队生产验收另核对 `truncated_evidence`。静态团队预算支持显式 `null` 表示该层不设 token 上限，正整数上限继续有效；冻结租约诊断、审计解冻和终态 worktree GC 通过 `fleet-ops` 完成，见[运维手册](OPERATOR.md#运维工具与计量口径m6-a)。自动 Gate 1 默认仍使用 DSH 子会话，`review.backend` 可选 Codex 只读、Agy bwrap 空笼只读或按 builder 家族自动路由；所有外部后端复用同一证据绑定、截断拒绝、反作弊、跨家族与 fail-closed 边界，模型身份/隔离审计记录在既有审计与报告中。Agy 仍默认禁用，显式开启后单票可用工具策略，静态团队还要求 `isolation: bwrap` 与宿主审批；只读/写笼使用宿主 `secret-tool` 读取的个人 Google OAuth 临时凭据桥（需先 `agy login`，不挂载宿主 keyring/DBus/仓库；不使用 ADC）；写笼仅暴露当前 worktree，无共享 Git，生产验收缺隔离审计时标 `agy_isolation_unproven`。个人 OAuth 直接冒烟已通过，完整 Fleet 成果 E2E 仍待宿主单独授权。结果回传失败由补发队列处理，排查时先核对账本、trace 与会话归属，见[运维手册](OPERATOR.md#结果回传与补发队列)。

## 决策和扩展边界

- [ADR 索引](adr/README.md)记录 DEP 命名、单一执行主权、单一拆分责任方及默认关闭厂商编排的约束。
- [集群架构](CLUSTER-ARCHITECTURE.md)描述协作设计。当前静态团队由宿主审批，默认关闭，旧 v1/v2 JSON 只读导入 SQLite 事务库（当前 schema v17，支持旧库自动迁移）。当前注册条件见[预设](PRESETS.md)。
- [路线](ROADMAP.md)区分已交付能力与后续模块。早期[设计记录](archive/design.md)仅供追溯。
- 团队只读观测通过 `GET /fleet/api/teams*` 与设置页团队视图提供，团队取消走受信宿主入口；独立 `scripts/discussion-room.mjs` 默认关闭、mock 默认、默认不限 token（显式正预算仍可停损），可显式启用受控只读 Codex/DS/Agy 适配器（Agy 需个人 OAuth 与空笼自检，仍默认禁用），仍不进入核心工具、调度或审批链。订阅限流/额度失败的提示保留工作树与会话、不自动切换；HostQuota 默认仅观测警告。M6-Pilot 新协议仅离线预检，真实 runner 入口待宿主单独授权；旧 M5 冻结协议与历史结论保留。

## 开发验证

推送和 PR 的 [CI](../.github/workflows/ci.yml) 在 Linux 运行完整的 `pnpm check` 核心检查，在 macOS 运行类型检查、构建和跨平台客户端测试；涉及 Linux Bubblewrap/路径语义的后端测试在 Linux 执行。手动触发在 Linux 额外运行 [评测测试](../evals/README.md)。真实 CLI 用例会使用模型和额度，仅在获得授权后开启。

```sh
pnpm check
RUN_E2E=1 RUN_E2E_AGY=1 pnpm check
```

`pnpm check` 做类型检查、核心 Vitest 和构建。两个环境变量分别打开 Codex（含 resume）与 Antigravity（含 ACP permission gate）的真实 CLI 用例。运行前确认 CLI 登录、可用模型及额度。需要单独执行时，分别用 `RUN_E2E=1 pnpm test tests/e2e.test.ts tests/resume-e2e.test.ts` 和 `RUN_E2E_AGY=1 pnpm test tests/agy-e2e.test.ts tests/agy-gate-e2e.test.ts`。设置 `FLEET_E2E_CODEX_MODEL` 可让 Codex 新建与续跑用例显式指定测试模型。
