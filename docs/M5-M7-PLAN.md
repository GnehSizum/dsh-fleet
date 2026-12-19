# M5–M7 后续开发计划（2026-12-17 三方架构复盘）

参与讨论：DeepSeek 主循环、Codex 工单 `#c03389eb`（plan 报告）、Agy 工单 `#401605b2`（独立评审，全文见 [reviews/AGY-2026-12-17.md](archive/reviews/AGY-2026-12-17.md)）。

## 当前基线判断

- 单票 DEP 与 Gate 0/1 验收闭环较扎实；M1、M2 核心、M2.5 工程化、M3、M4 功能试点均已落地，M4 默认关闭。
- M2.5 原 No-Go 与 1.5× 口径保留；真实成本门禁由宿主暂缓，不能把团队离线验证当作生产验收。
- 原始 `1+1+N+3 Gates` 尚未全部实现：Gate 2/3 未建设；N 侧完整专家路由/Liaison/受控嵌套未建设。

## 2026-12-17 复盘时的缺口（进展见下文）

1. **DAG 依赖不传递代码状态**：下游任务 worktree 仍从主仓基线切出，看不到上游 task 的修改。
2. **集成快照实用性不足**：仅 Git 受跟踪文件 + Bubblewrap 只读 `/work`，无 `node_modules`/缓存依赖，刚性拒跑 symlink/submodule，且仅支持 Linux bwrap。
3. **静态团队绕过 Gate 1**：任务 `ready` 直接映射 `succeeded`，未强制 Verifier/返工；单票瞬态故障/小缺陷会导致整队失败止损。
4. **宿主审批缺少代码级凭证**：`approval` 只是文本字段，根会话可自行填写；需宿主预批准文件/凭证或面板/CLI 确认并绑定 `planDigest`。
5. **预算终态疑点**：末票首次上报超额用量时可能与 `succeeded` 并存，需复现并统一状态/停止原因；根会话遥测 `missing_root_model` 缺测待修。
6. **安全/运维不对称**：单票 Gate 0 宿主测试在宿主裸跑而 M4 集成已用 Bubblewrap；默认 `codex→agy` fallback 仍可落到无 OS 文件沙箱的 Agy；SQLite/ledger 双存储崩溃可能阻断普通单票队列；冻结路径/残留写锁缺少受审计的 inspect/unfreeze/unlock 工具；无团队 HTTP API/只读 UI。
7. **M2.5 指标口径问题**：rev2 中 C 为 1 代次 0/24、D 约 2 代次+Verifier 为 24/24，D/C≤1.5× 对强制返工题集数学上几乎不可达；不应盲目重跑 96 次。

## 路线（按优先级）

### M5｜团队工程可用性与质量/成本闭环

- **M5-A 依赖传递与集成环境实用化（已完成 2026-12-17，提交 `b8dc0a3`）**：下游任务获得上游已通过代码的受控基线提交；多依赖组合按拓扑应用并对冲突/指纹漂移/检出转换 fail-closed；最终集成快照按拓扑应用各任务相对各自 base 的变更；支持计划声明的只读依赖层（如 `node_modules`）与隔离可写临时缓存；放宽未变更的安全基线相对 symlink 与未触碰 submodule；无自动 merge/push；合并后 `pnpm check` 1003 项通过（4 项跳过）。
- **M5-B Gate 1 衔接、审批与预算一致性（已完成 2026-12-17，提交 `702b4e5`、`85a4713`）**：计划 `verificationPolicy`/`requireVerifier`、Gate 0/1 真实证据门控、预算内有限原票返工与一次瞬态重试；部署哈希白名单的宿主预批准文件与一次性回执；预算终态/迟到用量竞态修复；团队恢复异常不阻断普通单票队列；根会话遥测异常修复与准确分类。合并后 `pnpm check` 1072 项通过（4 项跳过）。
- **M5-C 成本口径校准与小规模实测**：M5-C1 已完成（`6f1fd56`）；M5-C2 已执行 v5（[M5-C2-RESULTS](../evals/stage1/formal/M5-C2-RESULTS.md)）：三组质量/并发对照通过（serial/dual 墙钟 143,197/77,157 ms，峰值 2，提速 1.8559×），single 计量完整 120,034 token；serial/dual 受 DSH root 重试失败尝试无 usage 影响，按宿主批准修订记 `unmeteredAttempts=1`、成本不完整（known lower bound ≥292,201/≥283,635），token 比不可判定；旧 1.5×/No-Go 保留，未默认启用。

### 插件精简进度

**插件精简计划（2026-12-17 三方评审）**：见 [SIMPLIFICATION-PLAN](SIMPLIFICATION-PLAN.md) 与 [Agy 精简评审](archive/reviews/AGY-2026-12-17-SIMPLIFY.md)。P0 已完成（`6fdbf5f`）：默认关闭自动 codex→agy fallback、单票 Gate 0 默认 Bubblewrap 只读隔离（显式 host 回退标记 `unisolated`）、M6 讨论室独立边界与文档口径收敛；P1-A 已完成（`24ae95b`）：删除 L3 专用 DSH Reviewer 会话并折叠 Judge 可选路由、删除根目录六个重复 shim/类型并统一请求契约；P1-B 已完成（`375e57d`）：团队状态 SQLite v15 单库事务，移除文件账本主写/锁/双写与 v1 写入 API，旧账本只读导入与 fail-closed 隔离；P1-C 已完成（`7382e44`）：统一单票/团队证据与用量重复逻辑，`db/runtime/scheduler` 拆分至领域模块并保持单连接事务与接口；P1 全部完成；P2-A 已完成（`9127403`）：控制台统一收件箱/会话入口并移除宿主 DOM 补丁、外部进程扫描、额度 UI 与高级设置编辑器（客户端 -48%），P2-B 已完成（`be37330`）：确认 DSH 0.3.0-rc.3 宿主接口后移除额度探测/凭据访问、模型目录 CLI、动态模型/Prompt/Judge 设置与 HTTP API，保留可选额度适配表与部署配置驱动核心，旧 DB/配置兼容；P2 全部完成（客户端瘦身 + 宿主关注点收敛）。

- **P3-A 已完成（`fe402e0`）**。核心检查使用 `pnpm check`，评测检查独立使用 `pnpm check:eval`，历史文档已归档。
- **P3-B 已完成（`cf2c126`）**。Agy 默认关闭，自动交接须同时启用 Agy 和 fallback。静态团队仍在同包内，默认关闭。

### M6｜安全对齐、运维闭环与最小可观测性

**M6-A 尚未完成。** 生产验收按[判定矩阵](VERIFIER.md#团队生产验收矩阵)逐项核对。
- 在 SQLite v15 单库事务与异常隔离基础上，提供受审计 inspect/unfreeze/unlock、终态 worktree/branch 清理。
- `/fleet/api/teams*` 与极简只读团队视图（状态、DAG、预算、冻结、集成、取消/审批），单票详情显示 teamId。
- **多模型讨论室（`dsh-discussion-room`，2026-12-17 加入 M6；同日精简评审决定为独立插件/脚本，不进入 dsh-fleet 核心，默认关闭）**：宿主确定性主持人维护共享只读 transcript，按固定轮次调用 DS/Codex/Agy 并注入前轮发言形成多轮互见讨论；支持人类插话/终止、轮次与 token/墙钟硬上限、模型/身份/费用审计；Agy 保持单次受控 ACP、禁 Swarm/Teamwork，讨论室无仓库写权限、无 Fleet 派工/审批/合并权限；结论仅作建议，需宿主另行审批才能转为静态计划。详细规格见 [M6-DISCUSSION-ROOM](M6-DISCUSSION-ROOM.md)。

### M7｜Gate 3、治理与维护债（M5/M6 指标达标后按需启动）

- 在受控 Integration Worktree 上建设 Gate 3 Success Auditor 与人工交付摘要（仍不自动 merge/push）。
- `fleet_evidence_file` 分页取证、绿/黄/红配额水位、多语言反作弊扩展；拆解过大的 runtime/scheduler/db/client 文件。

## 明确暂不做

- 直接按旧口径重跑 96 次成本评测、先上 Gate 2 独立 Critic/Challenger、先烧重型 UI、默认启用团队或扩大并发 >2、LLM 动态拆票、受控厂商嵌套、自动 merge/commit/push、L4 人工逐工具弹窗。
