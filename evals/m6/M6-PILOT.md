# M6-Pilot 冻结协议

本轮只冻结协议并做离线验证。宿主批准状态为 `pending`，三组均未实测。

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
- 当前 [runner](m6-pilot-runner.mjs) 和 [host](m6-pilot-host.mjs) 均拒绝真实入口。后续须宿主单独授权并接入批次签字校验，绑定协议、构建、预算、账户与全新输出目录，再逐位执行和复核。离线替身未验证真实宿主、凭据隔离、模型可用性、实际用量或并发收益。
