# M5-C2 真实试点结果（M5-C2-v5）

**日期**：2026-12-17  
**被测提交**：`54c3ebe13cfc4bb6e8d6464f8448cc1d6c920203`  
**协议摘要**：`48ebb050e9031e5a352b9aa823a3fc1e13106a04ec6930016a97f7d5b2533629`  
**批次目录**：`~/.local/state/dsh-fleet-evals/M5-C2-v5`（私有，不提交原始记录）  
**宿主授权**：2026-12-17 批准修订 single 等待机制、新批次及 DSH 内部重试遥测口径（详见 [M5-PILOT.md](M5-PILOT.md)）。

## 结论摘要

- 三组质量结果均为 **成功**（single/serial/dual 各 1 次成功，1/0/0）；两票均通过 Gate 0、独立跨家族 Verifier、`productionAccepted=true`；团队集成检查 `combined` 通过、无冲突；dual 实际峰值并发 **2**、串行回退 0。
- 墙钟对照：serial **143,197 ms**，dual **77,157 ms**，双并发/串行提速 **1.8559×**；集成验证耗时 427 ms / 584 ms。
- 成本计量：single 完整（120,034 token）；serial/dual 因 root 首步工具参数非法触发 DSH 内部 `llm/retry`，失败尝试无 provider usage，按修订口径记录 `unmeteredAttempts=1`、`meteringComplete=false`、`tokens=null`，仅能报告**已知下限**：serial ≥292,201、dual ≥283,635 token；双并发/串行 token 比不可判定。
- 批次预算扣除（含未计量尝试保守预留整位 1,200,000）：**2,520,034 / 3,600,000 token**，剩余 1,079,966；三组均无停止原因、无协议偏差、无人工介入。
- 未改变旧 1.5× 门槛与 M2.5 No-Go 记录；未默认启用团队，也不据此扩大并发。

## 分组结果

| 组 | 成功/失败/缺测 | 状态 | 墙钟 ms | token | Builder token | 编排审查 token（含下限） | 重试返工 token | 峰值/回退 | 集成 |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| single | 1/0/0 | finished, success | 68,194 | 120,034（完整） | 71,816 | 48,218（40.17%） | 0 | 1/0 | 不适用 |
| serial | 1/0/0 | finished, success, 成本不完整 | 143,197 | ≥292,201 | 138,375 | ≥153,826 | 0 | 1/0 | passed, 427 ms, 0 冲突 |
| dual | 1/0/0 | finished, success, 成本不完整 | 77,157 | ≥283,635 | 125,345 | ≥158,290 | 0 | 2/0 | passed, 584 ms, 0 冲突 |

## 明细与计量修订

- 三组均通过隔离运行（独立 DSH_HOME/profile、stateDir、夹具仓库、缓存与预算；无网络/空凭据离线预检 `modelCalls:0`；凭据只读挂载）。
- 模型身份：Worker `gpt-6.3-astra / xhigh`（Codex），root 与 Verifier `deepseek-flash / deepseek-account / max`（DS），Verifier 预设 minimal；跨家族强制、无降级、Agy 未调用、fallback 关闭。
- 每票记录含 Gate 0 实测、范围/反作弊/指纹、evidenceDigest、reviewVerdict=passed、productionAccepted=true、crossFamily=true；每代 requestId 固定，无重试/返工。
- serial/dual 各出现 1 次 DSH 根会话内部重试（`assistant/attempt` 无 usage，随后 `llm/retry`，原因为工具参数 JSON 非法）；失败尝试用量无法从 DSH/ provider 取得，修订口径不伪造 0：记录 `unmeteredAttempts=1`、`meteringComplete=false`、`tokens=null`、`knownTokens` 为已测量步骤下限，预算按整位上限制预留 1.2M。质量成功与成本完整性分别标注。
- single 无重试，`unmeteredAttempts=0`、`meteringComplete=true`；每成功成本 120,034 token / 68,194 ms（n=1，无法估计波动）。
- 所有中断的早期尝试与诊断批次均保留原目录，不覆盖、不择优补跑；v5 内三组按 fixed 顺序各执行一次。

## 限制与后续

1. 样本量 n=1/组，不能估计方差或推广收益；本结果只描述本次配对。
2. 团队成本受 DSH 内部重试失败尝试无 usage 影响，无法判定双并发 token 比，也不能判定成本门槛；旧 1.5× 对照和 M2.5 No-Go 保留。
3. 后续若要扩大试点或默认启用，需先解决 DSH 根会话失败尝试遥测（或避免 root 大 JSON 参数导致的内部重试），再由宿主重新评估成本/质量与默认启用。
4. Gate 2/3、自动合并/提交/推送仍不在本轮范围；团队默认关闭、并发上限 2、Agy 禁用保持不变。
