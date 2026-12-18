# dsh-fleet 插件精简计划（2026-12-17 三方评审）

参与讨论：DeepSeek 主循环、Codex 工单 `#f0eca0bf`（plan 报告）、Agy 工单 `#f5af3eef`（完整评审见 [reviews/AGY-2026-12-17-SIMPLIFY.md](archive/reviews/AGY-2026-12-17-SIMPLIFY.md)）。本文件只记录讨论结论与分阶段建议，P0 实施进度另行更新。

## 共识

- dsh-fleet 核心 DEP 价值明确，安全执行/隔离/验收闭环（ADR-0002、worktree/租约/进程退出、Gate 0/1 跨家族验证、证据绑定、成本诚实、默认关闭、无自动合并/推送）不能为精简牺牲。
- 当前约 18.7k 行 `src/` 中，客户端约 5.2k、默认关闭团队约 2.7k；冗余来自职责混居、重复状态源和外围宿主功能，而不是核心执行能力。
- 静态团队 M3–M5 不推倒重来，但应收口存储、移除 v1 遗留、作为可选模块隔离；控制台保留最小收件箱/详情，完整管理台另拆可选插件。
- M6 多模型讨论室改为独立插件/脚本 `dsh-discussion-room`，不进入 dsh-fleet 核心；只复用受限调用/身份/计量/取消能力，不共享调度、租约或审批。
- `evals/` 固定资产保留，但从主插件日常热路径逐步解耦；文档收敛，历史阶段归档。

## P0（已完成 2026-12-17，提交 `6fdbf5f`）：止血与边界冻结

- 自动 `codex → agy` fallback 默认改为关闭/显式 opt-in，保留旧配置兼容，后续评估移除自动跨执行器交接。
- M6 讨论室明确独立为 `dsh-discussion-room` 或独立脚本，不加入 dsh-fleet 核心工具/配置矩阵。
- 单票 Gate 0 默认复用 Linux Bubblewrap 只读隔离（只读、断网、排除根目录 `.git`，隔离失败即拒绝，执行后复核指纹）；显式 `isolation:'host'` 兼容回退须由宿主配置并标记为 `unisolated`，绑定缓存/证据/报告/审计，与团队集成隔离对齐。
- 冻结新核心功能，清理文档口径/兼容基线（README、VERIFIER、示例配置、CHANGELOG 与工具数量/状态口径）；M5 冻结协议 hash 和历史结果保持不变。
- 合并后 `pnpm check` 1127 passed，4 skipped。

## P1（已完成 2026-12-18）：收敛存储与重复逻辑

- **P1-A（已完成 2026-12-17，提交 `24ae95b`）**：删除 `src/app/reviewer.ts` 的 L3 专用 DSH 会话 glue（fleet-reviewer 会话、review dir、archive/restrict/消息流解析），L3 升级复核折叠进 Judge 的无工具单轮第二模型路由（默认继承 L2，可独立覆盖；保留取消/超时/不可用/无效响应/过期 revision 拒绝与审计）；删除根目录六个重复 shim/类型（`judge-settings`/`model-settings`/`prompt-settings`/`quota`/`health`/`ticket-input`），收敛到 `src/contracts.ts` 与 `src/app/requests.ts`；解除 tools 与 HTTP 相互依赖并统一请求边界校验。最终 `pnpm check` 1135 passed / 4 skipped，M5 冻结 hash 不变。
- **P1-B（已完成 2026-12-17，提交 `375e57d`）**：团队状态迁入 SQLite schema v15 单库事务；审批回执/建队/工单与尝试绑定原子提交，提交后才发布 changes；移除 `ledger.json` 主写、`.writer.lock`、`bindings.json` 双写与 v1 命令式写入 API；旧 v1/v2 `ledger.json` 只读导入（损坏/绑定冲突/残留锁隔离且不阻断普通单票恢复）；`src/team/legacy.ts` 提供只读迁移；M5 评测审计改读 SQLite，冻结协议 hash `48ebb050...` 与历史结果不变。最终 `pnpm check` 1148 passed / 4 skipped。
- **P1-C（已完成 2026-12-18，提交 `7382e44`）**：统一单票/团队证据绑定、双遍取证、范围/反作弊判定与用量下限/迟到用量等重复逻辑（团队专属审批/门禁保留在 team 层）；`db.ts`、`runtime.ts`、`scheduler.ts` 分别拆分至约 352/551/455 行（store/app 领域模块），保持同一 SQLite 连接与事务边界、公开接口及行为不变；新增事务回滚/提交后通知/用量与续跑测试；全仓 `pnpm check` 1152 passed / 4 skipped，M5 冻结 hash 与历史结果不变。

## P2（已完成 2026-12-18）：控制台瘦身与宿主关注点归位

- **P2-A（已完成 2026-12-18，提交 `9127403`）**：三套工单视图收敛为统一收件箱 + 会话顶栏计数入口（复用主面板按会话筛选）；移除右侧栏重复详情/`FleetCluster`/`SessionCluster`、`conversation-tabs.ts` 宿主 DOM MutationObserver 补丁、`external-runs.ts` 与 `/fleet/api/external`、侧栏额度 footer，以及主 UI 中的模型目录/Prompt/Judge/会话模型高级编辑器（服务端 HTTP/配置暂保留以兼容，P2-B 再对接宿主 API/可选 console）；保留报告/diff/审查、blocked 回答、取消/重试/recheck、健康、暂停/并发控制；客户端 5,186 → 2,698 行（-48%），`pnpm check` 1123 passed / 4 skipped，隔离 Web 验证通过。
- **P2-B（已完成 2026-12-18，提交 `be37330`）**：核对 DSH 0.3.0-rc.3 宿主类型后，移除插件自持额度探测、凭据读取与额度 HTTP API（保留可选额度适配接口，缺失时告警并继续派工）；删除模型目录 CLI 探测、模型/会话模型/Prompt/Judge 动态设置 API 与 `runtime-settings`/`model-catalog`/`prompt-settings`/`judge-settings` 等（旧 DB 表/旧覆盖保留并忽略/告警）；模型按 ticket/部署配置解析，Judge L2/L3 直接使用部署配置并保留过期拒绝与审计；无 Web 宿主与旧配置兼容；净减约 2,255 行；`pnpm check` 1056 passed / 4 skipped，M5 冻结 hash 与历史结果不变。

## P3：模块化与仓库解耦

- 可选 `dsh-fleet-team`、`dsh-discussion-room`、Agy 可选适配器；核心只保留 DEP。
- **P3-A（已完成 2026-12-18）**：[评测测试](../evals/README.md)迁至 `evals/tests/`，通过 `pnpm check:eval` 按需运行。文档入口和历史归档见[路线](ROADMAP.md)。
- **P3-B（已完成 2026-12-18，提交 `cf2c126`）**：Agy 适配器改为显式可选（默认禁用，仅 `agy.enabled: true` 启用；禁用时拒绝派工/续跑/交接、不探测/启动 Agy，健康显示 disabled；旧配置宽容兼容；显式启用恢复原行为；`config` 旧序列化与 M5 hash 不变）。静态团队模块化评估：保留同包内默认关闭团队、SQLite v15 与窄接口边界，暂不物理拆出 `dsh-fleet-team`；M6 讨论室继续按独立插件/脚本规划。

## 明确反对

- 不删除 Gate 0/1、DS 执行器、ResultDeliveryQueue、TraceStore、固定评测资产或 M3–M5 静态团队代码；
- 不把 DEP 核心拆成 5+ 微插件、不引 ORM 重写 SQLite、不回退默认工具/数据库/HTTP 契约。
