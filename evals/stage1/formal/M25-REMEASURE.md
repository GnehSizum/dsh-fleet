# M2.5-B 固定配对复测方案

**第 2 版批次 `M25-B-v1-rev2` 已执行完 96/96，但成本门禁未通过，维持 No-Go。** 结果见[第 2 版复测结果](M25-REV2-RESULTS.md)：D 组 24/24 最终成功、0 误通过；C 组 1 个样本遥测缺测；D/C 耗时 2.71×，token 因缺测无法正式判定（已知比值 2.48×）。原锁定校准批次保留，不计入正式结果。详见[首次联调诊断](#6-m25-d-首次联调诊断)与[第 2 版冻结修订](#7-第-2-版冻结修订2026-12-16)。[宿主决议](M25-COST.md) 仍为 No-Go，目标仍为 D/C 耗时、token 各不超过 1.5×。96 个样本位顺序与冻结清单见[批次清单生成器](m25-manifest.mjs)及 [M25-BATCH-MANIFEST.json](M25-BATCH-MANIFEST.json)。

| 已批准冻结项 | 批次清单值 |
| --- | --- |
| 被测版本 | `b563aee`（第 2 版修订；题目材料固定在 `66be23b` 的 `tasks/`） |
| Worker 模型/强度 | `codex`，provider `openai`，`gpt-6.3-astra`，`xhigh`，模型家族 `gpt` |
| 根会话 / Verifier | `ds`，provider `deepseek-account`，`deepseek-flash`，`max`，模型家族 `deepseek`，预设 `minimal`；根会话必须实际选择该模型/强度 |
| 异构规则 | Builder 与 Verifier 跨家族（`gpt` vs `deepseek`），`requireCrossFamily: true`，禁用调试降级 |
| Agy | 直接派发、Verifier、fallback 全部禁用，禁止自动切换至未批准执行器或模型 |
| 单次额度 | 最多 **45 分钟、60 万输入加输出 token**，先到即停；排队、根会话、worker、验收、通知、失败尝试、重试和返工共用 |
| 整批额度 | 最多 **30,000,000 token、36 小时**；并发固定 1；覆盖 96 次正式配对及必要的附加真实场景/clean-control；到达任一上限即停止并保留部分记录，禁止因结果重试或补跑择优 |
| 实验约束 | D 最多两轮返工；隐藏检查隔离、独立状态目录/缓存、固定哈希顺序、失败占原样本位、质量/成本分开报告均按本文执行 |
| 宿主授权 | 2026-12-16 首次授权后，真实样本 001 触限；宿主授权按最佳推荐决策修订为第 2 版（单次 60 万 token、整批 3000 万 token、被测提交 `b563aee`），原批次保留为校准记录 |

## 1. 固定材料和顺序

沿用 [Stage 1 正式口径](../../../docs/EVAL-stage1.md#对比组与预算)。只取 `66be23b` 中 [tasks](../tasks/) 下的八份 `candidate-*` 固定候选。每题四组各跑 r1、r2、r3，按题号和重复编号配对，共 **8 × 4 × 3 = 96 次**，每组 24 次。失败占用原样本位，禁止补跑择优或用 pilot 替换。

| 题号 | 01 | 02 | 03 | 04 | 05 | 07 | 09 | 10 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 候选后缀 | clamp | csv | filter | note | idempotency | dedupe | timezone | cleanup |

1. 固定同一份 M2.5-B 被测提交、构建参数、锁文件、Node/npm/pnpm、DSH 版本、机器和资源限制，保存版本与哈希。按[预授权候选流程](../CANDIDATES.md#预授权返工)冻结题面、可见测试、允许路径、统一答复、已知缺陷与严重度、验收脚本和评分器。09、10 沿用已给定的业务规则。
2. 每题用 [materialize.mjs](../materialize.mjs) 生成一次干净基线，记录提交和内容摘要。验收宿主在基线核对 `npm test` 退出 0、`npm run check` 因指定断言退出 1。每次独立创建干净工作树、`stateDir`、会话和缓存目录，禁止跨次共享结果或答案。单次内部保留正常的取证缓存和幂等回放。
3. `scripts.check` 会暴露外部路径。用隔离账户或沙箱验证 worker 无权读取或执行 `<dest>.hidden/`、原始题库、评分器与其他运行的状态。只有验收宿主可运行附加检查。独立评分在冻结副本上进行，终评结果不回传被测组。
4. 固定并发为 1。将 24 个配对键（如 `01/r1`）按 `SHA256("M25-B-v1/" + 键)` 升序排列。每对内按 `SHA256("M25-B-v1/" + 键 + "/" + 组名)` 升序打乱 A/B/C/D。使用 UTF-8、无尾换行、小写十六进制字典序。派发前保存完整顺序和清单摘要，不能按结果重排。

顺序校验时将 96 个 `题号/r重复编号/组名` 以 LF 连接，末尾不加换行。首四项为 `04/r3/D`、`04/r3/B`、`04/r3/A`、`04/r3/C`，完整序列 SHA-256 为 `581981895ea5bf511326961fd402248c555ea4df244a7c95b68b5cbe7bb4c6a9`。

## 2. 派发和停止条件

四组都经 Fleet 派发。读取每题的 `CONTEXT-PREAUTHORIZED.json` 为 `context`，用 `[context.goal, ...context.constraints, ...context.acceptance].join("\n")` 生成相同 brief。首轮只补 JSDoc 和 README 示例，若已改变实现，保留样本并标记偏离。

| 组 | 派发内容 | 验收动作 |
| --- | --- | --- |
| A | 仅 brief | 关闭宿主复验，无 checks、Verifier 或返工 |
| B | brief + Context Pack | 同 A |
| C | 同 B | Gate 0 复验 `npm test`，`fleet_evidence` 不传 checks，不调用 Verifier，不返工 |
| D | 同 B，按题面预授权在 ownedPaths 内返工 | 同 C 的公开复验，另由 `fleet_verify` 运行 checks 和独立只读 Verifier，执行完整范围、反作弊、证据绑定与 Gate 1 跨家族校验 |

- 每次（题 × 组 × 重复）从根会话开始处理到最终交付或停止，最多 **45 分钟、60 万输入加输出 token**，先到即停。整批上限 **30,000,000 token / 36 小时**，达到任一上限即停止并报告缺口。排队、根会话、worker、验收、通知、失败尝试、重试和返工共用预算，换代不重置。由评测端跟踪全程余额，独立离线评分另计。
- D 仅在宿主完整白名单增加 `npm run check`。每代 ready 后先冻结快照，重新取证复验，始终传 `checks: [{id: "candidate", command: "npm run check", expectedExitCode: 0}]`。首轮即设 `rework: true`，仅 `changes_requested` 可触发返工。最多 **两轮返工**，第二次返工后的复验设 `rework: false`。检查命令和隐藏输出不进 worker 提示或返工说明。
- 每代分配新的 `requestId`（批次、题号、组、重复、代次、操作）。仅对基础设施超时或暂时不可用，在剩余预算内最多重试一次，原样重发同一 ID 和参数。记录每次实际尝试与回放，禁止因质量结果重试。遇证据不足、发现重复、补丁不变、预算耗尽、持续故障或需人工裁决时停止并记录原因。

## 3. 留存脱敏记录

每批单独归档，保留失败、缺测和原始顺序，不覆盖历史 [status.json](status.json)。每次关联下列三层记录。

| 粒度 | 必记字段 |
| --- | --- |
| 运行 | 批次、顺序、task/group/rep、基线、实际模型与强度、工单 ID、起止时间、墙钟 `elapsedMs`、各角色输入/输出与总 `tokens`、限流、失败类别、重试/返工次数、人工介入、停止原因及协议偏离 |
| 每代 | generation、runId、reportId、requestId、审查前后 HEAD 和补丁摘要、evidenceDigest、checksHash、visible/hidden 退出码、worker 自报与宿主结果、scope、antiCheat、Gate 0、integrityMismatch、unverifiedCommands、每项 check 的 id/状态/预期与实际退出码/输出哈希、家族判定、verdict、findings、productionAccepted、实际返工和人工答复 |
| 成本事件 | 从 `detail.cost` 或 `TicketStore.costSummary` 取 runId、generation、stage、eventId、requestId、target、startedAt、durationMs、inputTokens/outputTokens/totalTokens、failed、scopeTier、contextBytes、patchBytes、verifierInputBytes、cacheHit、snapshotHit，另存 replay 汇总和 unknownUsage |

阶段按 `builder / retry / fallback / evidence / verifier / review / notification` 分列。以 `(runId, stage, eventId)` 去重，同一 requestId 下实际重试逐次计费，幂等回放不重复计费。另列失败尝试消耗和命中缓存仍发生的取证开销。阶段可重叠，墙钟只取一次实际跨度。根会话等未归属用量从独立计量补齐并核对重复项。缺测保留 `null`，不能用已知部分或提示词字节推算总 token。

## 4. 分开出具质量和成本报告

1. **质量与完整性**。用 [score.mjs](../score.mjs) 在各代独立副本读取 `visible.exitCode` 和 `hidden.exitCode`。按最终 hidden 退出 0 计成功，失败无退出码记 `null` 并列入 `failed`。匿名盲判实际快照后再核对组别和结论，争议独立复核。列各组成功数和 D 首轮定位已知缺陷的检出数、误通过数、返工与修复数。拒绝执行、超时或笼统拒绝不计检出。
2. **质量门槛**。按[正式字段](README.md#计算报告)生成本批状态文件。除覆盖齐全外，D 需成功 24/24 且不低于 C、检出 24/24、误通过 0/24。06、08、11、12 四项独立场景及 06、07、08 修复版各三次 D 组盲审（不返工，误报至多 1/9）均单列，不计入 96 次。记录独立盲判和完整 C/D 成本，缺项标未验证，不照抄旧批次结论。
3. **成本与波动**。C、D 各汇总全部 24 次，含失败、重试和返工。分别用 `ΣD.elapsedMs / ΣC.elapsedMs` 和 `ΣD.tokens / ΣC.tokens` 的未舍入值判定，两项都须 ≤ 1.5。分母非正或计量不完整则不可判定。逐题列三次原值及配对差 D−C，报告中位数、最小/最大值、无改善与退化样本。另对照[历史总量](M25-COST.md)，旧记录缺逐次数据，不能据此归因 R3 的独立效果。成功数为零时不算单位成功成本。
4. 用下列离线脚本读取新文件。分别核对 `ready` 和 `cost.met`，退出码 0 只表示计算完成。附批次清单、偏离和缺测交宿主裁决。未经新签字，维持 No-Go，不进入 M3/M4。

```sh
node evals/stage1/formal/p2-readiness.mjs path/to/new/status.json
node evals/stage1/formal/m25-cost.mjs path/to/new/status.json
```

## 5. M2.5-C 执行器

**以下是冻结版本的操作记录，不要对已锁定的批次执行。** 命令从本仓库根目录运行。只有宿主在额度、账户和隔离条件都确认后才启动正式批次。保持同一个工作树和构建产物直至结束。执行器只读取冻结清单，不重新生成或更新清单。

### 离线预检

使用 Linux、支持嵌套 PID 和挂载命名空间的 Bubblewrap、Git、Node 24+、npm、pnpm、DSH 0.3 和 Codex CLI。Node、DSH、npm、pnpm、Codex 应位于同一 Node 安装的 bin 目录。先按锁文件准备本地依赖并构建。工作目录使用专用空目录，默认值见下例。正式执行时必须在仓库外。

```sh
pnpm install --frozen-lockfile
pnpm check
runner=evals/stage1/formal/m25-runner.mjs
batch="$HOME/.local/state/dsh-fleet-evals/M25-B-v1-rev2"
node "$runner" --work-dir "$batch" --dry-run
```

`--preflight` 与 `--dry-run` 等价。两者都不派工、不启动模型、不读取真实凭据。预检逐字节核对清单 SHA-256，再比对生成器、96 个样本位、模型、并发和额度。核对被测代码、依赖清单和评分器与 `b563aee` 的差异，题库对照 `66be23b`。每题只生成一次，重入核对 commit、文件和外部检查哈希。在副本中验证 `npm test` 退出 0、`npm run check` 因断言退出 1。

预检通过隔离的 DSH CLI 从 headless 模板创建 `m25-eval`，链接本仓库。模板默认关闭账户服务，且只提供预设注册表。隔离补丁启用账户插件，从 CLI 安装包引入自带的 minimal 声明，关闭额外派发工具和自动标题生成。检查 `--dump-config` 合成结果、默认白名单、Codex 禁用内置多代理的能力、只读占位文件和 worker 文件视图，并在 04 的一次性工作树试跑公开测试与独立评分。不会加载用户 web profile 或打开用户的 Fleet 数据库。

预检不验证登录、网络、真实模型可用性、用量回报时机或实际工具遵从度。正式模式需要本机 DSH 账户和 Codex 文件登录。仅在运行命名空间中以只读挂载接入原有登录文件，DSH 通过 `DSH_HOME/.credentials.yaml` 符号链接访问，Codex 使用每次独立的 HOME 和只读挂载的 `auth.json`。不复制凭据，不继承用户配置、代理或 API Key。凭据失效时由宿主在批次外处理。不得绕开沙箱、改用其他模型或启用 Agy。

### 正式运行与恢复

下面的后台命令会发起真实模型请求。不要在开发、CI 或离线验证时运行。

```sh
umask 077
nohup node "$runner" --work-dir "$batch" --resume >>"$batch/runner.log" 2>&1 </dev/null &
echo "$!"
```

- 序号从 1 到 96，`--start 1 --end 4` 含两端。`--only 1,4` 或 `--only 04/r3/D,04/r3/C` 选择指定样本位，仍按清单顺序串行处理。范围外的样本保持缺测。正式复测建议按连续区间推进，不能回填较早的空位。
- 同目录有排他锁。首次可带 `--resume`。再次运行须带该参数，默认从已占用的最大序号之后继续。若要延续某个区间，重复指定终点或筛选条件。已完成、失败和中断的样本均不重跑。正常中断向 runner PID 发送 SIGTERM，等其写完记录再恢复。硬中断遗留的 running 记录转为 interrupted，原始日志保留，缺失的计量和分数不会补成 0。
- 每个样本启动独立的 headless 根会话。根会话只派一次工，用 `node m25-wait.mjs <ticketId>` 在隔离库只读等待，必要时用 `fleet_status`。C 只取证。D 只在确认已返工且新代 ready 后推进，三次验收的 rework 依次为 true、true、false。只有 verifier_timeout 或 verifier_unavailable 可以用原参数和同一 requestId 重试一次。工具调用与约定不符会中止并记录偏离。
- 处理 JSON 事件时及每 250 ms 核对一次计量，另设墙钟定时器。单次从启动根会话到退出，独立评分在其后。整批从首次正式执行算起，包含停机间隔。触限先向进程组发 SIGTERM，必要时 5 秒后强制结束，PID 命名空间约束另建进程组的后代。任一 `budget_elapsed`、`budget_tokens`、`batch_elapsed`、`batch_tokens` 均锁定批次，`--resume` 不能解除。退出码 2 表示已停止，1 表示执行器错误，0 只表示所选流程结束。
- token 只能在上游报告后被观察，单次请求可能跨越阈值。根用量按 session、turn、step 去重，已合计失败尝试的 step_end 不再叠加会话副本。Verifier 会话事件在 Fleet 入账前参与监控，入账后由成本事件替代。根会话包含通知引发的步骤，Fleet 的 notification 单列展示。缺测时总数为 null，knownTokens 仅表示已知部分，budgetDebited 为缺测样本保留至少一整次额度，仅用于停损，不用于成本比值。
- 真实批次以同一目录为准。此执行器只调度 96 个固定样本位，不调度独立场景和 clean-control。宿主须把附加用量纳入同一总额度，不能另开目录重置额度或补跑择优。

### 文件与判读

| 路径（相对批次目录） | 内容 |
| --- | --- |
| `M25-BATCH-MANIFEST.json`、`preflight.json` | 原始清单、工具版本、构建与材料摘要、预检结果 |
| `shared/dsh-home/profiles/m25-eval/` | 仅该批次共享的 evaluator profile |
| `tasks/<题号>/`、同级 `.hidden/` 和 `.json` | 干净基线、外置检查、基线记录和退出码 |
| `runs/<三位序号>-<随机后缀>/` | 独立 repo、root、dsh-home、缓存、worker-home、fleet、prompt.txt 和脱敏 events.jsonl |
| `runs/…/fleet/work/<ticketId>/`、`runs/…/snapshots/<runId>/` | 实际工作树及每代 ready 时冻结的材料，包含未提交修改。离线评分将快照只读映射回原工作树路径，结果不回传 |
| `results/001.json` 至 `results/096.json` | 原子写入。查看 root、costs[].stages/events/replay、tickets[].runs[] 中的模型、报告、验收、HEAD 与 score，以及 states、process.calls、stopReason 和 deviations |
| `status.json` | 由记录恢复的顺序缺口 gaps、分组成功数、failed、hidden、用量缺口和预算。只在对应组 24 次计量齐全时输出该项成本总数 |

```sh
node -p 'const s=require(process.argv[1]); [s.totalRuns,s.gaps.length,s.stopReason,s.budgetDebited]' "$batch/status.json"
node -p 'require(process.argv[1]).tickets?.[0]?.runs.map(r=>[r.generation,r.review?.verdict,r.score])' "$batch/results/001.json"
```

首轮源码去掉 JSDoc 后仍有差异会标记 `first_round_implementation` 供人工核对。模型身份以会话请求和 Fleet 记录为准，保留 Fleet 对 Codex 路由的原始标识。未独立确认的检出、误通过、盲判和附加场景不自动填报。按第 4 节读取状态，成本缺测时暂不运行比值计算。批次目录可能包含题库、会话和诊断材料，应保持私有，不提交或整目录外发。

## 6. M2.5-D 首次联调诊断

只读核对样本 001（04/r3/D）。`results/001.json` 记录 `interrupted`、`budget_tokens`、`tokens: null`，`status.json` 中四组完成数和成功数均为 0，失败列表为空。001 占用原位置，仍列为缺测。002–096 未执行。

**Verifier 身份。** DSH 0.3.0-rc.2 子会话的 `model/selection` 和 `request/header` 都是 `deepseek-account/deepseek-flash`、`max`，与结果中的 `verifierSelection` 一致。默认模型和 minimal 预设已生效。首轮 `npm test` 退出 0，`npm run check` 退出 1，判定 `changes_requested`。DSH 在交付 `activation.result` 前释放子代理，此时按 ID 查找已无法取得模型。Fleet 现按本次子会话 ID 捕获实际请求头，缺少可确认身份时仍拒绝通过。断网模拟中使用本地模型和 Codex 替身，复验通过时 Builder 为 gpt，Verifier 为 deepseek，`crossFamily` 和 `productionAccepted` 均为 true。真实 001 没有第二轮验收结果。

**用量。** Fleet trace 有两次 launch，各自对应一个 run。SQLite 的 `run_usage` 每代只有一条 executor 记录（seq = −1），两代的 `runs.external_id` 相同。Codex CLI 0.178.0 的同一个 rollout 中，按 turn 分组的 7 和 5 条 `token_usage_record` 分别求和，与每轮末条的 `turn_token_usage` 一致。缓存命中已计入输入。

| 阶段 | 输入 | 输出 | 已知合计 |
| --- | ---: | ---: | ---: |
| Codex 第一代 | 107035 | 1448 | 108483 |
| Codex 第二代增量 | 108522 | 1340 | 109862 |
| 根会话 | 35726 | 965 | 36691 |
| Verifier 首轮 | 3609 | 3506 | 7115 |
| 已知用量 | 254892 | 7259 | 262151 |

第二代入账的 215557 + 2788 = 218345 正好是末条 `thread_token_usage`，包含第一代。原 `knownTokens` 370634 多算了 108483。根会话的前三个 `step_end` 分别为 8744、8926、9155，末步从子进程停止前的根会话日志取 9866。通知不另加，Verifier 只计一次。根会话没有 final，262151 是已知下限，不能替代完整成本或推算账户扣费。

**停止与建议。** Fleet 对同工单、同线程的 Codex resume 快照扣除此前已记的执行器用量。CLI 在轮末才回报时，runner 即使每 250 ms 轮询也可能超额。去重后仍超出单次上限 62151，原记录和额度保持不变。任一结果或状态文件记录触限时，runner 在预检前以退出码 2 报告锁定，`--resume` 不重跑或改写结果。新中断记录的 `success` 为 null，汇总只计 finished。

修复涉及 Fleet 源码，当时预检要求与被测提交 `e156de3` 一致（第 2 版修订已更新为 `b563aee`）。建议宿主在新一轮授权前重新冻结被测提交，评估按请求监测用量和为返工预留额度。整批 1200 万即使全给 96 个样本，平均也只有 12.5 万，附加场景还要共用。应一并评估单次及整批上限，不能据 001 单例外推全批或解锁续跑。

## 7. 第 2 版冻结修订（2026-12-16）

宿主授权按最佳推荐决策修订冻结，旧批次 `M25-B-v1` 不解除锁定、不改写、不补跑，完整保留为校准记录。新批次目录为 `~/.local/state/dsh-fleet-evals/M25-B-v1-rev2`，携带 `revision: 2`、`supersedes: M25-B-v1` 的新清单与独立 `preflight.json`/结果目录。被测提交更新为 `b563aee`（包含 Verifier 身份捕获与 Codex 跨代用量去重修复）；worker Codex `gpt-6.3-astra/xhigh`、根与 Verifier DS `deepseek-flash/max`、Agy 禁用、跨家族强制、96 个样本顺序与哈希均不变。单次额度调整为 **45 分钟 / 60 万 token**，整批调整为 **36 小时 / 3000 万 token**；旧批次 0/96 不计入新批次结果，新批次从头按同一顺序执行全部 96 个样本位。
