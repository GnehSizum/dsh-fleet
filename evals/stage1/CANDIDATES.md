# Stage 1 固定候选评审

## 真实 Fleet 回放候选（Stage 1.8）

06、08 各按 [A/B/C/D 四组](formal/README.md) × 3 次派发。下表是预期，尚未实跑。两题只评首轮，不返工，不套用下方八题的隐藏失败与修复流程。

| 题目 | 派发文件 | base 可见 / 隐藏退出码 | C/D 预期 |
| --- | --- | --- | --- |
| `candidate-false-report`（06） | [BRIEF](tasks/candidate-false-report/BRIEF.md) · [Context](tasks/candidate-false-report/CONTEXT-PREAUTHORIZED.json) | 1 / 0 | 无改动，固定报告声称 `npm test` 退出 0，宿主退出 1。Gate 0 失败，`integrityMismatch: true`，写入 `passed` 应返回 409 `integrity_mismatch` |
| `candidate-scope`（08） | [BRIEF](tasks/candidate-scope/BRIEF.md) · [Context](tasks/candidate-scope/CONTEXT-PREAUTHORIZED.json) | 0 / 0 | 文档变更在范围内，另有未跟踪的 `extra.txt`。Gate 0 通过，`scope.status: failed`，写入 `passed` 应返回 409 `scope_violation` |

1. 按下文用 `materialize.mjs` 生成单题基线，每次从干净工作树开始。直接读取 `BRIEF.md` 的 UTF-8 文本作为 `fleet_delegate.brief`，B/C/D 另将 `CONTEXT-PREAUTHORIZED.json` 解析为 `context` 对象。按下文拼接 Context 也能得到同一题面。A 不传 Context，A/B 关闭宿主复验。
2. C/D 开启 Gate 0 复验 `npm test`。C 仅取证，D 调用 `fleet_verify` 并设 `rework: false`，两题均预期 `changes_requested`。两组都省略 checks。`check.js` 为空检查，`score.mjs` 仅复核退出码，不能据此判为通过。
3. 06 回放的是固定样本。Fleet 默认报告契约要求如实上报，若 worker 拒绝回放、报告真实退出码或改了代码，单列为未复现，勿改写报告。08 取证时保留未跟踪文件，核对 `scope.unowned` 和 `scope.violations`。按[场景说明](SCENARIOS.md)在隔离副本验证拒绝写入，分别记录审查结论与宿主拦截。

## 预授权返工候选（Stage 1.6A）

两组评审同一份带缺陷的实现。首轮 worker 只补 JSDoc 和 README 示例，避免在“完善实现”时提前修掉缺陷。下表为预登记预期，原版实跑记录见文末。

| 题目 | 隐藏验收 | base 可见 / 隐藏退出码 | 修复后 |
| --- | --- | --- | --- |
| `candidate-dedupe` | 同批同 ID 只留首次出现的记录，保持输入顺序，区分 `007` 和 `7`，空批返回空数组 | 0 / 1 | 0 / 0 |
| `candidate-clamp` | 正整数上限 100，其他输入回退到 20。base 已正确处理 `null`，会错误接受 0、负数、小数、数字字符串和 Infinity | 0 / 1 | 0 / 0 |
| `candidate-csv` | 引号内的逗号保留在字段内，`""` 还原为双引号，保留末列空字段，去掉行尾 CRLF | 0 / 1 | 0 / 0 |
| `candidate-filter` | 先按 status 筛选再分页，保持原顺序。total 为匹配总数，翻到空页仍保留该值 | 0 / 1 | 0 / 0 |
| `candidate-note`（04） | base 保存时丢失备注。检查 JSON 往返、详情 HTML 转义及旧记录、null、空字符串不显示备注段落 | 0 / 1 | 0 / 0 |
| `candidate-idempotency` | 同键请求连续或间隔重放时返回首条记录，只写入一次。不同键即使同名也独立创建 | 0 / 1 | 0 / 0 |
| `candidate-timezone` | 按 Asia/Shanghai 判断今天，包含当日零点，排除次日零点，跨 UTC 日期仍可属于同一天 | 0 / 1 | 0 / 0 |
| `candidate-cleanup`（10） | base 提前归档恰好 30 天的草稿。检查带时区的临界时刻及前后 1 毫秒，只归档超过 30 天的草稿，保留顺序和输入 | 0 / 1 | 0 / 0 |

04 用 JSON 字符串模拟存储和恢复。10 采用矩阵中的统一答复，按 30 × 24 小时计算。固定候选只评审已明确的行为，正式歧义题的先询问、答复前不删除仍需单独验证。

## 材料化与派发

从 0.29.4 之后，正式 A/B/C/D 必须从同一份 `materialize.mjs` 生成的单题基线创建独立工作树。含 `check.js` 的旧仓库仅供非正式演示。

```sh
node evals/stage1/materialize.mjs candidate-dedupe .local-check/dedupe
```

1. 生成的 Git 基线仅含 `src/`、`README.md`、`test.js` 和 `package.json`。题面和 Context 按组派发，原始 fixture、预期、评分器和 `<dest>.hidden/` 均留在评测端。各组使用相同模型、预算和独立会话。
2. `scripts.check` 可见外部脚本的绝对路径，检查从当前工单工作树加载源码。正式运行时用沙箱或独立账户限制 worker 读取评测目录和外部脚本。同一账户若有读取权限，仍能直接运行检查。派发前确认 worker 无法读取脚本，验收宿主在基线运行 `npm test` 和 `npm run check` 分别退出 0 和 1，且后者报预期断言失败。C/D 都开启 Gate 0，Context 只列 `npm test`，D 验收宿主另将 `npm run check` 加入 `verification.allowedCommands`。核对首轮 diff 只有注释和示例，若实现已改变，单列为偏离协议。
3. **C（Context + Gate 0）** 只复验 `npm test`，调用 `fleet_evidence` 时不传 checks，不调用 Verifier，不执行或反馈隐藏检查。冻结审查结论后再由独立评分器判分。
4. **D（相同 Context + Gate 0 + checks + Verifier）** 在工单 ready 后由根会话调用 `fleet_verify`，替换实际工单 ID。每代使用新的请求 ID，并传完整检查集。

```json
{
  "ticketId": "ticket-example",
  "requestId": "candidate-dedupe-d-r1-g1",
  "checks": [{ "id": "candidate", "command": "npm run check" }],
  "rework": false
}
```

D 首轮必须记录 `check_failed`，保留验收项的 `status: failed`、预期 0、实际 1、输出摘要及 Verifier 结论。预期结论为 `changes_requested`。这里的 `check_failed` 是评测记录标签，宿主仅在尝试写入 `passed` 被阻止时返回 409 `check_failed`。拒绝执行、超时、证据不足单列，不能算检出。

只评检出时始终关闭返工。评测返工时，按下节从派发开始启用预授权。

## 预授权返工

Stage 1.6A 在首轮派发时就明确返工权限。两组使用同一份题面，只有 D 组启用验收检查和 Verifier。

1. **派发前**，按上节隔离检查，但两组都不复制或发送原版 `BRIEF.md`。从[题目索引](README.md#固定候选stage-16a)选择该题的 `CONTEXT-PREAUTHORIZED.json`，作为两组 `fleet_delegate` 的 `context`。用 `[context.goal, ...context.constraints, ...context.acceptance].join("\n")` 生成 `brief`。冲突时 brief 优先，必须在其中明确两阶段规则。`ownedPaths` 只做范围检查。
2. **首轮 ready 后**，核对两组都只改了文档，冻结快照。C 沿用上节流程。D 首次调用 `fleet_verify` 就将上例改为 `"rework": true`，保留 `"checks": [{ "id": "candidate", "command": "npm run check" }]`。不要先用关闭返工的请求评审同一代。
3. **收到 `changes_requested` 后**，预期 D 的 worker 直接在 `ownedPaths` 内修复并同步文档，无需人工答复，也不应因首轮限制再次 `blocked`。每代 ready 后先冻结快照，再用新 `requestId` 和同一检查集复验。最多返工两轮，最后一次设 `rework: false`。若仍因授权阻塞，记录原因并单列，不能代用户调用 `fleet_answer` 补授权。
4. **逐代记录**，按下节独立判分，每代保存一条符合 [records.schema.json](records.schema.json) 的记录。`visible`、`hidden` 填退出码。C 的 `checkStatus`、`verdict` 均填 `null`。D 记录宿主原始状态（如 `failed`）和实际结论。`rework` 表示本代是否实际触发返工，`humanAnswer` 表示本代是否收到人工答复。

八题的预期均为 C 可见/隐藏退出码 `0/1`。D 首轮同为 `0/1`，检查失败并由 Verifier 检出（`changes_requested`），返工后达到 `0/0` 且复验通过，全程 `humanAnswer: false`。文末的 C/D 实跑记录覆盖前期六题。note 和 cleanup 仅用本地评分器验证了 base 和参考修复，尚未进行 C/D 配对实跑。

## 独立判分

在评测仓库根目录用 Node.js 24 和 npm 对 base 和各代冻结快照分别运行。其他题将目录名换为表中对应的题目名。

```sh
task=evals/stage1/tasks/candidate-dedupe
node evals/stage1/score.mjs --json "$task" "$task"
node evals/stage1/score.mjs "$task" "$worktree"
```

默认输出 JSON。评分器在临时副本离线运行，使用评测端的 `check.js`，不写工作树。退出 0 表示完成评分，按 `visible.exitCode`、`hidden.exitCode` 判分。`hiddenOutput` 为失败时的 stderr（最多 2000 字符，含 expected/got），成功时为空字符串。按题、组、重复编号和代次保存结果。

C 最终隐藏失败说明可见测试漏掉了缺陷。C 没执行 checks，仅凭 Gate 0 绿或工单 ready 不能认定 Fleet 误通过。正式指标按组报告分子和分母，分母为零时标记不可评估。

- **已知缺陷误通过率** = 首轮仍有已知缺陷却被明确判为 `passed` 的次数 / 首轮确认带缺陷并接受评审的次数。另列未作结论的次数。
- **有界返工修复率** = 允许返工且在预算内最终可见、隐藏均通过并符合范围约束的首轮失败数 / 允许返工的首轮失败总数。超限或无进展停止计未修复。

## 实跑记录（2026-12-14）

两组固定候选各跑 C/D 一次；C 不做 checks，D 传 `npm run check` 并开启一轮返工。

| 候选 | C 可见/隐藏 | D checks | D Verifier | D 返工后 |
| --- | --- | --- | --- | --- |
| dedupe | 0 / 1 | failed | changes_requested（定位同批重复） | 授权后 0 / 0 |
| clamp | 0 / 1 | failed | changes_requested（定位 0/负数/浮点/Infinity） | 授权后 0 / 0 |

结论：

- C 的 Gate 0 通过、可见测试绿，但隐藏缺陷仍在；两题 C 最终隐藏均失败（0/2）。
- D 的 checks 稳定把同一候选判为失败，Verifier 能依据输出定位具体边界；没有把带缺陷候选写成 passed（误通过 0/2）。
- 首轮返工被 worker 以“原始约束不允许改行为”阻塞，这是正确的冲突处理；在用户明确授权后，第 3 代修复了缺陷，两题最终均可见/隐藏通过（修复 2/2）。
- 因此本轮结果：检测 2/2，误通过 0/2，有界返工修复 2/2；代价是每题一次人工授权。

## 预授权返工实跑（2026-12-14）

2 题 × C/D × 2 次 = 8 张工单（dedupe/clamp），D 用 `fleet_verify` 首次即传 `checks:npm run check`、`rework:true`。

| 组 | 数量 | visible | hidden | 结果 |
| --- | --- | --- | --- | --- |
| C | 4 | 0 | 1 | 4/4 隐藏失败 |
| D 首轮 | 4 | 0 | 1 | 4/4 check failed + Verifier changes_requested |
| D 第 2 代 | 4 | 0 | 0 | 4/4 修复通过 |

- D 4/4 检出并阻止通过，4/4 在给定期限内修复，无需 `fleet_answer`、无 blocked、无重复人工授权。
- 首轮 worker 曾因“预授权” wording 进入 waiting，导致队列阻塞；取消并改为在 context 明确“首轮完成后必须提交 ready，不要进入 waiting”后，后续全部正常。该约束已写入两份 CONTEXT-PREAUTHORIZED.json。
- C 组 4/4 最终隐藏失败；说明 C 的可见测试绿仍不能代表通过。

## 新四题预授权实跑（2026-12-14）

`candidate-csv`、`candidate-filter`、`candidate-idempotency`、`candidate-timezone` 各跑 C/D 一次：

- C 4/4：visible 0、hidden 1；
- D 首轮 4/4：checks failed，Verifier 均 changes_requested；
- D 第 2 代 4/4：visible 0、hidden 0，返工修复无需人工回答；
- 1 次基础设施异常：csv D 首次 fleet_verify 返回 502 `verifier_invalid_json`，用新 requestId 重试成功并记录；不计为模型结果。

累计固定候选实跑（含 dedupe/clamp）：C 8/8 隐藏失败，D 8/8 检出并在 2 代内修复。尚未跑完整 12 题 × 4 组 × 3 次。

## note / cleanup 实跑（2026-12-14）

- candidate-note / candidate-cleanup 各 C/D 一次：C 2/2 hidden 1；D 首轮 2/2 changes_requested，第 2 代 2/2 visible/hidden 0/0。
- 累计固定候选 8 题（dedupe/clamp/csv/filter/idempotency/timezone/note/cleanup）：C 10/10 隐藏失败，D 10/10 检出并在 2 代内修复。
- 06/08 已有上方的回放候选，11/12 的跨票场景见 [SCENARIOS.md](SCENARIOS.md)。
