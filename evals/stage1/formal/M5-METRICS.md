# M5-C1 成本与质量报告

**rev2 仍为 No-Go，旧成本门禁暂缓。** 本次只读重算已有 96 个样本位。D 每成功一次消耗 296,816.375 token 和 213,159.92 ms。C 没有成功样本，单位成功成本无定义。下文指标用于后续[三组小试点](M5-PILOT.md)报告，未提出或批准替换阈值。任何门禁或阈值调整须保留原对照并由宿主重新签字。

## 复算

从仓库根目录用 Node 24+ 运行。默认输出 JSON，加 `--summary` 输出可读摘要。只读本地文件，不加载模型、运行日志、数据库或工作树。

```sh
node evals/stage1/formal/m5-metrics.mjs
batch="$HOME/.local/state/dsh-fleet-evals/M25-B-v1-rev2"
node evals/stage1/formal/m5-metrics.mjs "$batch/status.json"
node evals/stage1/formal/m5-metrics.mjs "$batch"
node evals/stage1/formal/m5-metrics.mjs --summary "$batch/results"
pnpm test tests/eval-m5-metrics.test.mjs tests/eval-m25-cost.test.mjs
```

- 文件模式默认读取原 [status.json](status.json)。完整 C/D 成本直接复用 [compareCost](m25-cost.mjs)；缺一项时独立列出仍能判定的项。汇总缺逐次绑定，输出 `groups: null`、`unavailable: "needs per-run results"`，不反推单位成本与阶段分布。
- 目录模式只读 `results/*.json`，也可直接指定 results 目录。rev2 依据 [冻结顺序](m25-manifest.mjs) 核对 seq 与 entry，M5 依据固定三位顺序，两者未写入的位置也进分母。其他 fixture 按已提供位置统计（`coverage: "observed only"`），不能据此宣布旧门禁达标。相同记录重放只取一次，混批、身份冲突、无效计量、空目录或解析错误退出 1，不回显原始内容。退出 0 只表示计算完成，与门禁判定无关。
- 逐次最小结构为 `seq` 或 `task/rep/group` 标识、`group`（A–D、single、serial、dual）、终态、最终成绩、`elapsedMs`、`tokens/knownTokens`、`root` 和 `costs[]`。沿用 [M25 记录](M25-REMEASURE.md#3-留存脱敏记录) 的 `tickets[].runs[]`、`costs[].events/stages`。团队另带 `team`，见试点协议。只提交脱敏聚合，不提交输入、日志或逐次输出。

## 口径

**质量**　每个位置只算一次，优先使用最终 hidden 退出码，0 成功，非零失败。明确的失败、取消、超时、回滚（`rolledBack`）或集成失败计失败。缺分数、中断、未跑或仍运行计缺测。M25 的 `hidden: null` 即使附带 `success: false` 也是缺测，不能回退到前代。M5 另要求末代门禁证据。成功率为成功数 / 全部位置，另报失败和缺测。一次团队交付算一个位置。

**单位成功成本**　按组将所有位置（含失败、缺测已知开销、重试、返工）的总 token 和端到端墙钟分别除以已确认成功数。成功数为 0 时 `perSuccess` 各字段为 null。墙钟按每次根会话启动至退出或停止的 `elapsedMs` 累加，包含排队与验收，排除事后独立评分。阶段 `durationMs` 可重叠，不能相加代替墙钟，双并发尤其如此。

**计量完整性**　按 [root + Fleet 去重口径](m25-observe.mjs) 核对记录。`tokens`、`elapsedMs` 是完整值；`knownTokens`、`knownElapsedMs` 只汇总有记录的下限。明确的 0 保留，完全没有观测为 null。用量明示 null、缺 root 或执行阶段、`partialUsage`、`unknownUsage`、汇总与归因不符时，不把已知和升级为完整值。部分上报取同一范围已报总量与输入输出已知和的较大值，不累加重复来源。缺测样本数、缺失 root、阶段缺口与不一致数分别列出。停损预留 `budgetDebited`、字节数、已含迟到用量的团队 `knownTokens` 不另加。单位已知值只相对于当前已确认成功数成立，不能预判缺测样本结果。

| 归类 | 归因规则 |
| --- | --- |
| Builder 执行 | builder + retry + fallback。失败尝试、转交后的首次执行及返工执行均留在总量内。 |
| 编排与审查 overhead | root + evidence + verifier + review。evidence 和 review 是宿主阶段，无模型用量时仅计耗时，若显式上报则计 token。通知 notification 的模型步骤已在 root 内，单列次数、用量、耗时，不再加一次。 |
| 重试与返工 | retry 阶段或前一次团队 attempt 的 `retryKind=transient` 对应的下一次执行。返工绑定前代 `review.rework` 或 `retryKind=rework` 对应的下一次 builder。两者均为执行成本子集；fallback 单列，复审仍在 overhead。仅有返工次数、缺少代次成本绑定时返工金额与占比为 null。 |
| 失败消耗 | `failedRuns` 和 `unscoredRuns` 分列最终失败与缺测的位置总成本。`failedEvents` 为事件级失败，成功位置也可有失败事件，不能再加回组总计。 |
| 份额 | 各项 `share` = 该项 token / 组总 token，`knownShare` 只以已知部分计算，后者并非真实占比的上下界。分母缺失或为 0 不计算。 |

同一位置优先按 `(runId,stage,eventId)` 去重并丢弃 replay，不按 requestId 去重实际尝试。无事件才使用同一工单的阶段汇总。团队优先使用顶层 costs，否则按任务各次 attempt.cost 取数，只有团队汇总时保留可归因部分。不累加多层报告。串行与双并发列出实际峰值、串行回退次数、集成耗时、结果与冲突条数。仅配对键一致时计算串行/双并发墙钟比及双并发/串行 token 比。失败提前停止也会缩短时间，质量不齐或双并发未实际重叠时不能解释为加速。

## M25-B-v1-rev2 脱敏重算

被测版本 `b563aee`，四组各 24 位，沿用[原批次](M25-REV2-RESULTS.md)及原配置。与 status 的组总量、逐次已知量及阶段汇总交叉核对，已知合计 **15,488,867 token**，完整总量未知。表内 C 的 token 各列仅为已知部分。

| 组 | 成功 / 失败 / 缺测 | 墙钟 ms | 已知 token | Builder | root | Verifier | overhead 已知占比 | 每成功 token / ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 0 / 24 / 0 | 1,940,069 | 2,787,764 | 1,976,314 | 811,450 | 0 | 29.11% | null / null |
| B | 0 / 24 / 0 | 1,898,604 | 2,710,812 | 1,857,595 | 853,217 | 0 | 31.47% | null / null |
| C | 0 / 23 / 1 | 1,887,230 | 2,866,698 | 1,752,292 | 1,114,406 | 未见计费 | 38.87% | null / null |
| D | 24 / 0 / 0 | 5,115,838 | 7,123,593 | 4,762,055 | 1,966,835 | 394,703 | 33.15% | 296,816.375 / 213,159.92 |

- A、B 的全部成本均落在失败位置。C 的 23 次失败耗时 1,884,992 ms，消耗 2,866,698 token。另一次 `telemetry_error / missing_root_model` 耗时 2,238 ms，记录的已知量为 0，完整用量与成绩未知，无法从旧记录判定启动异常根因。C 的正式份额为 null。
- D 有 **24 个返工样本、25 轮实际返工、49 次执行**，平均 2.04 代。返工执行 3,013,089 token（42.30%）、1,885,292 阶段 ms，retry 和 fallback 均为 0。编排与审查 2,361,538 token，其中 root 已含通知 549,326 token。50 条失败事件均为宿主取证，合计 27,663 阶段 ms，无独立模型计费；最终失败位置消耗为 0。
- 旧 Stage 1 D/C 耗时 **1.9225×**、token **2.0866×**。rev2 耗时 **2.7108×**，超过 1.5×。token 仅已知部分比 **2.4849×**，分母缺测，正式比值为 null。旧脚本仍对 rev2 缺测退出 1。旧 [1.5× 门槛及决议](M25-COST.md)保留。
- 这些题限制首轮修改实现，C 仅一代，0/24 成功；D 需追加执行与复审才实现 24/24。即使单代成本接近，约两代执行已经很难压进 1.5 倍。总量比同时衡量返工工作量与编排代价，无法孤立度量编排效率。C 的单位成功成本无定义，也无法算 D/C 单位成功比。未补跑盲判、独立场景或 clean-control，不能据此签署 P2 或外推团队收益。rev2 无团队数据，串行/双并发与集成指标均不可判定。
