# 当前路线

截至 2026-12-22，[统一沙箱路线](SANDBOX-PLAN.md)已完成 S1 离线验证、S2 不发布代理的决策与 S3 影子比较。Agy 普通工单在 Linux x64 按外笼与依赖[条件启用](OPERATOR.md#agy-启用条件)，真实 Fleet E2E 与证据门禁迁移仍待验证。

2026-12-21 基线记录，插件已同步 GitHub 最新主线（v0.29.39）并完成适配：保留 `evidence` 可选配置的旧 Config 序列化与 M5/M6 冻结 hash，`fleet-ops`/评测脚本适配当前 SQLite schema v17；保留本地个人 Google OAuth Agy 桥与 ACP 兼容修复。此前已完成 M6-A、M6-B 离线准备、成本策略 P0/P1、阶段 0 与阶段 1 离线角色闭环；真实 Agy 讨论室与只读 Verifier 直接冒烟已用个人 OAuth 成功完成，完整 Fleet 成果导向 E2E（含团队/返工）仍待宿主授权。该基线的团队/Agy/fallback 均默认关闭；旧 M6-Pilot 成本比试点降级封存；随后进入大型项目体验与按需 M7。各阶段见[精简计划](SIMPLIFICATION-PLAN.md)与[路线](M5-M7-PLAN.md)。

| 阶段 | 已交付 |
| --- | --- |
| P0 | 自动跨执行器交接默认关闭，单票 Gate 0 默认使用 bwrap，讨论室独立规划 |
| P1 | L3 复用 Judge，团队统一到 SQLite v15，共用取证与用量逻辑 |
| P2 | 工单视图合并为收件箱，移除插件自持额度探测和动态模型设置 |
| P3-A | 核心检查与[评测测试](../evals/README.md)分离，按[架构](ARCHITECTURE.md)、[验证](VERIFIER.md)、[运维](OPERATOR.md)和本路线维护文档 |
| P3-B | Agy 默认禁用/显式可选；拒绝禁用态派工、续跑与交接，保留旧配置与 M5 hash；静态团队边界评估记录，暂不物理拆包 |
| M6-A | DS L0 嵌套编排强阻断、缓存/缺测/Judge 用量口径修复、`fleet-ops` 只读诊断/审计解冻/安全 GC、团队生产验收三态矩阵、配置与文档漂移清理 |
| M6-B（离线准备完成，真实试点待宿主签字） | `fleet_team_start` 支持 `{approvalId, expectedPlanDigest}` 轻量审批（旧完整入参兼容）；只读团队 HTTP API、设置页只读团队视图与单票 `teamId`；独立 `scripts/discussion-room.mjs`（默认关闭，mock 默认，显式启用可选受控只读 Codex/DS 适配器，Agy 禁用）；`evals/m6` 冻结协议 `M6-pilot-v1`（hash `28c7c66d…`）、离线预检/运行器、宿主批次批准脚本与严格授权校验（`--approval` 必要）；真实模型执行待宿主签字，真实适配器认证待宿主验证 |
| 成本策略 P0 | 生产验收与计量完整性解耦，`metering` 改为独立观测；静态团队 `totalBudgetTokens`/`budgetTokens` 支持显式 `null` 表示不设 token 上限（正整数旧语义不变，缺失/0 仍拒绝）；订阅制默认成果优先，单票仍默认不限、低配额不暂停；M2.5/M5/M6 历史冻结资产与 hash 不变 |
| 成本策略 P1 | 讨论室默认不限 token、缺测继续讨论并放宽时间/输出上限（仍保留轮次/字节/超时/墙钟安全上限与显式正预算模式）；订阅限流/额度错误改为清晰中文提示，HostQuota 默认仅警告不阻断，显式暂停与 10 分钟熔断/不自动切换保持 |
| 阶段 0 | 截断/二进制证据审阅通过被拒绝（409 `evidence_truncated`，团队生产验收新增 `truncated_evidence` 原因）；讨论室适配器透传代理/locale、允许技术文本中的反引号/花括号、DS 登录凭据隔离与受审版本白名单；Agy bwrap 无模型最小路径探测通过（Agy 仍默认禁用） |
| 阶段 1-A/B/C（离线完成） | Gate 1 多后端抽象与 `review.backend`（dsh 默认/Codex/Agy/auto）；Codex 只读 Verifier；Agy bwrap 空笼只读 Verifier（个人 Google OAuth 桥、零工具/权限全拒、模型确认）；auto 跨家族路由；Agy bwrap 工作树写笼与静态团队 Agy 双重显式授权（默认仍禁用）；模型身份/隔离审计；讨论室显式 Agy 空笼适配器、`check-agy-cage` 自检；根提示词模板与 E2E 清单；真实 Agy 讨论/只读验收冒烟已通过；M5/M6 hash 不变 |
| 统一沙箱基础与 S1 | `82ec89a` / `d8c6661` 建立 Linux 原生优先规划、Agy 外笼与 runId 绑定的 v1 启动回执。S1 增加分维度能力匹配、[只读策略报告](OPERATOR.md#沙箱策略报告)与 bwrap 依赖诊断。审批和隔离独立，验收依据不变。 |

## 下一步

- **沙箱 S2 → S3**　先对比 @vscode/sandbox-runtime 与本地代理，验证网络规则、Agy 认证代理和 Linux ARM64。后续独立持久化执行证据，加入负向回归、macOS Seatbelt 验证及新旧门禁并行比对。依赖与验收条件见[沙箱路线](SANDBOX-PLAN.md)。
- **阶段 1（离线角色闭环与 Agy 个人 OAuth 桥已完成，完整 Fleet 真实端到端待宿主授权）**：已完成多后端 Gate 1（dsh 默认兼容；Codex 只读；Agy bwrap 空笼只读；auto 跨家族路由）、Agy bwrap 工作树写笼与静态团队 Agy 双重显式授权、模型身份/隔离审计、讨论室 Agy 空笼适配器与 `scripts/check-agy-cage.mjs` 自检、[PRESETS 根会话协调模板](PRESETS.md#根会话协调提示词模板可选)与[阶段 1 真实 E2E 冒烟清单](STAGE1-E2E-SMOKE.md)。Agy 认证改用个人 Google OAuth（先 `agy login`，宿主通过 `secret-tool` 只读查询，仅临时 HOME 注入，不使用 ADC）；真实 Agy 讨论室和只读 Verifier 直接冒烟已通过，完整 Fleet 团队/返工 E2E 仍待宿主显式授权。详见[M5–M7 计划](M5-M7-PLAN.md#下一阶段开发计划2026-12-19-三方复盘)与[Agy bwrap 探测](AGY-BWRAP-PROBE.md)。
- **阶段 2（大型项目体验）**：`fleet_evidence_file` 分页取证、可配置取证/快照/时间上限与流式实现、node_modules 依赖校验/挂载优化、长命令空闲误杀缓解、团队并发 1–4 可配置（默认仍 2）、轻量多语言反作弊。
- **阶段 3（按需 M7）**：先做持久化 Integration Worktree + 人工交付摘要（仅人工合并/推送）；LLM Success Auditor 仅在出现真实跨票语义漏检时启用。
- **历史与冻结**：M2.5 No-Go/1.5×、M5 `48ebb050…`、M6-Pilot `28c7c66d…` 及历史结果封存不改；M6-Pilot 成本比试点降级为历史可选复现，不再作为默认准入门禁；新真实冒烟按成果/安全验收，usage 仅作观测。
- 团队/Agy/fallback 默认关闭继续保留；真实模型调用、M6-Pilot slot 与宿主 E2E 冒烟均需另行明确授权；上游 DSH 失败 attempt 遥测独立跟踪，不阻塞成果验收。

## 历史档案

[早期设计](archive/design.md) · [子代理协作计划](archive/PLAN-subagent-collaboration.md) · [Stage 1 规范](archive/EVAL-stage1.md) · [M4 试点](archive/M4-PILOT-REPORT.md) · [架构评审](archive/reviews/AGY-2026-12-17.md) · [精简评审](archive/reviews/AGY-2026-12-17-SIMPLIFY.md)
