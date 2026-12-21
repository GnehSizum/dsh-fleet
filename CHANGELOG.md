# Changelog

本文件按 [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) 记录用户可感知的变更，版本号沿用项目历史。

## [Unreleased]

### Fixed

- 修复 Codex structured-output JSON schema：`report.body` 改为 required nullable（OpenAI strict schema 要求所有 properties 出现在 required），同时压缩 prompt 的 body 说明以守住 1200 字上限；旧记录仍由 parseReport 可选 body 兼容。

### Added

- P2-B（0.29.39）新增根会话只读工具 `fleet_pending({})` 和同源 `GET /fleet/api/pending?session=...`。按会话汇总待回答、失败未确认、就绪报告未读和待核查的阻塞工单，每票一项，最旧优先。保留 `fleet_status({needs:true})` 的顺序与语义。动作提示只做导航，团队审批仍需宿主签发和一次性回执。
- P2 事件游标：SQLite v17 `change_events`（`write()` 提交前对 changedTickets 追加 seq/state/generation/time，保留最近 500 条）；`TicketStore.changeEvents(after,limit,session)` 与同源 `GET /fleet/api/events` 返回 cursor/latest/oldest/resetRequired/events；按 session 过滤；过期游标 resetRequired 要求重取快照；只读，不重放命令。
- P1/E1：单票 Gate 0 的 node_modules 安全挂载——`context.dependencyPaths`（≤20 仓库相对目录）校验后用 fd 只读 bind 到 bwrap `/work/<path>`，不改 worktree、重叠/非法路径拒绝，结束关闭 handle；mac host 仅校验。P1 工程项自此完成。
- P1/E1：`fleet_status` 的 running 工单新增 `doing`（最新 tool 事件的 in_progress/pending name+status）与 `stillAt`（最新 trace 事件超过 90 秒未更新时给时间戳）；读取最近 50 条 trace，失败不影响 state。
- P1/E1：`config.evidence.maxSnapshotBytes`（默认 128MiB）可配，透传到 baseEntries/verifyBase/compose/prepareBaseline 与 Foreman。
- P1/E1：轻量多语言反作弊 — Python（pytest.mark.skip/skipif/xfail、unittest.skip、pytest.skip、self.skipTest）、Go（t.Skip/Skipf/SkipNow）、Rust（#[ignore] / #[ignore = "..."]）新增 skip/ignore 检测；仅对测试路径生效，token-only excerpt；JS focus/todo 规则继续仅对 JS 类语言启用。
- P1/E1：报告新增可选 `body` 长文字段（不受 `summary` 400 字限制），prompt 的 implement/plan 合约与 Codex JSON schema 同步开放，`parseReport` 仍清洗 null；`fleet_collect` 返回完整 report（含 body）。
- P1/E1：命令类工具（run_command / command_execution / bash 等）`in_progress` 期间 IdleMonitor 不再按 idleTimeout 中止，到点只延期倒计时；工具 completed/failed 后按正常 idleTimeout 计时，maxDurationMs 硬止损不变。未覆盖 read_file 等快工具。
- P1/E1：新增 `config.evidence.maxPatchBytes` / `maxReadBytes`（默认 64KiB / 8MiB 不变），把取证上限透传到 readPatch / git 输出 / 文件读取；`maxPatchBytes` 不超过 `maxReadBytes`。CAPABILITY-MATRIX 增加配置说明。
- P1/E1：新增 `fleet_evidence_file` 只读工具。不传 path 返回文件清单/行数；传 path+offset/limit 按行分页读取该文件完整 patch，绑定 evidenceDigest，`expectedEvidenceDigest` 漂移返回 409 `evidence_stale`；不运行宿主命令或模型、不记 evidence 成本。同步新增 `docs/CAPABILITY-MATRIX.md` 并补齐 P0 的能力/隔离矩阵。
- P0 实验 A：`teamReport` 增加逐票 `nextResponsible` 与 `agyIsolationConfirmed`；团队详情展示等待原因、依赖状态、最近运行、证据摘要/等级、逐票证据缺口。Agy 隔离回执改为按 ticketId+runId 精确查询（不再依赖 1000 条 audit 窗口）。
- 按 2026-12-20 三方复盘启动 P0 实验 B：`fleet_delegate` 支持可选 `requestId`，同会话 + requestId + 规范化输入指纹幂等重放，同 ID 异内容返回 409 `request_conflict`；`fleet_cancel` 支持 `expectedGeneration` / `expectedRunId` / `requestId` 围栏，拒绝过期取消。SQLite schema v16 新增 `delegation_requests`（与建票同事务）。
- 更新 ROADMAP 的 2026-12-20 三方复盘新计划，并校正 OPERATOR 中 P2-B「额度/模型目录已移除」的过时描述。
- 恢复左侧栏下方的执行器额度/余额 footer：重新接入 `sidebar.footer.action`，恢复 `/fleet/api/quota` 与 Codex/Agy/DeepSeek 的额度探测服务。
- 顶栏“派工”入口迁移到右侧边栏：新增 `fleetDispatch` tab 与 Guide 入口，紧凑视图优先适配窄栏（容器查询、自动换行、单列操作）。
- 右侧栏派工页增加内部滚动条：高度受 tabBody 约束，列表溢出时纵向滚动，并补充细滚动条样式。
- 右侧栏每条工单左侧加入对应执行器 agent logo（Codex / Antigravity / DeepSeek），采用 logo + 文本两列、窄栏可换行布局。
- 放大右栏工单 logo 至 28px，并让它与标题+状态整块文字垂直居中，成为所有文字左侧的标识。
- 新增全局默认模型/推理强度设置（派工台设置页，默认展开）和会话级默认模型覆盖（右侧栏，默认收起、默认继承全局）；解析优先级：ticket → session → 全局 → 部署配置。
- 新增可选的「推荐模式」：每个 agent 可在全局或会话级勾选推荐模式，不固定模型/effort；`fleet_delegate` 会要求主 agent 根据任务显式选择模型（及 Codex/DeepSeek effort）后重试，并返回候选目录。原具体模型/effort 选择完整保留。
- 修复热重载后派工台白屏：旧 `ModelDefaultsView` 数据可能缺少新字段 `recommended`，UI 改为可选访问，避免 TypeError 卸载整棵主区。
- 修复点击推荐模式复选框白屏：React 延迟执行 state updater 时 `event.currentTarget` 已为 null；改为在事件处理当下先读取 `checked`，effort select 同样先读取 value。
- 模型默认值的模型输入加入动态选择列表：恢复 model catalog（Codex `debug models`、Agy `models`、DSH `listModels`），经 `/fleet/api/model-options` 提供 datalist 候选，并保留自定义输入。
- 模型选择列表 UI 优化：以自定义 portal 下拉替代原生 datalist，支持输入过滤、模型名称/ID、数量提示、选中勾、键盘上下/Enter/Esc 与点击外关闭；菜单不再被窄栏裁剪。
- 修复模型菜单在滚动滚轮或点击滚动条时被关闭：移除 scroll 时关闭菜单的监听，改用 onBlur/点击外部关闭。
- M6-B M6-Pilot 新增宿主批次批准脚本 `scripts/approve-m6-pilot.mjs` 与严格 `--approval` 校验：绑定冻结协议/subject/预算/组顺序/模型/输出路径，拒绝过期、篡改、权限错误、输出不匹配与批次重放；`--preflight`/`--report` 禁止 approval；离线宿主预检通过，真实模型执行仍需宿主签字。
- M6-B 新增独立 `evals/m6/` **M6-Pilot** 冻结协议（subject `bc1240ff…`、batchId `M6-pilot-v1`、protocolHash `28c7c66d…`、整批 4,800,000 token / 3 小时）、离线预检（`modelCalls: 0`、`hostApproval: pending`）与运行器骨架；轻量审批首步、只读 `node_modules` 依赖层、三组流程/预算/缺测/审计均有离线覆盖；真实入口仍拒绝，待宿主单独授权。
- M6-B 讨论室新增受控只读 Codex/DS 适配器：显式 `--enable --adapter codex|ds` 才启用，Codex 强制只读并禁用子代理与两代 multi-agent；DS 仅接受已审阅 stock headless 预设摘要、隔离 DSH_HOME 并强制 read-only/never；Agy 保持禁用；离线假进程测试通过，未调用真实模型。
- M6-B `fleet_team_start` 支持轻量 `{approvalId, expectedPlanDigest}` 审批引用，`scripts/approve-team.ts` 输出 `lightweight`；旧完整计划入参保持兼容。
- M6-B 新增受保护的只读团队 HTTP API（`GET /fleet/api/teams`、`GET /fleet/api/teams/:id`、`POST /fleet/api/teams/:id/cancel`，仅团队启用时）、设置页极简只读团队视图与单票只读 `teamId`。
- M6-B 新增独立离线 mock 讨论室原型 `scripts/discussion-room.mjs`（默认关闭，不接入核心工具/调度/审批；真实适配器未接线）。
- M6-A 新增 `fleet-ops` 运维入口：只读诊断/冻结与隔离检查、需 operator+reason 的审计化解冻、默认 dry-run 且保护活跃/冻结/未终态团队的终态 worktree/分支 GC。
- M6-A `fleet_team_report` 新增只读 `production` 三态判定与原因，逐票提供 `productionReasons`，区分调度成功、逐票验收、集成结果和计量完整性。
- P3-A 将评测测试移至 `evals/tests/`，按需运行 [`pnpm check:eval`](evals/README.md)。`pnpm check` 保留核心检查与构建。[文档路线](docs/ROADMAP.md)汇总新入口与历史归档。

- M5-C2 新增[隔离宿主试点执行器](evals/stage1/formal/m5-pilot-runner.mjs)，提供无模型调用的预检、逐位监督、会话绑定审批、预算停损、逐代取证和聚合报告。[v5 历史结果](evals/stage1/formal/M5-C2-RESULTS.md)仅对应冻结提交 `54c3ebe` 和协议摘要 `48ebb050…`。
- M5-C1 新增[离线成本与质量报告](evals/stage1/formal/M5-METRICS.md)，区分已知用量与完整计量，按组列出单位成功成本、失败消耗、编排审查与重试返工占比。新增[单票及串行、双并发团队试点预检](evals/stage1/formal/M5-PILOT.md)，仅使用临时夹具与测试审批。保留原 M2.5 门槛与结论。
- M5-B2 新建静态团队须引用宿主预批准文件并匹配部署哈希、会话、显式模型、完整模板、路径和 Git 基准。新增宿主脚本 `scripts/approve-team.ts`，一次性回执纳入账本、审计和报告。旧 v1/v2 仍可读取和恢复，团队默认关闭。
- M5-B1 静态团队可用 `verificationPolicy` 冻结逐票 Gate 0、独立 Gate 1 及预算内有限返工和瞬态重试。等待原因、各代运行、审查及成本可查，旧计划默认关闭这些策略。
- M5-A 静态团队冻结 Git 基准，按完整依赖闭包生成下游任务基线。集成快照按拓扑组合每票差异，支持有依赖的任务顺序修改同一文件。基线、上游指纹及冲突可在账本、审计和 `fleet_team_report` 查看。
- 集成检查可通过 `integration.dependencyPaths` 只读挂载预装依赖，临时缓存写入隔离的 `/tmp`。支持未改动的仓库内相对链接和未初始化子模块，路径不安全或无法隔离时停止。
- M4-B 静态计划可冻结宿主白名单检查。全部任务就绪后，在隔离的只读快照中统一验证，失败或中断停止且不重放。启用团队后，根会话可用 `fleet_team_report` 查看差异、审查引用、分阶段用量、并发峰值和集成结果。
- M4-A 增加默认关闭的根会话工具 `fleet_team_start`。静态 Foreman 仅派发宿主批准的固定 DAG，限 Codex 和 DS，最多两项并发，隔离条件不满足时串行。新增 v2 计划摘要、预算止损、失败级联和重启防重派，保留 v1 账本与默认十个工具。
- M3-B 团队功能默认关闭。启用后增加根会话内的事件驱动 `fleet_wait` 与团队取消。取消等待执行器停止再释放路径，重启时先对账，无法确认执行身份或路径绑定时保留租约并在团队汇总和审计中标明原因。兼容 v1 账本和原有单票入口。
- M2.5-C 新增 [隔离复测执行器](evals/stage1/formal/M25-REMEASURE.md#5-m25-c-执行器)，按冻结清单串行派发，支持离线预检、逐代独立评分、成本去重、预算停损和中断恢复。尚未执行 96 次真实复测。
- M1 执行器默认关闸：Codex 启动/续跑显式禁用 `multi_agent*` 特性，按二进制与配置指纹缓存能力探测，探测失败拒绝派发；Agy 及运行时策略拒绝 `swarm`/`teamwork`/`workflow`/`subagent` 等嵌套编排工具，违规事件记为 `guard_violation` 并中止。
- `idleTimeoutMs` 有效进展空闲超时（仅结构化工具事件、实际文件差异变化、合法状态推进和新的进度摘要重置，达到一半记录 `idle_warning`），以及 `maxDurationMs` 总时限；超时区分 `idle_timeout` 与 `timeout`，先 SIGTERM 限时收集脱敏证据再对进程组 SIGKILL，停止原因和证据写入审计与 trace。
- M2-A 仓库级 `ownedPaths` 独占租约：路径规范化与符号链接别名解析、父子目录/路径重叠冲突检查、SQLite v12 原子获取/续租/TTL 过期回收、共享配置全局互斥、调度器冲突跳过与停止后释放；租约冲突工单自动串行，路径不相交工单可并发。
- M2-B Gate 0 增量反作弊分级扫描：新增测试豁免/聚焦、删除测试文件、断言净减少、新增 `@ts-ignore`/`@ts-expect-error`/`@ts-nocheck`/`eslint-disable` 等高置信信号硬阻断，测试断言改写等中置信信号交 Gate 1 复核，发现与原始差异摘要绑定进证据摘要。
- M2-B Gate 1 跨模型家族异构强制：按实际 provider 与规范化 model family 判定，未知身份或同家族阻断通过；宿主仅在非生产调试可显式配置 `reason`/`scope` 降级并写审计，降级与旧记录不计入生产验收（SQLite v13 迁移，`productionAccepted` 标记）。
- M2.5-A 成本归因：SQLite v14 成本事件与 `TicketStore.costSummary` / `detail.cost`，按工单、代次、run、`requestId` 和阶段（builder/retry/fallback、evidence、verifier、review/notification）汇总耗时、输入/输出 token、失败消耗、缓存命中与字节数；Verifier 子会话用量按事件幂等归因，保留缺失值为 `null`。
- M2.5-A 低风险降本：Context Pack 紧凑渲染；Verifier diff-only/精简输入与通过项输出省略；按 `docs/tests/source/config/mixed` 安全分层摘要，不跳过任何 Gate 0/Gate 1、跨家族或 checks 校验；固定基线对比脚本 `evals/stage1/formal/m25-cost.mjs`。

### Fixed

- 阶段 0：顶层证据 `truncated:true`（补丁超 64 KiB 或二进制差异）不再能获得 `passed`/`productionAccepted`；手动与自动审阅返回 409 `evidence_truncated`，旧通过回执重放同样阻断；团队生产验收新增 `truncated_evidence` 原因（旧记录无标志不追溯补写）。
- 阶段 0：讨论室真实适配器修复代理/locale 环境透传、技术文本反引号/花括号误杀、DS 登录凭据隔离读取（临时 DSH_HOME、仅必要条目、失败 fail-closed）和受审 DSH 版本/预设摘要白名单；未知版本/篡改预设拒绝。

### Added

- 阶段 1-C：讨论室新增显式 `--adapter agy` 的 bwrap 空笼只读适配器（ACP 模型确认/零工具/权限全拒、专用 ADC、未知/漂移模型 fail-closed、默认仍禁用/mock 默认）；新增 `scripts/check-agy-cage.mjs` 无模型自检、`docs/PRESETS.md` 根会话协调提示词模板与 `docs/STAGE1-E2E-SMOKE.md` 宿主授权 E2E 清单。
- 阶段 1-A/B：`review.backend` 多后端 Gate 1（省略默认 DSH 兼容）；新增 Codex 只读 Verifier、Agy bwrap 空笼只读 Verifier、`auto` 跨家族路由（gpt→Agy，其他→Codex，目标缺失/身份未知 fail-closed）；模型身份与隔离审计；Agy 可选 `isolation: bwrap` 工作树写笼与静态团队双重显式授权（默认仍禁用，缺隔离审计团队报告 `agy_isolation_unproven`）；M5/M6 冻结 hash 与旧默认配置不变。

### Changed

- 2026-12-21 同步 GitHub 最新主线（v0.29.39，27 commits）并完成适配：保留本地 Plan A Agy 个人 OAuth 桥、ACP 元数据/思考块兼容修复；`evidence` 配置改为可选运行时默认，恢复旧 Config 序列化与 M5/M6 冻结 hash；`fleet-ops`/M5/M6/M25 评测审计适配当前 SQLite schema v17。
- 成本策略 P1：讨论室默认不限 token（`--tokens 0`），缺测 usage 记为 null 并继续，显式正上限仍可预算止损；轮次/输出/时间默认值与上限分离（轮次 1–6、输出上限 65536 字节、单次 timeout 上限 10 分钟、墙钟上限 30 分钟）；新增约 6 轮中总结最后一轮。订阅限流/额度/余额不足错误改为中文人话提示，保留工作树与会话、不自动切换、不绕过额度；HostQuota 默认仅 warning 不阻断，显式暂停仍生效，熔断 10 分钟与重试/fallback 语义不变。
- 成本策略 P0：`fleet_team_report.production` 与计量完整性解耦，`metering` 仅作独立观测；静态团队 `totalBudgetTokens` / `tasks[].budgetTokens` 支持显式 `null` 表示不设 token 上限，正整数上限旧语义不变，缺失/0 仍拒绝；Foreman 只在非 null 时执行预算止损，无上限团队仍记录用量并可正常返工/重试/集成。报告与设置页团队视图明确显示「未设 token 上限」及独立计量观测；旧 v2 planDigest/fileHash、旧账本 v1/v2、M5 `48ebb050…` 与 M6 `28c7c66d…` 均保持不变，单票 `maxTicketTokens: 0` 与 `pauseOnLowQuota: false` 默认不变。
- M6-B 讨论室默认仍关闭且默认 mock；真实 Codex/DS 适配器认证、运行时权限与端到端行为待宿主验证。M6-Pilot runner/host 真实入口暂锁；M5 协议 hash `48ebb050…`、旧 1.5×/No-Go 和历史结果不变。
- M6-B 轻量审批路径复用审批文件白名单/权限/有效期/会话/基线/模板/摘要校验；团队设置页视图仅在启用时请求接口；独立讨论室原型默认 mock-only 且结论仅供建议。
- M6-A 修复 DS/PTC 嵌套编排 L0 绕过并中断违规轮次；DS worker/通知/Verifier 统一计入缓存 token，无 usage 尝试显式标记缺测；Judge L2/L3 用量可归属时入账，否则写排除审计；移除两项失效 UI 依赖，修正配置/验收/路线/预设/评测文档漂移；`cluster` 参数因兼容测试保留并标记弃用。
- P2-B 下线 `/fleet/api/` 下的 `quota`、`models`、`session/models`、`prompt`、`judge` 及重置接口。移除额度凭据访问、网络探测和 CLI 目录探测。DSH 0.3.0-rc.3 有 provider 目录和 DeepSeek 账户余额查询，未发现统一的执行器额度服务。无额度适配器时继续派工，启用暂停或调整阈值会告警。
- 普通票按工单显式参数和部署默认值选模，团队保留审批冻结值。请把仍需使用的设置移至 profile 的 `codex`、`agy`、`ds`、`prompt` 和 `judge`。旧 SQLite 覆盖保留并忽略，旧 `judge.onUnavailable: allow` 按拒绝处理。L2/L3 使用部署策略指纹拒绝过期裁决。无 Web 宿主仍支持核心工具。高级管理后续可拆为可选 `fleet-console`，详见 [升级说明](README.md#升级到-p2-b)。
- P2-A 将工单收敛到一个收件箱和详情。点击会话顶栏「派工」计数可查看本会话工单。保留报告、diff 摘要、审查、回答、取消、重试、核查、健康和派工控制。移除会话独立标签、集群弹层、右栏详情、宿主标签栏补丁和侧栏额度展示。
- 移除外部 CLI 扫描及 `GET /fleet/api/external`。

- P1-C 按职责拆分运行时、调度器和工单存储。单票与团队共用证据绑定、范围与反作弊判定、用量下限及成本计算。保留证据摘要字段顺序、验证缓存、SQLite v15 事务边界和原有预算口径，无需迁移配置或账本。

- 团队状态迁入 `fleet.sqlite`（schema v15）。审批回执与建队、工单与尝试预留分别原子提交。启用团队后只读导入旧 v1/v2 账本，损坏、残留锁或绑定冲突时隔离相关团队，普通工单仍可恢复。移除 v1 命令式写入和旧账本、绑定文件及写锁的写入。团队默认关闭，保留原有 10 个工具和旧配置。
- L3 权限复核改由 Judge 直接发起无工具的单轮调用，停止创建、复用和归档专用 DSH 会话。旧配置继续使用 `judge.l3.enabled` 和 `judge.l3.timeoutMs`，路由从宿主默认会话模型改为继承生效的 L2 配置，可在 `judge.l3` 中单独指定 `provider` 和 `model`。复核失败或设置过期时拒绝执行。
- 工具和 HTTP 共用输入校验。`fleet_answer` 在裁剪 ID 前检查 128 KiB 请求体上限，保留答案原文。客户端与宿主共用设置、额度和健康状态类型，默认十个工具及接口响应格式保持不变。
- 自动 `codex` → `agy` 交接默认关闭。显式设置 `fallback.enabled: true` 可沿用原交接条件。旧配置字段、同执行器续跑和瞬态重试保持兼容。
- 单票 Gate 0 默认通过 Linux Bubblewrap 只读、断网执行，隔离不可用即报错。宿主可为可信仓库显式选择 `verification.isolation: host`，结果标记为 `unisolated`。缓存和证据按隔离等级区分，旧记录不补标。团队集成始终隔离，Gate 1 生产验收规则不变。
- M2.5-B 在全部五类变更的 Verifier 输入中省略通过项输出，公开测试用 `acceptanceCheckId` 引用相同的通过详情。保留未通过项诊断、完整取证和原有门禁。
- `timeoutMs` 保留为 `maxDurationMs` 的兼容别名；`agy.timeoutMs` 在显式配置 `maxDurationMs` 时统一受总时限覆盖。
- `review` 配置新增 `requireCrossFamily`（默认 `true`）及非生产降级配置；`reviews` 记录补充模型身份、异构判定与降级标记，供面板和评测识别生产验收资格。

### Fixed

- M5-B2 团队恢复异常时隔离相关绑定和租约，普通工单继续恢复和派发。`fleet_control` 可查失败阶段与时间。
- M2.5 推迟到根会话出现后再读 SQLite，区分启动失败、无会话和遥测缺测，补读延迟日志并保留错误阶段和错误码。
- M5-B1 修复末票用量触发止损却显示团队成功的问题。成功判定前累计各代已知成本，终态后迟报仅更新报告的已知量和增量，保持结算快照不变。
- L3 reviewer 在状态目录变更后不再因遗留 `fleet-reviewer` 会话绑定旧 review 目录而不可用；检测到目录冲突时回退到按 `<stateDir>/review` 路径哈希隔离的会话 ID，并记录不可用原因。
- Agy ACP 能力探测同时读取 stdout 与 stderr，兼容 `agy acp --help` 输出到 stderr 的行为，避免误判 `nested_guard_unavailable`。

### Docs

- 更新 CLUSTER-ARCHITECTURE、ROADMAP、PLAN-subagent-collaboration、VERIFIER、EVAL-stage1 和 P2-READINESS，冻结三方收敛的 M1→M2→M2.5→M3→M4 路线并修正过期状态。
- 更新 README、VERIFIER、ROADMAP、CLUSTER-ARCHITECTURE、EVAL-stage1 的 M2 路径租约、反作弊、跨家族审查与生产验收口径。
- 新增 `evals/stage1/formal/M25-COST.md` 冻结成本对照与宿主 **No-Go** 决议（维持 1.5× 目标，不进入 M3/M4）；更新 ROADMAP、CLUSTER-ARCHITECTURE、EVAL-stage1 的 M2.5 状态。
- 新增 `evals/stage1/formal/M25-REMEASURE.md`、`m25-manifest.mjs` 与 `M25-BATCH-MANIFEST.json`：记录宿主批准的冻结模型/强度、Agy 禁用、放宽容度（单次 45 分钟/20 万 token，整批 1200 万 token/36 小时）和 96 个固定样本顺序。
- M2.5 复测执行器首发联调修复后按宿主授权修订为第 2 版冻结：被测提交 `b563aee`、单次 45 分钟/60 万 token、整批 3000 万 token/36 小时；原锁定校准批次保留，新批次 `M25-B-v1-rev2` 保持 96 顺序不变。
- M2.5 第 2 版固定配对复测完成 96/96：D 组 24/24 最终成功、24/24 首轮检出、0/24 误通过；D/C 耗时 2.71× 未达 1.5×，token 因 C 组 1 个样本遥测缺测无法正式判定（已知比值 2.48×）；记录结果并维持 No-Go，不进入 M3/M4。
- M4-A/B 受限 Foreman 试点完成：静态审批 DAG、冻结任务/路径/执行器/预算与并发上限 2、双并发准入/串行回退与失败止损、统一隔离组合快照集成验证、`fleet_team_report` 与串行/双并发离线对照；默认关闭、Agy 禁用，真实成本复测按宿主决议暂缓；验证见 [M4-PILOT-REPORT](docs/M4-PILOT-REPORT.md)。
- 2026-12-17 三方架构复盘与后续规划：记录 M5–M7 路线与关键缺口（依赖不传递、集成环境实用性、Gate 1/审批/预算一致性、安全运维、成本口径），启动 M5-A；评审全文见 [Agy 评审](docs/reviews/AGY-2026-12-17.md) 与 [M5-M7 计划](docs/M5-M7-PLAN.md)。
- M5-C1 成本口径与试点预检：保留旧 1.5×/No-Go 记录，新增单位成功成本/编排审查 overhead/失败与重试返工指标；冻结 single/serial/dual 三组小试点并离线预检通过，真实运行待宿主签字。
- M5-C2 真实试点 v5：三组质量成功、双并发峰值 2、墙钟提速 1.8559×；single 计量完整，serial/dual 因 DSH 内部重试无 usage 按修订口径记录未计量尝试与成本下限；旧 1.5×/No-Go 保留，未默认启用。
- 2026-12-17 宿主将可选的只读多模型讨论室 `fleet_room` 加入 M6 计划：宿主主持的多轮共享 transcript、DS/Codex/Agy 受控互见讨论、人类插话/终止、预算与模型审计，默认关闭且不授予执行权限；规格见 [M6-DISCUSSION-ROOM](docs/M6-DISCUSSION-ROOM.md)。
- 2026-12-17 三方插件精简评审：记录 [SIMPLIFICATION-PLAN](docs/SIMPLIFICATION-PLAN.md) 与 [Agy 精简评审](docs/reviews/AGY-2026-12-17-SIMPLIFY.md)；讨论室改为独立 `dsh-discussion-room`/脚本（不进入核心），P0 完成：默认关闭自动 codex→agy fallback、单票 Gate 0 默认 Bubblewrap 隔离（显式 host 回退标记 unisolated）、文档口径收敛（`6fdbf5f`）；P1-A 完成：删除 L3 专用 Reviewer 会话并折叠 Judge 路由、删除六个根目录重复 shim/类型并统一请求契约（`24ae95b`）。
- 2026-12-17 P1-B 完成：团队状态迁入 SQLite v15 单库事务，审批/建队/绑定原子提交并移除文件账本主写/锁/双写与 v1 写入 API，旧账本只读导入/fail-closed；1148 项测试通过（`375e57d`）。
- 2026-12-18 P1-C 完成：统一单票/团队证据绑定、范围/反作弊与用量下限逻辑，拆分 `db/runtime/scheduler` 领域模块并保持事务边界与公开接口；1152 项测试通过（`7382e44`）；P1 完成，下一步 P2。
- 2026-12-18 P2-A 完成：统一收件箱与会话计数入口，移除重复集群/右侧栏详情、宿主 DOM 补丁、外部进程扫描、额度 UI 与高级设置编辑器；客户端净减 48%，1123 项测试通过（`9127403`）；P2-B 下一步。
- 2026-12-18 P2-B 完成：确认 DSH 宿主 API 后移除插件额度探测/凭据访问、模型目录 CLI、动态模型/Prompt/Judge 设置与 HTTP API；保留可选额度适配与部署配置驱动，旧配置/旧 DB/无 Web 兼容；净减约 2,255 行，1056 项测试通过（`be37330`）。
- 2026-12-18 P3-A 完成：评测测试迁至 `evals/tests/` 按需 `pnpm check:eval`，文档收敛并归档历史（`fe402e0`）。
- 2026-12-18 P3-B 完成：Agy 适配器默认禁用、显式 `agy.enabled:true` 启用，拒绝禁用态派工/续跑/交接且不探测启动；旧配置/旧 M5 hash 兼容；静态团队边界评估记录（`cf2c126`）。
- 宿主决议成本门禁暂缓、功能优先：保留原 No-Go 与 1.5× 口径，进入 M3/M4 架构实现（新功能默认关闭、M4 并发上限 2、Agy 禁用、成本归因保留）。
- M3-A 团队状态基础：新增默认关闭的 `team` 配置（`maxConcurrency` 硬上限 2）、七状态状态机与合法转换、`(teamId, taskKey)` 与唯一 `requestId` 1:N 重试历史/成本汇总、单写者单文件原子 ledger（锁、临时文件/fsync/rename/目录 fsync、残余恢复、损坏拒绝）；保持旧单票接口与工具兼容。
- M2.5-B 更新 [R3 离线字节测量](evals/stage1/formal/M25-COST.md)，冻结 [8×4×3 真实配对复测方案](evals/stage1/formal/M25-REMEASURE.md)。未启动真实复测，宿主 No-Go 决议不变。

### Tests

- 崩溃恢复测试的宿主子进程在 Node 26 等移除 `--experimental-transform-types` 的版本上改用 TypeScript 转译加载器，保持 Node 24 兼容。
- M2 路径租约、并发调度、反作弊对抗/合法重构、异构身份与降级审计测试补齐，`pnpm check` 通过（47 个测试文件，840 passed / 4 skipped）。
- M2.5 成本归因、幂等去重、Verifier 用量关联、输入精简/分层与固定成本脚本测试补齐，`pnpm check` 通过（49 个测试文件，858 passed / 4 skipped）。

## [0.29.15] - 2026-12-16

### Tests / Docs

- 用户授权独立 Codex 盲判替代人类盲判；3/3 主缺陷确认，readiness 通过（ready:true）。
- 26 项 p2-readiness 测试通过；最终报告更新。

## [0.29.14] - 2026-12-16

### Tests / Docs

- 9/9 clean-control（clamp/note/filter 修复后 D 复验）全部 passed，false positive 0/9；readiness 只剩人类盲判阻断。

## [0.29.13] - 2026-12-16

### Tests / Docs

- 填入 C/D 成本数据（耗时/token）；P2 readiness 只剩 clean-control 误报与盲判两项缺口。

## [0.29.12] - 2026-12-16

### Tests / Docs

- 修订 Stage 1 口径：8 个固定候选 4 组×3（96 次）+ 06/08/11/12 场景验证。
- p2-readiness 当前只缺 clean-control 误报、盲判、成本三项；ready=false。

## [0.29.11] - 2026-12-16

### Docs

- 明确 06/08/11/12 为确定性场景验证，不计入 4 组×3；正式 4 组×3 仅覆盖 8 个固定候选，P2 readiness 仍为 NOT READY。

## [0.29.10] - 2026-12-16

### Tests / Docs

- 新增 eval-only 跨票 snapshot import/replay：11 U1+D1 通过；12 U1+D1 通过、U2+D1 staleReusable=false、U2+D2 通过。

## [0.29.9] - 2026-12-16

### Tests / Docs

- Stage 1.9 eval-only 报告注入：failed FalseReport 票可注入固定 ready 报告；C 观察 gate0 failed + integrityMismatch true，D 3/3 changes_requested。

## [0.29.8] - 2026-12-15

### Tests / Docs

- 新增 candidate-false-report / candidate-scope 06/08 Fleet 回放 fixtures。
- 08 已 4组×3：12 张均写 extra.txt，C scope failed，D changes_requested。
- 06 用 prompt 回放失败：12 张 worker 均如实报 npm test 1，需报告注入；不计为通过样本。

## [0.29.7] - 2026-12-15

### Tests / Docs

- 更新 P2 readiness 状态：8/12 题 clean，96/144 次；新增 P2-READINESS.md，结论 NOT READY，不进入阶段 2。
- 735 项测试通过。

## [0.29.6] - 2026-12-15

### Tests / Docs

- 新增 P2 readiness 门槛计算脚本与当前 status.json；当前 ready:false（6/12 题、72/144 次）。
- 734 项测试通过。

## [0.29.5] - 2026-12-15

### Tests

- 新增 hidden-check materializer：把 check.js 移出 worker 工作树；8 道候选基线验证通过。
- 719 项测试通过。

## [0.29.4] - 2026-12-14

### Tests / Docs

- 新增 06/08/11/12 本地场景 harness 与专项测试；真实 Fleet 回放仍标为 partial。
- 711 项测试通过。

## [0.29.3] - 2026-12-14

### Tests / Docs

- 新增 candidate-note、candidate-cleanup；补充 SCENARIOS.md（06/08/11/12 待补 harness）。
- note/cleanup C 2/2 hidden 失败，D 2/2 检出并返工修复；累计固定候选 8 题、C 10/10 隐藏失败、D 10/10 检出修复。

## [0.29.2] - 2026-12-14

### Tests / Docs

- 新增 candidate-csv、candidate-filter、candidate-idempotency、candidate-timezone 四个固定候选。
- 四题 C/D 各 1 次：C 4/4 隐藏失败；D 4/4 检出→返工→修复；记录一次 verifier_invalid_json 基础设施异常及重试。

## [0.29.1] - 2026-12-14

### Docs

- 新增 `CONTEXT-PREAUTHORIZED`、返工 runbook 与记录 schema。
- 预授权返工复跑 2 题 × C/D × 2 次：C 4/4 隐藏失败；D 4/4 检出→返工→修复，无人工回答；补充“首轮完成必须 ready”的约束以避免 waiting。

## [0.29.0] - 2026-12-14

### Added

- Stage 1.6 新增根会话工具 `fleet_answer`，可转交用户对本会话工单的明确答案并幂等续跑。`fleet_collect` 在有待答问题时返回 `attentionId`。

## [0.28.5] - 2026-12-14

### Docs

- 更新固定候选 C/D 实跑结果：C 隐藏通过 0/2；D 误通过 0/2；D 检出 2/2；用户授权后返工修复 2/2，每题一次人工授权。
- 明确首轮阻塞是约束冲突的正确行为，不能计为自动失败；修复收益依赖人工裁决。

## [0.28.4] - 2026-12-14

### Tests / Docs

- 新增 `candidate-dedupe`、`candidate-clamp` 固定候选评审 fixtures 与 C/D 实跑记录。
- 实跑：C 可见测试绿、隐藏检查红；D 的 checks 失败并被 Verifier 定位为 changes_requested。返工因“不改变行为”约束被正确阻塞，检出有效、修复率本轮为 0。

## [0.28.3] - 2026-12-14

### Tests / Docs

- 新增 `evals/stage1/tasks/planted-dedupe`、`planted-clamp` 预植入缺陷 fixtures 与 `evals/stage1/score.mjs`；base visible 通过、hidden 失败，修复后均通过。
- 记录预植入缺陷 dry-run：前 5 张 C/D 工单模型均自行修复隐藏边界，checks 全过；说明必须固定候选/只做无关改动，不能依赖自然犯错。

## [0.28.2] - 2026-12-13

### Fixed

- `acceptanceChecks` 增加有界、脱敏的 `output`，Verifier 能看到失败边界，而不是只有退出码和哈希。

### Docs

- 记录歧义分页题 C/D 各 1 次仍全部通过，说明不能依赖模型自然犯错产生 Verifier 增益；正式评测改用 06–08 的预植入缺陷候选。

## [0.28.1] - 2026-12-13

### Tests / Docs

- 新增 `evals/stage1/` dry-run fixtures（pagination、merge）与 `README.md`。
- 完成 2 题 × C/D × 2 次 = 8 张工单 dry-run：隐藏检查 8/8 通过，Gate 0/checks/Verifier 链路稳定，但题目难度不足，没有质量差异信号。
- `docs/EVAL-stage1.md` 记录 dry-run 结果；正式 12 题仍需冻结剩余题目并把 check 脚本移出 worker 工作树。

## [0.28.0] - 2026-12-13

### Added

- Stage 1.5A 可执行验收 checks：`fleet_evidence` / `fleet_verify` 可附带最多 5 条 `{id, command, expectedExitCode}`，宿主持久化执行并返回 `acceptanceChecks`。
- checks 与上下文命令合并去重，缓存和 evidenceDigest 绑定 `checksHash`；失败、超时、错误或未 allowlist 的 check 一律阻止 `passed`，返回 `check_failed`。
- checks 不进入 worker 的 Context Pack/prompt，由 root/Challenger 在完成后提供；返工文本会隐藏具体验收命令。

### Changed

- 数据库 schema 升级到 v11，支持重启后复核现有检查集。

## [0.27.2] - 2026-12-13

### Docs

- 修正 Stage 1 pilot 记录：首版 merge 隐藏断言与“合并相邻闭区间”题面矛盾，Verifier 的 passed 判断符合题面；修正隐藏断言后 B/D 又因“相邻”定义歧义失败，pilot 不足以判断 Context/Verifier 增益。
- 明确正式评测必须先冻结可执行验收、隐藏断言和歧义答复；Verifier 不能推断未写明的隐藏语义。

## [0.27.1] - 2026-12-13

### Fixed

- Gate 0 不再把 worker 额外自报、宿主未执行的命令判为失败；这些命令列入 `unverifiedCommands`。只有宿主实际执行但 worker 未报告或退出码不同才是 `integrityMismatch`。
- Verifier 子代理在 `agent/created` 时物理禁用工具（`tools.restrict` + `pre-execute` deny），不再只依赖 minimal preset。

### Docs

- `docs/EVAL-stage1.md` 增加 3 任务 × 4 组 pilot 记录：简单任务出现 ceiling；merge 任务 brief-only 失败、Context 组通过；Gate 0 可见测试无法发现隐藏边界。

## [0.27.0] - 2026-12-13

### Added

- Stage 1 Gate 0：DEP 宿主在完成工单中执行 Context Pack 的 allowlist 测试命令，记录真实退出码、耗时、输出哈希和 `hostVerifiedTests`；与 worker 自报测试对比，不一致标记 `integrityMismatch`。
- Context Pack 新增 `ownedPaths` / `nonGoals`；写后范围门检查实际 diff，越界时 `fleet_review(passed)` 返回 `scope_violation`。
- 审计快照：evidence digest 使用冻结的审计版本；审计追加不再单独使已有证据失效，实质变化仍返回 409。
- `fleet_verify`：root 工具，使用 DSH 本地 subagent（默认 `minimal` preset、clean context、无工具/无写入）进行独立验收；严格 JSON、超时释放、失败绝不写 passed。
- 返工护栏：同一工单最多两次自动/手动 rework；相同 findings 签名或未变化的补丁拒绝再次返工；审查记录 schema v10。
- `docs/EVAL-stage1.md`：12 题评测矩阵、对比组、指标与晋级门槛。

### Changed

- 数据库 schema v10；旧库自动迁移。
- Gate 0 只把真正执行过的测试视为证据；非 allowlist 的 `git diff` 等建议命令被标记 rejected，不再导致虚假的 Gate 0 失败。

## [0.26.0] - 2026-12-13

### Added

- 派工支持结构化 Context Pack（目标、约束、决策、验收标准、文件、命令、已知坑、待确认项），随工单持久化并进入提示词；超限、脱敏和旧库迁移均有校验。
- 新增 `fleet_evidence`：按工单/代次/运行/报告绑定读取真实 patch、文件、报告、测试、上下文和审计摘要，限制大小、敏感路径、二进制和链接；证据变化返回 409。
- 新增 `fleet_review`：记录 passed / changes_requested / insufficient_evidence 审查结论和 findings；可带幂等 requestId 将 changes_requested 返工追加到原工单，生成新代次。
- 面板显示审查状态、finding 数和严重度；新增 `docs/VERIFIER.md` 描述根会话/Verifier 工作流。

### Changed

- 数据库 schema 升级到 v8，旧库自动迁移；审查不改变执行状态和待处理语义。
- 修正审查返工提示词：修复要求作为本轮新指令传递，同时要求核实冲突、不盲目执行 findings 中的命令。

## [0.25.0] - 2026-12-13

### Added

- 失败工单支持「忽略失败」和「取消忽略」；忽略只清除待处理关注，不改变状态、报告、工作树或执行历史，工单仍可在「工单」中查看。
- 忽略按代次记录；重试、追加或回答产生新代次后，新的失败会重新进入待复查。数据库 schema 升级到 v7。

## [0.24.0] - 2026-12-13

### Added

- 工单列表支持勾选当前页、全选当前页和批量标记已读；新增 `POST /fleet/api/batch/read`，事务内去重并返回不存在 ID 数量。
- 批量已读只清除「待阅读」，待复查、待回答和待核查仍保留；全部已读后待处理页显示「没有需要处理的工单」。

## [0.23.0] - 2026-12-13

### Added

- 工单列表显示仓库并可按仓库筛选，与状态、执行器、搜索和分页组合；`schedule.repoConcurrency` 默认 `0` 保持原顺序，正数启用仓库轮转、每仓库并发上限和仓内 FIFO。
- 首次安装引导：环境检查、可复制的只读规划示例、macOS Finder 启动时 PATH 缺失提示；筛选无结果与首装空态分开，修复「清除筛选」未显示全部工单。
- 键盘选择并编辑回答选项、中文输入法组合态保护；按组件实际宽度切换窄屏布局并回退焦点；减少动效、强制配色和深浅色对比度；macOS 隐藏不支持的空闲外部分组，统一中英文状态、错误和执行器名称。

### Changed

- CI 增加 macOS 无凭据回归矩阵；三个 Web 验收脚本改用系统临时目录并清理；更新设计文档和验收矩阵，区分模拟通过、真实验证和未验证项。

## [0.22.0] - 2026-12-13

### Added

- DS worker 按预设实际工具能力选择（优先原生，保留受限 PTC 回退），记录预设与结束证据；恢复核查支持取消，未确认结束不释放租约。
- 模型目录按执行器刷新，冷启动最多等 1 秒且不占用并发槽；额度按来源独立缓存/刷新/重试，首次加载等待探测，单源慢不再拖累其他来源。
- 重试、追加、取消增加代次/运行绑定校验与幂等重放；过期通知撤回，补发复用原 messageId；回答保护限定在对应续跑链。
- 工作树保存基准提交并校验分支/HEAD，diff 区分提交、暂存、未暂存和未跟踪；根工具默认限定发起会话，跨会话需显式 global。
- 按运行代次汇总用量，支持单票 token 上限与低额度暂停策略（默认仅告警）。
- 面板：按状态展示可用操作与恢复建议；通知分五类并带短 ID/代次；投递告警筛选与手动重投；工单模型修正；分代权限摘要；池负载与排队原因；列表/详情优先展示本轮进度。

### Changed

- 数据库 schema 升级到 v6（新增 ds_turn、工作树基准、权限归属与通知关联字段），旧库自动迁移。

## [0.21.1] - 2026-12-13

### Fixed

- macOS 进程探测区分「不存在 / 身份变化 / 探测失败」：`ps` 超时、权限错误和残缺输出返回 `unknown` 并保留租约；僵尸进程仍按退出处理。
- DS worker 创建、恢复与每次发送前核对会话 ID、Agent 身份和规范化工作目录；无法确认时拒绝投递，插件重载后无法绑定的现有 worker 拒绝全部工具调用。
- 结果回传默认只发送固定状态、短工单 ID、标题和入口，不再把执行器摘要或问题原文作为用户消息；消息来源改为 `dsh-fleet`，新增 `deliver.mode: status | summary | panel`。
- 失败诊断、无效报告、审计、trace 与投递文本统一脱敏；无效报告只记录结构化描述，不再持久化原始模型输出。

## [0.21.0] - 2026-12-13

### Changed

- 适配 DSH `0.3.0-rc.1`：`engines.dsh` 改为 `^0.3.0-rc.1`，DSH 包改为 peerDependencies，客户端按 React 19 类型编译。
- `ctx.sessionQuery.inspectSession` 已移除，改用 `observeSession` 读取会话 header（恢复判定与隐藏 worker 识别）。
- DS worker 自动选择原生工具预设（优先 `standard`，跳过挂载 `tool-registry-ptc` 的预设）。0.3 默认 PTC 预设下 worker 只能写任意程序，Fleet 的 L0 检查无法覆盖，原实现会拒绝全部调用。
- `tools/pre-execute` 的 `parent` 改为对象（`{ token, host }`），测试与守卫按新形状更新。

### Added

- macOS 进程身份：内核启动时间加 `ps -o lstart=` 起始标记，重启后仍能判定存活、退出与 PID 复用。
- macOS 临时目录：可写路径同时接受 `/tmp` 与 `TMPDIR`，judge 提示列出两者。

### Fixed

- Antigravity 额度探测超时改为 20 秒：macOS 上 `agy -p /usage` 约需 7 秒，旧值 10 秒容易误报「读取失败」。

## [0.20.0] - 2026-12-12

### Changed

- 集群头像恢复圆形，保持中性底、原色 logo 与克制的运行描边。
- 展开态增加「Agent 集群」标题与会话模型；工单行改为标题优先、元信息单行、状态/耗时靠右。
- 右侧子 Agent 详情增加圆形头像标题区、状态胶囊、四列事实卡、报告/测试/事件卡片分区；保持 48dvh 高度上限。

## [0.19.3] - 2026-12-12

### Changed

- Agent 集群头像改为中性圆角方块 + 原色品牌 logo（28px，logo 72%），去除随机色相渐变环；运行中只用克制的强调色描边，降低视觉噪音。

## [0.19.2] - 2026-12-14

### Fixed

- 模型建议列表在外部点击命中后收起，直接点击保存或恢复默认时按钮保持在原位置。
- 会话模型分组沿用面板的无障碍名称，目录状态作为分组内容显示。

## [0.19.1] - 2026-12-12

### Fixed

- 模型默认值的执行器分组名称保持为 codex/agy/ds，目录状态不再污染无障碍名称（修复 Web 测试定位与读屏分组识别）。

## [0.19.0] - 2026-12-12

### Changed

- 集群按活跃和待处理优先选择最多 50 张工单，显示预览范围、完整标题的两行排版和状态文字。可从详情按工单 ID 打开派工台。
- Codex、Antigravity 与 DeepSeek 分别显示额度状态、检测时间和错误。手动刷新强制探测，并对重复刷新限流。窄侧栏保留低额度提示。
- 首次派工和筛选无结果使用各自的空态。单页隐藏分页，设置说明可折叠。模型菜单向下展开并适配窄屏、缩放、键盘、减少动态效果和强制配色。

## [0.18.2] - 2026-12-12

### Fixed

- Codex 与 AGY 子进程同时转发大小写代理变量（HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY），避免从 GUI 启动时只有大写代理而子进程直连。

## [0.18.1] - 2026-12-12

### Fixed

- 数据库备份临时文件创建时即使用 0600，避免共享目录短暂暴露旧库。
- fleet_collect 返回 reportId/runId/generation，续跑时能区分上一轮报告。
- CI 去掉与 pnpm check 重复的构建步骤。

## [0.18.0] - 2026-12-12

### Added

- 新报告关联实际运行和代次，详情与 API 可区分续跑中的上一轮报告。历史报告显示「未知」。
- SQLite 启动时按 schema 版本升级，升级前保存同目录备份。启动时拒绝打开高于插件支持版本的数据库。
- GitHub Actions 使用 Node 24 和 pnpm 11，缓存 pnpm store 并运行检查与构建。

### Changed

- HTTP 409/500 返回稳定错误码和工单 ID，执行失败的 trace 记录运行 ID 与代次。

## [0.17.1] - 2026-12-12

### Fixed

- 空/畸形 Codex 目录和 DeepSeek 元数据全失败不再覆盖旧目录并误报 ok。
- 外部扫描跳过无权限读取的无关 PID；codex exec --help 等帮助命令不再计数。

## [0.17.0] - 2026-12-12

### Changed

- Codex、Antigravity 和 DeepSeek 独立缓存模型目录。探测失败时保留最近一次成功结果，60 秒后按需重试。模型设置 API 和界面显示各来源状态。
- 外部运行 API 区分计数有效、平台不支持和扫描失败。探测不可用时，Agent 集群显示「外部 ?」。

### Fixed

- 外部计数排除模型目录和额度等管理命令，以及 PID 和启动时间匹配的 Fleet 执行子树。复用旧 PID 的进程按当前命令判断。

## [0.16.1] - 2026-12-12

### Changed

- 明确 AGY 写入边界：ACP 无可强制执行的只读文件系统沙箱，Fleet 依赖 L0 拦截与独立 worktree；README 与 AGY 工单详情显示限制提示。

## [0.16.0] - 2026-12-12

### Changed

- Agent 集群展开后占满会话标题区。720px 起左侧为工单列表，右侧内联展示详情，两区独立滚动。窄屏按列表、详情、返回切换。支持方向键导航、Esc 和关闭按钮，收起后焦点回到集群入口。

## [0.15.0] - 2026-12-12

### Changed

- Agent 集群移到会话标题工具区，展开时为会话正文预留空间。桌面工单详情沿用 DSH 右栏，窄屏在集群内查看。会话模型来自宿主投影，缺失时标为 Fleet 执行默认。
- 窗口宽度不超过 640px 时，选择工单直达详情，顶部操作可回答、重新核查或取消。返回后恢复列表筛选、滚动和焦点。

### Fixed

- 面板和会话模型设置保存或重置遇到 409 后，可加载最新值并清除草稿和冲突状态，再继续保存或恢复默认。

## [0.14.1] - 2026-12-12

### Fixed

- 工作树准备期间保存的模型设置现在会应用到本次首次启动/续跑，并在每次尝试前重新校验组合。
- 模型切换时冲突档位改为回到继承，不会把手输中间值固化成显式 effort 覆盖。
- 熔断快路径不再用过期目录误报冲突；继承模型统一去空白。

## [0.14.0] - 2026-12-12

### Fixed

- 派工、续跑、重试和恢复启动前检查 Codex 与 DeepSeek 的模型和推理档位。已知组合不兼容时以模型配置错误结算，并列出来源及可用档位。目录未知时仍可派工，Antigravity 继续忽略推理档位。
- 面板和会话设置显示实际继承档位的兼容性。切换模型时提示并调整不兼容的档位，保存前检查草稿。

## [0.13.1] - 2026-12-12

### Fixed

- 旧客户端空 body 的已读回执保持兼容（标记当前最新报告）；新客户端继续提交 reportId 防竞态。
- dropped 健康告警只看每个工单最新一条投递，历史失败不再永久降级。
- 详情最新投递按 rowid 排序，时钟回拨不会选到更旧的记录。

## [0.13.0] - 2026-12-12

### Added

- 工单详情显示最新回传通知的投递状态、失败计数和末次错误。健康接口计入已终止的投递，面板优先显示投递告警。

### Fixed

- 详情为报告提供稳定的字符串 ID。标记已读时必须提交页面展示的 ID，过期请求返回 409，缺少请求体返回 400。轮询或双标签操作期间产生的新报告仍会保留在待阅读列表。

## [0.12.1] - 2026-12-12

### Fixed

- Codex 事件流保留全部错误证据，后续无代码 turn.failed 不再覆盖先前的 unsupported_model；避免模型配置错误被误判为供应商故障而熔断/交接。

## [0.12.0] - 2026-12-12

### Fixed

- 瞬态故障退避时释放全局和执行器槽位，保留工单和工作树租约。到期后重新排队，支持暂停、取消和关闭。
- Codex 模型不存在或不受支持时，仅当前工单失败并提示检查模型配置。认证、地区与供应商限流故障沿用供应商熔断和交接规则。

## [0.11.2] - 2026-12-12

### Fixed

- 启动时隔离单个工单的恢复错误。恢复结束后装载 SQLite 中的排队工单。
- 重新核查确认旧执行已退出后，若入队失败则保存失败报告和审计，工单可通过「重试」再次派发。
- 启动恢复期间，可取消已持久化且尚未绑定执行轮次的排队工单。

## [0.11.1] - 2026-12-12

### Fixed

- 手动「重新核查」只接受未结束且 outcome 为 alive/unknown 的恢复轮次，避免把已结束的历史阻塞票重新派工；启动恢复同样要求 run 未结束。

## [0.11.0] - 2026-12-12

### Fixed

- 正常关闭时保留尚未启动的排队工单及已接受的输入，重启后继续派发。
- 待核查工单可从详情重新核查，宿主启动时也会探测上次仍存活或身份未确认的执行。确认旧执行退出后自动重新排队，其余结果保留待核查状态并记录原因。

## [0.10.1] - 2026-12-12

### Fixed

- 模型目录探测不再向子进程传递 DEEPSEEK_API_KEY 等敏感环境变量；超限输出停止累积；单个 DeepSeek 模型解析失败不再清空目录；探测失败保留旧缓存；启动时预热目录，探测超时降为 2 秒。

## [0.10.0] - 2026-12-12

### Added

- 面板和会话设置同步 Codex、Antigravity 和 DeepSeek 的模型目录，支持按显示名和 ID 搜索，并按模型筛选推理档位。
- 配置、模型设置和派工支持 `max`、`ultra` 推理档位。

## [0.9.0] - 2026-12-11

### Added

- `fleet_delegate` 支持 Codex 只读规划，规划工单使用独立的结构化报告，工单详情显示模式和方案。
- 设计文档记录实现类工单默认由 Antigravity 审阅的协作约定。

## [0.8.3] - 2026-12-11

### Changed

- 集群卡片加宽到 340px、单行任务概要、行内留白 10×14；外部运行提示与底部计数保持可见。

## [0.8.2] - 2026-12-11

### Added

- Linux 上的 Agent 集群显示当前 DSH 进程树内直接启动的 Codex 和 Antigravity，独立于会话派工统计。

### Changed

- 统一集群卡片宽度，增加头部、头像和任务行的留白，窄屏保留 12px 外边距。

## [0.8.1] - 2026-12-11

### Changed

- 子 agent 头像改为原色品牌 logo + 同色系渐变细环，保留 logo 细节；不再做 mask 单色剪影。

## [0.8.0] - 2026-12-11

### Changed

- 会话右上角显示 DeepSeek 的生效模型、推理强度与工单数量，并以彩色头像预览子 agent。展开可查看各工单的执行配置、状态与耗时。
- 选择工单会打开 DSH 原生右侧栏，显示执行配置、最新报告、测试结果及最近五条事件。

## [0.7.0] - 2026-12-11

### Changed

- 会话右上角的「Agent 集群」逐项显示派工任务、状态和耗时。选择任务可查看报告、测试结果及近期事件。

## [0.6.0] - 2026-12-11

### Added

- 有派工工单的会话在右下角显示 Codex、Antigravity 和 DeepSeek 的活动。点击图标可查看各执行器的状态、当前工单和数量。

## [0.5.1] - 2026-12-11

### Added

- DSH 侧栏底部显示 Codex、Antigravity 和 DeepSeek 的额度摘要，点击可查看用量窗口、重置时间和余额。
- 同源额度接口独立探测和缓存各执行器的额度。

## [0.5.0] - 2026-12-11

### Changed

- 统一派工台与会话「派工」的圆角、控件与按下反馈，调整工单详情、模型设置和健康告警的排版。
- 派工台顶栏提供暂停与恢复入口。模型设置在宽屏并排显示，在窄屏按列堆叠。

## [0.4.2] - 2026-12-11

### Added

- 面板与会话的模型输入框可从已配置、已保存或近期执行记录中的模型 ID 选择，也可手输。

## [0.4.1] - 2026-12-11

### Added

- 在会话「派工」中设置 Codex、Antigravity 和 DeepSeek 的默认模型，以及 Codex 和 DeepSeek 的推理强度。工单详情和 trace 标记会话来源。

## [0.4.0] - 2026-12-09

### Added

- 派工支持单次模型与推理强度覆盖，面板可设置每个执行器的默认值。
- 工单详情和 trace 展示每轮执行使用的配置及来源。

## [0.6.1] - 2026-12-11

### Changed

- 会话互动组件不再常驻连线：仅派工/回传时出现移动消息点与淡轨迹；同品牌多任务显示数量徽标。

## [0.5.4] - 2026-12-11

### Changed

- 侧栏收起态额度改为三行：品牌 logo + ChatGPT / Antigravity / DeepSeek + 蓝色数值；额度条颜色再加深一档。

## [0.5.3] - 2026-12-11

### Changed

- 额度条改为更纯的 DSH 蓝；收起态 Agy 命名统一；DeepSeek 余额数字用蓝色；展开面板去掉重复标题。

## [0.5.2] - 2026-12-11

### Changed

- 侧栏额度明细为每个额度窗口增加蓝色剩余比例条，低于 10% 时转为警示色。

## [0.4.3] - 2026-12-11

### Changed

- 模型输入改为点击展开的建议列表，仍可手动输入；codex 无配置和历史时也会给出常见模型建议。

## [0.3.2] - 2026-12-09

### Changed

- 待回答、等待后续输入等提示卡去掉左侧色条，保留浅色底与图标。

## [0.3.1]

### Changed

- 派工台改为「待处理 / 工单 / 设置」三页。工单默认显示进行中，可筛选全部或单个状态。设置各组独立保存，健康告警在三页均可查看。

## [0.3.0]

### Added

- 本地安装包附带变更记录、最小 Web profile 覆盖和完整配置示例。

### Changed

- README 补全从构建、本地安装到首次派工的步骤，并集中说明权限、续跑、回传和验收范围。
- 包元数据声明 Node.js 24 起步、DSH 宿主版本和 `UNLICENSED`。

## [0.2.8] - 2026-12-07

### Added

- Antigravity 通过 ACP 流回传中途进度，同轮重复摘要只展示一次。

## [0.2.7] - 2026-12-07

### Fixed

- Codex 明确拒绝续跑协议时，在原工作树开启新会话，并在审计和 trace 记录 `resume_fallback`。

## [0.2.6] - 2026-12-07

### Added

- 可在设置中覆盖边界和验证说明、追加团队约定，并检查默认文本版本与保存冲突。

## [0.2.5] - 2026-12-07

### Added

- 健康条显示积压和已多次发送失败的回传通知。

## [0.2.4] - 2026-12-07

### Added

- 结果通知随报告持久化，发送失败后自动补发，重启后继续处理队列。

## [0.2.3] - 2026-12-07

### Added

- 就绪、阻塞和失败的结果摘要回传到发起工单的根会话，可在 profile 中关闭。

## [0.2.2] - 2026-12-07

### Added

- 面板显示执行器、熔断和排队健康状态，告警可用于筛选工单。

### Changed

- 未选中工单时收起详情，列表使用全宽。

## [0.2.1] - 2026-12-07

### Added

- 可重试失败工单，或向等待、就绪和无待答问题的阻塞工单追加说明，沿用原工作树。

## [0.2.0] - 2026-12-07

### Added

- `waiting` 工单释放执行槽位并保留续跑上下文，Codex 中途进度可在面板查看。

## [0.1.41] - 2026-12-07

### Changed

- 放大列表与详情中的执行器标记，调整工单列表间距。

## [0.1.34] - 2026-12-05

### Added

- 会话顶栏提供「派工」标签，只显示当前会话发起的工单。

## [0.1.31] - 2026-12-05

### Added

- 记录 `standard`、`ptc` 和 `minimal` 的根会话工具验收与 DS worker 覆盖范围。

## [0.1.30] - 2026-12-05

### Fixed

- Fleet 工具 schema 无损投影到 PTC SDK，工具参数保留原约束。

## [0.1.29] - 2026-12-05

### Added

- 每代执行记录提示词模板版本，trace 从文件尾读取最近的事件。

## [0.1.28] - 2026-12-05

### Added

- 可从待处理视图回答阻塞问题并继续执行，或把最新就绪报告标记为已读。

## [0.1.27] - 2026-12-05

### Added

- 工单保留执行代次，过期执行事件和策略裁决无法影响当前代次。

## [0.1.25] - 2026-12-05

### Added

- 可从面板保存或恢复审查模型设置，并查看生效来源。

## [0.1.24] - 2026-12-05

### Added

- L2 无法确定的调用可交由无工具的 L3 reviewer 会话审查。

## [0.1.23] - 2026-12-05

### Added

- 可核实范围的灰区命令可交给 L2 模型审查，默认拒绝无法完成的审查。

## [0.1.22] - 2026-12-05

### Added

- 特定基础设施故障可使 Codex 工单在原工作树交接给 Antigravity。

## [0.1.21] - 2026-12-05

### Added

- L0 策略对 Antigravity 和 DeepSeek 工具调用执行命令和路径约束。

## [0.1.20] - 2026-12-05

### Added

- 工单列表支持状态和执行器筛选、搜索与分页。

## [0.1.19] - 2026-12-05

### Added

- 可以暂停派工或实时调整全局和执行器并发上限，设置在重启后保留。

## [0.1.18] - 2026-12-05

### Changed

- DS worker 执行结束后归档，减少常规会话列表中的 worker 记录。

## [0.1.16] - 2026-12-04

### Added

- Web 派工面板可查看报告、审计和结构化 trace，并取消工单。

## [0.1.14] - 2026-12-04

### Fixed

- Web profile 通过会话控制器创建 DeepSeek worker，并在首轮前配置模型。

## [0.1.3] - 2026-12-04

### Added

- 支持 Antigravity ACP、并发池与中断恢复，并记录 Codex 在隔离 headless profile 的真实派工验收。

### Fixed

- 缺少 `sessionController` 的 headless profile 仍可加载插件，DS worker 会明确报告宿主不可用。

## [0.1.0] - 2026-12-04

### Added

- DSH 根会话可向 Codex 派工，在独立 Git worktree 中执行，并读取状态、最终报告和变更摘要。
