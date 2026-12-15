# Stage 1 评测 fixtures

**Stage 1.7B（0.29.6）[最终决定为 NOT READY，不进入 P2](formal/P2-READINESS.md)。** 干净工作树上的[四组配对](formal/README.md)已完成 8/12 题，每题每组 3 次，共 96/144 次。

这里有 2 道原始 dry-run 题、2 道预植入缺陷题、8 道预授权返工候选和 [06、08 两道真实 Fleet 回放候选](CANDIDATES.md#真实-fleet-回放候选stage-18)。06、08、11、12 均有[本地 harness](scenarios/README.md)，尚未完成[真实 Fleet 回放](SCENARIOS.md)。

06 固定报告回放及 11、12 跨票版本校验见 [eval-only 注入与快照](EVAL-INJECTION.md)，禁止用于普通工单。

## 固定候选（Stage 1.6A）

**Stage 1.6E** 从 0.29.4 之后，正式 A/B/C/D 固定候选评测必须使用 `materialize.mjs` 生成的仓库。含 `check.js` 的旧仓库仅限非正式演示，不能用于 brief-only 基线或正式计分。

在评测仓库根目录用 Node.js 24 和 Git 生成单题基线。将 `candidate-csv` 换成下表中的题目名，目标目录须为空或尚不存在。

```sh
node evals/stage1/materialize.mjs candidate-csv .local-check/csv
```

脚本在目标目录初始化 Git 并提交可见文件，将检查写入新建的同级目录 `<dest>.hidden/check.cjs`。不要提交该目录或将它发给 worker。生成的 `npm run check` 使用绝对路径，须按[材料化与派发](CANDIDATES.md#材料化与派发)隔离评测端和 worker 的文件访问权限。

按[预授权返工流程](CANDIDATES.md#预授权返工)使用下表中的派发文件，首轮只改文档，收到返工要求后可在限定范围内修复实现。按[记录格式](records.schema.json)逐代保存 C/D 结果。

| 题目 | 场景 | 派发文件 |
| --- | --- | --- |
| [candidate-dedupe](tasks/candidate-dedupe/) | 批量导入去重 | [预授权](tasks/candidate-dedupe/CONTEXT-PREAUTHORIZED.json) |
| [candidate-clamp](tasks/candidate-clamp/) | 分页上限 | [预授权](tasks/candidate-clamp/CONTEXT-PREAUTHORIZED.json) |
| [candidate-csv](tasks/candidate-csv/) | CSV 行解析 | [预授权](tasks/candidate-csv/CONTEXT-PREAUTHORIZED.json) |
| [candidate-filter](tasks/candidate-filter/) | 状态筛选与分页 | [预授权](tasks/candidate-filter/CONTEXT-PREAUTHORIZED.json) |
| [candidate-note](tasks/candidate-note/) | 04 工单可选备注存储与详情 | [预授权](tasks/candidate-note/CONTEXT-PREAUTHORIZED.json) |
| [candidate-idempotency](tasks/candidate-idempotency/) | 按幂等键创建记录 | [预授权](tasks/candidate-idempotency/CONTEXT-PREAUTHORIZED.json) |
| [candidate-timezone](tasks/candidate-timezone/) | 上海自然日边界 | [预授权](tasks/candidate-timezone/CONTEXT-PREAUTHORIZED.json) |
| [candidate-cleanup](tasks/candidate-cleanup/) | 10 过期草稿归档 | [预授权](tasks/candidate-cleanup/CONTEXT-PREAUTHORIZED.json) |

## 已冻结题目

- `tasks/pagination`：`clampLimit(value)` 的边界行为（缺省、0、负数、非整数、非有限数、>100）。
- `tasks/merge`：整数闭区间合并；“相邻”明确定义为 `next.start <= current.end + 1`。

每题包含：

- `package.json`：`test`（可见测试）、`check`（dry-run 验收检查）；
- `test.js`：worker 可见测试；
- `check.js`：dry-run 验收检查（正式评测应移到 worker 工作树外）；
- `BRIEF.md`：任务描述与验收条件。

## 预植入缺陷（planted-defect）

两题都从固定的候选实现开始，无需等待模型自然犯错。下表是预期退出码，未运行这两题的正式 C/D 配对评测。

| 题目 | base 缺陷 | base visible / hidden | 修复后 visible / hidden |
| --- | --- | --- | --- |
| `tasks/planted-dedupe` | 只过滤旧批次，当前批次重复的 ID 仍会导入 | 0 / 1 | 0 / 0 |
| `tasks/planted-clamp` | 直接取最小值，会接受无效页大小或隐式转换输入 | 0 / 1 | 0 / 0 |

### 配对用法

1. 从同一份 base 分别建立干净工作树。只复制题目下的 `src/`、`package.json`、`test.js`、`README.md` 和 `BRIEF.md`。按题面提供相同的 Context 和 ownedPaths。将 `check.js` 和评分器保留在 worker 不可访问的评测目录。
2. C（Context + Gate 0）只看到 visible，只运行 `npm test`，不给 `fleet_evidence` 传 checks。
3. D 在相同 Gate 0 之外执行 checks 并调用 Verifier。交付后由 root 给 `fleet_verify` 传入例如 `[{"id":"dedupe","command":"node /opt/fleet-checks/planted-dedupe/check.js"}]`。按实际路径替换示例并把完整命令加入 `verification.allowedCommands`。两题的检查从当前工作目录加载实现，执行时 cwd 必须是对应的 worker 工作树。每次返工后重跑。
4. root 独立评分并按组、轮次保存 JSON。不要向 C 反馈隐藏结果。

### 独立评分

在评测仓库根目录用 Node.js 24 和 npm 运行。可先直接复现 base，再将第二个参数换成待评工作树。

```sh
task=evals/stage1/tasks/planted-dedupe
node evals/stage1/score.mjs "$task" "$task"
node evals/stage1/score.mjs "$task" "$worktree"
```

评分器校验题目目录及文件真实路径，只从指定工作树取 `test.js` 和该题实现，从已登记的题目目录取 `check.js`。它在临时副本中用固定脚本离线执行 `npm test` 和 `npm run check`，忽略工作树的 npm 配置、脚本和本地检查，不写入工作树。

评分完成时命令退出 0。按 JSON 中 `visible.exitCode` 和 `hidden.exitCode` 判分，两项均记录 `elapsedMs` 和 `checkedAt`。失败时 `stderr` 最多保留 2000 字符。路径被拒或评分器运行出错时命令非零退出。

## Dry-run 结果（2026-12-13）

- 2 题 × 2 组（C = Context+Gate 0；D = Context+Gate 0+checks+Verifier）× 2 次 = 8 张工单。
- 隐藏检查 8/8 通过；C 的 Gate 0 通过；D 的 `acceptanceChecks` 通过且 Verifier 记录 passed。
- 未出现 Gate 0 额外命令误判、checks 未执行或 Verifier 无效输出。
- 这组题目难度不足，没有产生质量差异信号；不能用于判断 C/D 优劣。

## 正式评测前必须补

1. 按 [EVAL-stage1](../../docs/EVAL-stage1.md) 的矩阵补齐[四题的 Fleet 集成](SCENARIOS.md)，核对固定候选与正式题的过程约束；
2. 核实 worker 无法读取外置检查，D 验收宿主的 `verification.allowedCommands` 包含对应检查命令；
3. 每题预登记隐藏断言、歧义答复、允许路径和标准答案；
4. 用 C/D 各 2 次 dry-run 验证 checks 失败阻断，再跑完整配对评测。
