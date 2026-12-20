# dsh-fleet 架构复盘 — 2026-12-20 三方讨论简报

你是受邀的独立架构评审者。只读评审，不改代码。

## 我们的项目

工作区：/Users/muzs/Documents/deepseek-harness/plugins（dsh-fleet 0.29.27，DSH 0.3.0-rc.4，macOS host 模式）。
先读：docs/ARCHITECTURE.md、docs/CLUSTER-ARCHITECTURE.md、docs/ROADMAP-cluster-implementation.md 的「后续计划」和「本轮不做」、docs/VERIFIER.md、docs/OPERATOR.md 的模型默认值/团队/隔离/审批部分。可抽查 src/app 与 tests。

已交付的基线：DEP（Durable Execution Plane）+ SQLite 账本；单票 worktree 隔离、统一 Gate 0/1、证据绑定、跨家族 Verifier、返工；静态团队 Foreman（默认关闭，宿主审批）；Agy bwrap 空笼；多后端 reviewer；M6 运维接口；成本/用量与审计；Stage 1 固定评测（96 次）与 P2 readiness true；最近的运行时设置（全局/会话模型默认与推荐模式）、quota footer、右侧栏派工视图等 UI。

## 参考项目

已 clone dsh-go 到 /tmp/dsh-go-ref（commit c6b58d3；https://github.com/ccch1mneyyy/dsh-go）。请至少读：
- docs/design/agent-hive.md
- docs/design/multi-backend-agents.md
- docs/architecture.md（看全景与数据流）
可按需看 runtime/agent-host、app/lib/hive、packages/dsh_client 等源码；别假设它全部适合我们。
dsh-go 的重点：多端客户端、Agent Hive（流/交谈/群/任务板/席位/跨设备）、peer 工具（peers/send/wait/read/work）、多后端会话、approval/question asks、Remote/Relay 等。

## 讨论问题

1. dsh-go 哪些实现最值得 dsh-fleet 借鉴？哪些不要照搬（违反我们的单一执行主权、不自动 merge/push、默认关闭、宿主审批等硬边界）？
2. 我们的架构设计是否需要改进？是局部修补还是结构改造？指出最重要的缺口（例如：动态任务板 vs 静态 Foreman、peer 通信/因果、公开可恢复事件流、跨会话/跨设备、审批 asks、调度/成本模型、多后端统一等）。
3. 如果要改，提出 2–4 个按风险递进的阶段/实验；每阶段写「目标—最小增量—退出条件/验收—风险」并说明为什么此刻值得做/不值得做。
4. 与我们「阶段 2：fleet_evidence_file 分页、快照/时间上限、node_modules 挂载、长命令、团队并发 1–4、反作弊」和「阶段 3：M7-A 集成 worktree、人工交付摘要、Success Auditor」相比，这两个阶段的优先级是否仍成立？若冲突，给出新的先后顺序。
5. 给出一句话结论：现在是否需要改架构？

请用中文，输出一份可引用的评审报告（条目清晰，事实与推断分开）。不要修改仓库文件。