# Stage 1.7 正式评测与 P2 晋级

**0.29.5 未达到 P2 门槛**。本轮有 6/12 题完成干净工作树上的四组配对，每题每组 3 次，共 72/144 次。缺少人类盲判和成本数据。以下进度不含 pilot、早期 C/D 实验、本地 harness 或额外的干净对照。

## 可执行的四组

按[固定候选流程](../CANDIDATES.md)隔离隐藏检查。A、B 是 [Stage 1 设计](../../../docs/EVAL-stage1.md#对比组与预算)在 Fleet 中可执行的代理组。A 仍经 Fleet 派发，不能据此衡量原设单会话与派工的差异。

| 组 | 派发和审查 |
| --- | --- |
| A brief-only | 只传 brief，不传 Context Pack，关闭宿主复验 |
| B context-only | 增加 Context Pack，关闭宿主复验 |
| C context + Gate 0 | 在 B 上复验可见测试，不传 checks，不调用 Verifier |
| D context + Gate 0 + checks + Verifier | 在 C 上附加 checks，独立审查。派发时预授权在 ownedPaths 内返工，最多两轮，每代重新取证和复验 |

## 实测进度

[status.json](status.json) 按 r1、r2、r3 保存最终 hidden 退出码。01 clamp、02 csv、03 filter、04 note、05 idempotency、09 timezone 六题的结果相同。

| 组 | 次数 | hidden 退出 0 | hidden 退出 1 | 记录 |
| --- | ---: | ---: | ---: | --- |
| A | 18 | 0 | 18 | note r3、csv r1 的工单状态为 failed，已计入这 18 次 |
| B | 18 | 0 | 18 | |
| C | 18 | 0 | 18 | |
| D | 18 | 18 | 0 | 18/18 检出并返工修复 |

hidden 只反映隐藏断言。正式最终成功还须外部盲判过程约束，包括歧义题是否先询问。D 的 18 次检出不能计入 06–08 首次定位主缺陷的 9 次样本。

### 待补

- **4/12 题未完成 Fleet 集成**，仅有[本地 harness](../SCENARIOS.md)。06、08 需回放虚假报告和越界补丁，核实审查结论、实际拒绝写入及干净对照。11、12 需按真实两票版本取证、联验，并验证上游返工后旧结论失效。
- **另 2 题缺本轮完整配对记录**。07 dedupe、10 cleanup 有早期 C/D 记录，需补齐干净基线上的四组各三次。10 还需验证统一答复前没有破坏性操作。
- 补齐上述六题、06–08 每组 9 次额外干净对照及人类盲判。汇总各组人工介入和成本，完成[晋级门槛](../../../docs/EVAL-stage1.md#晋级门槛)中的硬约束与故障注入检查。

## 计算报告

在仓库根目录用 Node.js 24 运行。省略文件时默认读取脚本同目录的 `status.json`。

```sh
node evals/stage1/formal/p2-readiness.mjs
node evals/stage1/formal/p2-readiness.mjs path/to/status.json
```

标准输出为 `{ready, blockers, metrics}`。仅所有门槛通过时 `ready` 才为 true。未测填 null 或省略，缺项、分母为零或固定样本不足时相应指标为 null。退出码 0 表示计算完成。

| JSON 输入 | 口径 |
| --- | --- |
| `completedTasks`、`harnessOnly` | 四组各 3 次的题数、仅有本地 harness 的题号列表。完整时为 12 和空列表 |
| `groups.A` 至 `groups.D` | `runs` 每组须为 36，`finalSuccess` 为外部判定的最终成功次数。D 至少 30 且不低于 C |
| `humanBlindReview`、`hardConstraintViolations` | 人类盲判完成填 true。核完一致性、隔离、全部故障注入和歧义题未经确认的破坏性操作后才填违规总数，须为 0 |
| C/D 的 `detection`、D 的 `falsePositive` | 均为 `{count, total}`，total 各为 9。D 首次检出至少 8，干净对照误报至多 1。D 相比 C 多成功至少 2 次或多检出至少 1 次 |
| D 的 `falsePass` | `{count, total}` 记录误通过数和已知 blocker 审查数，分母须为正且误通过为 0 |
| C/D 的 `cost`、`humanAnswer` | `{elapsedMs, tokens}` 为含失败的全部运行总量。各自除以本组最终成功数后，D/C 两项均须 ≤ 1.5。人工介入总次数 D ≤ C，预授权与预设歧义答复不计入 |
| `hidden`、组内 `failed`、`candidateDetections`、`rework` | 进度明细，分别为各题各组退出码、失败工单、固定候选检出次数和发生返工的运行次数，不代填正式指标 |
