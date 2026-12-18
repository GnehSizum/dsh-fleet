# M4 Phase 1B 受限 Foreman 试点结项报告

**结论：M4 功能架构已完成（M4-A `09c908f`、M4-B `774b6a1`），默认关闭、按宿主审批的静态计划隔离试点；受 M2.5 成本门禁暂缓决议影响，本轮未进行真实模型端到端成本复测，不默认启用或扩大并发。**

## 1. 交付范围

### M4-A：静态审批派发器

- 仅 `team.enabled=true` 时注册 `fleet_team_start`；默认关闭仍保留原 10 个工具与全部旧单票行为。
- 计划冻结 `teamId/repo/approval/maxConcurrency/totalBudgetTokens/tasks[]`：任务内容、brief/context、`ownedPaths`、执行器、模型/强度、依赖 DAG、单任务预算逐项校验并绑定 `planDigest`；拒绝未审批、重复/空任务、未知依赖、自依赖/环、越界/逃逸路径、Agy、非法并发或预算、重复团队；创建后不存在修改/追加/动态拆票入口，账本层同样拒绝篡改。
- 确定性 Foreman（非 LLM、不递归派工）按冻结任务顺序只派发依赖已成功终态的任务；冻结 executor/model/effort，队内工单禁用自动重试、续跑/恢复重写和 executor fallback（不会切到 Agy）。
- 并发准入：全局/团队硬上限 ≤2；仅双方非空显式 `ownedPaths` 规范化后互不重叠、非父子、非符号链接别名、非共享配置/整仓锁时允许双并发，否则串行回退并记录 `team_serial`/`serialFallbacks`；M2 路径租约继续作为最终防线。
- 两级预算按任务已知用量和团队总用量核算（缺测保留 `null`、部分计数按已知下限）；超预算/失败/阻塞/需人工/超时/取消/越界/身份绑定异常/冻结路径/重复执行/执行器违规时 fail-stop：停止新增派发、经 M3 取消级联停止未完成任务、确认执行器停止后释放租约、保留 ledger/工单/工作树/审计，不自动重试或改派；宿主取消幂等。
- 重启与 M3 对账协同：不重派已预留 attempt/ticket，冻结/身份不明路径保持 fail-closed，安全时只继续未派发任务。

### M4-B：统一集成验证与报告

- 静态计划可冻结 `integration.checks`（复用宿主 `verification` 白名单/上限/超时/输出脱敏截断），未配置时明确 `skipped/not_configured`。
- 全部任务成功且无活动尝试后，Foreman 以共同 `baseCommit` 从 Git 对象构建隔离集成快照，叠加取证并复核的已提交/暂存/未暂存/未跟踪变更（含删除）；路径冲突、共享配置冲突、基准不一致、指纹漂移、敏感路径/符号链接/子模块等 fail-closed，不执行检查。
- 集成检查在 Linux Bubblewrap 隔离网络/PID/只读快照环境中按固定顺序执行（仅 `/usr/bin/bwrap` 可用时；隔离不可用即失败），记录每项状态/退出码/预期/时长/脱敏输出/输出哈希；团队保持 `running` 直至集成结束，全部通过才 `succeeded` + `integration.status=passed`，失败保留任务结果并设置 `failed`/`stopReason`/`foreman.halted`；取消终止在途检查；重启对已登记未结束集成清理快照并禁重放；结束清理副本，不修改原工作树或 Git 注册列表。
- 新增 `fleet_team_report`（仅启用团队时注册、会话作用域）：只读汇总审批/planDigest、Foreman 状态/失败原因/冻结、任务与尝试、工单/工作树/分支/baseCommit/head/变更文件/diffstat、报告/审查引用、按任务/尝试/阶段成本与耗时（缺测 `null`）、`peakConcurrency`、`serialFallbacks`、集成明细；`fleet_wait` 快照含集成/foreman 摘要。
- 边界：集成验证仅覆盖该隔离快照与计划指定检查，不包含 Gate 3 Success Auditor、生产验收、自动合并/提交/推送；M4/M3/M2 既有门禁默认关闭与旧账本 v1/v2 兼容保持。

## 2. 验证结果

- `pnpm check`：**979 passed，4 skipped**（真实执行器 E2E 按环境变量跳过），typecheck 与 build 通过。
- 新增/扩展测试覆盖：审批/planDigest/路径/依赖/执行器/并发/预算校验；静态不可变与旧 v1 兼容；依赖顺序、双并发峰值 1/2、路径重叠/父子/符号链接/共享配置/整仓回退；任务与团队预算边界、延迟成本、缺测下限、重放去重；失败/阻塞/取消/策略/身份异常失败止损与取消级联、停止后租约释放；重启防重派与恢复冻结；集成检查 passed/failed/timeout/rejected/limit/error、组合快照应用/路径冲突/共享配置/base 不一致/隐藏索引改动/清理；`fleet_team_report` 作用域、成本与缺测、默认关闭工具兼容。
- 串行 vs 合规双并发离线对照（`tests/team-foreman.test.ts`）：同一静态 DAG 在 `maxConcurrency=1` 与 `2` 下均完成依赖顺序与组合快照集成验证，实测并发峰值分别为 **1** 与 **2**，报告包含完整任务 worktree/HEAD/文件、成本汇总、`serialFallbacks` 与集成结果。
- 真实模型端到端成本报告：**本轮未执行**。M2.5 成本门禁由宿主暂缓并保留原 No-Go/1.5× 口径记录；服务当前未默认启用团队，不声称已满足成本门禁或生产可用性。

## 3. 后续与限制

1. 当前架构功能已覆盖 ROADMAP M1→M4 设计范围；M2.5 原 No-Go、M2.5 第 2 版真实复测结果（D/C 耗时 2.71×、token 缺测）完整保留。
2. 默认 `team.enabled=false`；启用团队与提交静态计划均由宿主显式操作；M4 并发硬上限 2 不可配置放宽，Agy 仍被拒绝。
3. 真实模型成本复测、独立盲判、附加场景/clean-control 或成本口径调整仍需新的宿主批准；默认启用/扩大并发前需重新评估成本并签字。
4. Gate 3 Integration Worktree/Success Auditor、自动合并/提交/推送仍不在本轮范围。
