# 当前路线

截至 2026-12-19，插件精简完成 P0–P2 和 P3-A/P3-B，完成 M6-A 安全、计量与运维底板，并完成 M6-B 的离线准备：团队审批轻量传参、只读团队 API/视图、独立讨论室脚本与受控只读 Codex/DS 适配器（离线测试）、M6-Pilot 新冻结协议/离线预检/运行器（真实入口暂锁，待宿主授权）。真实 M6 小试点、真实讨论室模型调用与认证/权限端到端验证仍待宿主确认。团队与 Agy/fallback 仍默认关闭。各阶段提交与当时的测试口径见[精简计划](SIMPLIFICATION-PLAN.md)。P3-A 起比较单测总数时须合计核心与评测两套结果。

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

## 下一步

- **成本策略后续（P2，未实施）**：角色闭环（DSH 只协调/汇总、Codex/Agy 执行与审阅）需单独设计受控只读审阅与隔离；讨论室真实适配器认证/权限端到端待宿主验证；上游 DSH 失败 attempt 遥测跟踪。
- **M6-B 剩余**：由宿主为 M6-Pilot 单独执行 `scripts/approve-m6-pilot.mjs` 生成批次签字，再按 single/serial/dual 逐组运行 `m6-pilot-runner --slot ... --approval ...` 完成低预算真实小试点（当前未调用真实模型）；真实 Codex/DS 讨论室适配器的认证、权限预设与端到端行为待宿主验证；Agy 讨论室适配器保持禁用；上游 DSH 失败 attempt 遥测仍待跟踪。
- 已完成：团队轻量审批、只读团队 API/设置页视图、单票 `teamId`、离线 mock + 显式受控只读 Codex/DS 讨论室适配器、M6-Pilot 新协议与离线预检/运行器骨架；核心默认关闭不变。
- 静态团队保持默认关闭与同包窄边界，后续按 M6/M7 收益再评估独立模块；保留默认十工具、团队审批与旧账本只读导入。
- [M6 讨论室](M6-DISCUSSION-ROOM.md)按独立插件或脚本推进，不加入核心调度、租约和审批链。
- [集群实施路线](ROADMAP-cluster-implementation.md)和 [M5–M7 计划](M5-M7-PLAN.md)保留历史实验证据。M2.5 No-Go/1.5× 已降为历史归档，不再作为日常执行门禁；[M5 历史结果](../evals/stage1/formal/M5-C2-RESULTS.md)仅适用于冻结版本；M6-Pilot 仅在需要验证团队轻量审批/依赖层端到端时按需执行。

## 历史档案

[早期设计](archive/design.md) · [子代理协作计划](archive/PLAN-subagent-collaboration.md) · [Stage 1 规范](archive/EVAL-stage1.md) · [M4 试点](archive/M4-PILOT-REPORT.md) · [架构评审](archive/reviews/AGY-2026-12-17.md) · [精简评审](archive/reviews/AGY-2026-12-17-SIMPLIFY.md)
