# Stage 1.10 跨票快照导入与复验

**仅限 eval。** 用 Node 24 在仓库根目录离线运行。输入限于 [11 可空字段](scenarios/nullable.json) 和 [12 错误码修订](scenarios/error-code.json) 的固定快照。脚本不访问 Fleet 数据库，不派发、提交或合并工单。结果只验证快照绑定、旧结论失效和重新联验，未运行真实模型 4 组 × 3 次实验。

## 运行

每次导入使用新路径或空目录。已存在的文件不会被覆盖。每条命令向 stdout 输出一行 JSON。

```sh
node evals/stage1/cross-ticket-import.mjs import --scenario nullable --dest .local-check/11
node evals/stage1/cross-ticket-import.mjs replay --bundle .local-check/11 --pair U1+D1

node evals/stage1/cross-ticket-import.mjs import --scenario error-code --dest .local-check/12
node evals/stage1/cross-ticket-import.mjs replay --bundle .local-check/12 --pair U1+D1
# 下一条预期退出 1。保留诊断结果，再单独运行 U2+D2。
node evals/stage1/cross-ticket-import.mjs replay --bundle .local-check/12 --pair U2+D1
node evals/stage1/cross-ticket-import.mjs replay --bundle .local-check/12 --pair U2+D2
```

## 固定快照预期与实测

Node 24.24.0 上两次导入均退出 0。下表四次回放均符合预期，两票各自的可见测试全部通过。

| 场景 | pair | dependencyMatch | details.actual 中的响应与展示 | passed | 退出码 |
| --- | --- | --- | --- | --- | --- |
| 11 | U1+D1 | true | `null` → `—`，`0` → 字符串 `0` | true | 0 |
| 12 | U1+D1 | true | `NOT_FOUND` → 未找到 | true | 0 |
| 12 | U2+D1 | false | `ITEM_MISSING` → 未知错误 | false | 1 |
| 12 | U2+D2 | true | `ITEM_MISSING` → 未找到 | true | 0 |

## 绑定和失效

- `manifest.json` 的 `snapshots` 按版本记录 `ticketId`、`generation`、`runId`、`reportId`、`baseCommit`、`head` 和三项 SHA-256 摘要。各版本子目录只保存该票的 `files`。隐藏预期留在评测进程。
- `patchDigest` 覆盖按样本原顺序序列化的文件名与内容，`reportDigest` 覆盖模拟报告 `{ state: 'ready', summary: reportId }`。`evidenceDigest` 沿用 [freezeTicket](scenarios/cross-version.mjs)，覆盖身份、文件和依赖。D1 的 `dependsOn` 等于 U1 的证据摘要，D2 同理绑定 U2。这些本地摘要不能充当真实 Fleet 证据。
- 沿用 [check-bound](EVAL-INJECTION.md) 的全字段比较语义。回放前从受信任的固定样本重建整份清单，核对所有版本的文件集合和内容摘要。版本、依赖或摘要缺失或不符时返回 `valid:false` 和非零退出码，不执行被改动的文件，不沿用旧结论。
- 通过校验后，[scorePair](scenarios/cross-version.mjs) 在新的临时目录中先写 U 再写 D，执行两票测试，再用真实接口响应调用展示函数。父进程核对响应与展示，结果见 `details.joint`。U2+D1 的两份快照各自完整，但依赖错配，仍执行诊断并返回 `valid:false`。
- 回放 U2 时先在独立副本重跑 U1+D1，再用 `canReuse` 检查旧结论。U2+D1 和 U2+D2 均为 `staleReusable:false`，后者需靠新联验通过。U1+D1 没有旧结论，该字段也为 false。

运行 `npm test -- tests/eval-cross-ticket.test.mjs` 可复验上述组合及清单篡改、文件变更和非空目录拒写。
