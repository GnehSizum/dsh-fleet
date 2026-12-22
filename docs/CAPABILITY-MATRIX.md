# 能力与隔离矩阵（2026-12-22）

> 只读事实表；以当前源码为准，不是生产验收承诺。来源：`src/deployment.ts`、`src/app/verification.ts`、`src/app/verifier.ts`、`src/team/plan.ts`、`src/team/report.ts`、`docs/OPERATOR.md`。
> macOS profile 示例：`verification.isolation: host`（macOS），因此 Gate 0 的验证等级是 `unisolated`，不是 `isolated`。是否把 host 结果当作本地验收必须由宿主显式决定；不得等同于 Linux bwrap 生产隔离。

## 执行器

| 执行器 | 启用条件 | 默认模型 / 推理强度 | 工作区/隔离边界 | 团队（静态） |
| --- | --- | --- | --- | --- |
| Codex | 内置；需本机 Codex CLI 已登录 | 模型由 CLI 决定（可被全局/会话/显式覆盖）；effort 默认 `medium` | 独立 worktree；Codex sandbox 默认 `workspace-write`；`read-only` 与 `autoReview=true` 互斥 | 允许（在团队并发与 gate 范围内） |
| Grok | 内置，需 Grok Build CLI 已登录 | CLI 默认模型，effort 默认 `high` | 独立 worktree，CLI 沙箱为 `workspace`，规划和只读工单为 `read-only` | 允许，实际模型须与审批一致 |
| DeepSeek（DS） | 内置 DSH 宿主会话 | 默认 `deepseek-flash` / `high` | 独立 worktree；DS worker 受宿主工具策略约束，不是 bwrap OS 沙箱 | 允许（模型身份/跨家族按当前规则） |
| Agy（Antigravity） | 默认禁用；`agy.enabled=true`；`agy.isolation` 为 `bwrap` 或 `tool-policy` | 默认 `gemini-4-neon-high`；`effort` 被忽略（档位由模型 ID 决定） | 单票可用 `tool-policy`（ACP 权限策略）；**团队 Agy 任务要求 `agy.isolation=bwrap`** | 需要 enabled + bwrap；否则 `agy_isolation_unproven` / 拒绝 |

- 执行器池默认 `codex=2`、`agy=2`、`ds=2`、`grok=2`，全局 `maxConcurrent` 默认 4；`pools` 单独可配。
- 普通工单按 **显式 ticket → 会话默认 → 全局默认 → 部署默认** 解析 model/effort；推荐模式下该层不固定 model/effort，主 agent 必须在 `fleet_delegate` 中按任务显式选择（DS/Codex/Grok 还需 effort）。
- 项目改动应留在独立 worktree。ownedPaths 用于租约和范围检查，不授予写权限。CLI 自身可能另写缓存或状态。

## Linux 启动策略与证据

`src/app/sandbox.ts` 的 `planSandbox` 只为本次启动选择参数。先匹配文件系统模式、Git 元数据和临时目录要求，再按 `host < tool-policy < os-enforced-fs` 检查等级。原生能力足够时不探测外笼。能力不足且提供了适用的外笼时才尝试外笼。无匹配项即拒绝，只有显式 `allowDegraded` 才允许降低等级并标记 `degraded`，不能放宽其他要求。生产调用均未开启降级。

| 路径 | Linux 计划 | 能力依据和边界 |
| --- | --- | --- |
| Codex 0.179.0 | native，os-enforced-fs | `exec --help` 列出 `-s read-only/workspace-write` 和固定 workspace-write 的 `--approve-for-me`。续跑使用 `sandbox_mode` 与 `approval_policy="never"`。版本及 multi_agent guard 不证明内核执行效果。[沙箱说明](https://developers.openai.com/codex/sandbox/) |
| Grok 1.0.116 | native，os-enforced-fs | 本机帮助有 `--sandbox <PROFILE>`。[官方说明](https://docs.grok.com/build/features/sandbox) 列出 Linux Landlock 和 macOS Seatbelt。workspace 允许写 cwd、临时区和 Grok 状态，read-only 仍允许后两处。strict 允许写 cwd，Fleet 不选它。未实测具体后端、网络限制或 macOS 行为。 |
| Agy 1.6.1 单票未指定隔离或指定 tool-policy | tool-policy | 保留 ACP 工具裁决，不声明 OS 文件保护。 |
| Agy bwrap 工单及空目录验收 | outer-cage，os-enforced-fs | Linux x64，使用 /usr/bin/bwrap。本机版本 0.9.0。工单挂载唯一可写项目树，空笼无项目挂载。探针不共享网络、不挂载凭据。缺少 bwrap、userns 被禁或笼内 ACP 探测失败时拒绝对应执行，不转为裸跑。 |

本机只查版本、帮助、配置文件是否存在，在断网空 HOME 下只发 ACP initialize。协议 1 声明 oauth-personal、gemini-api-key、agent-platform，未见可验证的隔离回执或短期令牌接口。CLI 与 ACP 均有 `--sandbox`，[终端沙箱文档](https://antigravity.google/docs/sandbox/?tab=cli) 说明 Linux 使用命名空间，配置键为 `enableTerminalSandbox`，不可用时开关可能无效。不能据此保证 ACP 文件工具受限。`agy help acp` 的 `--cloud_code_endpoint` 指 CCPA API，未验证任意模型端点或代理兼容性。[Headless 文档](https://antigravity.google/docs/cli/headless/) 规定失败时非零退出，JSON 可检查 status/error。未登录、未执行模型请求、未验证个人设置或实际错误响应。

`git rev-parse --git-dir --git-common-dir` 确认 linked worktree 的 .git 文件指向主仓 .git/worktrees 下的目录。指针可写、目标可写是两个独立风险，额外可写根或临时区覆盖目标时尤其需要核查。本次会话 findmnt 显示指针和主仓元数据均只读。单独运行 codex sandbox 被 app-server 套接字目录权限检查阻止，Grok 未找到独立命令探针。两者均标记 gitMetadataPolicy=unverified，不推断其他启动环境的写边界。

`src/app/linux-bwrap.ts` 保留目录规范化、嵌套挂载和硬链接检查，以 fd 挂载 worktree 并将 .git 指针覆挂为只读，主仓未挂载。正式执行共享网络，x86_64 seccomp 仅允许 socket 创建 IPv4/IPv6 套接字，阻断共享网络命名空间中的抽象 Unix 套接字访问，并拒绝其他 ABI、x32 和 io_uring_setup。它不限制 IP 目的地。`agy-cage.ts` 和 `agy-oauth.ts` 仍负责私有 HOME、隔离 D-Bus 和个人 OAuth 副本。

`RunHandle.sandboxReceipt` 是内存中的启动声明，记录 runtime、层、等级、能力、降级标志、参数依据及可用版本。健康检查仍只反映可用性。ACP initialize 成功后才记录原有的 agy/bwrap-worktree/runId 审计行。Gate 0、团队验收和审批继续使用各自的实测证据，不能由启动声明补齐。后续若持久化，应新增按 runId 绑定的版本化审计事件，单独验证启动后的执行证据，再迁移验收读取方。Auth/Egress Proxy、macOS Seatbelt 适配和 ARM64 过滤器另行实施。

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
