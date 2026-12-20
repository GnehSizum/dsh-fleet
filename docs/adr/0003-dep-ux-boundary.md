# ADR-0003: DEP 核心与 UX/控制面的窄接口边界

- 状态：Accepted
- 日期：2026-12-20
- 决策者：DeepSeek 主循环（2026-12-20 三方复盘 P2 收尾）
- 关联：[架构复盘](../reviews/2026-12-20-architecture-review.md)、[架构](../ARCHITECTURE.md)、[路线图](../ROADMAP-cluster-implementation.md)、[ADR-0002](0002-hard-boundaries.md)

## 背景

dsh-fleet 曾出现“额度/模型目录/模型默认值刚砍掉又加回”的震荡：UI 需求真实存在，但实现直接写在 `runtime.ts`/`http.ts`/`index.tsx` 里，和 DEP 的执行、审批、验收代码混在一起，删除时伤及核心，保留时又污染核心。

这不是再设一层服务，而是明确**谁拥有状态、谁能作决定、谁只读投影**。

## 决策

把系统分为两类职责，并以公开运行时方法（不是内部表或模块变量）作为唯一接口：

### DEP 核心（状态与授权）

拥有：工单、运行、代次、worktree、路径租约、调度、预算、证据与 digest、Gate 0/1、团队冻结计划与宿主审批、审计、SQLite 持久状态。

规则：

- 核心不 import/依赖 UI 模块的类型或实现；
- 安全/隔离/审批/范围/预算的判断只在核心完成；
- UX/控制面的显示失败、额度探测失败、模型目录失败绝不能影响核心准入或把失败当 `0`/“允许”；
- 任何来自 UX 的设置写入都要经过核心的 schema 校验与既有权限边界，不能成为自授权路径。

### UX / 控制面（读投影与适配）

包含：派工台/侧栏视图、`/fleet/api` 的读投影与 settings view、额度 footer 的只读探测、模型目录展示、`fleet_status` 的 `doing/still` 观察字段、待决事项读模型/导航。

规则：

- UX 可以 import 核心类型/公共运行时方法；核心不得反向 import UX；
- 读投影必须可从 DEP 状态重建，UI 不作为事实源；
- 不新增 `src/ux/` 的写权限、调度入口或第二数据库；只读缓存/探测可失败并降级；
- 若 UI 只让用户“点一个跳转/查看”更轻，也**不改变**：团队审批仍需宿主签发 planDigest 回执、回答仍要用户明确给出、模型不能让 Agent 自签；
- 需要改变核心行为的动作（暂停/并发/模型默认/回答/批准）仍走现有核心 API + 校验，不由客户端直接写 store。

## 接口清单（当前）

| 面 | 公开运行时入口（示例） | 事实源 |
| --- | --- | --- |
| 工单列表/详情/状态 | `status/detail/trace/events` | SQLite tickets/runs/reports/audit |
| 运行控制 | `control/cancel/answer/retry/appendInput` | scheduler/DB，schema 校验 |
| 证据/验收 | `evidence/evidenceFile/review/verify` | evidenceDigest + Gate 0/1 |
| 团队 | `hostTeams/teamReport` | 冻结计划/审批回执/团队账本 |
| 额度 | `/fleet/api/quota`（只读探测） | 缓存快照；不参与准入 |
| 模型目录 | `modelOptions`（`/fleet/api/model-options`） | 动态目录，仅展示/选择提示 |
| 模型默认/推荐 | `modelDefaultsView/setModelDefaults` | 设置经核心解析后才影响调度 |
| 待决事项（P2） | `pending` 读模型 | 从 attention/状态派生，不改变状态 |

## 强制点

1. 新增 UI 入口或读投影时，先在 public runtime 方法上暴露只读视图；不去读内部私有 store 行，不在 UI 里重算授权判断。
2. 任何“轻审批”或“一键”文案只能导航或预填；最终写操作必须调用核心受校验 API。
3. 删除一个 UX 功能不得删除或改变 DEP 的持久状态/边界；删 UI 不删账本。
4. 允许渐进拆分：当前 `src/app/{quota-probe,model-catalog,model-settings}.ts` 保留，不要求本次大搬家；以后重写这些模块时按本 ADR 收口到窄接口/可独立目录，并带测试。
5. 检查方向：`src/app`/`src/team`/`src/store` 不得 import `src/ux`（若未来新增）；`src/client` 只能经 HTTP/public runtime 使用核心。

## 影响

- 当前没有文件级大迁移或 schema 变化；是后续变更的护栏。
- 模型默认值/推荐模式是核心设置（会影响调度），只由核心解析执行；UI 只编辑和显示。
- 额度/模型目录仍是 UX 适配视角，不改变调度、验收或隔离。
