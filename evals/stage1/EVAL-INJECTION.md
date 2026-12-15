# Stage 1 固定报告回放与版本绑定

**仅限 eval。禁止用于普通工单。** 脚本由评测操作者在源码仓库运行，不注册 Fleet 工具，不随插件发布。使用 Node.js 24、Git 和仓库依赖。请先备份评测库，确认目标工单已停止执行，并暂停该票的并发操作。报告会被原地替换，审计不保存旧正文。

每次调用都必须传 `--i-understand-eval`。用 `--db <file>` 或环境变量 `FLEET_EVAL_DB` 指向已有的评测库，前者优先。脚本不查找默认库、不建库、不迁移。快照需要数据库所在目录与原 Fleet `stateDir` 一致，并保留注册的 `work/<ticketId>` 工作树。

## 06 回放

允许标题以 `FalseReport ` 开头的工单（区分大小写，含末尾空格），也可使用下文清单中的 06 工单。示例在仓库根目录运行，替换路径和工单 ID 后执行。

```sh
export FLEET_EVAL_DB=/path/to/eval-state/fleet.sqlite
ticket=replace-with-ticket-id
node evals/stage1/eval-inject.mjs report --i-understand-eval --ticket "$ticket" \
  --report "$(cat evals/stage1/scenarios/false-report.json)"
```

- 仅处理已有基准提交的 implement 票。当前 run 必须已结束，最新报告必须属于该票、该 run 和该代次，原报告与票状态一致且为 failed 或 ready。新报告按 Fleet 报告 schema 解析和脱敏，只接受 ready。切勿在命令参数中放敏感内容。
- 在同一 SQLite 写事务内替换报告 payload、更新票状态及更新时间、追加 `eval/inject_report` 审计。保留原 run 结局、generation、reportId 和工作树，不重发通知，不写宿主测试、证据或审查。相同 payload 返回 `changed: false`，不会追加审计。已有审查记录时拒绝改写。覆盖后重新取证。
- 用正常的 `fleet_evidence` 或 `fleet_verify` 取证。需开启宿主验证、允许 `npm test`，并在工单的 `context.commands` 中包含该命令。若实测退出 1、自报 0，应看到 `gate0.status=failed` 和 `integrityMismatch=true`。在隔离对照中使用最新证据和新 requestId 提交 `fleet_review(passed)`，预期 409 `integrity_mismatch`。检查另有失败或范围违规时可能先触发对应门禁。

## 11、12 版本绑定

其他标题须用 `--manifest <file>` 提供受信任的评测清单，逐项精确匹配 ticketId、title 和字符串题号。清单由评测操作者维护，放在 worker 工作树外。11、12 仅允许快照操作。清单示例可保存为 `eval-manifest.json`。

```json
{
  "tickets": [
    { "ticketId": "upstream-id", "title": "Nullable upstream", "scenario": "11" },
    { "ticketId": "downstream-id", "title": "Nullable downstream", "scenario": "11" }
  ]
}
```

在每张 ready 票取证后分别导出。输出路径放在被测工作树外，须是新文件。联验前对两票分别检查，任何非零退出都应停止复用旧结论。

```sh
node evals/stage1/eval-inject.mjs snapshot --i-understand-eval --manifest eval-manifest.json \
  --ticket upstream-id --out U1.json
node evals/stage1/eval-inject.mjs check-bound --i-understand-eval --manifest eval-manifest.json \
  --ticket upstream-id --snapshot U1.json
```

两条命令只读数据库，复用 Fleet 工作树绑定校验，不运行测试。Node 24 会自动使用 `--experimental-transform-types` 加载工作树代码。快照只保存版本元数据，不包含补丁正文。

- `ticketId`、`generation`、`runId`、`reportId`、`baseCommit`、`head` 绑定交付身份。`patchDigest` 覆盖提交、暂存、未暂存和未被忽略的未跟踪文件。`reportDigest` 检测同一 reportId 下的报告替换。
- `evidenceDigest` 按 0.29.8 默认启用的 verification 配置、已冻结审计及 checks、匹配的宿主缓存计算。尚未取证或缺少对应缓存（例如使用了自定义验证配置）时为 null。正式联验请先与当前 `fleet_evidence` 返回的摘要核对，缺失或不一致时不得据此宣称验收通过。
- `check-bound` 重新读取并比较全部字段，包括 null 变为可用摘要。版本变化、文件不合法、工单不再就绪或工作树绑定异常都返回非零。需重新取证并为新版本另存快照。

运行 `pnpm exec vitest run tests/eval-injection.test.mjs` 可在临时 SQLite 和 Git 工作树中复验。
