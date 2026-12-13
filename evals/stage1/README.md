# Stage 1 评测 fixtures

这是 Stage 1 的 dry-run fixtures；当前只包含 2 题，用于验证评测链路，不是正式 12 题全集。

## 已冻结题目

- `tasks/pagination`：`clampLimit(value)` 的边界行为（缺省、0、负数、非整数、非有限数、>100）。
- `tasks/merge`：整数闭区间合并；“相邻”明确定义为 `next.start <= current.end + 1`。

每题包含：

- `package.json`：`test`（可见测试）、`check`（dry-run 验收检查）；
- `test.js`：worker 可见测试；
- `check.js`：dry-run 验收检查（正式评测应移到 worker 工作树外）；
- `BRIEF.md`：任务描述与验收条件。

## Dry-run 结果（2026-12-13）

- 2 题 × 2 组（C = Context+Gate 0；D = Context+Gate 0+checks+Verifier）× 2 次 = 8 张工单。
- 隐藏检查 8/8 通过；C 的 Gate 0 通过；D 的 `acceptanceChecks` 通过且 Verifier 记录 passed。
- 未出现 Gate 0 额外命令误判、checks 未执行或 Verifier 无效输出。
- 这组题目难度不足，没有产生质量差异信号；不能用于判断 C/D 优劣。

## 正式评测前必须补

1. 剩余 10 题按 [EVAL-stage1](../../docs/EVAL-stage1.md) 的矩阵冻结；
2. `check.js` 移出 worker 工作树，使用绝对路径命令并加入 `verification.allowedCommands`；
3. 每题预登记隐藏断言、歧义答复、允许路径和标准答案；
4. 用 C/D 各 2 次 dry-run 验证 checks 失败阻断，再跑完整配对评测。