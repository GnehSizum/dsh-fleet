# Architecture Decision Records

本目录记录 dsh-fleet / Durable Execution Plane（DEP）的架构决策。

| ADR | 状态 | 主题 |
| --- | --- | --- |
| [0001](0001-durable-execution-plane.md) | Accepted | 使用 Durable Execution Plane 作为架构层名称 |
| [0002](0002-hard-boundaries.md) | Accepted | 三条硬边界：单一执行主权、单一拆分责任方、厂商编排默认关闭 |
| [0004](0004-sandbox-egress-compliance.md) | Accepted | 沙箱出口仅限本机隔离实验，禁止 AI 反代和凭据代注入 |

## 约定

- 一个 ADR 只记录一个决策；
- 状态使用 Proposed / Accepted / Superseded；
- 实现与 ADR 冲突时，先改 ADR，再改代码；
- 厂商嵌套、跨层写权限、自动合并等边界变更必须有新的 ADR 或修订记录。