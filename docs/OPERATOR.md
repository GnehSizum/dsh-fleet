# 安装与运维

## 快速开始

1. 准备 Node.js 24、pnpm 11 和 Git。桌面版需要 DSH `0.3.0-rc.1` 或更高的 `0.3.x`；命令行版运行 `npm install -g @deepseek-ai/dsh@0.3.0-rc.1`。从将要启动 DSH 的终端确认 `dsh --version`，并确认所用的 `codex`、`grok` 在 `PATH` 中且已完成各自的登录。Agy 见[启用条件](#agy-启用条件)。首次使用 DSH 根会话时，还需在 Web 界面登录有可用模型额度的 DeepSeek 账户，或配置该会话可用的模型。
2. 在 dsh-fleet 源码目录安装依赖并构建。

   ```sh
   pnpm install
   pnpm build
   ```

3. 把源码目录装入正在使用的 profile。桌面版在 **设置 → 插件 → 添加插件** 选择该目录；也可以在会话中让助手调用 `plugin_manager` 的 `install_bundle`，`target` 用该目录的绝对路径。命令行 profile 可运行 `dsh plugin --profile <name> add <目录绝对路径>`。

   插件自带默认 `stateDir`：`${DSH_FLEET_STATE_DIR:-~/.dsh/fleet}`，通常无需手工配置。需要自定义时，在 profile 的 `cordis.patch.yml` 中加入[最小配置](../examples/cordis.patch.yml)，并把 `stateDir` 换成当前用户可写的绝对路径；每个运行中的 DSH 实例使用独立目录。

   ```yaml
   - id: dsh-fleet
     config:
       stateDir: /absolute/path/to/fleet-state
       maxConcurrent: 4
   ```

4. 重新加载插件（插件管理器会重建插件行，客户端 HMR 会推送新的前端资源），然后从侧边栏进入 **Agent Fleet**。新的状态目录应显示空派工台。
5. 在 Web 根会话中给助手发送一条包含执行器和 Git 仓库绝对路径的请求。例如，把路径换成已至少有一次提交的测试仓库，然后发送：「用 `fleet_delegate` 将查看 README 并摘要的任务派给已登录的 Codex，仓库是 `/absolute/path/to/repo`，返回工单 ID。」在侧边栏 **Agent Fleet → 工单 → 全部** 查看结果，也可点击会话顶栏的「派工」计数打开本会话工单。无 Web 时可让助手调用 `fleet_status` 和 `fleet_collect`。

## 执行器与能力

| 执行器 | 权限 | 中途进度 | 续跑 | 模型配置 |
| --- | --- | --- | --- | --- |
| Codex（`codex`） | Codex CLI 沙箱。默认 `workspace-write` 和 L1 自动审查，可配置 `read-only` | `--json` 流中完整的 `agent_message` | `codex exec resume`，明确无法续跑时在原工作树开新会话 | `codex.model`、`codex.effort`。模型省略时采用 CLI 设置 |
| Grok（`grok`） | Grok Build CLI 的 `workspace` 沙箱，规划或只读工单使用 `read-only` | 结束时读取 JSON 中的 `structuredOutput`，缺失时解析 `text` | 以 `--resume <sessionId>` 续跑 | `grok.model` 默认由 CLI 选择，`grok.effort` 默认 `high` |
| Antigravity（`agy`） | ACP 权限请求经过 Fleet L0 策略和适用的 L2/L3 审查 | 从 ACP `agent_message_chunk` 识别完整 JSON，同轮相同摘要只上报一次 | 优先 `session/load`，其次 `session/resume` | `agy.model`，模型 ID 决定推理档位 |
| DeepSeek（`ds`） | DSH worker 在工具执行前经过 Fleet L0 策略和适用的 L2/L3 审查 | 本轮结束后提供最终报告 | 通过宿主 `sessionController` 复用 worker 会话 | `ds.provider`、`ds.model`、`ds.reasoningEffort` |

Grok 从本轮私有临时目录中的 `--prompt-file` 接收提示词。每次启动使用独立的 leader socket，传入 `--permission-mode bypassPermissions --disable-web-search --no-subagents --no-memory`。沙箱由 CLI 执行，Fleet 没有逐次工具裁决。静态团队仍校验已批准的模型，CLI 实报的模型 ID 与计划不一致时拒绝。Grok 不参与自动交接，也不作为验收后端。

Codex 从 `--output-last-message` 文件读取最终报告，Antigravity 从 ACP 累计消息文本读取，DeepSeek 从宿主 transcript 读取。DS worker 使用 `fleet-<ticketId>` 会话，运行时标题为 `Fleet · <工单标题>`，执行结束后归档。续跑先恢复原会话。每次启动前，Fleet 将该轮解析出的模型和推理强度用于下一次执行。DeepSeek 通过宿主会话的模型选择接口更新，供应商沿用 `ds.provider`。

Linux 上 Codex 和 Grok 使用各自的原生沙箱。Agy 单票默认尝试 Linux x64 外笼，团队仍需显式授权。笼内探测失败时检查 Linux x64、/usr/bin/bwrap、用户命名空间和固定安装路径，不用 tool-policy 替代。版本健康检查通过不代表隔离生效。详见[启动策略与证据](CAPABILITY-MATRIX.md#linux-启动策略与证据)。

**嵌套编排默认关闸**：Codex 每次启动（含续跑）都要求能力探测确认 `multi_agent` 等特性可禁用，并显式传入 `--disable` 参数关闭所有 `multi_agent*` 特性；探测按 CLI 二进制指纹和配置指纹缓存，探测失败或无法确认时拒绝派工，不静默降级。Antigravity 的 `swarm`、`teamwork`、`workflow`、`subagent` 等嵌套编排工具由 L0 策略直接拒绝；执行期发现违规工具事件或 Codex 内部协作项时，以 `policy_violation` 中止并记录审计与 trace。

### Agy 启用条件

Fleet 加载时决定是否注册 Agy。旧 profile 省略的字段仍保持省略，配置和历史回执不回填。升级前若希望维持关闭，请明确设置 `agy: { enabled: false }`。修改安装或依赖后重新加载插件，面板刷新只更新诊断。

| 部署配置 | 普通实现工单 |
| --- | --- |
| 省略 `agy.enabled`，隔离省略或为 `bwrap` | 仅 Linux x64 且外笼、固定安装和运行依赖通过预检时自动启用。只配置模型、超时的旧 profile 也按此规则处理。 |
| `agy: { enabled: false }` | 始终关闭，跳过 Agy 检查。沙箱页仍提供独立的系统 bwrap 诊断。 |
| `agy: { enabled: true }` | 默认 bwrap，和显式 `isolation: bwrap` 一样要求全部前置条件。缺失时拒绝，无宿主回退。 |
| `agy: { isolation: tool-policy }` | 缺少显式启用，拒绝并报告 `unconfigured`。 |
| `agy: { enabled: true, isolation: tool-policy }` | 仅作为单票兼容选项，从 PATH 查找 Agy，依赖 ACP 工具裁决。**没有操作系统文件边界，不能用于生产验收。** |

预检只检查文件属性和系统命令。固定二进制须为当前用户所有、可执行、非空、无别名且组和其他用户不可写。运行依赖包括可执行的 `secret-tool` 和 shell、加载器、固定运行库、DNS 配置、CA 证书和可写临时目录。禁用和外笼模式均跳过宿主 `agy models`、`agy -p /usage`，模型目录为空、额度显示未配置，可显式指定模型。外笼工单在正式启动前还需通过断网无凭据的 ACP 能力检查和原有个人 OAuth 桥接，未登录或认证获取失败即停止。

自动启用只允许普通可写实现票及已选择 Agy 后端的独立空笼审阅。规划和只读工单仍拒绝 Agy。团队仍需显式启用并指定 bwrap，自动交接仍需两个显式开关。审阅始终要求 Linux bwrap 空笼，单票的弱隔离选项不适用于审阅。

**正式运行的边界**　默认 bwrap 共享宿主网络，IP 出口不受限。笼内进程可读写私有 HOME 中的本次 OAuth 副本。登录未探测（`auth_probe_unavailable`）。仅无凭据能力探针断网。若任务要求限制 IP 出口或禁止进程读取凭据，请勿派发。

**Runtime boundary**　The default bwrap cage shares the host network with unrestricted IP egress. Processes in the cage can read and modify the OAuth copy in the private HOME. Login is unverified (`auth_probe_unavailable`). Only the credential-free capability probe runs offline.

重启时，尚未首次启动的交接票会重新核对 `agy.enabled` 和 `fallback.enabled`。缺少授权时阻止执行。已有 Agy 会话的续跑仍按原规则处理。ACP 初始化须返回协议版本 1 和预期服务名，失败不记启动回执。恢复会话遇到权限或供应商拒绝时停止。选模仅在方法不支持或参数无效且未发生认证等错误时允许沿用会话默认值，团队仍拒绝模型回退。异常退出或 HOME 清理失败不能交付成功。越界写入审计保留规则和裁决，省略目标路径。

### Agy P1 真实验收清单

实机验收记录见 [AGY-P1-ACCEPTANCE.md](AGY-P1-ACCEPTANCE.md)。

**待主会话单独授权执行。** 离线夹具、预检和启动声明均不能完成此清单。使用独立测试仓库、已授权账户和限额，逐项记录脱敏的运行 ID、结论和失败原因。不要采集原始命令输出、凭据内容、邮箱、私有路径或审批文件。

1. **团队与审批**　明确启用团队和 `agy.enabled: true`、`agy.isolation: bwrap`。按[团队接口](#团队只读接口m6-b)核对一次性主机审批、文件哈希白名单、会话、基线、模型、预算与计划摘要。安排一张最小 Agy 实现票和依赖任务。无有效审批不得启动，批准后仅允许约定范围内的变更。
2. **回执与生产判定**　在独立测试仓库设置 `scripts.test = node test.js`，要求实现票经 `run_command` 执行 `npm test`，按实际退出码报告。将同一命令列入 `context.commands`，由 Gate 0 独立执行并核对，排查 `integrity_mismatch`。核对本代 ticketId、runId、模型和用量。须有同一运行的 `agy / bwrap-worktree / runId` 审计，另查 `sandbox_launch` 为 `outer-cage / bwrap-args`。核对隔离 Gate 0、跨家族独立验收、证据摘要和集成检查。仅当 [production.status](VERIFIER.md#团队生产验收矩阵) 为 `accepted` 且原因列表为空时通过。缺少专用回执应为 `agy_isolation_unproven`，不能用团队 `succeeded` 补证。
3. **取消与超时**　分票验证运行中取消、总时限和空闲时限。检查已建会话的取消通知，未退出时按两个 5 秒宽限期升级到进程组 TERM、KILL。确认终态和审计一致、无迟到授权、无下游派发或重复交接。退出无法确认时保持阻塞或冻结，禁止重用工作树。
4. **重启与清理**　分开验证正常停机和隔离环境中的异常中断。核对旧进程身份、进程组、租约、代次和审批绑定，无重复执行或重复回执。成功、初始化失败、未登录、认证失败、取消和超时后均只查本轮进程、fd、临时 HOME 和 OAuth 副本的存在性及权限，确认无残留。检查健康、策略、日志、审计和报告无敏感信息。宿主被强杀时可能来不及清理宿主临时目录，不能假定重启会自动删除。发现残留或 `cleanup_failed` 时停止验收，核实归属和进程退出后由授权人员处置，禁止批量清扫。

#### 第 4 项的隔离进程夹具

默认 `pnpm test` 跳过两个实机用例。Linux 离线用例使用假 ACP 子进程和空占位文件，覆盖存活、未知、已退出及复核。具备 bwrap 时还用临时安装的假程序和合成数据检查写笼的正常关闭。

仅由已授权主会话在满足 [Agy 启用条件](#agy-启用条件) 的 Linux x64 主机上按顺序执行。每条命令使用独立 Git 仓库、工作树和 SQLite，派发一张真实实现票，会使用个人 OAuth 和模型额度。第一项失败时先停止验收。不要全局导出开关，以免触发其他实机测试。

```sh
RUN_E2E_AGY=1 pnpm test tests/agy-restart-e2e.test.ts -t 'real bwrap Agy isolated host restart after SIGTERM'
RUN_E2E_AGY=1 pnpm test tests/agy-restart-e2e.test.ts -t 'real bwrap Agy isolated host restart after SIGKILL'
```

子宿主使用生产 `worktreeGuard()`、`AgyAdapter` 和 `spawnWorktreeAgy`。测试 judge 仅批准工作树内指定的 Node 命令，写出标记后等待 30 秒。等待 ACP 会话、双回执和标记最多 110 秒，提前退出或未就绪均失败。核对 PID、启动时间、进程组、可见后代和宿主固定文件描述符。新宿主只调用 `Scheduler.recover`，不装载待派队列，不对外投递。核对单一 run、代次、路径租约、审计、报告与本地投递记录。

- **SIGTERM** 触发 `Scheduler.close()`。票和运行均应为 `cancelled`，报告为 `dropped`，重启不再派发。检查 ACP 管道、进程、临时 HOME 和副本已清理。
- **SIGKILL** 只强杀测试子宿主。存活或身份未知时应保持 `blocked`，保留旧轮次和租约。确认退出后允许 `queued`，旧轮次记为 `recovered`。队列状态不能证明文件已清理。强杀通常会留下临时 HOME，此时即使对账正确，用例仍会失败。

观察器通过本轮目录 fd 定位 HOME，仅核对归属、存在性及权限（0700 / 0600），不读副本内容。子宿主的原始输出不转发。失败时按脱敏夹具编号在本机 `.local-check/test/` 留存现场，结合 runId、PID、启动时间及 HOME inode 私下复核。不要分享原库或工作树。夹具只对本轮已确认身份的进程做收尾，不扫描或批量删除临时目录，真实残留须经授权人工处置。

此夹具只覆盖隔离进程宿主的两条停机与恢复路径。适用时仍需单独执行 live DSH Web 宿主整体重启、团队冻结与审批绑定、实际投递和其余退出场景检查。夹具通过本身不能判定 P1 完成。

### 沙箱策略报告

派工台提供两个默认折叠的只读入口。展开时查询，展开后可点「刷新」重查。每次查询都会触发依赖预检，页面不定时轮询这两个入口。

- 「设置 → 沙箱策略与依赖预检」列出实现工单的部署默认计划和 bwrap 诊断。先看可用性和原因，再读配置。即使预检通过，也不能据此认定某次运行已隔离或通过生产验收。
- 「工单详情 → 权限摘要 → 沙箱启动回执」跟随代次选择器，默认查看当前代次。核对运行 ID 后再读声明。缺少运行 ID、没有有效回执或旧版缺失字段时显示「未记录」，不引用部署默认值补齐。查询失败时单独提示，可刷新重试。启动声明（Launch declaration）不能证明内核已执行策略。

使用 Fleet 现有回环同源请求头 `x-fleet-request: 1` 访问 `GET /fleet/api/sandbox-policy`。接口只读，不接受策略覆盖，不执行模型命令，不查询登录凭据。无需更改 profile。现有 `codex.sandbox`、`agy.enabled`、`agy.isolation` 继续生效。S1 的分维度要求与 `allowDegraded` 仅供内部规划器使用，生产未开启降级。

- `scope=implement-defaults` 下的 `executors.codex/grok/agy/ds` 展示部署默认的 enforcementLayer、tier、capabilities、degraded、available 和 reason。即使禁用或缺依赖，仍展示所配置的层。规划票及旧工单可能更严格。非 Linux 的原生 CLI 等级为 null。审批和工具裁决不改变等级。各项含义见[能力矩阵](CAPABILITY-MATRIX.md#s1-分维度声明)。
- 增加 `?ticketId=<工单>&runId=<运行>` 可另取 `launch`。仅接受成对的 ID，缺记录、错绑或无效回执返回 null。旧 v1 缺少的维度保持缺失。该字段只描述这次启动所选的配置，与当前默认计划分开解读。
- `GET /fleet/api/health` 和沙箱报告的 `executors.agy` 共用判定逻辑。健康探测缓存 60 秒，沙箱页按请求预检，依赖变化后结果可能短暂不同。看 `activation`（auto、explicit、disabled）、`enabled`（本次加载是否注册）、`isolation` 和 `defaultIsolation`。没有安全的登录探针，注册成功时仍保守返回 `available: false` 和 `auth_probe_unavailable`，表示登录未知。健康与沙箱查询都不启动 Agy 或查询密钥环。
- `disabled` 表示显式关闭，`unconfigured` 表示弱隔离未显式启用。`not_found` 需核对宿主 PATH 或外笼固定位置与文件权限。`missing_runtime_dependency` 需检查上述运行依赖。`session_controller_missing` 需检查宿主会话服务。
- `bwrap` 单独诊断 Linux x64 外笼。先检查可执行性，读取版本号（格式不识别时为 null），再用空环境、断网、只读挂载和与 Agy 相同的 seccomp 过滤器运行系统 true。每步最多 2 秒。`usernsSeccomp` 为 passed、failed 或 not-run。通过只说明该最小命令成功。
- `unsupported_platform` 需核对系统与架构。`bwrap_unavailable` 或 `version_probe_failed` 需核对系统 bubblewrap 安装和执行权限。`cage_probe_failed` 需检查用户命名空间限制、宿主安全策略、seccomp、加载器与运行库。接口不输出原始错误或路径，不安装、不提权、不改系统设置。外笼不可用时不回退到工具策略，原生执行器不依赖外笼。

### S2 出口实验边界

[S2 已收口](SANDBOX-PLAN.md)，没有需要启用的生产开关。按 [ADR-0004](adr/0004-sandbox-egress-compliance.md)，保留原生 CLI 认证和现有沙箱。不要把实验入口配置给 CLI、真实 AI 端点或公网，不得共享账号、跨工单转发 OAuth、代注入凭据、拦截 TLS 或安装实验 CA。

读报告时，原生 CLI 的 `unverified` 表示网络限制未核实。Agy 正式外笼仍为 `unrestricted / oauth-copy`，进程能联网并读取本次副本。`offline / none` 仅描述无凭据探针。正式任务要求 `restricted`、`offline`、`proxy` 或 `none` 时应拒绝启动，不得改用较宽松的策略重试。

[本机复验](SANDBOX-S2-EGRESS.md)仅限独占回环假服务和受控 `.test` 名。发现直连、目标越权、泄漏或残留时立即断开实验，等待进程退出，检查连接和临时目录，必要时撤销授权。

### S3-A 执行证据

**当前状态（2026-12-22）：S3 保持“已评审、未批准迁移”，不接入生产。** 以下 S3-A/B 仅作为显式离线探测与影子复核能力；生产继续沿用原 Gate 0、Gate 1、Foreman 和团队 `production` 判定。

显式离线测试在已装锁定依赖的源码树执行。第一条只用模拟结果，第二条额外要求 Linux x64、/usr/bin/bwrap、Git、可用用户命名空间与可信 PATH 下的原生 Codex 或支持的 npm Linux x64 布局。显式本机测试在依赖缺失时会失败，普通测试跳过三项本机用例。均不需要登录或模型。

```sh
pnpm test tests/sandbox-canary.test.ts
FLEET_CANARY_LOCAL=1 pnpm test tests/sandbox-canary.test.ts --reporter=verbose
```

内部入口位于 [src/store/canary.ts](../src/store/canary.ts)。在可信宿主已领取 runId、固化 writeScope 后调用一次 `await probeRun(store, runId)`。推荐在 worker 启动前调用，探针没有启动 worker 的权限或回退路径。只使用合成树，绝不挂载票据 cwd。不自动接入调度、API、Gate 0 或团队验收。Agy 固定测 bwrap 工作树和空笼两套布局，不能用于证明 tool-policy。Codex 只测 sandbox_mode，不继承个人配置。详见[结果与边界](CAPABILITY-MATRIX.md#s3-a-合成文件系统探测)。

- SQLite v17 的可选表 `sandbox_canaries(id, run_id, payload)` 在首次显式探测时建表，run_id 外键关联 runs，随运行级联删除。M5/M6 读取器最高支持 v17，原逐级迁移、备份和冻结协议不变。读取不建表，不回填。先插入 NULL，进程结束后在另一短事务中重查活动运行及绑定再填入 JSON。中断留空，同一 runId 多条一律冲突，重新验证须用新运行。
- v1 限定 scope 为 `synthetic-filesystem`。绑定 ticketId、generation、runId、runtime、fsMode、backend、backendVersion、platform、policyDigest、configFingerprint、degraded、startedAt/finishedAt（Unix 毫秒）、worktree 和可选空笼结果。Agy 的版本指 bwrap，Codex 指原生 CLI。只接受数字三段版本，不存原始输出、路径或凭据。策略按固定字段、排序后的 S1 能力键及禁降级标记计算 SHA-256，配置摘要另含探针版本、内核版本、平台、后端、标准化布局与探针脚本。未绑定二进制内容和用户配置。
- `readRunCanary(store, runId)` 读取唯一可解析记录，仅供诊断。`runFilesystemVerdict(store, expected, backendVersion)` 从当前工单和运行复核，expected 含上述工单、代次、运行、执行器与文件模式，版本须由可信宿主独立提供。v1 从开始起有效 5 分钟。仅全部文件项 verified 才能返回该范围的 verified。观察违例为 failed，缺失、超时、错误、漂移、错绑、降级、未来时间、过期或冲突为 unverified。无免模型探针或不支持的平台为 unsupported。启动声明只能否决冲突，不能补齐证据。
- 进程限时，退出清理临时目录。异常时停止使用该结果，检查本次临时目录 `fleet-canary-*` 有无残留。不要使用真实工作树、登录材料或公网服务补测。停用时停止调用即可，保留历史记录。

### S3-B 离线影子复核

默认关闭。仅可信宿主在独立离线诊断进程中显式导入 [observeSandbox](../src/store/sandbox-shadow.ts)。不配置 profile，不接入 scheduler、HTTP、工具、trace 或生产事务。先按 S3-A 在运行绑定和权限快照完成后探测一次。已有取证或团队账本后再比较。不得为补测旧票伪造记录。

```ts
// evidence 为刚取得的 EvidenceCollector 成功结果。版本来自独立的宿主清单。
const options = { versions: new Map([[evidence.runId, pinnedBackendVersion]]), required: [] }
const { record } = observeSandbox(store, { stage: 'gate0', evidence }, options)
```

- 团队门禁使用 `{ stage: 'teamGate', teamId, taskKey, proofs, maxReworks }`，传入 Foreman 同一批缓存证明和返工上限。团队报告使用 `{ stage: 'teamReport', teamId }`。版本表覆盖每个目标 runId。禁止从 canary 自身或启动声明抄取基准。重现用例见 `pnpm test tests/sandbox-shadow.test.ts`。
- `required: []` 只增加合成文件检查。需要独立证明真实启动版本与配置、当前工作树、宿主命令隔离、审阅隔离、网络、凭据或嵌套时，分别加入 `worker_launch`、`current_worktree`、`host_commands`、`reviewer`、`network`、`credentials`、`nesting`。v1 全部报 unsupported。不得删去任务要求来取得通过。
- 返回 [三组结论](VERIFIER.md#s3-b-影子比较)、差异方向、原因码、绑定与配置摘要、时间戳及计算耗时（毫秒）。`sandbox.verified / total` 统计文件检查完整通过的运行数与目标数，团队按任务最后一次尝试计，缺失仍计入分母。零目标不通过。不要将它解释成真实平台覆盖率。记录不含原始 ID、路径、命令、输出、OAuth、错误正文或版本横幅。
- 默认只返回内存记录。要留档，传入 `options.journal`，使用宿主私有目录下单独的 `node:sqlite` DatabaseSync 空库或原影子库，保持锁等待为零，由调用方在 finally 关闭。查询 `SELECT id, payload FROM sandbox_shadow`。摘要主键排除观察时间和耗时，重启和并发重复计算保留首条，状态变化另记。检查 `storage` 的 memory / saved / duplicate / unavailable，写入失败不能当作已留档。不要向外部转发。
- 计算为同步短读，默认预算 1000 ms，可传 `timeoutMs` 和 `signal`。逐运行及结束时检查预算和取消，丢弃迟到或异常结果，不抢占进行中的 SQLite 调用。不要在生产事件循环等待复核。重启后重新读取证据，不复用历史通过。S3-A 中断留空或重复探测均须新运行。
- **停用与回滚**　停止调用影子入口和可选探测，关闭独立日志连接，保留历史记录。核对原 Gate 0、证据摘要、团队报告和审计窗口仍与复核前一致。无需迁移数据库、恢复 profile 或回写旧判定。切换条件见[路线](SANDBOX-PLAN.md)。

### 沙箱启动回执

在工单详情的审计列表（最近 100 条）查找 `scheduler / sandbox_launch`，按 `detail.runId` 区分续跑、重试和回退。detail 是 JSON 字符串。旧版 v1 示例为

```json
{
  "schemaVersion": 1,
  "runId": "example-run",
  "receipt": {
    "runtime": "codex",
    "enforcementLayer": "native",
    "tier": "os-enforced-fs",
    "capabilities": { "fsMode": "workspace-write", "gitMetadataPolicy": "unverified", "tempDirPolicy": "runtime" },
    "degraded": false,
    "evidence": "cli-args",
    "version": "codex-cli 0.179.0"
  }
}
```

- Linux Codex/Grok 在子进程 spawn 成功后记录 native / cli-args。Agy 在 ACP initialize 响应校验通过后记录 outer-cage / bwrap-args 或 tool-policy / acp-policy。仅有计划、启动失败、初始化失败均不写。启动后任务仍可能失败。
- S1 的 v1 回执在 capabilities 中增加可选 networkPolicy、credentialPolicy、pathPolicy。审计不做历史回填。
- `version` 仅保留已有 guard 返回且符合版本格式的 CLI 版本。Grok 当前没有启动版本探测，省略此项。只存白名单字段，不存原始参数、环境、提示词或凭据。`degraded` 仅表示启动等级是否下调。
- 内部可用 `TicketStore.sandboxReceipt(ticketId, runId)` 按代次和运行标识读取 `IsolationReceipt | undefined`，不受列表条数限制。缺失、旧记录、无效格式或未知 schema 版本均视为无可用声明。沿用详情 audit，未新增默认 API 字段或 trace 事件。
- 此行只说明启动配置。不能据此认定文件写入受限、Gate 0 通过或团队可生产验收。实测范围与后续条件见[隔离矩阵](CAPABILITY-MATRIX.md#linux-启动策略与证据)。

## 权限模型

- **L0 策略**检查 Antigravity 和 DeepSeek 的工具与作用范围。已知只读工具、边界内文件编辑及明确允许的命令可通过。红带命令和越界写入直接拒绝。缺少可核实范围的请求默认拒绝。Antigravity 在返回 ACP 权限选项前等待裁决，并在收到工作树和 `/tmp` 之外的写入通知时取消会话。**Antigravity 单票的 tool-policy 路径没有可强制执行的只读文件系统沙箱**：ACP 的 `--sandbox` 帮助仅声明终端限制，未提供可验证的文件工具强制隔离；Fleet 依赖 L0 拦截与独立 worktree，部分 `write_file` 可能在通知前写入，取消无法回滚已发生的写入。审阅/只读用途必须在合并前检查 diff；详情页也会显示此限制。DS worker 在工具执行前等待裁决。
- **L1 自动审查**由 Codex CLI 负责。新会话默认传 `--approve-for-me`，配合 `workspace-write`。设置 `codex.autoReview: false` 后使用 `-s <sandbox>`。续跑使用 `-c` 设置 `sandbox_mode` 和 `approval_policy="never"`，仍受派工时记录的写权限和当前配置约束。
- **L2 judge**通过宿主 `llm` 服务审查范围可核实的灰区命令。关闭 judge 时拒绝灰区请求。不可用、超时或响应格式错误时，按 `judge.onUnavailable` 处理，默认拒绝。`cacheTtlMs: 0` 关闭缓存。启用缓存时最多保留 200 条，按策略修订号、工单、工具、命令或路径及工作目录区分。
- **L3 复核**由 Judge 在 L2 返回 `escalate` 时发起，包括 `judge.onUnavailable: escalate` 指定的错误升级。每次升级都通过宿主 `llm` 独立调用一次，只发送当前工具的结构化审查数据，不带 L2 结论、会话历史或工具。L3 不创建或归档 DSH 会话，不缓存裁决。禁用、取消、超时、服务不可用、响应无效或再次升级均拒绝。Gate 1 Verifier 仍独立执行验收。
- **L4 人工裁决**尚未实现。
- **嵌套编排默认关闭**：见上节“嵌套编排默认关闸”；Codex 内部多代理与 Antigravity 的 swarm/teamwork/workflow 工具不属于单票执行单元，M1 不提供开启开关。

策略与审查决定写入审计，含层级、原因、修订号及适用的耗时和缓存命中。新修订号取部署配置 `judge.*` 的 SHA-256 前 48 位。升级到 L3 前、ACP 返回允许选项或 DS 执行工具前，都会复核当前运行时的策略指纹。策略变化或无法核实时拒绝本次调用并记录 `stale_verdict`。

## 工单生命周期

| 状态 | 含义与后续操作 |
| --- | --- |
| `queued` | 等待派工，受全局并发、执行器池上限和暂停状态约束。可取消。 |
| `running` | 本轮已启动，可查看代次和进度，也可取消。自动重试在退避及等待重新派工期间释放槽位，保留工作树租约。 |
| `waiting` | 本轮结束，等待补充信息或外部条件。释放槽位和租约，保留分支、worktree 和会话，可「追加说明并继续」。重启后仍保持等待。 |
| `ready` | 有完整结果。可「标记已读」或「追加说明并继续」。产生新报告后可再次待阅读。 |
| `blocked` | 有明确问题时用「回答并继续」，或由发起工单的根会话调用 `fleet_answer` 转交用户答案。无待答问题且当前恢复轮次仍未结束时，可在详情点「重新核查」。确认执行已结束且工单允许追加时，可用「追加说明并继续」。 |
| `failed` | 本轮失败，可「重试」或「忽略失败」。忽略后离开待处理，但仍保留在「工单」中，可「取消忽略」恢复。 |
| `cancelled` | 工单取消，报告为 `dropped` 的任务也归入该状态。 |
| `done` | 工单状态模型中的已完成状态。此版本正常报告结算为 `ready`，标记已读保留其状态。 |

重试、追加说明和回答均创建新代次，沿用工单、worktree、分支与可恢复会话。失败重试把尝试次数归零，并给执行器上次失败摘要。追加说明保留累计次数，执行器收到原任务和补充文本。回答会附上上一轮问题及用户回答。已有待答问题应走回答入口，尚未确认结束的旧执行会阻止发起新一轮。

进度消息采用 `{"state":"progress","summary":"…"}`。调度器保存当前代次的最新进度并写入审计与 trace，本轮继续占用槽位。是否显示进度取决于执行器发送的消息。

`idleTimeoutMs` 只认可有效进展：结构化工具事件、实际文件差异变化、状态推进和新的进度摘要。普通 stdout/消息流、重复消息、相同进度摘要和无变化事件不会重置空闲计时。达到空闲上限的一半记录一次 `idle_warning`；空闲超限以 `idle_timeout` 停止，总时限超限以 `timeout` 停止。两者都先发 `SIGTERM`，最多等待 5 秒收集脱敏输出证据，再对残留进程组发送 `SIGKILL` 并确认退出；停止原因、预算、耗时和证据写入审计与 trace。

暂停或调低并发上限时，已在执行的尝试继续运行。恢复或提高上限后，调度器按队列顺序寻找有池槽位且能取得路径租约的任务。暂停状态和并发上限持久化，重启时优先于 profile 默认值。瞬态连接错误或 HTTP 408、5xx 最多尝试三次，分别退避 15 秒、60 秒。退避开始时释放全局和执行器槽位，到期后加入队尾，重新取得槽位才发起下一次尝试。等候期间可取消，调度器关闭时按已启动工单处理，且等候时间计入本轮超时预算。

同一仓库内，未填或留空 `context.ownedPaths` 的工单独占整仓。指定互不重叠的路径后，不同工作树可在并发上限内同时执行。共享配置默认只读，明确覆盖时独占整仓。冲突工单排队等待，不占槽位。详见[路径租约和范围检查](VERIFIER.md#路径租约和范围检查)。

地区、认证或供应商限流错误（如 HTTP 429）可触发对应执行器熔断 10 分钟。Codex 返回模型不存在或不受支持时，当前工单失败并提示检查模型配置，其他 Codex 工单可继续派发。

正常关闭时，尚未启动的工单保留排队状态、代次和已接受的输入，重启后按保存的调度设置继续派发。运行中的工单按关闭流程停止。

进程中断后，确认旧进程退出或 PID 被复用才安全重排。仍在运行或身份无法核实时，工单进入待核查并保留 worktree 和执行占用。宿主启动和面板「重新核查」都可重新探测。确认退出后，Fleet 结束旧轮次并自动排队。仍存活或在 5 秒内无法确认时，面板保留阻塞状态并显示原因。缺少代次的旧工单按历史规则恢复，审计标记 `legacy`。续跑时应检查 `git status`、近期提交和已有 diff，再沿用原分支。达到尝试上限后可结算为 `failed`。

## 结果回传与补发队列

`ready`、`blocked`、`failed` 的结果以「【Agent Fleet】」开头的短消息回传到仍存在的发起根会话。默认 `deliver.mode: status` 只发送固定状态、短工单 ID、标题和「派工」入口，不携带执行器生成的摘要、问题或命令输出，避免把执行器文本当成用户指令。消息来源标记为 `dsh-fleet` 并带工单 ID 与代次，前端可区别于用户输入；DSH 的 `followup` 仍会开启一次模型回合，忙碌时排入下一轮。完整报告仍可在「派工」查看。等待、进度和取消无需发送通知。

`deliver.mode` 可选 `status`（默认）、`summary`（附带脱敏后的摘要/问题）和 `panel`（不向会话发送消息，仅保留面板与角标）。

报告和通知在同一 SQLite 事务保存，每轮只入队一次。投递器在启动时和每 5 秒检查队列，重启后继续处理待发通知，发送中的锁超过 60 秒可重新领取。临时失败依次等待 10、20、40、80 秒再试，第 5 次失败后停止。会话不存在、已删除或属于 worker 时停止回传。

队列采用至少一次（at-least-once）投递。DSH 已接受消息而 Fleet 尚未来得及记录成功时，重启可能重复提交，同一轮重试复用持久化的 `messageId` 供宿主去重。将 `deliver.enabled` 设为 `false` 并重启，可暂停队列及停止新增通知。

## 工单提示词

默认边界、验证说明和报告契约见 [prompt.ts](../src/app/prompt.ts)。需要自定义时，在 profile 的 `cordis.patch.yml` 中设置 Fleet 的 `config.prompt`。下面是一个片段。

```yaml
prompt:
  verification: "运行相关测试，记录命令、退出码和未验证项。"
  teamNotes: "保持仓库现有的命名风格。"
```

`boundary` 可替换实现工单的边界说明，其中 `{cwd}` 展开为工作树路径。每段最多 4000 字符，空白、过长或旧编辑器对象按未设置处理。共享配置约束和报告契约固定。规划工单保持只读，仅接收 `teamNotes`。工单详情与 trace 的 `launch` 事件保留模板指纹和覆盖段列表，新运行的 `promptRevision` 为 0。

## 面板

- **待处理**是默认页，按待回答、待复查、待阅读和待核查分组，标签显示待处理总数。列表支持勾选当前页、全选当前页和批量标记已读；批量已读只清除待阅读，待复查和待回答仍保留。
- **工单**的状态默认是「进行中」，包括排队、运行和等待。可切换到单个状态或查看全部。「待处理」和「工单」都支持执行器筛选、按标题或摘要搜索和 10、20、50 条分页，切换标签时保留筛选和搜索。
- **设置**保留暂停、恢复、全局并发与各执行器池上限，以及负载和派工帮助。这些控制作用于全部会话。从顶栏也可暂停或恢复。
- 首次使用时可复制只读规划示例。筛选无结果时可清除筛选，页数超过一页时才显示分页控件。
- 在「待处理」或「工单」选中一项后，宽屏在列表右侧显示详情。面板宽度小于 47rem 时进入单栏详情，可返回原列表并保留筛选、分页、滚动位置和键盘焦点。详情可回答阻塞问题、核查旧运行、取消、重试或追加说明，并查看报告、diff 产物及摘要、审查结论、权限、投递状态、审计和 trace。模型、推理强度及各自来源只读。
- 三页顶部均显示负载和健康，正常时只显示绿点。通知投递终止、仍待补发且已失败至少三次、执行器不可用、熔断或排队超过 5 分钟均会触发告警。最多显示三条，投递告警优先。可点击执行器、熔断、排队和近期失败告警跳到「工单」并应用对应筛选。
- 会话顶栏的「派工」按钮显示本会话工单总数，悬停可查看运行数。每 15 秒按 `session` 和 `limit=1` 读取统计。点击后在同一面板查看该会话全部工单。「待处理」计数、搜索、筛选和分页沿用会话范围。点击「查看全部会话」解除限制。健康告警跳转使用全局范围。
- 面板每 3 秒刷新控制、列表与所选详情，每 30 秒刷新健康。页面隐藏时暂停轮询。主客户端不修改宿主标签栏；派工台「设置」与右侧栏可查询模型目录、全局/会话模型默认与推荐模式（`/fleet/api/model-options`、`/fleet/api/model-defaults`），右侧栏额度 footer 读取 `/fleet/api/quota`。
- 团队启用时，设置页显示极简只读团队列表/详情：状态、任务 DAG、已知/预算上限、冻结、集成与生产验收、取消团队；单票详情显示只读 `teamId`。团队禁用时不显示入口、不发起团队请求。

Web 接口要求 loopback、同源及 `x-fleet-request: 1`。`GET /fleet/api/health` 提供 `status`、`checkedAt`、`executors`、`circuit`、`queue`、`pendingDeliveries`、`stuckDeliveries`、`droppedDeliveries` 及可选的 `lastFailure`。工单操作位于 `POST /fleet/api/tickets/:id/` 下，`answer` 接收 `{ attentionId, requestId, answer }`，`retry` 接收 `{ requestId }`，`input` 接收 `{ requestId, text }`，说明最多 4000 字符且须含非空白字符。重复提交相同请求返回首次接受的代次，重启后仍然有效。请求 ID 冲突或当前状态不允许返回 409，未知工单或问题返回 404，非法请求体返回 400。

`GET /fleet/api/tickets/:id` 返回最新报告和独立的字符串 `reportId`，无报告时两者均为 `null`。`report.runId` 和 `report.generation` 标识生成报告的执行轮次。续跑中新报告尚未生成时，详情仍显示上一轮报告及其代次。历史报告的两个字段为 `null`，面板显示「未知」。详情中的 `delivery` 是该工单最新的投递记录，无记录时为 `null`。`POST /fleet/api/tickets/:id/read` 接收 `{ reportId }`，可重复确认同一份仍为最新的报告。报告已更新时返回 409 并保留已读位置。`POST /fleet/api/batch/read` 接收 `{ ticketIds }`（1–100，服务端去重），返回 `{ read, missing }`；不存在的 ID 不影响其他工单。

`POST /fleet/api/tickets/:id/recheck` 无需请求体。它核查无待答问题的 blocked 工单中未结束的恢复轮次，返回 200 和 `{ state, probe, reason }`。`state` 为 `queued` 表示已接受重排，为 `blocked` 表示仍待核查。状态或当前执行绑定冲突时返回 409。重排时同步入队出错会返回 500。入队出错的工单会保存失败报告，可在详情点击「重试」。

启动恢复期间，`POST /fleet/api/tickets/:id/cancel` 也可取消已保存到 SQLite 且尚未绑定执行轮次的 `queued` 工单，返回 `{ cancelled: true }`。启动装载队列时会跳过已取消的工单。

HTTP 409 和 500 响应包含稳定的 `code` 与 `ticketId`，无工单上下文时 `ticketId` 为 `null`。可用工单 ID 查看 trace，错误事件会记录错误码、运行 ID 和代次。

### 统一待决事项

根会话调用 `fleet_pending({})` 只读本会话，不能指定 `session` 或 `global`。本机同源 `GET /fleet/api/pending?session=...` 需要 `x-fleet-request: 1` 和一个有效的发起会话 ID。缺失、重复或非法的 `session` 返回 400。两个入口都返回 `{ total, items }`，没有待决事项时为 `{ total: 0, items: [] }`。

每票最多一项。列表按 `createdAt` 从早到晚排列，同一毫秒按 `ticketId` 升序。时间取当前问题创建时间，其次取本代次最新报告时间，两者都没有时取工单更新时间。原 `fleet_status({needs:true})` 仍按类别优先级分页。

| `kind` | 纳入条件 | 单票 `action` 提示 |
| --- | --- | --- |
| `attention` | 阻塞且当前代次和运行有待回答的问题 | `askUser` 向用户确认 |
| `failedUnreviewed` | 本代次失败且未确认 | `reviewFailure` 查看失败原因 |
| `readyUnreviewed` | 就绪且最新报告未读 | `readReport` 阅读报告 |
| `blockedLegacy` | 阻塞且无当前待答问题 | `inspectBlock` 查看工单详情 |

每项包含 `kind`、`id`、`attentionId`、`ticketId`、`teamId`、`title`、`summary`、`question`、`options`、`createdAt`、`generation`、`runId` 和 `action`。问题项的 `id` 等于 `attentionId`。缺失的选项为 `[]`，无对应问题、团队、摘要或运行时相关字段为 `null`。展示文本视为不可信数据，列表不含原始会话、报告正文或审批凭据。

读取不会标记已读、确认失败、提交答案或批准计划。单票回答仍须用户明确给出。团队工单统一提示 `viewTeam`，仅导航到团队报告。团队审批仍由宿主签发并绑定一次性回执，Agent 不能自签。

### 团队只读接口（M6-B）

仅当 `team.enabled` 且运行时团队可用时提供以下宿主接口；沿用既有 loopback、同源和 `x-fleet-request: 1` 校验，不新增核心工具：

- `GET /fleet/api/teams`：团队摘要列表；`GET /fleet/api/teams/:id`：完整只读团队报告（含 `production` 三态矩阵）；未知团队 404，团队不可用/隔离 409；
- `POST /fleet/api/teams/:id/cancel`：请求体 `{ reason? }`，宿主受信入口取消团队并记录审计；工具侧 `fleet_cancel` 的会话作用域校验保持不变；
- 团队禁用时上述路径返回 404。`fleet_team_start` 接受轻量 `{ approvalId, expectedPlanDigest }`（来自 `scripts/approve-team.ts` 的 `lightweight` 输出）或旧完整审批计划；轻量路径仍校验审批文件哈希白名单、权限、有效期、会话绑定、基线、模板与计划摘要。

### 讨论室脚本原型（M6-B，可选独立脚本）

`scripts/discussion-room.mjs` 是默认关闭的独立原型，不接入 `dsh-fleet` 核心、工具、调度、租约或审批：

```sh
node scripts/discussion-room.mjs --enable --state-dir /private/room-state --room demo --topic "议题"
# 显式启用受控只读真实适配器（会调用外部 CLI/模型，需宿主确认）：
node scripts/discussion-room.mjs --enable --adapter codex --state-dir /private/room-state --room demo --topic "议题"
node scripts/discussion-room.mjs --enable --adapter ds --state-dir /private/room-state --room demo --topic "议题"
# Agy 需先运行 node scripts/check-agy-cage.mjs --json 确认个人 OAuth 与 bwrap 可用：
node scripts/discussion-room.mjs --enable --adapter agy --agy-model gemini-4-neon-high --state-dir /private/room-state --room demo --topic "议题"
```

默认 `--adapter mock`（离线、不调用模型）。默认不限 token（`--tokens 0`），缺测 usage 记为 `null` 并继续；显式正安全整数才启用全房间上限并在缺测时保守停止 `unknown_usage`。默认 3 轮（1–6），单轮输出默认 16384 字节（最大 65536），单次 timeout 默认 120000 ms（最大 600000），总墙钟默认 600000 ms（最大 1800000）。支持确定性多轮主持、并行生成顺序写入、人工插话与终止、追加式脱敏 `messages.jsonl`、幂等重放；保留只读隔离、脱敏和越权输出拒绝。`--adapter codex` 强制只读沙箱、禁用子代理及两代 multi-agent 等危险能力、使用私有房间目录，透传安全代理/locale；`--adapter ds` 仅接受本机已审阅版本/预设摘要、使用隔离临时 DSH_HOME 并强制 read-only/never，可安全读取宿主 DSH 登录凭据用于认证（不记录凭据），也支持 `DEEPSEEK_API_KEY` 回退；未知版本/不安全凭据 fail-closed；`--adapter agy` 仅在显式启用时使用独立 bwrap 空笼和个人 Google OAuth（先 `agy login`，缺失即拒绝），ACP 零工具/权限全拒并校验 Gemini 模型身份；运行 `node scripts/check-agy-cage.mjs --json` 预检（不调用模型）。真实认证/权限/端到端行为尚未验证；讨论结论仅作建议，不能用于审批、验收或派工。

订阅限流与额度：真实执行返回 429/限流/额度/余额不足时，Fleet 给出中文提示并保留工作树、会话与已有改动，提示稍后重试或自行选择其他已授权执行器；默认不自动切换、不绕过额度。单执行器熔断约 10 分钟后恢复。可选 HostQuota 快照默认仅记录 warning，不阻断派工；仅显式 `pauseOnLowQuota: true` 才以 `low_quota` 拒绝启动。

### M6-Pilot 离线预检（M6-B）

M6-Pilot 新冻结协议与旧 M5 完全分离：`evals/m6/M6-PILOT.md`，`protocolHash=28c7c66d…`，`subject=bc1240ff…`，batchId `M6-pilot-v1`，整批 4,800,000 token / 3 小时。离线预检（`node --import ./tests/support/register-ts.mjs evals/m6/m6-pilot-runner.mjs --preflight`）已通过：`modelCalls: 0`、`hostApproval: pending`。

真实执行闸门：宿主先单独执行 `node --import ./tests/support/register-ts.mjs scripts/approve-m6-pilot.mjs --out <仓库外全新绝对目录> --approved-by <NAME> --reason <REASON> --ttl-ms 10800000` 生成绑定协议/预算/模型/输出目录的私有批准文件；runner 每组必须 `--slot <single|serial|dual> --out <DIR> --approval <PATH>`，启动前校验文件权限/时效/路径/摘要/顺序/防重放。预检和 `--report` 禁止 approval。**真实 `--slot` 会调用真实模型；当前尚未执行，未自签或调用真实模型。** 旧 M5 的 `48ebb050…`、1.5×/No-Go 与历史结果保持不变。

### 升级到 P2-B

> 2026-12-20 口径校正：以下 P2-B 条目是历史记录。0.29.24 起已恢复 `/fleet/api/quota`、`/fleet/api/model-options`、`/fleet/api/model-defaults`、右侧栏额度 footer 与派工视图；模型默认值/推荐模式见下文「模型默认值」。额度/模型目录只作观测与界面选择，不改变调度、验收或默认关闭边界。

- `/fleet/api/` 下的 `quota`、`models`、`session/models`、`prompt`、`judge` 和旧重置路径已移除。通过来源校验的请求返回 404。工单、`batch/read`、`control`、`health` 继续使用原有访问校验。没有 `webServer` 时仍可用根会话工具派工、收集、验收和调整调度。
- 旧 SQLite 的 `fleet.models`、`fleet.prompt`、`fleet.judge` 和 `session_models` 原样保留。发现旧记录时启动告警，后续执行忽略这些覆盖。如需沿用，请先核对并将需要的值写入部署配置，重启插件生效。既有报告、权限快照及 `panel`、`session` 来源仍可查看。调度控制继续持久化。此次不升级 schema。
- 当前（0.29.28）：额度 footer 通过 `/fleet/api/quota` 只读探测并缓存展示；模型目录通过 `/fleet/api/model-options` 读取并用于设置表单；全局/会话模型默认与推荐模式通过 `/fleet/api/model-defaults` 读写。上述数据均为观测/设置，不绕过调度、预算、隔离或验收。调度器仍可选[HostQuota](../src/app/quota.ts) 适配器作为观测来源；额度缺失、异常或无效不会阻止派工，也不会被当作零余额；单票 token 上限与供应商错误熔断继续生效。

### DSH 宿主能力

本机静态核对 `@deepseek-ai/dsh` **0.3.0-rc.3** 安装包的服务声明。项目开发依赖仍锁定 rc.1，具体可用服务取决于 profile。

| 能力 | 宿主接口与 Fleet 使用范围 |
| --- | --- |
| Agent 和会话 | `agents.create/resume/get/list`、`sessionController.create/selectModel`、`agent.model.current/select` 和 `agentDefaultModel.currentSelection/saveSelection`。DS worker 沿用宿主会话选模，Fleet 不修改根会话或宿主默认值。 |
| 模型目录 | `llm.listProviders/listModels/resolveModelInfo` 面向宿主注册的 provider。未发现统一覆盖外部 Codex、Agy CLI 的目录。 |
| 额度 | `deepseekAccount.getBalance` 查询 DeepSeek 账户钱包，聊天 UI 可提示额度错误。未发现跨执行器的剩余比例服务，钱包金额也无法直接换算为该比例。 |
| 提示词和预设 | `systemPrompt.section/context/assemble`、`agentPresets.list/readDocument/inspectCompositions` 可用于宿主提示组装和预设检查。未发现专用的非 PTC worker 服务或 Fleet 工单模板、Judge 策略编辑接口。DS 仍检查预设和工具边界。 |

高级管理界面、外部目录和额度适配可后续评估独立的 `fleet-console`，当前无需安装。

### Grok 额度

侧栏按 Codex、Antigravity、Grok、DeepSeek 排列。`POST /fleet/api/quota?source=grok` 可单独刷新 Grok 缓存。Grok Build 1.0.116 的 shell 路由不支持计划额度 JSON，Fleet 在临时目录用 Python 3 标准库创建伪终端，确认菜单中的 `/usage` 后才回车。仅由 CLI 使用已有登录，探针不提交模型提示词、不选择遥测选项。需要 Linux 或 macOS、可用的 PTY，以及 PATH 中的 `python3` 和 `grok`。

进度条表示已用量，周用量 1% 显示为剩余 99%。多个窗口取最低剩余比例，详情按浏览器本地时间显示重置时间。成功缓存 5 分钟，超时上限 20 秒。CLI 菜单或输出格式变化、需要交互登录或无法创建终端时，可能无法获取额度。该数据仅用于展示，不参与派工。

### 模型默认值

普通工单按 **显式 ticket → 会话默认 → 全局默认 → 部署默认** 解析模型和推理强度。全局默认在派工台「设置」中配置（默认展开），会话默认在右侧栏「本会话模型默认」中配置（默认收起、留空即继承全局）。配置入口为 `codex.model/effort`、`grok.model/effort`、`agy.model`、`ds.model/reasoningEffort`。每个 agent 还可选「推荐模式」：该层不固定模型和 effort，`fleet_delegate` 会要求主 agent 按任务显式选择 model（及 Codex/Grok/DeepSeek effort）后重试。Agy 忽略推理强度。静态团队按经审批的计划冻结模型和档位。Fleet 保留参数格式及枚举校验，具体组合由执行器判定，不再预查目录。Gate 1 仍按实际模型身份检查跨家族验收。

面板「重试」沿用本票覆盖。需修正单次模型时，可通过 `POST /fleet/api/tickets/:id/retry` 同时发送 `requestId`、`expectedGeneration`、`expectedRunId` 和 `overrides: {model, effort?}`。字段传 `null` 表示清除对应单次覆盖。

重试、追加说明和续跑沿用工单的显式覆盖。开启自动交接后，Codex 交接到 Antigravity 时使用 Agy 的部署默认值。工单详情显示每轮执行时记录的模型和档位来源。

## 运维工具与计量口径（M6-A）

### fleet-ops

构建后可通过 `node lib/ops.js <command> --state-dir DIR [--json]`（安装后为 `fleet-ops`）执行只读诊断和受审计运维。建议在宿主停止、数据库无写入方时运行；更改租约后需重启宿主重新加载。命令只接受当前 schema v17，不修改默认工具注册。

| 命令 | 作用与安全约束 |
| --- | --- |
| `inspect [--ticket ID]` | 只读输出票据、团队、冻结路径、隔离账本、活动运行/进程身份、租约、审批、验证与生产验收、预算已知用量、投递失败和集成状态。 |
| `inspect-frozen [--ticket ID]` / `inspect-quarantine` | 只读检查冻结的 path lease 与旧账本/隔离团队。 |
| `unfreeze --ticket ID --operator NAME --reason TEXT [--dry-run]` | 仅在复核代次、当前运行、进程已退出且无绑定冲突后删除该票据的冻结租约，并写 `unfreeze` 审计；活动或未知进程一律拒绝。 |
| `gc-worktrees [--ticket ID] [--dry-run \| --apply --operator NAME --reason TEXT]` | 默认预览；仅清理终态、干净、已合并到主仓 HEAD、无活跃/待核查 run、无租约、未被未终态团队引用的 Fleet worktree 和对应分支，写 `gc_planned`/`gc_worktrees` 审计；不触碰主工作树或非 Fleet 分支。 |

### 安全与计量

- DS worker 与 PTC 内层工具在使用前检查嵌套编排名称；`subagent_codex`、`spawn_agent`、`agent_team` 等在 L0 返回 `nested_orchestration` 拒绝并记录 `policy_violation`，同时中止当前 DS 轮次。Gate 1 Verifier 另有工具空表和 pre-execute 双重拒绝。
- DSH usage 的 `cacheReadTokens + cacheWriteTokens` 并入输入计数，统一用于 Verifier、DS worker 和通知回合；无 usage 的 `assistant/attempt` 记为缺测并在成本汇总中反映 `unknownUsage`/下限，不按零处理。
- Judge L2/L3 的模型用量在可绑定当前有效运行且成本写入成功时，以 `stage: judge` 记入成本；无法绑定运行或写入失败时额外写 `telemetry/judge_usage_excluded` 审计，不静默丢弃，也不把该部分计入运行成本。
- 团队报告的生产验收见[判定矩阵](VERIFIER.md#团队生产验收矩阵)。`fleet_team_report` 的 `production.status` 为 `accepted`/`rejected`/`unproven`，团队 `succeeded` 不是生产验收；旧计划缺少验证策略或集成配置时明确列出原因。

## 配置参考

[完整配置](../examples/fleet.config.yml)与[最小配置](../examples/cordis.patch.yml)均可合入 profile 的 `cordis.patch.yml`。表中列出常用字段及其默认值。

| 字段 | 含义与默认值 |
| --- | --- |
| `stateDir` | 绝对路径，默认 `~/.dsh/fleet`，可由 `DSH_FLEET_STATE_DIR` 覆盖。SQLite 数据库（WAL）、worktree、报告产物和 trace 均放于此。 |
| `maxConcurrent` / `pools` | 全局上限为 4，`codex`、`agy`、`ds`、`grok` 各为 2。面板修改的上限在 SQLite 中持久化。 |
| `schedule.repoConcurrency` | 默认 `0`，保持原队列顺序；正数启用按仓库轮转和每仓库并发上限，仓库内按 FIFO 选取，跳过等待路径租约的工单。 |
| `team.approvalHashes` | 宿主预批准文件的 SHA-256 字符串数组。缺省时不允许新建静态团队，已批准的运行可继续恢复。 |
| `team.enabled` / `team.maxConcurrency` | 团队账本默认关闭。每个团队的执行并发上限为 1 或 2，默认 2。v1 的等待尝试仍占用名额，静态团队等待验收不占执行名额。单票调度上限保持不变。 |
| `maxDurationMs` / `timeoutMs` / `baseRef` | `maxDurationMs` 优先，旧配置别名 `timeoutMs` 仍兼容；Codex、Grok 和 DeepSeek 单轮总时限默认 `1800000` ms。显式配置 `maxDurationMs` 时也统一覆盖 Agy 的默认 `900000` ms。新工作树基准默认 `HEAD`。 |
| `idleTimeoutMs` | 默认 `600000` ms（10 分钟，达到一半 5 分钟时记录 `idle_warning`）。只有结构化工具事件、实际文件差异变化和合法状态推进重置；普通 stdout/重复消息/相同进度摘要不重置。 |
| `verification.isolation` | 单票 Gate 0 默认 `bwrap`，要求 Linux 和可用的 `/usr/bin/bwrap`。仅宿主可显式设为 `host`，详见[单票验证隔离](#单票验证隔离)。 |
| `verification` | `enabled` 默认 `true`；`allowedCommands` 为安全测试/检查白名单；单条超时默认 `300000` ms，输出上限 `65536` 字节，最多 5 条。宿主实际执行的测试才计入 Gate 0；worker 额外自报的命令列为 `unverifiedCommands`，不算失败。 |
| `review` | 默认启用，`agentPreset` 默认 `minimal`（只读），超时 180000 ms，`maxReworks` 默认 2。`requireCrossFamily` 默认 `true`，仅非生产调试可按[审查配置](VERIFIER.md)显式降级。可选 `backend: dsh|codex|agy|auto`（省略默认 dsh，兼容旧配置）；`codex: { model, effort? }` 指定只读 Codex 验收模型（省略时取显式 `codex.model`）；`auto` 按 builder 家族路由（gpt→Agy，其他已知家族→Codex，目标缺失/未知身份 fail-closed，不回退同家族）。 |
| `budget` | `maxTicketTokens` 默认 `0`（不限制），`lowQuotaPercent` 默认 `10`，`pauseOnLowQuota` 默认 `false`。仅当适配器报告剩余比例低于阈值或额度用尽时告警，开启暂停后停止该次启动。 |
| `fallback` | 默认关闭。只有同时显式配置 `agy: { enabled: true }` 和 `fallback: { enabled: true }` 才允许 `codex` → `agy` 单次交接。旧字段 `from: codex` 和 `to: agy` 仍兼容。开关不影响同一执行器的续跑、会话恢复和瞬态重试。适用于可写工单的瞬态故障重试耗尽、供应商错误或已确认旧进程退出的超时。模型配置错误、`plan`、只读、未知 CLI 错误、取消、策略拒绝、无效报告、任务失败、熔断拦截及其它续跑失败均不会交接。目标使用原工作树、重新计数，受目标执行器的池及暂停设置约束。 |
| `deliver.enabled` / `deliver.mode` | `enabled` 默认 `true`，控制结果回传及补发队列。`mode` 默认 `status`（固定状态 + 短 ID + 入口），可选 `summary`（附带脱敏摘要）或 `panel`（仅面板，不发送会话消息）。 |
| `codex` | `model` 默认由 CLI 选择。 `effort` 默认 `medium`，可选 `low`、`medium`、`high`、`xhigh`、`max`、`ultra`。 `sandbox` 支持 `workspace-write`（默认）与 `read-only`。使用只读时同时设置 `autoReview: false`，其默认值为 `true`。 |
| `grok` | 默认启用。省略 `model` 时跟随 CLI，`effort` 默认为 `high`，支持 `low`、`medium`、`high`、`xhigh`。目录由 `grok models` 提供。额度面板使用 [Grok 额度](#grok-额度)探测。 |
| `agy.isolation` | 省略时使用 `bwrap`，弱隔离须显式选择，见[启用条件](#agy-启用条件)。静态团队的 Agy 任务仅允许 `implement`，须同时开启团队、设置 `agy: { enabled: true, isolation: bwrap }`，并将宿主审批文件哈希加入白名单。计划中的 `effort` 仅作为审批元数据保留，ACP 只传模型 ID。团队不自动交接。 |
| `agy` | 省略 `enabled` 时按平台与依赖判断，显式关闭优先。禁用时直接派工、回答、重试、追加输入和请求返工返回 400（`agy_disabled`）。恢复时排队票失败，无法确认结束的运行票保持阻塞，重新启用后再核查。默认 `model: gemini-4-neon-high`，`timeoutMs: 900000`。 |
| `ds` | `provider: deepseek-account`，`model: deepseek-flash`，`reasoningEffort: high`。推理档位支持 `low`、`medium`、`high`、`xhigh`、`max`、`ultra`，具体档位取决于模型。 |
| `judge` | 默认启用，使用 `deepseek-account` / `deepseek-flash`，超时 `3000` ms，缓存 `600000` ms，`onUnavailable: deny`（也可选 `escalate`）。 `l3.enabled` 默认为 `true`，`l3.timeoutMs: 15000`。L3 默认继承当前 L2 路由，可在部署配置中分别覆盖 `judge.l3.provider`、`judge.l3.model`。旧 profile 的 `onUnavailable: allow` 按 `deny` 处理。 |
| `prompt` | 可选静态字符串 `boundary`、`verification`、`teamNotes`，详见[工单提示词](#工单提示词)。 |

Agy 写笼适用于 Linux x86-64，使用 `/usr/bin/bwrap`、当前用户的 `~/.local/bin/agy` 和个人 Google OAuth。先执行 `agy login`，宿主通过 `/usr/bin/secret-tool` 只读查询 `service=gemini username=antigravity`，个人订阅不使用 ADC。缺失或不安全时拒绝启动。每次调用仅绑定私有临时 HOME（0700，令牌文件 0600），不挂载宿主密钥环或 DBus。刷新不回写宿主，临时 HOME、TMPDIR 和应用数据目录，退出即丢弃，本地会话续跑不保证可用。仅当前工单目录同路径可写，拒绝嵌套挂载、硬链接文件和特殊文件。`.git` 指针只读，不挂载共享 Git 目录。由宿主提取补丁并核对范围，`ownedPaths` 不构成文件系统写权限。

Worktree 位于 `<stateDir>/work/<ticketId>`，分支为 `fleet/<slug>-<short-id>`，结束或取消后仍保留。每个代次的 `diff` 产物保存 `git status --porcelain` 和 `git diff --stat`，已提交改动可从工作树的分支历史查看。结构化 trace 追加到 `<stateDir>/traces/<ticketId>.jsonl`。派工及首次排队的 `attempt` 为 0，执行尝试从 1 开始，每个执行事件关联相应 `runId`。交接原子结束并绑定执行代次，迟到的事件或结果记为 `stale_result`。

### Agy 实现票测试工具链

仅 bwrap 工作树写笼在 `/bin/sh` 之外只读挂载 `/bin/bash`、`/usr/bin/env`、必要运行库和 Node 工具。与 Gate 0 一样，从运行 Fleet 的 `process.execPath` 定位 Node 和同前缀的 `lib/node_modules/npm/bin/npm-cli.js`，有 `lib/node_modules/pnpm/bin/pnpm.mjs` 时一并提供。仅挂载 Node 和所选包目录，笼内 `PATH=/tools:/usr/bin:/bin`。使用可信、独立的 Node 安装，启动写笼时检查必需路径及权限，缺失或别名不安全时拒绝启动，不在宿主补跑。注册和空笼探测不检查这套工具。其他动态库布局、Git、完整构建环境及外部项目依赖不在支持范围内。

`bash -c 'npm test'` 可运行自包含测试。npm 默认离线，用户配置指向 `/dev/null`，缓存放在私有 `/tmp`。不挂载宿主 HOME、SSH/Git 凭据或外部项目 `node_modules`。命令仍需通过原有工具裁决，npm 离线设置不限制脚本联网。写笼保留共享 IP 网络和 seccomp 对 AF_UNIX 的限制。测试脚本与 Agy 一样可读本次 OAuth 副本，仅运行可信代码。真实认证和模型调用需宿主另行授权验证。团队生产报告核对本轮 ACP 初始化后的 `bwrap-worktree` 审计记录，最近 1000 条内缺少匹配记录时标为 `agy_isolation_unproven`。

### 单票验证隔离

`fleet_evidence` 与 `fleet_verify` 使用同一套宿主白名单。公开命令与追加的 `checks` 默认逐条在 Linux Bubblewrap 中执行。宿主需允许创建用户、网络和 PID 命名空间，`/usr/bin/bwrap` 需支持 `--json-status-fd`、`--ro-bind-fd` 和 `--remount-ro`。平台不支持、隔离建立失败或命令无法启动时，命令报 `error`，不会转到宿主机重跑。

- **默认 `bwrap`** 将工作树内容只读挂到 `/work`，排除根目录的 `.git`，不挂载外部 Git 仓库。每条命令使用独立网络命名空间、精简环境和可写的 tmpfs `/tmp` 缓存。可使用系统工具和宿主 Node 工具链中的 Node、npm、pnpm。需要写入源码目录、读取外部依赖或查询 Git 的命令可能失败。
- **显式 `host`** 仅供可信代码兼容使用。在宿主 profile 的插件 `config` 下设置 `verification: { isolation: host }`。命令直接使用宿主账号权限，可能联网或读写宿主文件。工单、工具参数和 Verifier 均不能切换模式。团队统一集成始终使用 Bubblewrap，依赖挂载规则不变。
- **核验记录** 包含 `isolation` 和 `verificationLevel`，分别为 `bwrap` / `isolated` 或 `host` / `unisolated`。可在命令结果、证据、报告和 `gate0` 审计中核对。每条命令后复核工作树绑定与指纹。两种模式不共用验证结果或证据摘要，旧记录缺少隔离标记时须重新取证。Gate 1 仍独立检查模型家族和 `productionAccepted`。

### 团队账本与静态派发

默认关闭团队，保留原有 10 个工具。仅在 `team.enabled: true` 时提供 `FleetRuntime.teams`，根会话增加 `fleet_team_start`、`fleet_team_report` 和 `fleet_wait`，`fleet_cancel` 可按团队取消。新团队只支持宿主审批的静态 v2 计划。

**宿主预批准静态团队（v2）**。每次启动须有一份绑定根会话的一次性批准文件和宿主部署配置中独立登记的文件哈希。Fleet 工具只接受 `approval: { approvalId }`，没有签发或修改批准文件和哈希清单的接口。

1. 运维在可信源码检出中使用 Node 24+ 和锁定依赖。准备已存在的绝对路径 `stateDir`，用 Fleet 服务账号操作。该目录须归本账号所有、不可由组或其他用户写入。配置和批准目录应与根会话、执行器、仓库脚本的可写范围隔离。尤其不要让同账号的任意 shell 或 Gate 0 测试改写部署配置。
2. 审阅计划并填写 `request.json`。替换下例会话 ID、仓库绝对真实路径、模型和到期时间（Unix 毫秒）。选用唯一的 `teamId`。任务显式指定 `model` 和 `effort`，可选 `context`、`mode`。执行器限 `codex` 和 `ds`，仅 Codex 支持 `plan`。按需在 `template` 内加入下文的 `verificationPolicy` 和 `integration`。

```json
{
  "approvedBy": "operator", "reason": "已核对文档改动范围和用量",
  "initiatorSession": "root-session-id", "expiresAt": 1800000000000,
  "template": {
    "teamId": "docs-01", "repo": "/srv/project", "maxConcurrency": 1, "totalBudgetTokens": null,
    "tasks": [{
      "taskKey": "doc", "title": "文档", "brief": "校对安装说明", "ownedPaths": ["README.md"],
      "executor": "codex", "model": "gpt-5", "effort": "medium", "dependsOn": [], "budgetTokens": null
    }]
  }
}
```

3. 运行 `node --import ./tests/support/register-ts.mjs scripts/approve-team.ts "$STATE_DIR" request.json HEAD`，末参数使用部署的 `baseRef`。脚本生成 UUID、审批时间、Git 基准和路径解析结果，独占创建 `<stateDir>/team-approvals/<approvalId>.json`。目录权限为 0700，文件为 0600，均须归本账号所有，拒绝链接和超过 1 MiB 的文件。
4. 核对生成文件，按脚本输出的 `fileHash` 在可信部署配置中设置 `team: { enabled: true, approvalHashes: ["<64 位小写 SHA-256>"] }`，可一次登记多项。待配置生效后，把输出的 `input` 原样交给指定根会话调用 `fleet_team_start`。服务会再次检查模型、并发、命令白名单、基准提交、路径和完整模板。修改计划或文件后须重新批准。

宿主在同一 SQLite 事务中创建团队、消费批准 ID 并记录一次性回执和审计。事务回滚时不会消耗批准，提交后即使团队记录丢失也不能重用已有回执的 ID。团队报告保留批准人、原因、审批和过期时间、文件哈希及 `planDigest`。过期或移除哈希只阻止新启动，已发布计划按持久回执恢复。

- Foreman 不调用模型做决策。它按清单顺序派发所有前置任务均成功的任务。并发上限为 1 或 2，且不得超过 `team.maxConcurrency`。只有双方显式声明非空、互不重叠的独立路径，且均无需整仓租约时才可双并发。冲突时串行，原因记入 `team_serial`，次数见 `summary.serialFallbacks`。全局、仓库、执行器池上限及 M2 租约继续生效。
- 创建时将 `baseRef` 解析为团队 `baseCommit` 并纳入计划摘要。无依赖任务从该提交切出，用户工作区的暂存、未暂存和未跟踪文件不会带入。需要传递代码时显式填写 `dependsOn`，串行执行本身不会传递改动。
- 派发有依赖的任务前，Foreman 收集所有直接和间接上游，按依赖优先、同层按计划顺序组合变更。它使用临时 Git 索引和 `commit-tree` 生成以团队基准为唯一父提交的受控基线，只从该基线创建新的任务分支。执行器启动前再次检查上游指纹及实际检出内容。若换行符转换等导致检出字节与取证结果不同，则停止执行。任务的差异和证据只覆盖相对自身基线的变更。用户分支、主工作树及索引保持原样，不自动合并、向用户分支提交或推送。
- 订阅制建议成果优先。保留默认的 `budget.maxTicketTokens: 0`（单票不限）和 `budget.pauseOnLowQuota: false`（低配额不自动暂停），按上例将团队 `totalBudgetTokens` 和每个任务的 `budgetTokens` 设为 `null`。两级键均必填，各自独立选择显式 `null`（该层不限）或正安全整数，不能省略或填 0。无上限时仍记录用量，审批、隔离、并发、超时和重试次数限制照常生效。
- 按量 API 可按需设置正整数上限。任务成功、再次派发和集成判定前，宿主按运行累计所有尝试的已知用量，包括失败、返工、Verifier、通知和部分计数的已知下限。单任务超过预算或团队达到总预算时停止派发并取消未完成任务。任务恰好用满可完成，不能再重试或返工。末票触线也会止损。
- 计量完整性见 `metering`，独立于 `production` 验收。团队终态以决策时已入库的用量为准。此后账本和 `fleet_wait` 的结算快照不变，`fleet_team_report` 的 `knownTokens` 反映查询时的已知下限，`lateUsage` 为终态后各尝试新增的已知量，已含在 `knownTokens` 中。缺测保留为 `null`。
- 计划、审批、依赖、路径、预算和可选的 `verificationPolicy` 由 `planDigest` 绑定。禁止追加任务、手动续跑或切换执行器。除策略明确允许的情形外，失败、阻塞、需人工、超时、取消、越界或身份异常均停止后续派发。检查 `summary.stopReason` 和 `summary.frozen`。重启不重派已预留的尝试。

**逐票验证和有限恢复** 适用于计划中的每项任务。省略策略时沿用旧静态计划的 `ready` 完成规则。以下示例要求两道门禁，最多返工两次、瞬态重试一次。

```json
{
  "verificationPolicy": {
    "requireGate0": true,
    "requireVerifier": true,
    "maxReworks": 2,
    "maxRetries": 1
  }
}
```

- 两个开关默认关闭，次数默认 0。需要验收的工单到达 `ready` 后，任务为 `waiting`。`fleet_wait` 和 `fleet_team_report` 返回 `waitReason`（`gate0` 或 `verifier`）。独立任务可以继续，依赖须等上游通过。用 `fleet_cancel({teamId, reason})` 可取消等待。
- `requireGate0` 要求在每票 `context.commands` 里声明宿主允许执行的公开命令。根会话调用 `fleet_evidence` 或直接调用 `fleet_verify`。宿主必须实际执行并通过，工单报告须与实测一致。跳过、越界、反作弊阻断或验收检查未通过都会止损。可额外传入 `checks`，首次绑定后复验和返工沿用，不能替代 Gate 0。
- `requireVerifier` 要求根会话调用 `fleet_verify`。Foreman 不调用模型。必须由独立只读 Verifier 对当前运行、代次、报告和补丁证据给出 `passed` 且 `productionAccepted: true`。手动 `fleet_review`、同家族、未知身份、降级及过期审查不能放行。
- `maxReworks` 为 0–2 的整数，非零时须开启 Verifier。用 `fleet_verify({ticketId, rework: true, requestId})` 明确允许本轮返工，每轮使用不同请求 ID。`changes_requested` 后 Foreman 异步核对预算、并发和宿主 `review.maxReworks`，通过后才在同一工单、原工作树预留新代次。以团队报告的尝试记录为准。每代须重新验收，重复发现、补丁无进展或超限时停止。
- `maxRetries` 为 0 或 1。仅首轮执行器明确分类为瞬态的网络或基础设施错误可重试，另建工单和请求 ID。返工期间的执行失败、配置或策略错误、任务自报失败、超时、取消与验证拒绝均不重试。旧工单、尝试及成本保留，账本分别记录 `team_retry` 和 `team_rework`。

**统一集成验证** 由宿主按固定顺序执行，不调用模型。可在创建静态团队时提供以下字段。

```json
{
  "integration": {
    "checks": [{ "id": "combined", "command": "make test", "expectedExitCode": 0 }],
    "timeoutMs": 30000,
    "dependencyPaths": ["node_modules"]
  }
}
```

- 检查列表和超时随计划一起冻结。检查 ID 唯一，预期退出码为 0–255 的整数，默认 0。创建时要求宿主启用验证并精确匹配 `verification.allowedCommands`，执行前再次校验。数量受 `maxCommands` 和 5 条硬上限约束，单条超时不能放宽宿主设置，总时限 600 秒。合并标准输出与错误输出，按 `maxOutputBytes` 脱敏截断，另存原始输出 SHA-256。
- 未配置检查或列表为空时，`succeeded` 仅表示各票已就绪，`summary.integration` 为 `skipped/not_configured`。配置后，全部尝试成功结束才登记一次执行，团队保持 `running` 直至集成结束。只有全部检查通过才返回 `succeeded` 和 `integration.status=passed`。失败保留任务结果并设置 `failed`、`stopReason` 和 `foreman.halted`。取消会终止在途检查。重启发现已登记但未结束的集成，清理快照并按中断失败处理，禁止重放。
- 集成与依赖基线使用相同的组合规则。宿主从团队基准的 Git 对象构建 `teams/<teamId>/integration-<id>/`，按拓扑顺序应用各任务相对自身基线的最终文件内容、删除和可执行位，包含已提交、暂存、未暂存及非忽略未跟踪文件。允许后代继续修改上游文件。无依赖关系的任务路径重叠或同时修改共享配置、基线链不符、取证指纹漂移、隐藏索引改动、敏感路径或不可安全表示的变更都会阻止后续组合。沿用单票取证限制，基线和组合变更各限 128 MiB，Git 对象每批含头部最多 8 MiB。
- 保留基线中指向仓库内的相对符号链接。未初始化的子模块在任务工作树中保持空目录，集成时跳过。绝对或逃逸链接、修改或删除链接、改动子模块均拒绝组合。
- `integration.dependencyPaths` 可省略。仅声明宿主已准备好的依赖目录，路径相对团队仓库，创建和执行时均须存在。禁止绝对路径、路径穿越、控制字符、敏感文件、目录别名、互相覆盖的挂载及与快照文件重叠的路径。层内的相对链接须解析到同一层内。目录内容由宿主管理，计划只冻结路径。未声明的宿主依赖不可见。
- 集成要求 Linux 的 `/usr/bin/bwrap` 支持独立网络和 PID 命名空间以及 `--json-status-fd`，挂载依赖还需 `--ro-bind-fd`。隔离不可用时检查报错。每条检查从只读 `/work` 执行，依赖按原相对路径只读挂载，使用系统工具和宿主 Node。每次创建独立的 tmpfs `/tmp`，为 `TMPDIR`、`XDG_CACHE_HOME`、`npm_config_cache`、`YARN_CACHE_FOLDER` 和 `PIP_CACHE_DIR` 各建可写目录。结束后清理快照和临时缓存。
- `fleet_team_report` 汇总审批、各票 `baseCommit`、拓扑排序的 `upstream` 及指纹、`baselineConflicts`、差异、审查引用、用量和集成明细。组合失败时查看冲突路径、关联任务及停止原因。检查输出视为不可信数据。派发和集成记录写入账本与工单审计，首票另存完整集成结果。旧记录缺少的字段保留 `null`，无法证明依赖基线时停止组合。集成结果仅覆盖该快照和指定检查，不代表 Gate 3 或生产验收。
- `peakConcurrency` 按实际运行时间区间计算。`elapsedMs` 是团队从创建到终态或查询时的墙钟耗时，含排队和集成。`cost` 按运行去重并排除重放，阶段耗时可重叠，按查询时已有记录统计。`totalTokens` 仅合计已知总数，`unknownUsage` 标记用量不全的事件数，`missingAttempts` 标记无法关联运行的尝试数。预算计数还包含部分上报的已知下限。

**SQLite v17 与旧账本导入**

- `<stateDir>/fleet.sqlite` 是唯一可写账本。`teams` 保存完整状态，`team_tasks` 和 `team_attempts` 在同一事务中索引任务、请求和工单绑定。任务键在团队内唯一，尝试 `requestId` 和运行 ID 跨团队唯一，原票返工保留各代记录。工单、派发审计和尝试一起提交，提交后才通知和入队。
- 升级前停止旧宿主并备份对应的数据库、审批和团队目录。启用团队时，启动对账检查 `teams/*/ledger.json`，只读导入尚未入库的 v1/v2 快照。旧版没有回执的记录沿用原摘要与绑定。导入来源的 SHA-256、时间和异常记在 `team_imports`。旧文件原样保留，后续启动仅比对，不覆盖数据库。新建团队只在组合依赖或集成时使用临时目录。
- 旧账本损坏、来源冲突、非法或不匹配的 `bindings.json`、团队目录残留锁会隔离相关团队，操作返回 409。核查 `team_imports.error` 和原件，保留现场，由宿主核实后处理。根目录 `teams/.writer.lock` 涉及整个旧写入方，会停止团队恢复。Fleet 不创建、抢占或清理旧锁。
- 已移除 v1 创建、增补任务、状态转换和尝试写入接口。旧团队保留会话内等待、报告、取消和重启对账，不自动派发新任务。终态不可回退，成本保留失败尝试和缺测次数，全部缺测时返回 `null`。

### 会话、等待与恢复

- 团队等待、报告和取消均核验全部关联工单的归属，不接受 `global`。旧 v1 账本没有会话字段时，至少需要一个可验证的关联工单且全部属于当前会话。无法确认归属与目标不存在均返回 404。
- `fleet_wait` 在订阅后立即读取快照，之后仅响应同一宿主进程内的 SQLite 提交事件。工单在 `ready/failed/cancelled/blocked` 或旧 `done` 时返回，含 `generation`、`runId` 和待答时的 `attentionId`。工单 `waiting` 仍继续等待。团队或指定任务在 `waiting` 或终态时返回状态、任务及尝试摘要和成本汇总。静态团队有待验收任务时，即使其他任务仍在运行，团队等待也会返回。各请求独立，超时或中止均不取消目标。
- 团队取消并行中止在途执行，等执行器确认退出后释放路径，保留已有终态和重试历史。重复取消已取消团队不再写入。单票取消同步其关联的活动尝试。团队操作记录在账本 `audit` 和相关工单审计中。
- 启用后，宿主先对账再恢复普通队列。已完成工单按当前代次和运行绑定补齐报告、审查及已知成本。配置逐票验证时，重启后仍须通过相同的门禁，其他计划的 `ready` 映射到 `succeeded`，不代表生产验收。孤儿尝试和确认已退出但未结算的执行记为失败，不自动重跑。仍存活、身份未确认、进程组未退出或租约与绑定冲突时，冻结相关路径并暂停该尝试。宿主可在 `await runtime.whenRecovered()` 后用 `runtime.teams.summary(teamId)` 查看 `frozen` 列表和原因。冻结不随 TTL 或重启解除，须由宿主核实进程、账本及数据库绑定后人工处理。
- 对账或恢复失败时，`fleet_control` 返回 `team.available: false` 和 `team.recoveryFailure`（阶段、时间），团队操作返回 409。查看宿主错误日志和相关票的 `team_recovery_failed` 审计。普通票继续恢复和派发，冲突路径仍受租约保护。宿主核查并修复后重启对账。
- SQLite 中的静态派发记录、已有冻结租约与可识别的团队绑定均阻止普通重派。损坏文件中能识别的工单号和运行号仅用于禁止普通重派，不授权执行或释放租约。旧 v1 若唯一的绑定记录已完全损毁且无冻结租约，无法从普通票反推归属，需宿主从备份核对。

## 预设兼容性

`standard`、`ptc` 和 `minimal` 的 Web 根会话默认注册十二个 Fleet 工具。DS worker 优先选择有文件工具且未挂载 PTC 的原生预设（优先 `standard`）。若只能使用 PTC，Fleet 在工具执行前限制 `run_code` 为单次受保护的 SDK 调用，拒绝任意程序。`minimal` 关闭原生 `read`、`write` 和 `edit`，依赖这些能力的 DS worker 任务应使用 `standard`。真实验收记录见 [docs/PRESETS.md](PRESETS.md) 与 [CHANGELOG](../CHANGELOG.md)。

## 平台支持

Linux 和 macOS 均可运行插件，构建目标为 Node.js 24。默认单票 Gate 0 和团队集成需要 Linux Bubblewrap。macOS 如需运行单票验证命令，须由宿主显式选择上述 `host` 模式。

- 进程存活判定在 Linux 读取 `/proc/<pid>/stat`，在 macOS 读取内核启动时间加 `ps -o lstart=` 的起始时间标记。DSH 重启后仍能识别同一轮次的进程，进程消失或被复用时释放工单。
- 可写的临时目录在 Linux 为 `/tmp`，在 macOS 同时接受 `/tmp` 与 `TMPDIR`。
- 启动器从 Finder 启动时 `PATH` 可能缺少 `~/.local/bin`、Homebrew 等目录。确认 `codex`、`git` 及显式工具策略模式的 `agy` 在 DSH 进程的 `PATH` 中，否则健康检查显示对应执行器不可用。

## 常见问题

- **插件未显示**。确认 tgz 装入正在使用的 profile，该 profile 的 Fleet 条目有可写的绝对 `stateDir`。修改后重启 DSH Web，并打开进程打印的 loopback 地址。
- **找不到旧版「派工」标签**。用会话顶栏的「派工」计数打开本会话工单，或从侧栏 **Agent Fleet** 进入全局收件箱。
- **Codex 无法恢复原会话**。CLI 明确报告会话丢失、不可恢复或续跑协议不支持时，调度器在原工作树开新会话，审计与 trace 记录 `resume_fallback`。其它续跑错误按各自原因处理。
- **Antigravity 工具被拒绝**。检查工具名、路径与命令，查看 L0 审计及后续 Judge 的 L2/L3 裁决。灰区调用需要可核实的范围，judge 无法裁决时默认拒绝。
- **DeepSeek worker 不可用或无输出**。确认 profile 提供 `sessionController` 并有可用的模型配置和登录。无 assistant 输出时查看 `ds_no_output` 的会话事件统计。Headless profile 也需要同一服务才能创建 worker。
- **健康状态更新较慢**。版本探测单个命令最长 2 秒，服务端缓存 60 秒，面板每 30 秒轮询。变更可能要约 90 秒才显示。Codex、Grok 探测 CLI 版本，DeepSeek 检查宿主 `sessionController` 并显示 DSH 版本。Agy 显式关闭、未满足自动启用条件或登录未知不单独触发降级。显式启用预检失败或已注册后丢失依赖会触发降级。

## SQLite 升级与回滚

1. 升级前停止使用该 `stateDir` 的 DSH 实例，再用新版插件启动。首次启动会把 WAL 刷入主库，在同目录生成 `fleet.sqlite.bak-v<旧 schema 版本>`，然后逐级迁移。当前版本使用 schema 17，早期无版本标记的数据库按 schema 0 处理。启动失败时可根据错误中的版本和备份路径定位，迁移事务失败会回滚。
2. 回滚前停止 DSH。先将当前的 `fleet.sqlite` 和现存的 `fleet.sqlite-wal`、`fleet.sqlite-shm` 一并移到另一个目录留存；将与旧插件版本对应的升级前备份**复制**为原位置的 `fleet.sqlite`，再用旧插件启动。
3. 检查工单和近期报告。恢复的数据库停在备份创建时点，备份后写入的数据仍在第二步留存的数据库文件中。详见[数据库迁移设计](archive/design.md#sqlite-schema-升级)。

验证安装时，把 `DSH_HOME` 指向新建的隔离目录，在这个环境中按快速开始安装本地 tgz，使用独立 `stateDir` 并选用空闲的 loopback 端口。用 Playwright 打开终端打印的地址，从侧栏打开 **Agent Fleet**，检查空列表、收起的详情和隔离 profile 中实际安装的插件版本。

## 工具与报告参考

默认十二个工具仅向有会话 header、无 `parentSession` 且 `origin` 不是 `subagent` 的用户根会话注册。缺少 header 时会等待后续创建事件。Fleet 给匹配的 DS worker 绑定工具策略，禁用 Gate 1 Verifier 的工具。

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `fleet_delegate` | `{kind: 'codex' \| 'agy' \| 'ds' \| 'grok', mode?: 'plan' \| 'implement', brief, repo, title?, note?, context?, model?, effort?}` | `{ticketId}`。默认 `implement`。`plan` 支持 Codex 和 Grok，并以只读方式产出方案。`repo` 是已提交基准的 Git 仓库绝对路径，`brief` 原样交给执行器，`context` 是结构化交接快照，`note` 写入审计。`model` 为最多 120 字符的非空白文本。`effort` 可选 `low`、`medium`、`high`、`xhigh`、`max`、`ultra`。Grok 支持前四档，Codex 和 DeepSeek 透传所选值，Antigravity 忽略它并记一条 trace 告警。非法参数返回工具错误。 |
| `fleet_status` | `{ticketId?, needs?: true}` | 指定 ID 返回 `{tickets}`。省略 ID 返回 `{tickets, total}`，默认最多 50 条，`needs: true` 按待处理优先级最多列出 50 条。摘要优先显示本代次进度，其次是最新报告。 |
| `fleet_pending` | `{}` | 本会话[统一待决事项](#统一待决事项) `{total, items}`，最旧优先，只读。 |
| `fleet_control` | `{paused?, maxConcurrent?, pools?: {codex?, agy?, ds?, grok?}}` | `{paused, limits, load}`。空对象读取状态，提供字段时立即更新。 |
| `fleet_collect` | `{ticketId}` | 最新完整 Report 和 `mode`。有待答问题时附带 `attentionId`。规划报告包含 `plan`，实现报告可含测试、用量和产物。 |
| `fleet_answer` | `{ticketId, attentionId, answer, requestId}` | 成功返回 `{status: 200, result: {ticketId, attentionId, requestId, generation}}`。仅限本会话，不接受 `global`。答案须含非空白字符，除 `ticketId` 外的 JSON 请求体最多 128 KiB。 |
| `fleet_evidence` | `{ticketId, checks?}` | 绑定当前代次/运行/报告的只读证据：真实 patch（上限 64 KiB）、文件、报告、测试、Context Pack、审计摘要和 `evidenceDigest`。补丁和报告均视为不可信数据。 |
| `fleet_review` | `{ticketId, verdict, summary, findings, expectedGeneration, expectedRunId, expectedReportId, expectedEvidenceDigest?, requestId, rework?}` | 记录独立审查；`failed`/过期证据/代次不符返回 409。仅 `changes_requested + rework: true` 会把 findings 追加到原工单并生成新代次。 |
| `fleet_verify` | `{ticketId, checks?, rework?, requestId?, timeoutMs?}` | 先取证（可能运行 Gate 0），再用 `review.agentPreset` 启动干净的只读 Verifier，记录审查；超时、无服务、无效 JSON 均返回错误，绝不写 passed。 |
| `fleet_trace` | `{ticketId, limit?}` | `{events}`，新到旧，默认 50 条，最多 500 条。未知工单或无记录时为空。 |
| `fleet_cancel` | `{ticketId, reason}` | `{cancelled}`。等待运行中的进程退出后返回，无法取消时返回 `false`。 |
| `fleet_cancel`（启用团队时） | `{teamId, reason}` | `{status, teamId, state, cancelled}`。未能确认停止时返回 409。 |
| `fleet_team_start`（启用团队时） | `{teamId, repo, approval, maxConcurrency, totalBudgetTokens, tasks, verificationPolicy?, integration?}` | 成功返回 `{status: 200, teamId, planDigest}`。计划校验失败返回 400，团队已存在或恢复未完成返回 409。 |
| `fleet_team_report`（启用团队时） | `{teamId}` | 当前根会话的结构化团队报告，未找到或无权查看返回 404。 |
| `fleet_wait`（启用团队时） | `{ticketId, timeoutMs?}` 或 `{teamId, taskKey?, timeoutMs?}` | 快照返回 200。超时为 `{status: 408, code: "wait_timeout"}`。默认 30 秒，允许 1–300000 整数毫秒，参数非法返回 400。 |

用 `fleet_status({needs: true})` 找到 `stage: "attention"` 的工单，再用 `fleet_collect` 读取问题和 `attentionId`。授权由用户决定，根会话只能通过 `fleet_answer` 转交用户明确给出的答案，worker 和 Verifier 不能自行授权。每次新回答使用唯一的 `requestId`。重试时原样提交全部参数可取回首次成功的代次，不会重复排队。复用请求 ID 更换工单、问题或答案，或对已失效、已回答的问题发起新请求，均返回 409。

`ready` 表示实现者已提交结果。可调用 `fleet_verify` 自动取证并委托独立只读 Verifier，或手动调用 `fleet_evidence` 和 `fleet_review`。两条路径均检查增量反作弊信号和实际模型家族。高置信发现阻断通过，中置信发现交审查者复核。生产验收须核对当前代次与证据，并要求 `productionAccepted: true`。调试降级和缺少模型证明的旧记录均不计入。

checks 由 root/Challenger 提供、宿主执行，不进入 worker 提示词。任一 check 失败或未执行都不能 `passed`。返工带 `expectedEvidenceDigest` 和幂等 `requestId`，同一工单最多两次且防重复 findings。流程见 [docs/VERIFIER.md](VERIFIER.md)，评测矩阵见 [docs/EVAL-stage1.md](archive/EVAL-stage1.md)。

所有变更类型的 Verifier 输入都省略通过项的输出原文，同一命令的相同通过结果只发一份详情。未通过项保留诊断，`fleet_evidence` 和宿主门禁不变。

执行器最终消息只输出一个 JSON 对象。`summary` 最多 400 字符。新 `blocked` 报告须给出 `question: {text, options?}`，其余填 `null`，旧缺问题报告标记 `legacy: true`。`next` 给出后续建议，无建议填 `null`。

- 实现报告的 `state` 为 `ready`、`waiting`、`blocked`、`failed` 或 `dropped`。`tests` 只列实际执行的 `{command, exitCode}`，无测试填 `null`。
- 规划报告的 `state` 为 `ready`、`blocked` 或 `failed`。`plan` 包含 `goal`、`steps`、`files`、`risks` 和 `verification`，其中 `verification` 是拟执行的验收方法。
