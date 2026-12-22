# Fleet 统一沙箱路线

截至 2026-12-22，S1 已离线落地，S2 已完成 Linux x64 离线实验并决定不发布网络或凭据代理能力，S3-A、S3-B 已完成，S3 以影子比较和迁移评审条件收口，未切换生产门禁。S 编号独立于[产品路线](ROADMAP.md)的阶段 1–3。参考 [VS Code 的有效策略报告与网络设置](https://code.visualstudio.com/docs/agents/run/agent-sandboxing)，Fleet 统一策略词汇和核验方式。Codex/Grok 原生优先，不强制再套 bwrap。

## S1 · 策略语义与可观测性（已实施）

- **边界**　审批决定某个动作能否继续。沙箱决定进程能访问什么。approval、autoReview、permission mode 和工具裁决都不能提高或降低 tier。路径租约不授予文件权限。
- **交付**　[规划器](../src/app/sandbox.ts)精确匹配文件模式、网络、凭据、项目路径、Git 与临时目录要求。只允许内部显式放宽等级，生产默认拒绝降级。[只读 API](OPERATOR.md#沙箱策略报告)分开返回部署默认计划、依赖诊断与可选的单次启动声明。详见[能力矩阵](CAPABILITY-MATRIX.md#linux-启动策略与证据)。
- **依赖和风险**　Agy 外笼依赖 Linux x64、bwrap、用户命名空间、seccomp 和固定运行库。预检不验证登录、具体工作树或模型。正式笼允许 IP 联网，程序可读 OAuth 副本。原生 CLI 的网络和 Git 保护未获证明。
- **验收**　离线测试覆盖策略拒绝与显式降级、审批独立性、旧 v1 兼容、报告脱敏与依赖失败。配置序列化、证据窗口与 M5/M6 冻结语义保持不变。运行 `pnpm test`、`pnpm check:eval`、`pnpm typecheck`、`pnpm build`。

### Agy 条件启用 P0

[运行时判定](../src/app/agy-availability.ts)在调度和恢复前检查 Linux x64、固定安装、运行依赖和断网 bwrap 预检。省略隔离时只允许外笼，显式关闭始终优先。弱隔离需同时显式启用与指定 tool-policy，无 OS 文件边界，禁止用于生产验收。见[运维说明](OPERATOR.md#agy-启用条件)。

本阶段只覆盖离线准备。正式外笼共享 IP 网络，进程可读本次 OAuth 副本。真实 Agy 登录、模型调用、工具裁决、续跑和团队返工 E2E 仍须另行授权。Linux ARM64、macOS 需独立适配与验证。依赖预检、登录状态、启动声明和合成探针均不能替代运行证据，S3 影子比较与现有验收门禁保持独立。

## S2 · 网络与凭据隔离（已完成，决策收口）

**决策**　按 [ADR-0004](adr/0004-sandbox-egress-compliance.md)，Fleet 不做 AI 反代、账号共享转发、凭据代注入或 TLS MITM。暂不引入 `@vscode/sandbox-runtime`，不部署 Auth Proxy 或公网出口代理。生产沿用原生 CLI 认证、原生沙箱和现有 Agy bwrap。S1 能力、回执、门禁和 M5/M6 冻结协议不变。

**已验证**　[选型记录](SANDBOX-S2-SPIKE.md)与[离线复验](SANDBOX-S2-EGRESS.md)覆盖 Linux x64 真实 bwrap 空笼和链接工作树。保留 seccomp 与 Git 保护，通过预连接 fd 和一次性回环中转，让标准 Node 客户端用 HTTP_PROXY、HTTPS_PROXY 和 CONNECT 访问独占假服务。受控 DNS 双栈检查、CNAME 和重绑定拒绝、客户端 TLS 校验、直连隔离、资源上限及取消、超时、断桥、崩溃回收均有本机记录。实验只允许受控 `.test` 名和固定回环合成端点，不得对外或跨主机转发。

**未验证与阻塞**　没有真实公网 DNS/HTTPS、真实 Agy 出口与认证、Linux ARM64 或 macOS 的 S2 证据。Agy 缺少受支持的端点、签发、刷新与撤销协议证据。CONNECT 可承载原始 TCP，同 UID 干扰、端口重占、全局资源限制和生产 HOME 占用 fd 5 的问题仍在。协议确认本身不能解除合规限制。

**停用与回滚**　出现直连、未授权命中、泄漏、残留或隔离退化时停止实验，调用 `disconnect()`、等待 `done`，核对进程、连接和临时目录已回收，必要时撤销授权。没有生产开关需要回滚。仅满足 S1 要求的任务可启动，要求限制网络、断网、凭据代理或无凭据的正式任务均拒绝，不回退。

**后续条件**　仅在厂商明确支持官方端点、代理或短期令牌机制时另案评估，先完成条款与安全评审并取得显式授权。任何新能力还需目标平台独立验证和按工单绑定的执行证据。ARM64 需单独核对 ABI、系统调用、seccomp、加载器和运行库，不能沿用 x64 过滤器。

## S3 · 执行证据与门禁迁移

**收口后的展示**　[派工台](OPERATOR.md#沙箱策略报告)已分开展示部署默认计划、依赖预检与所选运行的启动声明。只读展示沿用 S1 接口，未接入真实运行执行证据，未切换生产门禁。

### S3-A · 独立探测与离线回归（已完成）

[执行入口](../src/store/canary.ts)为已领取的运行单独登记探测，在一次性合成 linked worktree 上验证文件边界，按 runId 保存 v1 证据。SQLite 保留 v17，旧记录无须回填。启动审计、预检、Gate 0 和团队结论沿用原路径。能力范围见[矩阵](CAPABILITY-MATRIX.md#s3-a-合成文件系统探测)，重跑与校验见[运维说明](OPERATOR.md#s3-a-执行证据)。

Linux x64 本机已通过 Agy 工作树和空笼、Codex 两种模式的文件检查。Grok、网络限制、真实认证隔离、嵌套限制和 macOS Seatbelt 均无通过结论。遵守 [ADR-0004](adr/0004-sandbox-egress-compliance.md)，不接入模型、代理或个人凭据。

### S3-B · 并行影子比较与迁移评审（已完成，未切换）

**接入决策**　调度器在 `scheduler-execution.ts` 的 `updateRun` 固化权限后、`session.execute` 启动前已有探测所需的运行绑定，但还没有宿主结果、审阅和团队验收。同步等待探测会占用启动时间，异步重试还可能留下冲突记录。因此只保留显式 S3-A 探测，另设[离线影子入口](../src/store/sandbox-shadow.ts)。使用同一取证结果或团队账本读快照并列复算旧结论、独立文件信号和叠加文件要求的候选结论。没有在调度、验收或默认 API 路径挂钩。

**复验**　运行 `pnpm test tests/sandbox-shadow.test.ts tests/sandbox-canary.test.ts`，本机合成验证见 S3-A 运维说明。再运行 S1 四项检查。影子测试使用离线夹具，未采集生产分布，不能据此估计真实覆盖率或上线开销。

### S3 收口与迁移准入评审

**2026-12-22 评审决定暂不批准生产迁移。** S3-A/B 按现有范围收口。生产继续沿用 Gate 0、Gate 1、Foreman 和团队 `production` 判定。启动声明只能否决与探测矛盾的记录，预检、启动声明和探针均不能替代实际运行、宿主检查、审阅或旧回执。现有记录不回填，SQLite v17、取证摘要、审计窗口和 M5/M6 冻结资产保持不变。

[Agy P1 实机记录](AGY-P1-ACCEPTANCE.md)已覆盖真实 Fleet E2E、团队审批、生产验收和重启恢复。该次验收依赖原有门禁和同一运行的 Agy 工作树回执，不能证明合成布局与真实 worker 隔离等价，也不能补齐迁移演练或真实影子样本。

| 运行时与平台 | 模式或能力 | 当前证据与边界 |
| --- | --- | --- |
| Agy · Linux x64 | `workspace-write`，bwrap 工作树写笼及配套空笼 | **合成探测通过**。写笼树内可写、Git 指针只读、主仓不可见，空笼无项目挂载。用 `/bin/sh` 替代 Agy，不挂载写笼测试工具链。空笼不证明真实审阅隔离，结果不适用于 tool-policy。 |
| Codex · Linux x64 | 原生 `sandbox` 的 `workspace-write` / `read-only` | **合成探测通过**。前者允许写项目和临时区，后者均拒写，两者均拒写探测的树外路径与 Git 元数据。未覆盖真实 `exec`、续跑或个人配置。 |
| Agy / Codex · Linux x64 | 上述文件模式的 S3-B 离线复核 | **已验证比较逻辑**。在同一读快照复算 `gate0`、`teamGate` 或 `teamReport`。独立文件信号与旧判定可能只有一方通过。候选判定要求两者均通过且额外核查无缺口。 |
| Grok / DS（所有平台）及所有运行时在 Linux x64 以外的平台（含 Linux ARM64、macOS Seatbelt） | 各文件模式 | **unsupported**。Grok 无免模型独立探测入口，DS 不进入 S3-A，S3-B 不支持这两种运行时或上述非目标平台。 |
| 所有运行时与平台 | 影子独立信号 `worker_launch`、`current_worktree`、`host_commands`、`reviewer`、`network`、`credentials`、`nesting` | **unsupported**。要求任一项时，v1 不能通过。复用宿主或审阅结论不提供独立隔离证明。网络、凭据仍受 [ADR-0004](adr/0004-sandbox-egress-compliance.md) 约束。 |

**迁移准入仍缺以下证据**，须按运行时、平台、模式及所需能力分别复核。

1. **真实执行等价性**　独立核实本次运行实际使用的二进制和版本、有效配置与工作树绑定。[探针校验](../src/app/sandbox-canary.ts)核对的是合成配置指纹和宿主独立提供的后端版本，Agy 仅核对 bwrap 版本。
2. **长任务与重试**　v1 从探测开始计时，满 5 分钟失效，可能早于任务或团队集成结束。同一 runId 中断留空或多条冲突均不能通过，不能取最新一条覆盖。尚需验证长任务时效和重试处理。
3. **真实运行统计**　缺少逐组真实运行分母、缺测率、双向差异分布及耗时。须纳入缺测样本并逐条解释差异。单次离线复核的 `sandbox.verified / sandbox.total` 与计算耗时不能推算生产覆盖率或开销。
4. **迁移演练**　尚需演练取消、超时、崩溃恢复、并发写入和[停用回滚](OPERATOR.md#s3-b-离线影子复核)，复核取证、[验收判定](VERIFIER.md#s3-b-影子比较)、团队输出及两套冻结协议。

任何未解释样本、误放行、关键证明缺失或所需能力不支持，均保留旧门禁。未经评审的组合不切换。后续如需 S3-C 设计，须另行授权。即使复评通过，生产切换仍须单独授权。
