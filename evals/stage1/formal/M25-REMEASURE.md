# M2.5-B 固定配对复测方案

**宿主已批准冻结项（2026-12-16），待执行。** [宿主决议](M25-COST.md) 仍为 No-Go，目标仍为 D/C 耗时、token 各不超过 1.5×。冻结项和 96 个样本位顺序已写入 [批次清单生成器](m25-manifest.mjs) 及 [M25-BATCH-MANIFEST.json](M25-BATCH-MANIFEST.json)；本次未发起真实模型或 Agy 调用。

| 已批准冻结项 | 批次清单值 |
| --- | --- |
| 被测版本 | `e156de3`（含 M2.5-B；题目材料固定在 `66be23b` 的 `tasks/`） |
| Worker 模型/强度 | `codex`，provider `openai`，`gpt-6.3-astra`，`xhigh`，模型家族 `gpt` |
| 根会话 / Verifier | `ds`，provider `deepseek-account`，`deepseek-flash`，`max`，模型家族 `deepseek`，预设 `minimal`；根会话必须实际选择该模型/强度 |
| 异构规则 | Builder 与 Verifier 跨家族（`gpt` vs `deepseek`），`requireCrossFamily: true`，禁用调试降级 |
| Agy | 直接派发、Verifier、fallback 全部禁用，禁止自动切换至未批准执行器或模型 |
| 单次额度 | 最多 **45 分钟、20 万输入加输出 token**，先到即停；排队、根会话、worker、验收、通知、失败尝试、重试和返工共用 |
| 整批额度 | 最多 **12,000,000 token、36 小时**；并发固定 1；覆盖 96 次正式配对及必要的附加真实场景/clean-control；到达任一上限即停止并保留部分记录，禁止因结果重试或补跑择优 |
| 实验约束 | D 最多两轮返工；隐藏检查隔离、独立状态目录/缓存、固定哈希顺序、失败占原样本位、质量/成本分开报告均按本文执行 |
| 宿主授权 | 2026-12-16 会话确认“按照你的建议确定冻结项，额度限制可以放宽一些，我平时做大型代码项目比较多” |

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

- 每次（题 × 组 × 重复）从根会话开始处理到最终交付或停止，最多 **45 分钟、20 万输入加输出 token**，先到即停。整批上限 **12,000,000 token / 36 小时**，达到任一上限即停止并报告缺口。排队、根会话、worker、验收、通知、失败尝试、重试和返工共用预算，换代不重置。由评测端跟踪全程余额，独立离线评分另计。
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
