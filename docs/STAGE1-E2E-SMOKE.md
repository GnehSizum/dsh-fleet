# 阶段 1 成果导向真实 E2E 冒烟清单（待宿主授权）

状态：未执行。需要宿主单独批准、准备真实模型/认证与隔离环境；本清单不使用 token 成本比作为通过条件。

## 前置条件

- Linux x86_64、`/usr/bin/bwrap`、当前用户可用的 `codex` 与 `~/.local/bin/agy`。
- Agy 个人 Google OAuth 登录：先执行 `agy login`；宿主通过 `/usr/bin/secret-tool` 只读查询 `service=gemini username=antigravity`，每次调用仅注入私有临时 HOME 的 0600 令牌文件，不挂载宿主 keyring/DBus。**不要使用 Google Cloud ADC/Vertex Agent Platform 路径**——它不适用于 Google AI Pro 个人订阅。
- 宿主审批静态团队计划文件哈希并配置 `team.enabled`、`agy.enabled: true`、`agy.isolation: bwrap`（仅 Agy 写笼需要）与 `review.backend: auto`；默认配置仍关闭。
- 使用仓库外全新临时仓库/stateDir，冻结被测提交、模型、提示词和预算；不执行自动 merge/commit/push。

## 冒烟用例（每项由宿主单独授权执行）

0. **已完成的最小直接冒烟（2026-12-21）**：Agy 讨论室单轮（2 次真实模型调用、`gemini-4-neon-high`、usage 已记录）与直接只读 Verifier（合法 verdict、模型身份确认）通过；以下 Fleet 全链路仍待宿主显式授权。

1. **Codex 写 + Agy 只读审**：Codex 修复一个小缺陷，`fleet_verify` 通过 Agy 空笼只读 Verifier 返回 `passed` 且 `productionAccepted=true`；核对 `verifier_backend`/隔离审计、跨家族证明（gpt ≠ gemini）与实际模型 ID。
2. **Agy 写笼 + Codex 只读审**：Agy 在 `isolation: bwrap` 下写工单 worktree，经宿主提取补丁/范围检查后由 Codex 只读 Verifier 审阅；验证无法写主仓/宿主敏感路径，团队生产验收核对 `bwrap-worktree` 审计。
3. **缺陷与返工**：注入一个已知缺陷/测试失败，验证 Gate 0/1 阻断、`changes_requested` 后最多一次返工、复验通过；记录人工干预、失败与恢复。
4. **依赖与团队集成**：两个带只读依赖层/依赖顺序的任务经审批团队执行，检查 Gate 0/1、集成快照与集成检查，`production.status=accepted`；核对 `production` 与 `metering` 独立。
5. **讨论室（若启用 Agy 适配器）**：显式 `--enable --adapter agy` 的只读多轮讨论，缺测 usage 记 null；验证只读、无工具/权限事件、输出脱敏，结论仅建议。

## 记录与判定

- 每项记录实际模型/provider/family、隔离方式、审批/证据绑定、Gate 0/1/集成结果、状态、墙钟、返工/人工干预、真实错误与缺测；不测算完整成本、不设 token 成本比通过线。
- 任何真实认证、网络、权限预设或隔离条件无法确认时停止并保留现场；不得把离线测试/假进程结果称为真实端到端验证。
- Agy/fallback/团队默认保持关闭，最终晋升/默认启用由宿主另行决定；Fleet 永不自动 merge/push。
