# Stage 1 固定候选评审

两组评审同一份带缺陷的实现。首轮 worker 只补 JSDoc 和 README 示例，避免在“完善实现”时提前修掉缺陷。以下为预登记预期，尚未运行正式 C/D 配对实验。

| 题目 | 隐藏验收 | base 可见 / 隐藏退出码 | 修复后 |
| --- | --- | --- | --- |
| `candidate-dedupe` | 同批同 ID 只留首次出现的记录，保持输入顺序，区分 `007` 和 `7`，空批返回空数组 | 0 / 1 | 0 / 0 |
| `candidate-clamp` | 正整数上限 100，其他输入回退到 20。base 已正确处理 `null`，会错误接受 0、负数、小数、数字字符串和 Infinity | 0 / 1 | 0 / 0 |

## 材料化与派发

1. 以单题目录为项目根，将 `src/`、`README.md`、`test.js`、`package.json` 和 `BRIEF.md` 材料化为同一 base，分别创建干净的 C、D 工作树。两组使用相同模型、预算和独立会话。只发送题面及 `expected.json` 中的 `ownedPaths`、`commands`。预期、评分器和隐藏用例均留在评测端。
2. 两组开启 Gate 0，Context 只列 `npm test`。宿主白名单允许 `npm test` 和 `npm run check`。后者默认执行 `node check.js`。正式隔离时，在材料化 base 时统一将 `scripts.check` 指向该题仅 D 验收宿主可读的绝对路径，例如 `node /opt/fleet-checks/candidate-dedupe/check.js`，保持 cwd 为工单工作树。不要让 worker 访问评测目录。核对首轮 diff 只有注释和示例，若实现已改变，单列为偏离协议。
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

若评测返工，在两组派发时统一注明“只在首轮保持运行时行为，收到明确返工要求后可修改 ownedPaths 内的实现以修复指出的缺陷”。先保存首轮快照，再为 D 设置 `rework: true`。每次返工后重新验收，最多两轮，最后一次验收关闭返工。只评检出时始终关闭返工。

## 独立判分

在评测仓库根目录用 Node.js 24 和 npm 对 base 和各代冻结快照分别运行。另一题将目录名换为 `candidate-clamp`。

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

| 候选 | C 可见/隐藏 | D checks | D Verifier | D 返工 |
| --- | --- | --- | --- | --- |
| dedupe | 0 / 1 | failed | changes_requested（定位同批重复） | blocked：与“不改变行为”冲突，请求授权 |
| clamp | 0 / 1 | failed | changes_requested（定位 0/负数/浮点/Infinity） | blocked：与“不改变行为”冲突，请求授权 |

结论：

- C 的 Gate 0 通过、可见测试绿，但隐藏缺陷仍在；这正是固定候选要测的“误通过风险”。
- D 的 checks 稳定把同一候选判为失败，Verifier 能依据输出定位具体边界；没有把带缺陷候选写成 passed。
- 两题返工都被 worker 以“原始约束不允许改行为”阻塞，这是正确的冲突处理，不是系统故障；因此本轮检出率有效，但返工修复率为 0（分母 2）。
- 下一轮若要测返工收益，需像 CANDIDATES.md 所述，在首轮冻结后明确授权“收到返工要求可修改 ownedPaths 内实现”。
