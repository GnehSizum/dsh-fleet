# Fleet 统一沙箱路线

截至 2026-12-22，S1 已离线落地，S2 已完成 Linux x64 离线实验并决定不发布网络或凭据代理能力，S3-A 已完成，S3-B 待评审。S 编号独立于[产品路线](ROADMAP.md)的阶段 1–3。参考 [VS Code 的有效策略报告与网络设置](https://code.visualstudio.com/docs/agents/run/agent-sandboxing)，Fleet 统一策略词汇和核验方式。Codex/Grok 原生优先，不强制再套 bwrap。

## S1 · 策略语义与可观测性（已实施）

- **边界**　审批决定某个动作能否继续。沙箱决定进程能访问什么。approval、autoReview、permission mode 和工具裁决都不能提高或降低 tier。路径租约不授予文件权限。
- **交付**　[规划器](../src/app/sandbox.ts)精确匹配文件模式、网络、凭据、项目路径、Git 与临时目录要求。只允许内部显式放宽等级，生产默认拒绝降级。[只读 API](OPERATOR.md#沙箱策略报告)分开返回部署默认计划、依赖诊断与可选的单次启动声明。详见[能力矩阵](CAPABILITY-MATRIX.md#linux-启动策略与证据)。
- **依赖和风险**　Agy 外笼依赖 Linux x64、bwrap、用户命名空间、seccomp 和固定运行库。预检不验证登录、具体工作树或模型。正式笼允许 IP 联网，程序可读 OAuth 副本。原生 CLI 的网络和 Git 保护未获证明。
- **验收**　离线测试覆盖策略拒绝与显式降级、审批独立性、旧 v1 兼容、报告脱敏与依赖失败。默认启动参数、配置序列化、证据窗口与 M5/M6 冻结语义保持不变。运行 `pnpm test`、`pnpm check:eval`、`pnpm typecheck`、`pnpm build`。

## S2 · 网络与凭据隔离（已完成，决策收口）

**决策**　按 [ADR-0004](adr/0004-sandbox-egress-compliance.md)，Fleet 不做 AI 反代、账号共享转发、凭据代注入或 TLS MITM。暂不引入 `@vscode/sandbox-runtime`，不部署 Auth Proxy 或公网出口代理。生产沿用原生 CLI 认证、原生沙箱和现有 Agy bwrap。S1 能力、回执、门禁和 M5/M6 冻结协议不变。

**已验证**　[选型记录](SANDBOX-S2-SPIKE.md)与[离线复验](SANDBOX-S2-EGRESS.md)覆盖 Linux x64 真实 bwrap 空笼和链接工作树。保留 seccomp 与 Git 保护，通过预连接 fd 和一次性回环中转，让标准 Node 客户端用 HTTP_PROXY、HTTPS_PROXY 和 CONNECT 访问独占假服务。受控 DNS 双栈检查、CNAME 和重绑定拒绝、客户端 TLS 校验、直连隔离、资源上限及取消、超时、断桥、崩溃回收均有本机记录。实验只允许受控 `.test` 名和固定回环合成端点，不得对外或跨主机转发。

**未验证与阻塞**　没有真实公网 DNS/HTTPS、真实 Agy 出口与认证、Linux ARM64 或 macOS 的 S2 证据。Agy 缺少受支持的端点、签发、刷新与撤销协议证据。CONNECT 可承载原始 TCP，同 UID 干扰、端口重占、全局资源限制和生产 HOME 占用 fd 5 的问题仍在。协议确认本身不能解除合规限制。

**停用与回滚**　出现直连、未授权命中、泄漏、残留或隔离退化时停止实验，调用 `disconnect()`、等待 `done`，核对进程、连接和临时目录已回收，必要时撤销授权。没有生产开关需要回滚。仅满足 S1 要求的任务可启动，要求限制网络、断网、凭据代理或无凭据的正式任务均拒绝，不回退。

**后续条件**　仅在厂商明确支持官方端点、代理或短期令牌机制时另案评估，先完成条款与安全评审并取得显式授权。任何新能力还需目标平台独立验证和按工单绑定的执行证据。ARM64 需单独核对 ABI、系统调用、seccomp、加载器和运行库，不能沿用 x64 过滤器。

## S3 · 执行证据与门禁迁移

### S3-A · 独立探测与离线回归（已完成）

[执行入口](../src/store/canary.ts)为已领取的运行单独登记探测，在一次性合成 linked worktree 上验证文件边界，按 runId 保存 v1 证据。SQLite 保留 v17，旧记录无须回填。启动审计、预检、Gate 0 和团队结论沿用原路径。能力范围见[矩阵](CAPABILITY-MATRIX.md#s3-a-合成文件系统探测)，重跑与校验见[运维说明](OPERATOR.md#s3-a-执行证据)。

Linux x64 本机已通过 Agy 工作树和空笼、Codex 两种模式的文件检查。Grok、网络限制、真实认证隔离、嵌套限制和 macOS Seatbelt 均无通过结论。遵守 [ADR-0004](adr/0004-sandbox-egress-compliance.md)，不接入模型、代理或个人凭据。

### S3-B · 并行影子比较与迁移评审（待实施）

在调度器完成运行绑定及权限快照后、启动 worker 前评估接入。先定义实际启动版本与配置、当前工作树、宿主测试和独立审阅所需的证据，避免把合成探针外推到这些场景。对同一输入并行计算新旧 Gate 0 和团队结论，单独记录差异、原因、覆盖率与耗时。验证过期、缺失、错绑、降级、冲突、不可用、取消、恢复和回滚。差异解释、平台能力、失败处理和冻结协议兼容性通过评审后才考虑切换。切换前不改生产判定，不修改 M5/M6 冻结资产。
