# dsh-fleet 架构复盘与下一阶段计划（2026-12-20）

> 参与：DeepSeek 主循环（综合）、Codex 工单 `37f69091-a8ed-44f1-98de-ca3c6dff2eca`（report 305，plan / `gpt-6.3-astra` xhigh）、Agy 工单 `4cec7154-1fe2-4237-aa0e-b3b439c8bf58`（report 304，`gemini-4-neon-xhigh`）。
> 基线：dsh-fleet 0.29.27（`ee0c01e`）、DSH 0.3.0-rc.4、macOS host 模式；参考 dsh-go `c6b58d3`。
> 方式：相同问题清单的独立评审 → DeepSeek 汇总裁决。评审仅读文档/源码，未运行测试、未改产品代码。评审简报见 [2026-12-20-architecture-review-brief.md](2026-12-20-architecture-review-brief.md)，dsh-go 快照见 [reference-dsh-go-2026-12-20](reference-dsh-go-2026-12-20/README.md)。
> 状态：**宿主已采纳并启动（2026-12-20）**；当前 ROADMAP 的门禁与默认关闭边界不因此自动放宽。

**执行状态（2026-12-20）**：P0 实验 B 已落地在 0.29.28（`fleet_delegate` 可选 requestId 幂等 + 同 ID 异内容 409 `request_conflict`；`fleet_cancel` expectedGeneration / expectedRunId / requestId 围栏；SQLite v16 `delegation_requests`）。实验 A 已落地在 0.29.29（teamReport 逐票 nextResponsible / agyIsolationConfirmed，团队详情只读展示等待原因、依赖状态、最近运行、证据状态与逐票缺口；Agy 回执按 ticketId+runId 精确查询）。能力/隔离矩阵已完成：[CAPABILITY-MATRIX.md](../CAPABILITY-MATRIX.md)。P1/E1 已启动：0.29.30 新增 `fleet_evidence_file` 按文件/行段只读分页（绑定 evidenceDigest，不跑宿主命令）；0.29.31 取证上限可配置；0.29.32 长命令 in_progress idle 宽限；0.29.33 可选的 report.body 长文字段（长产出载体）；0.29.34 轻量 Python/Go/Rust skip 反作弊；0.29.35 doing/still 状态字段与 maxSnapshotBytes 可配；0.29.36 context.dependencyPaths 单票 Gate0 依赖只读挂载。P1/E1 工程项完成（3–4 并发仍为条件实验 D；macOS 隔离分级仍待宿主拍板）。P2 已启动（0.29.37）：SQLite change_events 游标 + GET /fleet/api/events。P2-B 只读模型已完成（0.29.39）。`fleet_pending({})` 和同源 `GET /fleet/api/pending?session=...` 按会话汇总待回答、失败未确认、就绪报告未读及待核查的阻塞工单，每票一项，最旧优先。动作提示只供展示和导航，未新增审批来源或签发入口，团队仍需宿主签发与一次性回执。DEP/UX 边界见 [ADR-0003](../adr/0003-dep-ux-boundary.md)。

## 0. 一句话结论

**不推倒重来。** 保留 DEP 单一执行主权、单一拆分责任方、1 + 1 + N + 3 Gates 与宿主审批的静态 Foreman。需要一次克制的局部结构演进：先把「操作一致性 / 证据完整性 / 可恢复观察」补齐，再按证据引入 dsh-go 的少量机制。不能照搬 Hive 的自由群聊、动态派活与多写者任务板。

## 1. 三方共识（高置信）

1. **主体分层成立**：Root 负责目标与拆分，DEP 唯一持有持久执行状态，Scheduler 管槽与取消，Foreman 只执行已冻结计划。没有证据支持拆包、第二调度器或重写。
2. **dsh-go 最值得借的是控制面语义，不是它的运行时**：
   - 观察者与执行生命周期分离；快照 + `after`/epoch 可恢复读取，读端过期可重建视图；
   - 派发前登记 `clientMessageId` + 内容指纹，区分 received / accepted / refused / unknown；取消绑定 `instanceId` + `turnToken` 围栏；
   - 结构化 pending/asks、因果前置与「版本变化令旧复核/旧派活失效」；
   - 确定性交接包（带 provenance，不靠 LLM 总结来替代证据）；
   - `doing`/`still` 实时在途信号与等待超时解耦；
   - 一致性录像/定向变异测试。
3. **明确不照搬**：无隔离并发写、自由 add/take/drop、失联自动转派、无锁 CRDT 结果裁决、成员自报完成 + 首成员复核、bypass/自动批准、跨设备 Relay/AgentHub、把带证据绑定的工单退化为常驻聊天会话。
4. **证据完整性优先于扩容**：64 KiB 截断、500 文件 / 8 MiB / 128 MiB 快照上限与缺 `fleet_evidence_file` 分页，是大仓推进前必须解堵的。截断必须继续 fail-closed。
5. **阶段 2 的大方向仍成立**，阶段 3（M7-A / Success Auditor）不能抢在它前面；3–4 并发目前没有收益证据，不应直接当默认。

## 2. 最重要的共识缺口（先补）

### G1 首次派工不幂等（Codex 高优，DeepSeek 同意）
`fleet_delegate` 的入参没有 `requestId`，每次运行时生成新 UUID；如果建票成功但响应丢失，重试可能再建一张票。回答/返工/团队启动已有重放保护，普通派工没有。**实验 B**：可选 `requestId`，按发起会话 + requestId 唯一登记规范化输入指纹与 ticketId，同事务入队；同请求返回原票，同 ID 异内容拒绝。

### G2 工具侧取消缺代次围栏（Codex 高优）
HTTP/面板单票取消支持 generation / runId / requestId，工具侧 `fleet_cancel` 仍仅 ticketId+reason。应支持 `expectedGeneration`、`expectedRunId`、`requestId`，避免迟到的观察取消新运行。

### G3 可读状态和完整证据（Codex 实验 A + Agy E1）
- 只读团队详情已有 waitReason/deps/attempts/evidence/production/metering，但 UI 只展示一部分；先补齐，并精确查询 Agy 隔离回执（勿只查最近 1000 条审计）。
- `fleet_evidence_file` 按文件/行段分页，绑定 generation、runId、reportId、baseCommit、HEAD、evidenceDigest；记录覆盖范围，未覆盖/二进制/漂移仍不得通过。
- 长报告不能被 400 字 summary 代替；保留只读长产出载体与分页读取，不把 `result.finalText` 丢掉。
- IdleMonitor 区分活动中的长命令与真卡死（doing/still），保留 maxDurationMs 硬止损；node_modules 安全挂载、上限可配置、流式处理同批。

### G4 macOS 隔离事实（Agy 高优，需宿主拍板）
当前 Mac 用 `verification.isolation: host`；团队集成硬编码 bwrap，`report.ts` 要求 `isolation === bwrap` 才 accepted，Agy 空笼/很多 review 后端在 macOS 不可用。**不能偷偷把 host 与 bwrap 等价**。建议先写能力/隔离矩阵并实测，再决定是否提供明确标记的 macOS `host-attested` 本地验收（不降级 Linux 生产门禁、仍保留 unproven/unisolated 标签）。这是架构决策，不是自动放行。

## 3. 分歧与我的裁决

| 议题 | Agy | Codex | DeepSeek 综合结论 |
| --- | --- | --- | --- |
| 首批 | 阶段 2A + macOS 隔离分级 + 长报告载体（E1） | 实验 A（可读状态）+ 实验 B（幂等/取消）先行；分页证据随后 | 先做 A/B（低风险、独立、补洞），随后立刻做 E1 的分页/快照/长命令/长报告；macOS 隔离只做能力矩阵和宿主决策，不先改门禁 |
| 事件流/SSE | E2 紧接着做 | 先测量轮询瓶颈；有数据才建事件流，保留轮询回退 | 同意 Codex 先测量；若要建，仅用现有 SQLite 加有界游标/快照，不引入第二写者或 broker |
| 统一 Asks / 轻审批 | 面板或 CLI 一键审批，免改配置重载 | 保留宿主签发与一次性回执，借结构化待办/因果 | 统一「待决事项」读模型与 UI 可以；签发仍由宿主代码层做，模型不可自签；体验可以轻，凭证不能轻 |
| macOS 团队 | 需要 host-attested 分级，否则团队在 Mac 纸面化 | 报告未将 macOS 隔离作为首批重点 | 列为独立的宿主决策 P0，不与功能扩大混做；不冒充 bwrap 生产验收 |
| DEP/UX 分层 | 12 月刚删又加回，建议独立 src/ux 窄接口层 | 未强调 | 同意建边界规范（模型目录/额度/默认值为 UI 服务适配，不侵入 DEP 核心）；别用一次大搬家破接口 |
| 3–4 并发 / M7 | 3–4 并发 E2，M7 最后 | 只有真实瓶颈时试点 D；M7-A 视交付痛点 | 先不做；有重复数据后再立项。M7-B 仅在真实跨票语义漏检后 |

## 4. 建议的下一阶段开发计划

### P0 — 马上（低风险、先补洞）
1. **实验 B**：可选 `requestId` 首次派工幂等 + 输入指纹；`fleet_cancel` 增加 expectedGeneration / expectedRunId / requestId；覆盖重发、并发、丢回执、重启、迟到取消。
2. **实验 A**：由现有 teamReport 派生只读视图（等待原因、依赖、运行、证据、production/metering、下一步责任方），精确 Agy 审计查询；不改状态、不触发脚本。
3. **能力/隔离矩阵 + 文档校正**：统一展示执行器、模型、隔离等级、可用条件、降级/失败原因；修正 OPERATOR 中「已移除额度/模型目录」等漂移。

### P1 — 阶段 2 / E1（大仓与日常可靠性）
4. `fleet_evidence_file` 分页与覆盖证明；分片取证/快照、可配置上限、流式处理、依赖/软链安全挂载；长命令宽限与 `doing/still`。
5. 长产出只读保存与分页读取（report / plan / next）；`fleet_collect` 不被 400 字 summary 卡住。
6. 轻量反作弊（Python/Go/Rust）与多语言回归；3–4 并发只作为有条件的实验 D（默认仍 2）。
7. macOS / Linux 隔离分级由宿主拍板后落地；Linux bwrap 与 M5/M6 冻结 hash 不得回退。

### P2 — E2 / 中风险（有测量再启动）
8. SQLite 事件游标 / 只读快照增量（先测轮询开销）；SSE 可用但保留轮询回退，不从事件流重放执行命令。
9. 「待决事项」统一收件箱（permission / question / host approval 读模型）；轻审批 UX 仍绑定宿主签发与一次性回执；防 CSRF，Agent 工具不得调用签发接口。
10. 显式 DEP/UX 窄接口边界（model catalog / quota / model defaults 为 UI 适配层）。

### P3 — 触发式
11. M7-A 持久化集成 worktree + 人工交付摘要：在出现重复组合/频繁人工合并/交付复现困难后做；永不自 merge/push。
12. 统一取消围栏、确定性 HandoffPacket 等执行器契约收口随真实竞态/交接痛点推进；M7-B 只在可复现跨票语义漏检后启用。

详细证据、行号与各阶段退出条件见两份独立报告（`fleet_collect` 取回）：Codex report 305（票 37f69091…）与 Agy report 304（票 4cec7154…）。首轮 Codex 票 3f170c5a… 因只读工作树读不到 /tmp 资料而 blocked，已用仓内快照重新评审。
