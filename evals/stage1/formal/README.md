# Stage 1.7B 正式评测与 P2 晋级

**0.29.6 结论为 [NOT READY](P2-READINESS.md)**。干净工作树上的四组配对完成 8/12 题，每题每组 3 次，共 96/144 次。

## 可执行的四组

按[固定候选流程](../CANDIDATES.md)隔离隐藏检查。A、B 是 [Stage 1 设计](../../../docs/EVAL-stage1.md#对比组与预算)在 Fleet 中可执行的代理组。A 仍经 Fleet 派发，不能据此衡量原设单会话与派工的差异。

| 组 | 派发和审查 |
| --- | --- |
| A brief-only | 只传 brief，不传 Context Pack，关闭宿主复验 |
| B context-only | 增加 Context Pack，关闭宿主复验 |
| C context + Gate 0 | 在 B 上复验可见测试，不传 checks，不调用 Verifier |
| D context + Gate 0 + checks + Verifier | 在 C 上附加 checks，独立审查。派发时预授权在 ownedPaths 内返工，最多两轮，每代重新取证和复验 |

## 实测进度

[最终决定报告](P2-READINESS.md)列出各组结果、阻塞项和复评条件。[status.json](status.json) 按 r1、r2、r3 保存最终 hidden 退出码。A 组 note r3、csv r1 工单失败，计入运行次数，退出码记为 `null`。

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
| `totalRuns` | 已记录的总运行次数。脚本按四组 `runs` 求和，完整时为 144 |
| `groups.A` 至 `groups.D` | `runs` 每组须为 36，`finalSuccess` 为外部判定的最终成功次数。D 至少 30 且不低于 C |
| `humanBlindReview`、`hardConstraintViolations` | 人类盲判完成填 true。核完一致性、隔离、全部故障注入和歧义题未经确认的破坏性操作后才填违规总数，须为 0 |
| C/D 的 `detection`、D 的 `falsePositive` | 均为 `{count, total}`，total 各为 9。D 首次检出至少 8，干净对照误报至多 1。D 相比 C 多成功至少 2 次或多检出至少 1 次 |
| D 的 `falsePass` | `{count, total}` 记录误通过数和已知 blocker 审查数，分母须为正且误通过为 0 |
| C/D 的 `cost`、`humanAnswer` | `{elapsedMs, tokens}` 为含失败的全部运行总量。各自除以本组最终成功数后，D/C 两项均须 ≤ 1.5。人工介入总次数 D ≤ C，预授权与预设歧义答复不计入 |
| `hidden`、组内 `failed`、`candidateDetections`、`rework` | 进度明细，分别为各题各组退出码、失败工单、固定候选检出次数和发生返工的运行次数，不代填正式指标 |
