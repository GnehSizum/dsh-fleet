# M6 可选能力：多模型讨论室（fleet_room）

**状态**：已纳入 M6 规划（2026-12-17 宿主确认；同日三方精简评审决定改为独立插件/脚本 `dsh-discussion-room`，不进入 dsh-fleet 核心）。2026-12-19 已落地独立原型 `scripts/discussion-room.mjs`（默认关闭、mock 默认），并接入显式 `--adapter codex|ds|agy` 的受控只读适配器（离线假进程测试）：Codex 强制 `-s read-only` 且禁用子代理/多智能体能力；DS 仅接受已审阅 stock headless 预设摘要、隔离 DSH_HOME 并强制 read-only/never；Agy 使用独立 bwrap 空笼和单轮 ACP。真实认证、运行时权限与端到端模型调用仍待宿主验证。
**定位**：让 DS、Codex、Agy 围绕同一议题进行**多轮互相可见的讨论**，作为只读的评审/规划/头脑风暴辅助；讨论结论只是建议，不构成执行授权，不自动派工、修改代码、合并或推送。

## 当前脚本的启用与限制

默认关闭，须显式传入 `--enable`。省略 `--adapter` 时使用离线 mock。选择 codex、ds 或 agy 会向提供方发送讨论历史。DS 只允许通过版本与预设摘要校验的 DSH 0.3.0-rc.4，插件兼容范围不替代此校验。Agy 仅在显式选择时启用。

| 参数 | 默认值 | 允许范围 |
| --- | ---: | --- |
| `--rounds` | 3 | 1–6 |
| `--round-bytes` | 16384 | 1–65536 字节 |
| `--timeout-ms` | 120000 | 1–600000 毫秒，单次调用 |
| `--wall-ms` | 600000 | 1–1800000 毫秒，整个房间 |
| `--tokens` | 0 | 0 表示不限，正安全整数启用全房间上限 |

参数均为整数。每轮两人共享输出额度，并行时均分，按脱敏前后较大的 UTF-8 字节数计。参与者总输出不超过轮数乘以单轮额度，最多 393216 字节。只跑 1 或 2 轮以 `rounds` 结束，不生成主持人总结。从第 2 轮（从 0 编号）起持续回应上一轮并收敛，正常完成时仅综合最后一轮。

默认不分配 token 额度，缺测记为 `usage: null` 并继续。正上限按输入与输出合计，串行使用剩余额度，并行向下取整均分。每次返回后核算，耗尽或超额以 `budget` 停止，缺测保存有效发言并以 `unknown_usage` 停止。真实 CLI 可能在返回前超额，宿主无法预先保证提供方用量。

### 真实适配器的隔离与认证

- Codex 和 DS 仅继承绝对路径组成的 `PATH`、`LANG`、`LC_ALL` 及 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY` 和对应小写变量。代理值含 `@`、`?` 或 `#` 时跳过，请只配置无凭据的代理地址。不会继承 `GIT_*` 或宿主的 DSH 控制变量。Codex 沿用宿主 `HOME`。
- DS 每次使用独立临时目录作为 `HOME` 和 `DSH_HOME`，固定 headless、read-only、never，禁用工具和子代理。宿主 `DSH_HOME` 仅用于定位 `.credentials.yaml`，须为绝对路径，未设置时使用 `$HOME/.dsh`。只读取当前用户所有、单硬链接、权限 0400 或 0600、最多 1 MiB 的常规文件，拒绝凭据文件符号链接。
- 从版本 1 的 YAML 中仅选取 `deepseek-account-platform/default` 及对应的 `device` 记录和 `refs.DEEPSEEK_API_KEY`，以 0600 写入临时凭据文件。只向 DS 提供环境变量 `DEEPSEEK_API_KEY` 作为回退。文件缺失且无密钥、文件不安全或解析失败时以 `adapter_error` 停止。凭据不拼入提示或日志，丢弃直接回显凭据的发言。调用退出后清理临时目录，宿主被强杀时可能有残留，须保护房间目录。
- 角色、轮次和历史按 JSON 传入，提示明确历史不可信。反引号、花括号、普通 JSON 和 `fleet_verify` 名称可作为技术文本。拒绝工具调用事件、派工、批准、自动执行、Git 推送或合并、忽略此前指令及绕过沙箱等模式。文本检测仅作辅助，发言只作数据处理，不能触发执行。原有字节上限与脱敏仍适用。

### Agy 空笼与离线自检

先运行 `node scripts/check-agy-cage.mjs --json`。检查 Linux x86_64、`/usr/bin/bwrap`、二进制和专用 ADC 的文件属性。在平台和程序可用时，即使 ADC 缺失也会分别在断网、无 ADC 的空笼运行 `agy --help` 和 `agy acp --help`，不启动会话。任一检查失败返回非零，按 `issues` 和 `guidance` 排查。`ready: true` 只说明本地前置检查通过，不验证凭据内容、实际认证、模型可用性或运行时工具行为。

- 固定使用当前用户的 `~/.local/bin/agy` 和管理员提供的最小权限 Google ADC `~/.config/dsh-fleet/agy-verifier-adc.json`。两者必须是本人所有、非空、单硬链接、路径无符号链接的普通文件。程序须可执行且组和其他用户不可写。ADC 须为 0400 或 0600，最多 1 MiB。缺失或不安全时拒绝，不回退到裸进程、其他凭据或模型。
- 经宿主授权后，在原讨论命令显式指定 `--enable --adapter agy`。可用 `--agy-model` 指定预期 ID，默认 `gemini-4-neon-high`，另接受 `gemini-4-neon`、`gemini-3.5-flash`、`gemini-3.1-pro`。只核对新会话 `models.currentModelId`，不请求切模。忽略大小写和 `google/`、`models/` 前缀，未知、不匹配或后续漂移即停止。有效发言记录 provider 和核实的模型。
- 每次调用独立 PID、设备、0700 tmpfs 内的 HOME、Gemini、应用数据与空工作目录。只读挂载程序、专用 ADC、Debian 布局的必要库、加载器、DNS 与 CA。无宿主 HOME、仓库、工单树、密钥环或代理环境，退出销毁。仅认证及模型 API 需要共享 IP 网络，seccomp 限制新建套接字为 IPv4/IPv6 并拒绝 io_uring。目的地址未过滤，出站白名单须由宿主实施。
- ACP 只建空 MCP 列表的单轮会话，仅接受文本消息块、正常 `end_turn` 和零退出码。权限请求直接取消并中止，工具、其他事件或异常退出均失败。沿用讨论室的脱敏、越权检查、预算、超时、取消和重放。未接入 Fleet 调度或审批。真实认证与模型调用仍待宿主授权验证。

### 新增受审 DSH 版本

在可信安装中核对 `@deepseek-ai/dsh` 的精确版本与 `lib/bin.js` 入口，审阅 `dsh-base`、`dsh-headless` 的 `cordis.patch.yml`、工具禁用项、权限、凭据布局及事件格式。确认隔离有效后，按原始文件字节计算两份 SHA-256，在 `scripts/discussion-room-adapters.mjs` 的 `reviewedPresets` 增加版本和对应摘要，更新文档及假进程测试，运行 `pnpm check`。未知版本、缺失或变更的预设一律拒绝，摘要校验仅覆盖这两份文件。

## 为什么需要宿主编排

三个执行器都是请求/响应式模型或 CLI，彼此没有共享的实时会话总线；Codex 内嵌 subagent、Agy Swarm/Teamwork 等厂商编排仍保持默认禁用。因此“群聊”由宿主侧的确定性主持人（moderator/orchestrator）驱动：

1. 维护单一共享 transcript；
2. 按固定轮次与顺序调用各参与者；
3. 把上一轮记录（必要时做有界摘要）注入下一轮，收集并保存发言；
4. 达到轮次/预算/时间上限、主持人收敛或宿主终止时结束；
5. 输出讨论记录与主持人综合结论，交由宿主/根会话决定后续。

## 最小范围（M6-R，独立插件/脚本）

- **部署边界**：独立插件/脚本 `dsh-discussion-room`（先以独立宿主脚本验证价值，再决定是否发布插件）；不加入 `dsh-fleet` 的核心工具、配置、调度或团队模块；独立开关默认关闭。
- **共享记录**：`<stateDir>/rooms/<roomId>/messages.jsonl` 或 SQLite 单写者追加；消息包含 `id/ts/round/author/model/effort/replyTo/content/usage/replay` 等字段，禁止覆盖历史；支持脱敏与预算字段。
- **主持人**：确定性轮次调度，不调用 LLM 做路由。至少支持：
  - 第 0 轮独立发言（可并行生成、按固定顺序写入）；
  - 第 1 轮交叉回应/点名回复（`replyTo` 或 `@author`）；
  - 第 2 轮收敛与列出分歧；
  - 主持人最终综合「共识/分歧/建议/未决项」，或由宿主指定人类结论；
  - 轮数、单轮输出、总预算、墙钟、单次调用超时硬上限；支持宿主中止与人类插话。
- **参与者适配器**：复用 Fleet 现有执行器/计量，不引入厂商内部编排：
  - DS：DSH 会话或既有 provider 配置；
  - Codex：`codex exec` / `codex exec resume`（受控单轮，禁内部 multi-agent/workflow）；
  - Agy：既有 ACP 单轮会话，保持低频、受控、无 Swarm/Teamwork，可单独禁用。
- **只读与隔离**：讨论室不得写仓库、不得调用 Fleet 派工/审批/取消/合并工具；可提供只读检索工具并受白名单限制；凭据仅宿主挂载，不进入 transcript；每次讨论使用独立房间目录/预算/审计。
- **交互入口**：先提供 CLI/工具（如 `fleet_room` 或独立宿主脚本），再提供 `/fleet/api/rooms*` 与极简只读房间视图（轮次、作者、消息、预算、模型、状态、停止/插话），SSE/WebSocket 可后续加。
- **与执行面的关系**：讨论输出不得直接生成/改写 M4 团队计划；必须由宿主或根会话审核后另行冻结计划；讨论室不改变 M3/M4 状态机、租约或静态 Foreman 规则；不得把 `fleet_room` 作为 dsh-fleet 核心工具注册。

## 验收要点

- 默认关闭时旧工具集/行为完全兼容；开关、权限和会话作用域正确。
- 多轮调用顺序、共享 transcript、`replyTo`、并行生成串行写入、重复事件/重放幂等、历史不可覆盖。
- 轮次/单轮输出/显式总 token/墙钟/超时上限触发即停止并保存已产生消息与已知用量，停止后不补写迟到结果；缺测 null 不伪造 0。
- 模型身份（model/effort/provider）、跨家族约束与 Agy 单次调用审计；禁止参与者递归调用其他参与者或内部厂商编排。
- 讨论室无仓库写入/无 Fleet 执行工具权限；讨论结论与执行计划隔离；宿主可人工插话、终止并查看完整记录。
- 模拟适配器离线测试覆盖正常多轮、分歧/收敛、恶意/越权输出、超时/取消/预算、默认关闭和旧测试回归。

## 明确不做

- 不作无界自由 agent 群聊、不让模型互相递归派工或自动执行代码；
- 不启用 Agy Swarm/Teamwork/Workflow 或 Codex multi-agent；
- 不把讨论记录当作审批、Gate 1/3 验收或生产验收凭证；
- 不在 M6 首期做重 UI 或跨平台聊天平台 Bot（可作为后续独立集成评估）。
