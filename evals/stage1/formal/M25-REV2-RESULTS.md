# M2.5 第 2 版固定配对复测结果

**批次 `M25-B-v1` 第 2 版修订（目录 `M25-B-v1-rev2`）已执行完 96/96 个样本位，但成本门禁未通过，维持 No-Go，不进入 M3/M4。** 目标仍为 D/C 耗时与 token 各不超过 1.5×；本次 D/C 耗时为 **2.71×**，token 因 C 组 1 个样本缺失计量无法正式判定。详见[复测协议与冻结项](M25-REMEASURE.md)与[冻结基线](M25-COST.md)。

## 1. 执行概况

- 批次目录：`/home/muzs/.local/state/dsh-fleet-evals/M25-B-v1-rev2`（私有本地产物，未提交仓库）。
- 冻结版本：`revision: 2`，被测提交 `b563aee`，96 个样本位顺序哈希 `581981895ea5bf511326961fd402248c555ea4df244a7c95b68b5cbe7bb4c6a9`。
- 配置：Worker Codex `gpt-6.3-astra/xhigh`，根会话与 Verifier DS `deepseek-flash/max`，Agy 禁用，跨家族强制，并发 1。
- 单次上限 45 分钟 / 60 万 token；整批上限 36 小时 / 3000 万 token。
- 实际：96/96 均 `finished`，批次墙钟约 **3.04 小时**（10,926,810 ms）；已知用量 **15,488,867 token**，停损计费 `budgetDebited=16,088,867`，未触发单次或整批预算上限。
- 唯一异常：第 96 号样本 `01/r1/C` 在根会话遥测阶段以 `telemetry_error` 结束（偏差 `missing_root_model`），无 usage/评价/分数记录；按协议保留缺测，不重跑、不补写。

## 2. 质量结果

| 组 | 完成数 | 最终 hidden 成功 | 说明 |
| --- | ---: | ---: | --- |
| A（brief-only） | 24 | 0/24 | 全部 hidden 退出 1 |
| B（context-only） | 24 | 0/24 | 全部 hidden 退出 1 |
| C（context + Gate 0） | 24 | 0/24 | 23 次 hidden 退出 1；`01/r1/C` 遥测失败缺测 |
| D（context + Gate 0 + checks + Verifier） | 24 | **24/24** | 全部首轮 `changes_requested`，返工后 `passed` 且 `productionAccepted=true` |

- D 首轮检出：**24/24**（首轮 checks `npm run check` 失败且 Verifier 给出 `changes_requested`，`crossFamily=true`、`crossProvider=true`）。
- D 误通过：**0/24**；D 返工次数 24；D 平均代次 2.04，最终可见/隐藏均为 0/0。
- 独立场景 06/08/11/12、clean-control 9 次和独立盲判未在本批 96 次中执行；因此正式 `p2-readiness.mjs` 对 `status.json` 返回 `ready: false`，除本次缺失的计费外还缺上述质量项，不能把本批结果当作完整 P2 readiness。

## 3. 成本结果

| 指标 | C | D | D/C | 1.5× 门槛 |
| --- | ---: | ---: | ---: | --- |
| 耗时（ms） | 1,887,230 | 5,115,838 | **2.7108×** | 未通过（需 ≤ 1.5×） |
| token | 2,866,698（23 个完整样本 + 1 缺测） | 7,123,593 | 未正式判定（已知比值 2.4849×） | 未通过/缺测：`m25-cost.mjs` 因 C token 缺失退出 1 |

- 即使把缺失的 `01/r1/C` 按 0 token 乐观处理，已知 D/C token 比值仍为 2.48×，高于 1.5×；但协议要求完整计量后才能正式判定，因此 token 项保留为不可判定。
- 耗时项计量完整，已明确超过 1.5× 门槛；成本门禁整体失败。
- 单次最高用量：第 90 号 `01/r3/D`，449,207 token（低于 60 万）。
- 按组已知 token：A 2,787,764；B 2,710,812；C 2,866,698；D 7,123,593。D 组 token 高于 C 组，且返工带来额外代次成本；R3 输入精简没有使端到端成本达到 1.5× 目标。

## 4. 结论与下一步

1. 本批 96 次固定配对已完成记录，质量信号上 D 组 24/24 检出并返工通过，未出现误通过；但缺少独立盲判、附加场景与 clean-control，不能单独宣告 P2 晋级。
2. 耗时 D/C = 2.71×，明显超过原 1.5× 目标；token 因 C 组 1 个样本缺测无法正式判定，但已知部分也高于 1.5×。按 M2.5 门禁维持 **No-Go**，不进入 M3/M4。
3. 若宿主希望继续，需要先决定：进一步降本（包括降低 Worker 推理强度/模型或减少代次成本和 Verifier 开销）并用新的冻结批次复测，或由宿主重新定义成本口径并留痕；任何新批次必须保留本批记录与原 1.5× 口径对照，不能补跑择优。

## 5. 复现与检查命令

```sh
node evals/stage1/formal/p2-readiness.mjs "$HOME/.local/state/dsh-fleet-evals/M25-B-v1-rev2/status.json"
node evals/stage1/formal/m25-cost.mjs "$HOME/.local/state/dsh-fleet-evals/M25-B-v1-rev2/status.json"
```

`p2-readiness.mjs` 输出 `ready: false`（缺场景验证、D detection/falsePass 字段、clean-control、盲判及 C token 成本）；`m25-cost.mjs` 因 C token 缺测退出 1。原始逐样本记录位于批次目录 `results/001.json` 至 `results/096.json`，批次汇总位于 `status.json`。
