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