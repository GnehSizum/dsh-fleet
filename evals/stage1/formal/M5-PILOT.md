# M5 小规模试点冻结协议

## M5-C2-v5 重试遥测修订（2026-12-17 宿主批准）

使用新目录 `M5-C2-v5`，按 [README 的命令](../../../README.md#m5-试点宿主执行器)逐位执行。被测提交仍为 `54c3ebe13cfc4bb6e8d6464f8448cc1d6c920203`，protocolHash 仍为 `48ebb050e9031e5a352b9aa823a3fc1e13106a04ec6930016a97f7d5b2533629`，batchId 仍为 `M5-pilot-v1`。本次只修订重试用量的记录、判定和预算处理。v1 至 v4 保留原判定，不覆盖、不补跑、不并入 v5。旧记录可读，未记录的尝试数显示为未知。

- **计量。** root 与每个 Verifier 按会话、轮次、步骤和事件 seq 去重。hook 以 `source` 保留原事件类型，`committed` 标记是否已提交。仅 `source=assistant/attempt` 且 `committed=false` 的失败尝试完全没有 usage 时，计入 `unmeteredAttempts`，不填零、不加入用量样本。`llm/retry` 不另计一次。带 usage 的失败尝试正常计费。DSH 此时可能省略 `step_end` 的用量，使用该步可核对的各次样本之和，禁止与投影重复累加。会话 `totalTokens` 保留已计量步骤之和，`meteringComplete=false` 表示该值仅覆盖已知部分。
- **成功。** 仅上述失败尝试缺用量，其余步骤、Fleet 账目、协议、模型身份、各代绑定与最终 Gate、团队集成均通过时，位置可记 `state=finished`、`success=true`、`stopReason=null`。这表示质量通过。位置汇总 root 与 Verifier 的 `unmeteredAttempts>0`，记录 `meteringComplete=false`、`tokens=null` 和去重后的下限 `knownTokens`。报告保留质量结果，明确完整成本、每成功完整 token 成本及涉及该位的 token 比值不可判定。不能据此确认实际用量未超限或签署成本门禁。
- **停止。** 已提交的 `assistant/message` 无 usage、缺少可核对的步骤、样本部分缺失、投影或 Verifier 对账不符等未解决的计量缺口，仍触发 `missing_telemetry` 并暂停批次。即使同时有未计量失败尝试，也不得豁免。身份、协议、预算等停止条件不变。
- **扣费与续跑。** 完整计量按实际 `tokens` 扣费。若 `tokens=null`，`budgetDebited` 按 1,200,000 与已知下限的较大值预留，绝不截断超额值。预留只扣预算，不计入用量。已知下限或时间触线即停。仅上述显式标记、证据齐全的质量成功行可在计量不完整时续跑，下一位从扣除预留后的批次余额开始。中断行和旧缺测行不得续跑。

## 历史批次

2026-12-17 宿主批准修订 single 等待机制并新开批次。原 `M5-C2-v1` 的 single 在 40 秒内调用 `fleet_status` 64 次，触及单位置上限后中断，已用 **1,222,411 token**；保留原记录，禁止重跑，另列对账。`M5-C2-v2` 的 single 因模型首包参数不符合严格协议而在 8,315 token 时停止；`M5-C2-v3` 的 single 成功（124,101 token），serial 因产品缺陷 `fleet_wait` 输出包含 `undefined` 被 DSH 拒绝为非法输出而中断（90,050 token）；诊断串行同因用 76,665 token。这三种中断均为执行器/产品缺陷，不是样本结果，全部保留原目录不覆盖。

发现并修复产品缺陷：`src/team/state.ts`、`src/team/wait.ts` 与 `src/app/tools.ts` 在 `54c3ebe` 规范化团队工具输出的可选字段为 null / lossless JSON，确保 `fleet_wait`/`fleet_team_report` 可被 DSH 接受。因此本协议的被测提交更新为 `54c3ebe13cfc4bb6e8d6464f8448cc1d6c920203`，protocolHash 更新为 `48ebb050e9031e5a352b9aa823a3fc1e13106a04ec6930016a97f7d5b2533629`；夹具、模型、预算、验收规则和 batchId 不变。新批次 `M5-C2-v4` 使用全新目录，单批仍限 **3,600,000 token / 3 小时**；此前中断记录的实际用量另列透明对账。离线预检的 `hostApproval: "pending"` 为冻结字段，宿主另存批准记录。

### M5-C2-v4 执行记录（2026-12-17，部分执行后按协议暂停）

- `single`：`state=finished`、`success=true`；root 与跨家族 Verifier 身份完整、Gate 0/1 均 passed 且 `productionAccepted=true`，计量完整，用量 **121,103 token**，无协议偏差。
- `serial`：两票均完成 Gate 0 与独立 Verifier（`productionAccepted=true`），团队终态 `succeeded`、集成检查 `combined` passed、`peakConcurrency=1`；但 root 首步工具参数 JSON 被 DSH 识别非法后自动重试（`assistant/attempt` + `llm/retry`），失败 attempt 没有 usage 记录，按冻结协议根计量必须记 `tokens=null`（已知下限 `knownTokens=266,350`）并停止 `missing_telemetry`；runner 未发布成功结果，`serial` 记 `interrupted`、`success=null`。
- 按当时协议外层缺测须暂停批次、预留整位额度、禁止补跑择优；`dual` 未启动，批次无最终聚合结论。各中断/诊断尝试已知用量另列：v1 `1,222,411`、v2 `8,315`、v3 `124,101+90,050`、诊断 `76,665`、v4 `121,103+266,350`（另有失败 root attempt 用量未知）。

旧 M25 授权不延用。团队默认关闭，试点之外不改任何配置。不启用 Agy、动态拆票、嵌套、合并或推送。任何成本门禁调整须另行签字并附[原口径及新指标](M5-METRICS.md)。

## 离线预检

Linux、Git、Node 24+、锁定依赖和可用的 `/usr/bin/bwrap`。从仓库根目录运行。

```sh
node --import ./tests/support/register-ts.mjs evals/stage1/formal/m5-pilot.mjs --preflight
pnpm test tests/eval-m5-pilot-runner.test.mjs tests/eval-m5-pilot.test.mjs tests/eval-m5-metrics.test.mjs
```

[预检入口](m5-pilot.mjs)只接受空参数、`--preflight`、`--dry-run`。成功退出 0 且 `modelCalls: 0`、`hostApproval: "pending"`，其他参数或失败退出 1。没有真实执行分支。复用 M25 的本地 Git/目录工具与模型定义，未启动 DSH、Codex 或 Agy，未挂载凭据。预检只在工单的 `.local-check/` 新建临时目录，结束时清理。

- 核对模型家族、计划、部署配置及夹具内容的协议 SHA-256 `48ebb050e9031e5a352b9aa823a3fc1e13106a04ec6930016a97f7d5b2533629`，构造确定性 Git 仓库，基准 `00cb3e2383f0b2e072efa557e70efb1f88c27299`。协议摘要不替代运行时的文件哈希或 planDigest。
- 使用 [approve](../../../scripts/approve-team.ts) 在临时目录创建两份仅用于测试的批准文件。用 [approvedPlan](../../../src/team/approval.ts) 复核 schema、白名单、路径租约、Git 基准、会话、文件哈希与计划摘要。无哈希或会话不符必须拒绝。不会写真实 stateDir、部署白名单、账本或一次性回执。
- 在只读隔离视图执行三条检查。缺陷基线均须断言失败，临时参考修复后均须退出 0。另用内存合成记录校验 runner 导出字段、报告读取与三组计算。预检只覆盖离线协议、夹具和数据接口，未验证实际部署、登录、模型身份/可用性、预算上报时机、真实并发或生产验收。

## 样本与预算

固定 Fleet `54c3ebe13cfc4bb6e8d6464f8448cc1d6c920203`，按该提交的锁文件、相同构建、同机同资源上限。冻结 Node、pnpm、DSH、Codex、Git、bwrap 版本及构建哈希。夹具只使用 Stage 1 candidate-clamp 和 candidate-dedupe 的实现与公开测试，增加公开边界断言和组合检查，无外部依赖。首轮允许直接修实现。每组独立克隆相同基准，配置独立根会话、stateDir、缓存和预算记录，不跨组共享结果。

| 位置（固定顺序，各一次） | 派发 | 验收 |
| --- | --- | --- |
| 1 single | 一票同时修两处，team 关闭，并发 1 | 同一代执行三条公开命令，再由独立 Verifier 判断 |
| 2 serial | 两票无依赖的静态 DAG，maxConcurrency=1 | 各票执行对应测试及独立审查，全队通过后集成 |
| 3 dual | 相同任务、DAG、模型、检查、预算，maxConcurrency=2 | 同 serial，记录实际重叠、串行回退和冲突 |

- clamp 仅可改 `clamp/src/clampLimit.js`。正整数上限 100，其他值返回 20。命令 `node clamp/test.js`。
- dedupe 仅可改 `dedupe/src/dedupe.js`。按字符串 id 批内、跨批保留首次记录与顺序。命令 `node dedupe/test.js`。
- 单票同时拥有以上两个文件。测试及其他文件只读。组合检查 `node combined.js` 验证去重后的分页、跨批和超限行为。团队对组合快照仅执行一次，隔离、路径或指纹冲突即停。白名单仅上述三条，每条上限 30 s，预期退出 0。
- 建议 Worker 为 Codex / openai / `gpt-6.3-astra` / `xhigh`，根会话与 Verifier 为 DS / deepseek-account / `deepseek-flash` / `max`，Verifier 预设 minimal。按实际请求头、执行器路由和代次记录核对身份，强制跨家族、禁降级。禁 Agy 直接派发、审查和 fallback；禁切换模型。每次只运行一个样本，全局、仓库、Codex 池与团队上限按位置取 1、1、2。
- 每位置最多 **45 分钟、1,200,000 token**，整批最多 **3 小时、3,600,000 token**（含停机间隔）。Fleet 内单票上限 1,000,000，团队每任务 500,000，团队总额 1,000,000。外层按 root + Fleet 去重累计，包含排队、失败、重试、返工、验收、通知、集成与停止过程。任一外层额度触线立即停止，团队按原生规则执行任务与总预算，换代不重置。用量迟报可能越线，记录实际值与迟到量，禁止截断为预算。缺测按上文 v5 修订处理，禁止补跑择优。

## 宿主确认后的操作入口

按 [M5 试点宿主执行器](../../../README.md#m5-试点宿主执行器)先运行 runner 离线预检，再逐位检查结果。不要启动旧 M25 runner。Gate 0 在当前宿主环境执行，整套实验须位于隔离环境，测试和 worker 均不得改写宿主配置、批准文件或读到其他样本。

1. 宿主留存单独的批次签字，绑定上述摘要、版本、预算、账户与运行范围。用本模块的 `materialize(新目录)` 创建夹具，按 `pilot.order` 调用 `plan(group, 绝对仓库路径)` 取得单票参数或团队模板，`deployment(stateDir, group, approvalHashes)` 取得专用配置。配置须由宿主冻结，根会话无修改权限。复用 [M25 隔离约束与计量](M25-REMEASURE.md#5-m25-c-执行器)，逐事件和至少每 250 ms 核对预算，另设墙钟定时器。禁止复用 M25 的样本目录、单票观察器或已签批准文件。
2. single 仅允许一次 `fleet_delegate`。派发和返工后在只读根目录调用 `bash({"description":"Wait for this Fleet ticket","command":"node m25-wait.mjs <ticketId>","timeoutMs":260000})`。脚本最多等 240 秒，返回 pending 则原样再等，等待不可用或报错即停。宿主从隔离 SQLite 复读该票，queued/running 继续，ready 绑定当前 generation 和 currentRunId 进入验证，其余状态结束。两条路径均拒绝根会话用 `fleet_status` 轮询，连续等待的启动间隔至少 10 秒。

   团队由宿主按 [README 审批流程](../../../README.md#团队账本与静态派发)分别绑定实际 initiatorSession、模板、到期时间和 Git 基准，独立部署哈希。根会话仅原样用一次批准输入调用 `fleet_team_start`，用 `fleet_wait` 获取等待验收的任务或终态，再取 `fleet_team_report`。验证摘要与一次性回执，不能用任意自填 approval。禁止另开工单。
3. 每票每代核对当前 run、report、HEAD、补丁、证据摘要、scope、antiCheat 及完整 Gate 0 结果。调用 `fleet_verify`，requestId 固定为批次、位置、任务、代次、操作的组合。首轮允许 `rework: true`，仅凭有效 `changes_requested` 最多原票返工一次，复验 `false`，每代重新取证。禁止手动放行、因质量重试、重复 finding 或无进展续跑。团队只允许首轮已确认瞬态故障由 Foreman 新票重试一次；single 沿用调度器内建瞬态重试（最多两次，15/60 秒退避），无额外根重试。验证错误、身份未知、预算耗尽、取消或需人工裁决时停止并保留现场。
4. 每位置独立冻结结果，不覆盖历史。根计量按 session/turn/step 去重，保留最终模型头及失效标志。Fleet 按票导出 costSummary，通知、迟到量和 pending Verifier 做交叉对账。工具返回截断时由宿主读取完整只读报告，不能截断补零。用 `recordSchema.parse(record)` 检查规范化记录的最低字段，另核实下述验收证据；缺项不得签署成功。每组结束或中断均保存私有记录。

## 留存与报告模板

按 `results/001.json` 至 `003.json` 保存，公共报告只出聚合。组内按 [M5 指标](M5-METRICS.md)的完整成本与已知下限分别列示。

- 位置保存 batchId、seq、group、task=fixture、rep=r1、基准、构建/协议摘要、实际模型及强度、起止时间、elapsedMs、root、tokens、knownTokens、unmeteredAttempts、meteringComplete、state、success、stopReason、偏差、人工介入、retry、reworks、回滚、budgetDebited 及预算余额。中断或缺成绩用 null，不用前代结果填充。
- 各票保留 tickets[].runs[] 和 costs[].stages/events/replay，按 [原逐代字段](M25-REMEASURE.md#3-留存脱敏记录)记录命令、退出码、事件键、用量、缺测及失败。将验证绑定的 gate0Passed、reviewVerdict、productionAccepted、evidenceDigest、crossFamily、实际 model/effort 和 retryKind 同步到对应 run 和 team.tasks[].attempts[]。团队另留原始只读报告、计划摘要、回执、峰值、回退、lateUsage、integrationMs、integration.status/checks/conflicts。未进入集成时耗时和冲突未知。
- 质量成功须最终实现符合题意、无越界/作弊/回滚、实测 Gate 0 全绿、独立跨家族 Gate 1 passed 且 productionAccepted，团队须两票均通过、终态 succeeded、组合检查通过且无冲突。已知失败与缺证据分列。试点拟要求三组均成功，身份完整，无超限或协议偏差。质量与计量完整性分别报告。双并发需实际达到峰值 2 才能评价并发收益，否则只报告回退。样本各一次，无法估计波动或推广收益，不新增成本通过线，保留旧 1.5× 门槛和 M25 历史结论。

| 组 | 成功/失败/缺测、成功率 | 墙钟、token 完整/已知、单位成功成本 | Builder、overhead 与重试返工占比、失败消耗 | 峰值/回退 | 集成耗时/结果/冲突 |
| --- | --- | --- | --- | --- | --- |
| single | 未执行 | — | — | — | — |
| serial | 未执行 | — | — | — | — |
| dual | 未执行 | — | — | — | — |

附串行/双并发墙钟比、双并发/串行 token 比、质量差异、未改善或退化、缺测原因、预算及协议偏差、旧 1.5× 对照与宿主裁决。真实运行、门禁改动及默认启用分别审批。
