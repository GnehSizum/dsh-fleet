# M6-Pilot 冻结协议

本轮仅做离线验证，三组均未实测。冻结协议中的批准状态始终为 `pending`，真实批次需宿主单独签字。

| 项目 | 冻结值 |
| --- | --- |
| subject（产品源码） | `bc1240ff82333319fbaa46603630aaee3a3948bc` |
| batchId | `M6-pilot-v1` |
| protocolHash | `28c7c66d74d26ad497ff0365b4f8ca31446b98a83ff34575b2bc07b732e69d9e` |
| Git 夹具基准 | `92878d41f4f67ca6f505b1801f0f6be3bc62c624` |
| 整批上限 | 4,800,000 token、3 小时，含组间间隔 |
| 每组上限 | 1,200,000 token、45 分钟，三组正常额度合计 3,600,000 token。批次余量不得追加样本或扩大单组额度 |
| Fleet 内层 | 单票 1,000,000，团队每票 500,000，团队合计 1,000,000 token |

[预检](m6-pilot.mjs)对 pilot、夹具文件内容、统一路径下的三份计划和部署配置计算 SHA-256。临时路径、会话和时间不参与。宿主另行核对产品源码、锁文件、构建和工具版本、hook 哈希与隔离环境。协议摘要不能代替审批文件哈希或具体计划摘要。评测提交仅包含评测文件。保留 M5 的 `48ebb050…`、旧 1.5× 门禁及 No-Go 历史，不使用旧 96 题、签字或结果目录。

## 固定顺序和判定

每组各一次，独立仓库、根会话、stateDir 和预算账目。Worker 为 Codex / gpt-6.3-astra / xhigh，root 和独立 Verifier 为 deepseek-flash / max，Verifier 使用 minimal。禁降级、Agy、fallback、额外派发、嵌套、手动验收、合并或推送。

1. single 关闭团队，以一次 `fleet_delegate` 交付两项修复。通过阻塞等待脚本和 SQLite 核对当前代，验收两条任务命令及 `node combined.js`。
2. serial 使用两个无前置依赖的任务，并发上限 1。宿主以实际会话和到期时间调用 `approve()`，独立固定文件哈希，用 `approvedPlan()` 复核 `lightweight`。根首步仅允许一次 `fleet_team_start({approvalId, expectedPlanDigest})`。宿主从冻结任务取得验证命令，核实一次性回执、等待、验收与终态报告。禁止根重写 DAG。
3. dual 沿用 serial 计划和审批流程，并发上限 2。各组的全局、仓库及 Codex 池并发上限同步。仅两团队都成功且 dual 实测峰值达 2 时报告配对加速，单次结果不能估计波动或推广收益。

分页任务只改 `clamp/src/clampLimit.js`，正整数封顶 100，其他返回 20。去重任务只改 `dedupe/src/dedupe.js`，按字符串 id 保序保留批内及跨批首次记录。分别执行 `node clamp/test.js`、`node dedupe/test.js`。本地包 pilot-data 提供测试数据，Git 工作树的 Gate 0 读取同源 vendor 副本。根目录的 node_modules 排除在 Git 基准外，团队通过 `integration.dependencyPaths = ["node_modules"]` 只读挂载，`node combined.js mounted` 必须从该包加载数据，缺失即失败。命令各限 30 秒，预期退出 0。

质量成功要求最终代证据绑定、范围和反作弊检查有效，Gate 0 全绿、跨家族 Gate 1 通过且 productionAccepted。团队还须两票均成功、终态 succeeded、组合检查通过且无冲突。有效 changes_requested 最多原票返工一次，团队瞬态故障最多重试一次，single 沿用产品调度器重试。禁止补跑择优。

## 停止和报告

- 每个事件及每 200 ms 对账，另设墙钟定时器。单组或批次的时间、已知用量任一触线即停。时钟回退、身份或委托不符、非法工具顺序、审核失败导致证据不足、遥测无法对账或人工中断均暂停。保留迟到用量和超额值。位置一经预留不得覆盖，中断或未封存不得续跑。
- root 和 Verifier 按会话、轮次、步骤和事件序号去重，Fleet 排除重放，通知与根计量交叉核对。只有未提交的 assistant/attempt 完全缺 usage 且其他证据齐全，才可保留质量判定。逐位记录 `unmeteredAttempts`、`meteringComplete=false`、`tokens=null` 和 `knownTokens` 下限。已提交消息缺测、部分样本或投影冲突仍停。完整成本和涉及缺测的 token 比不可判定。
- 完整计量按实扣费，缺测按单组上限与已知下限的较大值预留。预留不计入用量。仅质量成功且唯一缺口为上述失败尝试的缺测行可继续。每组保存私有记录、封印与审计证据，报告列出质量、成本下限、重试返工、峰值、回退、集成、停止及余额。

## 宿主批次批准

从仓库根目录执行 `node --import ./tests/support/register-ts.mjs evals/m6/m6-pilot-runner.mjs --preflight`。预检不读取批次批准，成功应返回上表摘要、`modelCalls: 0` 和 `hostApproval: "pending"`。宿主仍须独立核对构建、账户、预算和隔离。离线测试未验证真实凭据隔离、模型可用性、用量或并发收益。

仅在决定批准真实批次后，由宿主执行以下签字命令。将 OUT 设为仓库外的规范绝对路径，父目录须已存在、归当前用户或 root，禁止组或其他用户写入（带 sticky bit 的目录除外）。输出须不存在或是当前用户所有的 0700 空目录。禁止复用 M5 或历史批次。

```sh
node --import ./tests/support/register-ts.mjs scripts/approve-m6-pilot.mjs \
  --out "$OUT" --approved-by "$NAME" --reason "$REASON" --ttl-ms 10800000
```

签字仅生成文件，默认有效期 3 小时。保存返回的绝对路径 `path` 和 SHA-256 `fileHash`。脚本独占创建 `<OUT>.approval/<fileHash>.json`，不得覆盖。批准绑定协议、subject、两级预算、组顺序、三种模型身份及输出路径。文件须为当前 euid 所有、单链接、0600、至多 64 KiB 的规范 JSON，拒绝符号链接。签字依赖宿主账户与私有目录权限，摘要用于检测内容变化，不能鉴别同一账户下的伪造者。

**真实执行会调用模型。** 每次只运行一组，按 single、serial、dual 顺序逐组复核。APPROVAL 使用上一步返回的原路径。

```sh
node --import ./tests/support/register-ts.mjs evals/m6/m6-pilot-runner.mjs \
  --slot "$GROUP" --out "$OUT" --approval "$APPROVAL"
```

首组独占写入批准目录的 `claim.json` 和输出目录的 `batch.json`，记录摘要、批准人和时间。后续组核对同一批准、预留、顺序、封印和预算。每组启动宿主前和模型启动前均复核有效期。禁止删除预留、重签续跑或补跑。批次签字不替代团队计划审批。`--report --out "$OUT"` 离线读取已有批次，兼容旧记录。报告与预检均禁止传入 `--approval`。
