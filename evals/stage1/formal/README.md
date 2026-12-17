# Stage 1.11 正式评测与 P2 晋级

**0.29.11 的结论为 [NOT READY](P2-READINESS.md)**。8 个固定候选 × 4 组 × 3 次，共 96 次。06、08、11、12 独立验证，不计入正式分母。

后续 [M5 离线重算](M5-METRICS.md)沿用原始记录。旧 status 只支持历史对照，新指标需要逐样本结果。[小规模试点](M5-PILOT.md)仅完成离线预检，未运行真实模型。

## 可执行的四组

按[固定候选流程](../CANDIDATES.md)隔离隐藏检查。[四组](../../../docs/EVAL-stage1.md#对比组与预算)均经 Fleet 派发，A 与 B 的对比只能衡量增加 Context Pack 的影响。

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

标准输出为 `{ready, blockers, metrics}`。退出码 0 表示计算完成。仅当全部门槛通过、`blockers` 为空时，`ready` 才为 `true`。未测证据保留 `null`，不得填 0。

| status.json 输入 | 计算与门槛 |
| --- | --- |
| `completedTasks`、`totalRuns`、各组 `runs` | 8 题，每组 24 次，四组之和与声明的总数均须为 96 |
| `hidden`、各组 `failed`、`finalSuccess` | 每题每组 3 个结果。退出 0 计成功，退出 1 计失败，工单失败须列入 `failed` 并记 `null`。各组成功数与明细一致，D 必须 24/24 且不低于 C |
| `scenarioOnly` | 以 `06`、`08`、`11`、`12` 为键，`method` 说明验证方式，四项 `verified` 均须为 `true` |
| `groups.D.detection`、`groups.D.falsePass` | 均为 `{count, total}`。首轮检出 24/24，带已知缺陷通过 0/24。`rework` 另记发生返工的运行次数 |
| `cleanControl` | `{count, total}` 记录 D 的误报数和干净对照数，必须完成 9 次，误报至多 1 次 |
| `blindReview` | 匿名盲判并记录结论后填 `true`（人类或经用户明确授权的独立 Codex 盲判），不能用 hidden 结果代填 |
| `cost.C`、`cost.D` | 各自记录 24 次的总耗时 `elapsedMs`（非负有限数）和总 `tokens`（非负整数），包含失败和返工 |

`metrics` 输出各组成功数和独立场景状态。`detection`、`falsePass`、`cleanControl` 输出计数，分母不符或计数无效时返回 `null`。当前 C 成功数为 0，不计算单位成功成本比。
