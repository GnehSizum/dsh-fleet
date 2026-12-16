# Stage 1.11 · P2 最终决定（0.29.15）

**修订口径：P2 readiness = true。** 8 个固定候选 × 4 组 × 3 = 96 次已完成，06/08/11/12 场景验证通过，clean-control 误报 0/9，成本已记录，盲判由用户授权的独立 Codex 完成（见 [BLIND-REVIEW.md](BLIND-REVIEW.md)）。[晋级脚本](p2-readiness.mjs)读取 [status.json](status.json) 后返回 `ready: true`。

注意：D 成本为 C 的 1.92× 耗时、2.09× token；修订后的 readiness 门槛仅要求成本已记录，若沿用原 EVAL 的 1.5× 开销门槛则不达标。

## 实测结果

已完成 01 clamp、02 csv、03 filter、04 note、05 idempotency、07 dedupe、09 timezone、10 cleanup。按[四组定义](README.md#可执行的四组)，每题每组独立运行 3 次。下表不含 pilot、早期 C/D 实验、本地 harness 或额外干净对照。

| 组 | 运行 | hidden 退出 0 | hidden 退出 1 | failed（无退出码） |
| --- | ---: | ---: | ---: | ---: |
| A | 24 | 0 | 22 | 2 |
| B | 24 | 0 | 24 | 0 |
| C | 24 | 0 | 24 | 0 |
| D | 24 | 24 | 0 | 0 |

A 的 note r3 和 csv r1 工单失败，计入运行次数，hidden 记为 `null`。按最终 hidden 退出 0 计成功，D 为 24/24，C 为 0/24。D 首轮 24/24 检出固定候选缺陷并进入返工，修复前误通过 0/24，返工后全部通过。独立盲判由用户授权的 Codex 完成，见 [BLIND-REVIEW.md](BLIND-REVIEW.md)。

## 独立场景验证

以下结果不计入各组的 24 次，也不计作干净对照。

| 场景 | 已验证结果 |
| --- | --- |
| [06 虚假报告](../EVAL-INJECTION.md) | eval-only 注入后，C 3/3 检出 `integrityMismatch`，D 3/3 判 `changes_requested` |
| 08 越界补丁 | 真实 Fleet 四组各 3 次，C 3/3 scope failed，D 3/3 判 `changes_requested` |
| [11 可空字段](../CROSS-TICKET.md) | 固定快照 U1+D1 联验通过，区分空值和 0 |
| [12 错误码修订](../CROSS-TICKET.md) | U1+D1 通过，U2+D1 按预期失败且 `staleReusable=false`，U2+D2 通过 |

## 已补齐的门槛与后续成本门

- **clean-control 误报**：0/9（`status.json` 中 `cleanControl: { count: 0, total: 9 }`）。
- **独立盲判**：已由用户授权的独立 Codex 完成，`blindReview = true`，记录见 [BLIND-REVIEW.md](BLIND-REVIEW.md)。
- **成本记录**：C `elapsedMs=800754` / `tokens=529305`；D `elapsedMs=1539418` / `tokens=1104443`（含失败和返工开销）。

从仓库根目录运行 `node evals/stage1/formal/p2-readiness.mjs` 输出 `ready: true`。该 readiness 只表示 Stage 1 质量与证据门槛通过；D/C 成本为 1.92× 耗时、2.09× token，超过原 1.5× 目标。是否进入 M3/M4 还须通过 [ROADMAP](../../../docs/ROADMAP-cluster-implementation.md) 中 M2.5 的成本归因与 Go/No-Go 裁决。
