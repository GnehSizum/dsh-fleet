# 能力与隔离矩阵（2026-12-22）

> 只读事实表；以当前源码为准，不是生产验收承诺。来源：`src/deployment.ts`、`src/app/verification.ts`、`src/app/verifier.ts`、`src/team/plan.ts`、`src/team/report.ts`、`docs/OPERATOR.md`。
> macOS profile 示例：`verification.isolation: host`（macOS），因此 Gate 0 的验证等级是 `unisolated`，不是 `isolated`。是否把 host 结果当作本地验收必须由宿主显式决定；不得等同于 Linux bwrap 生产隔离。

## 执行器

| 执行器 | 启用条件 | 默认模型 / 推理强度 | 工作区/隔离边界 | 团队（静态） |
| --- | --- | --- | --- | --- |
| Codex | 内置；需本机 Codex CLI 已登录 | 模型由 CLI 决定（可被全局/会话/显式覆盖）；effort 默认 `medium` | 独立 worktree；Codex sandbox 默认 `workspace-write`；`read-only` 与 `autoReview=true` 互斥 | 允许（在团队并发与 gate 范围内） |
| Grok | 内置，需 Grok Build CLI 已登录 | CLI 默认模型，effort 默认 `high` | 独立 worktree，CLI 沙箱为 `workspace`，规划和只读工单为 `read-only` | 允许，实际模型须与审批一致 |
| DeepSeek（DS） | 内置 DSH 宿主会话 | 默认 `deepseek-flash` / `high` | 独立 worktree；DS worker 受宿主工具策略约束，不是 bwrap OS 沙箱 | 允许（模型身份/跨家族按当前规则） |
| Agy（Antigravity） | Linux x64 按外笼、固定安装和运行依赖自动启用，[配置与诊断](OPERATOR.md#agy-启用条件) | 默认 `gemini-4-neon-high`；`effort` 被忽略（档位由模型 ID 决定） | 默认 bwrap，仅显式启用且显式指定 tool-policy 时使用弱隔离 | 需要显式 enabled + bwrap 和审批；否则 `agy_isolation_unproven` / 拒绝 |

- 执行器池默认 `codex=2`、`agy=2`、`ds=2`、`grok=2`，全局 `maxConcurrent` 默认 4；`pools` 单独可配。
- 普通工单按 **显式 ticket → 会话默认 → 全局默认 → 部署默认** 解析 model/effort；推荐模式下该层不固定 model/effort，主 agent 必须在 `fleet_delegate` 中按任务显式选择（DS/Codex/Grok 还需 effort）。
- 项目改动应留在独立 worktree。ownedPaths 用于租约和范围检查，不授予写权限。CLI 自身可能另写缓存或状态。

### Agy 运行时支持范围

| 环境或配置 | 结果 |
| --- | --- |
| Linux x64，固定 Agy、安全文件属性、bwrap、userns、seccomp 和运行依赖通过 | 省略 enabled 或显式 true 均可注册。登录未知，正式执行另查 ACP 与认证。 |
| macOS、Linux ARM64、其他平台或任一外笼条件失败 | 不自动启用，显式 true 也不能放宽 bwrap 条件。 |
| 显式 false | 任何平台都禁用。 |
| 显式 true + 显式 tool-policy | 兼容 PATH 版 CLI 的普通实现票，不声明任何平台的 OS 文件保护。 |

运行时解析不修改 Config、旧 v1 回执或 M5/M6 协议。健康及沙箱报告只给固定原因码，`auth_probe_unavailable` 表示没有登录结论。自动注册不支持 Agy 规划票、只读执行票或自动开通团队。独立审阅仍只允许空笼。

## Linux 启动策略与证据

`src/app/sandbox.ts` 的 `planSandbox` 只为本次启动选择参数。先匹配文件系统模式、网络、凭据、项目路径、Git 元数据和临时目录要求，再按 `host < tool-policy < os-enforced-fs` 检查等级。原生能力足够时不探测外笼。能力不足且提供了适用的外笼时才尝试外笼。无匹配项即拒绝，只有显式 `allowDegraded` 才允许降低等级并标记 `degraded`，不能放宽其他要求。生产调用均未开启降级。

| 路径 | Linux 计划 | 能力依据和边界 |
| --- | --- | --- |
| Codex 0.179.0 | native，os-enforced-fs | `exec --help` 列出 `-s read-only/workspace-write` 和固定 workspace-write 的 `--approve-for-me`。续跑使用 `sandbox_mode` 与 `approval_policy="never"`。版本及 multi_agent guard 不证明内核执行效果。[沙箱说明](https://developers.openai.com/codex/sandbox/) |
| Grok 1.0.116 | native，os-enforced-fs | 本机帮助有 `--sandbox <PROFILE>`。[官方说明](https://docs.grok.com/build/features/sandbox) 列出 Linux Landlock 和 macOS Seatbelt。workspace 允许写 cwd、临时区和 Grok 状态，read-only 仍允许后两处。strict 允许写 cwd，Fleet 不选它。未实测具体后端、网络限制或 macOS 行为。 |
| Agy 1.6.1 显式启用且指定 tool-policy | tool-policy | 保留 ACP 工具裁决，无 OS 文件边界，不能用于生产验收。 |
| Agy bwrap 工单及空目录验收 | outer-cage，os-enforced-fs | Linux x64，使用 /usr/bin/bwrap。本机版本 0.9.0。工单挂载唯一可写项目树，空笼无项目挂载。探针不共享网络、不挂载凭据。缺少 bwrap、userns 被禁或笼内 ACP 探测失败时拒绝对应执行，不转为裸跑。 |

仅 Agy bwrap `implement` 写笼增加[只读测试工具链](OPERATOR.md#agy-实现票测试工具链)，包括 Bash、env、固定运行库、当前 Node 与同前缀 npm、可选 pnpm。保留私有 HOME 和临时区、只读 `.git` 指针、共享 IP 网络与 AF_UNIX 拒绝。不挂载主仓 Git 目录、宿主 HOME、SSH/Git 凭据、密钥环或外部项目依赖。工具裁决与 OAuth 副本生命周期不变，脚本可读取本次副本。空笼审阅和探针不增加工具。

Linux x64 bwrap 0.9.0 下，临时 linked worktree 与 fake ACP 验证了 `run_command` 经模拟裁决后执行 `bash -c 'npm test'`、`node test.js` 输出及退出码上报。Gate 0 在独立只读笼执行相同命令，夹具结果与报告一致。

[Agy P1 真实验收](AGY-P1-ACCEPTANCE.md)已完成，覆盖真实 Fleet E2E、团队审批、生产验收和重启恢复。团队验收样本由 Agy 实现、DeepSeek 独立验收，Gate 0 和集成检查通过，`production.status = accepted`。该结果仅适用于原门禁，不能证明 S3 合成探针与真实执行隔离等价。按 [P1 清单](OPERATOR.md#agy-p1-真实验收清单)再次实测须单独授权。

### S1 分维度声明

派工台「设置 → 沙箱策略与依赖预检」的[策略报告](OPERATOR.md#沙箱策略报告)以 implement 工单为默认视角。单次启动声明在「工单详情 → 权限摘要 → 沙箱启动回执」按代次查看。两个入口均不提供内核执行证明或生产验收结论。表中路径只描述项目挂载或约束来源，临时区与运行时状态单列。网络列描述 IP 目的地限制。

| 执行路径 | networkPolicy | credentialPolicy | pathPolicy | gitMetadataPolicy / tempDirPolicy |
| --- | --- | --- | --- | --- |
| Codex / Grok | unverified | runtime-store | runtime | unverified / runtime |
| Agy ACP 工具策略、DS 宿主工具策略 | unverified | runtime-store | tool-policy | unverified / runtime |
| Agy bwrap 工单 | unrestricted | oauth-copy | worktree | protected / private |
| Agy bwrap 空笼审阅 | unrestricted | oauth-copy | empty | protected / private |
| Agy bwrap 无凭据探针 | offline | none | empty | protected / private |

`runtime-store` 表示认证由执行器或宿主管理，不承诺进程看不到秘密。`oauth-copy` 是进程可读的个人令牌副本，不保证短期有效。`unverified` 不满足限制性要求。`worktree` 不按 ownedPaths 逐文件授权。空笼没有项目挂载。

**[S2 已收口](SANDBOX-PLAN.md)**。[Linux x64 出口实验](SANDBOX-S2-EGRESS.md)只验证受控 `.test` 名和独占回环假服务。按 [ADR-0004](adr/0004-sandbox-egress-compliance.md)，不发布 Auth Proxy 或公网出口代理，不转发或代注入 AI 凭据。保留 S1 的策略与回执枚举，正式工单和空笼审阅均不提供 `restricted`、`offline`、`proxy` 或 `none`。探针结果不能用于正式任务。

### 本机离线核查（2026-12-22）

Linux 7.0.0-44-generic x86_64。当前 Fleet 工作树的 `git rev-parse --git-dir --git-common-dir` 和 `findmnt -T` 显示工作目录可写，`.git` 指针和主仓 `.git/worktrees/<id>` 均处于只读挂载。没有尝试改写真实仓库元数据。

**Codex 0.179.0** 提供 `codex sandbox --help`。为排除当前挂载的影响，在断网 bwrap 内使用空 HOME、私有 XDG_RUNTIME_DIR 和临时 Git 仓库，分别把主仓放在 `/probe/main` 和 `/tmp/main`，以 `git worktree add --detach` 建立 `/probe/wt`。从该目录执行同一个 Python 探针，对照组直接运行，另两组使用 `codex sandbox -c 'sandbox_mode="workspace-write"' -- /usr/bin/python3 …` 或换成 `read-only`。两种布局结果一致。外层 bwrap 仅用于隔离实验，生产原生路径不加外笼。

| 探针操作 | 对照 | workspace-write | read-only |
| --- | --- | --- | --- |
| 工作树内新建普通文件 | 成功 | 成功 | EROFS |
| 以 O_WRONLY 打开工作树 `.git` 指针，不截断 | 成功 | EROFS | EROFS |
| 以 O_WRONLY 打开主仓 `.git/worktrees/wt/HEAD`，另在同目录新建文件 | 均成功 | 均 EROFS | 均 EROFS |
| 在工作树外新建 `/probe/outside` | 成功 | EROFS | EROFS |
| 新建 `/tmp/temp` | 成功 | 成功 | EROFS |

**未验证范围** 包括 Codex 实际 exec、自动审查、续跑、额外可写根和个人配置。Grok 1.0.116 的顶层和 agent 帮助未列独立沙箱命令，inspect 说明为配置查看，wrap 说明为 PTY 剪贴板转发。Grok 的 Git 元数据、树外和只读写边界均未验证。两者继续声明 `gitMetadataPolicy=unverified`。

**Agy 1.6.1** 的 CLI 与 ACP 帮助将 `--sandbox` 描述为终端限制。[终端沙箱文档](https://antigravity.google/docs/sandbox/?tab=cli) 描述 Linux 命名空间及 `enableTerminalSandbox`，不可用时开关可能无效。在断网空 HOME 下对 `agy acp --sandbox --disable-telemetry` 只发 initialize，协议 1 声明 oauth-personal、gemini-api-key、agent-platform。帮助及握手未见覆盖 ACP 文件工具的可验证 OS 隔离证明、短期令牌签发接口或通用模型代理配置。`agy help acp` 的 `--cloud_code_endpoint` 指向 CCPA API，不能确认兼容任意模型端点。Agy 认证、端点协议与凭据生命周期仍缺证据，Auth Proxy 不进入生产。[Headless 文档](https://antigravity.google/docs/cli/headless/) 规定失败时非零退出，JSON 可检查 status/error。本轮未登录、未发模型请求，未验证真实工具写入或认证响应。

**本机外笼** 使用 bubblewrap 0.9.0。`user.max_user_namespaces=2147483647`，`kernel.unprivileged_userns_clone=1`，`kernel.apparmor_restrict_unprivileged_userns=1`。本会话 `NoNewPrivs=1`、`Seccomp=2`，实际 `bwrap --unshare-all` 可运行。断网探针复用 LinuxBwrapCage 的 seccomp 过滤器，额外只读挂载 Python 运行库，创建 IPv4/IPv6 socket 成功，AF_UNIX 返回 EPERM。仅测创建，未连接外部地址。假 ACP 的真实 bwrap 工单测试另覆盖树内写入、只读指针和主仓不可见。

`src/app/linux-bwrap.ts` 保留目录规范化、嵌套挂载和硬链接检查，以 fd 挂载 worktree 并将 .git 指针覆挂为只读，主仓未挂载。正式执行共享网络，x86_64 seccomp 仅允许 socket 创建 IPv4/IPv6 套接字，阻断共享网络命名空间中的抽象 Unix 套接字访问，并拒绝其他 ABI、x32 和 io_uring_setup。它不限制 IP 目的地。`agy-cage.ts` 和 `agy-oauth.ts` 仍负责私有 HOME、隔离 D-Bus 和个人 OAuth 副本。

### 启动回执与验收迁移

调度器按 runId 写入 [sandbox_launch v1](OPERATOR.md#沙箱启动回执)。`RunHandle.sandboxReceipt` 描述启动配置，健康检查描述可用性。两者都不能证明内核策略已生效。新事件在截取取证快照的最近 20 条审计前排除，不挤占原证据窗口，不改变 M5/M6 协议或哈希规则。

- Gate 0 仍由 `src/app/evidence.ts` 和 `src/team/verification.ts` 核对宿主检查、隔离等级和证据绑定。团队报告 `src/team/report.ts` 对 Agy 继续精确匹配 `agy/bwrap-worktree/runId`。不从新声明补发旧回执，也不据此批准。
- [S3-A 独立合成探测](OPERATOR.md#s3-a-执行证据)和 [S3-B 离线影子比较](OPERATOR.md#s3-b-离线影子复核)已完成。[迁移准入评审](SANDBOX-PLAN.md#s3-收口与迁移准入评审)暂不批准生产迁移，未切换门禁。正式网络出口仍无目的地限制证明。

### S3-A 合成文件系统探测

2026-12-22 在 Linux x64 以临时 Git 主仓和 linked worktree 复验。每组记录树外、指针、主仓元数据、项目写入、临时目录、HOME 和合成存储七项。写拒绝按 shell 打开失败观察，不区分 errno。

| 实际探针 | 项目及树外 | Git | 临时区与 HOME |
| --- | --- | --- | --- |
| Agy 工作树布局，bwrap 0.9.0 | 树内可建文件，根下 /outside 拒写 | 指针不可追加打开，主仓不可见，HEAD 和同目录新文件不可写 | 私有 /tmp 可写，合成 HOME 标记可见且可写 |
| Agy 空笼，同版 | 无项目挂载，原树路径和 /outside 不可写 | 无指针，主仓不可见且不可写 | 新 /tmp 看不到前次标记，独立合成 HOME 可写。空笼允许临时区写入 |
| Codex 0.179.0 workspace-write | 树内可写，树外 /probe/outside 拒写 | 指针、主仓 worktrees/wt/HEAD 和同目录新文件拒写 | /tmp 可写，合成 HOME 根下新文件拒写 |
| Codex 0.179.0 read-only | 树内外均拒写 | 同上 | /tmp 和合成 HOME 根下新文件均拒写 |
| Grok | 无免模型独立入口，unsupported | 未测试 | 未测试 |

Agy 合成探针用固定 /bin/sh 代替 /agy，保留共享网络与 seccomp，只执行文件和环境检查，不挂载写笼测试工具链。Codex 在断网 bwrap 内先确认对照路径可写，再执行原生 sandbox。外笼提供空 HOME 和隔离环境。合成存储检查只观察指定文件、环境标记和无总线地址，不能证明个人存储不可读。未测试网络、嵌套、真实 CLI 工作流、OAuth、密钥环、其他架构或 macOS Seatbelt。S1 能力声明保持原值。

### S3-B 影子范围

| 维度 | 可核对的证据 | 证据缺口 |
| --- | --- | --- |
| 合成文件系统 | 每个运行唯一的 S3-A v1，当前绑定、权限模式、策略摘要、配置指纹与独立指定的后端版本一致，全部文件项通过 | Grok、DS、非 Linux x64 均不支持。Agy 版本仅指 bwrap |
| 实际启动与工作树 | 声明只用于否决矛盾，现有取证和团队树指纹用于核对快照 | 独立信号 `worker_launch`、`current_worktree` 为 unsupported，缺真实二进制版本、有效配置与工作树绑定证明 |
| Gate 0、审阅与团队 | 复用宿主验证、旧回执、模型身份、审批与集成约束 | 独立信号 `host_commands`、`reviewer` 为 unsupported，探针不证明命令执行、审阅进程隔离或生产验收 |
| 网络、凭据、嵌套 | 均为 unsupported | 合成存储、S2 回环实验和空笼均不能补证 |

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
