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

**M6-A 已完成（2026-12-19，提交 `414fddf`、`c8eb546`、`d440879`）**：
- 安全与计量：DS/PTC 的嵌套编排工具（含 `subagent_codex`）在 L0 硬拒绝并按 `policy_violation` 中止审计；DS worker/通知/Verifier 统一计入 DSH 缓存 token，无 usage 的 `assistant/attempt` 显式标记缺测；Judge L2/L3 用量按当前运行归属入账，无法归属时写 `judge_usage_excluded` 审计。
- 运维出口：新增 `fleet-ops` CLI，提供只读诊断/冻结与隔离检查、需 operator+reason 的受审计解冻、默认 dry-run 且保护活跃/冻结/未终态团队的终态 worktree/分支 GC；不新增核心工具。
- 生产验收：`fleet_team_report` 新增只读 `production` 三阶段判定（accepted/rejected/unproven）与原因，逐票原因见 `productionReasons`；旧计划不补推证明，详见[判定矩阵](VERIFIER.md#团队生产验收矩阵)。
- 清理已删除 UI 的死依赖、补全 `agy.enabled:false` 示例并同步路由/验收/预设/评测文档；`cluster` 参数因兼容测试保留并标记弃用。

### 下一阶段开发计划（2026-12-19 三方复盘）

**排序：阶段 0 已补齐 → 阶段 1 角色闭环 → 阶段 2 大型项目体验 → 阶段 3 M7 按需。**

- **阶段 0（已完成 2026-12-19，提交 `d3346b1`、`8c0a93b` 及根工单测试更新）**：
  - 证据截断/二进制差异不能通过：手动/自动审阅对 `truncated:true` 的 passed 返回 409 `evidence_truncated` 并不落库；旧通过回执重放同样阻断；团队生产验收新增 `truncated_evidence`；旧记录无标志不追溯补写。
  - 讨论室适配器透传代理/locale 环境、允许技术文本中的反引号/花括号与 `fleet_verify` 名称、拒绝真正越权/注入模式；DS 使用隔离临时 DSH_HOME 仅提取 DeepSeek 账户/设备/API Key 必要凭据，不泄露原始凭据；版本校验改为受审版本/预设摘要白名单，未知版本 fail-closed。
  - Agy bwrap 无模型探测见[AGY-BWRAP-PROBE](AGY-BWRAP-PROBE.md)：空笼下 `agy --help`/`agy acp --help` 可启动；实际认证/网络/写笼仍待阶段 1 验证，Agy 继续默认禁用。
- **阶段 1（离线角色闭环已完成 2026-12-19，提交 `03fa54d`、`1f443f9`、`e86bbcf`、`b8a1a47`）**：
  - Gate 1 多后端：`review.backend` 省略默认 dsh 完全兼容；Codex 只读 Verifier（空私有目录、read-only/never/ephemeral、禁用子代理/多智能体/shell/apps/hooks、严格 verdict schema、工具/未知事件拒绝、缺失用量 null、审计 `verifier_backend`）；Agy bwrap 空笼只读 Verifier（无仓库/HOME、只读系统/二进制、个人 Google OAuth 桥、ACP 零工具/权限全拒、Gemini 模型 ID 实际确认与漂移拒绝、良性元数据/思考块忽略）；`auto` 按 builder 家族路由（非 gpt→Codex，gpt→Agy；目标缺失/未知身份 fail-closed，不回退同家族/DSH）。
  - Agy 写笼：新增可选 `agy.isolation: 'bwrap' | 'tool-policy'`（省略保持旧行为，Agy 仍默认禁用）；bwrap 工作树写笼仅当前 worktree 可写、无共享 Git/宿主 HOME、个人 Google OAuth 临时凭据文件（先 `agy login`，`secret-tool` 只读查询 `service=gemini username=antigravity`，不挂载 keyring/DBus）；`bwrap-worktree` 隔离审计进入团队生产验收（缺失记 `agy_isolation_unproven`）；静态团队 Agy 任务须同时开启 `agy.enabled: true`、`agy.isolation: bwrap`、宿主审批文件哈希白名单且仅 implement，旧 codex/ds 计划与旧 planDigest/批准/账本兼容不变。
  - 讨论室/协作收尾（`b8a1a47`、`06027fe`、`a102dbf`、`bd420d6`）：显式 `--adapter agy` 的空笼只读适配器（ACP 模型确认、权限/工具/未知事件/漂移拒绝、良性元数据/思考块忽略、个人 Google OAuth 桥）、`scripts/check-agy-cage.mjs` 无模型自检（个人 OAuth/secret-tool/bwrap/二进制检查与准备指引）、`docs/PRESETS.md` 根会话协调提示词模板、`docs/STAGE1-E2E-SMOKE.md` 宿主授权 E2E 清单；root prompt 模板强调 DSH 只做六项人话汇总，不自主执行/审阅/合并/推送。
  - 验证：核心 1143 项、评测 191 项通过（4 个真实模型 E2E 跳过）；真实 Agy 讨论室（单轮两发言）及直接只读 Verifier 已用个人 Google OAuth 成功冒烟，Agy/fallback/团队默认关闭保持；完整 Fleet 成果导向 E2E（团队/返工/Codex↔Agy 全链路）仍待宿主单独授权（[清单](STAGE1-E2E-SMOKE.md)）。
- **阶段 2（大型项目体验，待推进）**：新增 `fleet_evidence_file` 分页取证与覆盖记录；将 500 文件/8 MiB/128 MiB 团队快照、Gate 0 10 分钟/maxCommands、review/Agy 超时改为可配置且在真实样本验证，流式/分片处理控制内存；优化 node_modules 安全挂载与 pnpm 软链；缓解长命令被 idle_timeout 误杀，保留墙钟硬止损；团队并发三处上限统一可配 1–4（默认仍 2）；补充 Python/Go/Rust 轻量反作弊。
- **阶段 3（M7 按需）**：先做 M7-A 持久化 Integration Worktree + 人工交付摘要包（禁止自动 merge/commit/push，纳入 fleet-ops GC），在真实团队高频/手工合并痛点出现后启动；M7-B Success Auditor 仅在观测到逐票通过但组合语义漏检案例后按需复用外部只读 Verifier。
- **M6-Pilot 定位**：`28c7c66d…` 冻结协议与历史复现保留，但不再作为默认成本比试点/准入门禁；新真实验证按成果与安全验收，usage 仅作观测；旧 M2.5/M5 历史结论不变。

### 成本限制重设计 P1（已完成 2026-12-19，提交 `7aadc03`、`6ecb7a9`）

- **讨论室 P1**：默认 `--tokens 0`（不限），缺测 usage 记为 `null` 并继续；仅显式正安全整数启用全房间 token 硬上限，并在缺测时保守停止 `unknown_usage`。默认参数与安全上限分离：`rounds` 默认 3 / 允许 1–6，`roundBytes` 默认 16384 / 最大 65536，单次 `timeoutMs` 默认 120000 / 最大 600000，`wallMs` 默认 600000 / 最大 1800000；保留默认关闭、mock 默认、受控只读 Codex/DS 适配器与 Agy 禁用，真实模型仍需宿主验证。
- **订阅限流/额度 P1**：识别 429/rate-limit/配额/余额不足等证据并输出清晰中文提示（保留工作树、会话与改动，提示可等待恢复或自行选择其他已授权执行器，不自动切换/不绕过额度），认证/地区/模型不可用仍按原分类；`circuitFailure` 不再误称全是地区/认证错误；HostQuota 默认仅 warning 不阻断启动，显式 `pauseOnLowQuota: true` 才拒绝，异常快照不阻断；不改变重试、熔断时长、fallback 默认关闭或数据库。

### 成本限制重设计 P0（已完成 2026-12-19，提交 `326aa91`）

- 日常定位改为**成果优先、订阅制默认不设 token 上限**：单票 `budget.maxTicketTokens` 默认仍为 0（不限），`pauseOnLowQuota` 默认 false（不自动暂停）；HostQuota 缺失不影响派工。
- **生产验收与计量解耦**：`fleet_team_report.production` 只判断工程质量/安全/身份/审批/证据/集成是否可信；`metering` 保持独立只读字段，`missing_usage`/`unknown_usage`/`late_usage`/`usage_mismatch` 仅提示，不再把合格成果标为 `unproven`。
- **静态团队可选无预算**：`totalBudgetTokens` 与每任务 `budgetTokens` 仍为必填键，但允许显式 `null` 表示该层不限；正安全整数继续保留原硬上限语义；缺失、0、负数、小数拒绝；Foreman 仅在非 null 时执行预算止损，仍记录已知用量/缺测。旧 v2 计划摘要（如 `63a37e3c…`）、旧批准 `fileHash`（如 `e6ddc7d9…`）、旧 v1/v2 账本、M5 `48ebb050…`、M6 `28c7c66d…` 均保持不变。
- 报告/UI 将无上限与「计量观测（不影响验收）」分开展示；README/OPERATOR/VERIFIER/示例补充订阅制默认与按量 API 可选上限说明。
- M2.5 No-Go/1.5× 与 M5/M6 历史结果继续封存，但不再作为日常开发与架构演进门禁；未改变任何非 token 安全护栏、默认开关、SQLite v15 或工具数。

**M6-B（离线准备完成，2026-12-19；真实试点/端到端待宿主授权）**：
- **已完成（提交 `5f20824`）**：`fleet_team_start` 支持轻量 `{approvalId, expectedPlanDigest}` 并保留旧完整计划入参；`approve-team.ts` 输出 `lightweight`；新增受 loopback/同源请求保护的 `GET /fleet/api/teams`、`GET /fleet/api/teams/:id`、`POST /fleet/api/teams/:id/cancel`（仅团队启用时）；设置页提供极简只读团队列表/详情/取消视图，单票详情显示只读 `teamId`，禁用时无入口/请求。
- **已完成（提交 `7e55834`）**：独立 `scripts/discussion-room.mjs` 原型，默认关闭、离线 mock adapter，仅覆盖确定性三轮主持、追加式脱敏记录、幂等重放、人工插话/终止与轮次/预算/墙钟限制；不接入 Fleet 核心或执行工具，结论仅供建议。
- **已完成（提交 `d6cc135`）**：独立 `evals/m6/` 冻结 **M6-Pilot** 协议：subject `bc1240ff…`、batchId `M6-pilot-v1`、protocolHash `28c7c66d74d26ad497ff0365b4f8ca31446b98a83ff34575b2bc07b732e69d9e`、夹具基准 `92878d41…`、整批 4,800,000 token / 3 小时、每组 1,200,000 / 45 分钟；覆盖轻量审批首步、只读 `node_modules` 依赖层、三组 single/serial/dual、缺测/预算/重放审计和离线预检（`modelCalls: 0`、`hostApproval: pending`）；runner/host 当前拒绝真实入口，须宿主单独授权并接入批次签字。
- **已完成（提交 `25e8ae8`）**：讨论室适配器可注入并支持显式 `--adapter codex|ds`（仍默认关闭、mock 默认）：Codex 强制 `-s read-only`、禁用子代理与两代 multi_agent/额外危险能力；DS 仅接受本机已审阅 stock headless 预设摘要、隔离 DSH_HOME 并强制 read-only/never；Agy 无受控只读接线继续禁用；离线假进程测试覆盖参数/环境/解析/取消/进程组清理，不调用真实模型。
- **已完成（提交 `52488d7`）**：M6-Pilot 宿主批次批准脚本 `scripts/approve-m6-pilot.mjs` 与 `evals/m6/m6-pilot-approval.mjs` 严格文件校验（协议/subject/预算/组顺序/模型/输出路径/有效期/0600/单链接/防篡改），真实 runner `--slot` 必须显式 `--approval` 并在启动前复核，批次防重放；`--preflight`/`--report` 禁止 approval；M6 runner 离线宿主预检通过（`modelCalls: 0`、`hostApproval: pending`），M5/M6 hash 不变。
- **剩余（需宿主授权/验证）**：宿主为 M6-Pilot 单独签字并逐组执行 low-budget 真实小试点（未调用真实模型）；真实 Codex/DS 讨论室认证、权限预设和端到端行为待宿主验证；上游 DSH 失败 `assistant/attempt` 遥测仍待跟踪；团队/Agy/fallback 默认关闭仍保持。

### M7｜Gate 3、治理与维护债（M5/M6 指标达标后按需启动）

- 在受控 Integration Worktree 上建设 Gate 3 Success Auditor 与人工交付摘要（仍不自动 merge/push）。
- `fleet_evidence_file` 分页取证、绿/黄/红配额水位、多语言反作弊扩展；拆解过大的 runtime/scheduler/db/client 文件。

## 明确暂不做

- 直接按旧口径重跑 96 次成本评测、先上 Gate 2 独立 Critic/Challenger、先烧重型 UI、默认启用团队或扩大并发 >2、LLM 动态拆票、受控厂商嵌套、自动 merge/commit/push、L4 人工逐工具弹窗。
