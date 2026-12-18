# 当前路线

截至 2026-12-18，插件精简完成 P0–P2 和 P3-A/P3-B。各阶段提交与当时的测试口径见[精简计划](SIMPLIFICATION-PLAN.md)。P3-A 起比较单测总数时须合计核心与评测两套结果。

| 阶段 | 已交付 |
| --- | --- |
| P0 | 自动跨执行器交接默认关闭，单票 Gate 0 默认使用 bwrap，讨论室独立规划 |
| P1 | L3 复用 Judge，团队统一到 SQLite v15，共用取证与用量逻辑 |
| P2 | 工单视图合并为收件箱，移除插件自持额度探测和动态模型设置 |
| P3-A | 核心检查与[评测测试](../evals/README.md)分离，按[架构](ARCHITECTURE.md)、[验证](VERIFIER.md)、[运维](OPERATOR.md)和本路线维护文档 |
| P3-B | Agy 默认禁用/显式可选；拒绝禁用态派工、续跑与交接，保留旧配置与 M5 hash；静态团队边界评估记录，暂不物理拆包 |

## 下一步

- 静态团队保持默认关闭与同包窄边界，后续按 M6/M7 收益再评估独立模块；保留默认十工具、团队审批与旧账本只读导入。
- [M6 讨论室](M6-DISCUSSION-ROOM.md)按独立插件或脚本推进，不加入核心调度、租约和审批链。
- [集群实施路线](ROADMAP-cluster-implementation.md)和 [M5–M7 计划](M5-M7-PLAN.md)保留实验门槛。M2.5 仍为 No-Go，[M5 历史结果](../evals/stage1/formal/M5-C2-RESULTS.md)仅适用于冻结版本。

## 历史档案

[早期设计](archive/design.md) · [子代理协作计划](archive/PLAN-subagent-collaboration.md) · [Stage 1 规范](archive/EVAL-stage1.md) · [M4 试点](archive/M4-PILOT-REPORT.md) · [架构评审](archive/reviews/AGY-2026-12-17.md) · [精简评审](archive/reviews/AGY-2026-12-17-SIMPLIFY.md)
