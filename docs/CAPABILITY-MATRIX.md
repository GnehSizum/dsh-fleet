# 能力与隔离矩阵（2026-12-20）

> 只读事实表；以当前源码为准，不是生产验收承诺。来源：`src/deployment.ts`、`src/app/verification.ts`、`src/app/verifier.ts`、`src/team/plan.ts`、`src/app/team/report.ts`、`docs/OPERATOR.md`。
> 本机 profile：`verification.isolation: host`（macOS），因此 Gate 0 的验证等级是 `unisolated`，不是 `isolated`。是否把 host 结果当作本地验收必须由宿主显式决定；不得等同于 Linux bwrap 生产隔离。

## 执行器

| 执行器 | 启用条件 | 默认模型 / 推理强度 | 工作区/隔离边界 | 团队（静态） |
| --- | --- | --- | --- | --- |
| Codex | 内置；需本机 Codex CLI 已登录 | 模型由 CLI 决定（可被全局/会话/显式覆盖）；effort 默认 `medium` | 独立 worktree；Codex sandbox 默认 `workspace-write`；`read-only` 与 `autoReview=true` 互斥 | 允许（在团队并发与 gate 范围内） |
| Grok | 内置，需 Grok Build CLI 已登录 | CLI 默认模型，effort 默认 `high` | 独立 worktree，CLI 沙箱为 `workspace`，规划和只读工单为 `read-only` | 允许，实际模型须与审批一致 |
| DeepSeek（DS） | 内置 DSH 宿主会话 | 默认 `deepseek-flash` / `high` | 独立 worktree；DS worker 受宿主工具策略约束，不是 bwrap OS 沙箱 | 允许（模型身份/跨家族按当前规则） |
| Agy（Antigravity） | 默认禁用；`agy.enabled=true`；`agy.isolation` 为 `bwrap` 或 `tool-policy` | 默认 `gemini-4-neon-high`；`effort` 被忽略（档位由模型 ID 决定） | 单票可用 `tool-policy`（ACP 权限策略）；**团队 Agy 任务要求 `agy.isolation=bwrap`** | 需要 enabled + bwrap；否则 `agy_isolation_unproven` / 拒绝 |

- 执行器池默认 `codex=2`、`agy=2`、`ds=2`、`grok=2`，全局 `maxConcurrent` 默认 4；`pools` 单独可配。
- 普通工单按 **显式 ticket → 会话默认 → 全局默认 → 部署默认** 解析 model/effort；推荐模式下该层不固定 model/effort，主 agent 必须在 `fleet_delegate` 中按任务显式选择（DS/Codex/Grok 还需 effort）。
- 所有持久写入在独立 worktree；ownedPaths 租约与并发边界独立于执行器。

## Gate 0（宿主检查）与 Gate 1（独立验收）

| 项目 | 取值 / 条件 | 结果标签 |
| --- | --- | --- |
| Gate 0 `verification.isolation` | `bwrap` | `verificationLevel: isolated` |
| Gate 0 `verification.isolation` | `host`（当前 Mac profile） | `verificationLevel: unisolated`，不得冒充 isolated |
| Gate 0 凭证 | `verification.enabled` 默认 true；需要绑定 evidenceDigest/runId/reportId；`requireGate0` 以审批后的团队 policy 为准 | 失败/缺失 → `gate0_unproven` |
| Gate 1 `review.backend` | 默认 `dsh`；`codex` 只读；`agy` 需 enabled + Linux bwrap 空笼（无则 503 verifier_unavailable，不能回退）；`auto`：builder 为 gpt → agy，否则 codex；builder family unknown → 409 | 不是 cross-family、缺 verifier、review 非 passed → `review_not_accepted` 等 |
| Gate 1 触发 | 单票默认不要求独立 verifier，由 policy/command 决定；静态团队可要求 `requireVerifier` | 没有通过的 review/证据绑定 → unproven |
| 证据约束 | `truncated:true`（补丁截断、二进制等）不得 passed；已用 `fleet_evidence_file` 可读全量页，未覆盖不得通过 | `evidence_truncated` / `truncated_evidence` |

## 团队与验收的硬条件（摘要）

- 团队默认关闭（`team.enabled=false`）；启用后静态计划必须先被宿主批准并已冻结 planDigest；运行中改变计划需重新批准。
- 团队内的 Agy 任务：`agy.enabled=true && agy.isolation=bwrap`，有 bwrap worktree 审计回执；否则生产验收 `isolation_unproven` / `agy_isolation_unproven`。
- 团队生产验收还核查 Gate 0（`requireGate0`）、独立 verifier（`requireVerifier`）、集成 checks 与 integration tree 绑定；`metering` 只是观测，不影响验收。
- `production` 的三态：`accepted` 需要所有约束；缺证据/旧记录/隔离未证明是 `unproven`；明确失败是 `rejected`。调度 `succeeded` 不等于生产验收。
- 任何自动 merge/push 都不存在；最终合并由人决定。

## 常见失败标签（只读诊断）

`isolation_unproven`、`agy_isolation_unproven`、`gate0_unproven`、`missing_verifier`、`review_mismatch`、`review_not_accepted`、`cross_family_unproven`、`stale_evidence`、`truncated_evidence`、`usage_mismatch`、`missing_usage`。

## 取证上限（`config.evidence`）

| 配置 | 默认 | 作用 |
| --- | --- | --- |
| `evidence.maxPatchBytes` | `65536`（64 KiB） | `fleet_evidence` 返回的 `patch` 展示/截断阈值；超过即 `truncated: true`。完整补丁用 `fleet_evidence_file` 分页读取 |
| `evidence.maxReadBytes` | `8388608`（8 MiB） | 单次只读取证的文件总量/补丁与 git 输出上限；超过则拒绝取证 |
| `evidence.maxSnapshotBytes` | `134217728`（128 MiB） | 团队快照的基础树/合成文件总字节上限 |

- 默认值与原硬编码一致，不改变既有行为；`maxPatchBytes` 实际按不超过 `maxReadBytes` 夹紧。
- 提高 `maxReadBytes` 允许更大的只读取证窗口，但不会绕过 `truncated`、证据 digest、路径租约或独立验收。
- 示例：`evidence: { maxPatchBytes: 262144, maxReadBytes: 33554432 }`。

## 依赖目录（node_modules）安全挂载

- 单票 `context.dependencyPaths`（数组 ≤20，仓库相对路径，同一个 `dependencyPaths` schema）可声明宿主已准备好的依赖目录（例如 `node_modules`）。
- 校验：拒绝绝对路径、穿越、敏感路径、目录别名/覆盖、链接逃逸；路径不得与 worktree 顶层挂载冲突。
- Linux bwrap Gate 0：校验后用 fd 只读 bind 到 `/work/<path>`（不复制，不写入 worktree）；结束后关闭 handle。macOS `host` 模式只做校验，不产生独立挂载（`unisolated`）。
- 依赖目录仍由宿主管理；未声明目录在隔离环境不可见。

## 待宿主决策

1. macOS `host` 结果是否可以作为带 **显式 `host-attested` 标记**的本地验收？当前默认不将它与 Linux bwrap 的 `isolated` 等同。
2. 是否为各模型/后端维护更细的“可用模型/effort”动态清单（以实际 runtime 目录为准；不要在文档中写死可用列表）。
