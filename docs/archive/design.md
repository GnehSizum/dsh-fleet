# dsh-fleet：把 codex / agy 做成 DSH 一等公民执行器

> 状态：技术方案（v0.1，未实现；权限模型已按「不打扰人」重写） · 拓扑：DS 指挥 · codex 实现 · agy 长上下文评审 · 日期 2026-12-04

## 0. 目标与非目标

**目标**

1. DSH 主会话（DeepSeek）只做准入、拆解、汇总、对人汇报，不写代码、不读实现细节。
2. codex 与 agy 以「执行器」身份接入，拥有与 DSH 原生 Session 相同的生命周期语义（派工、投递、取消、恢复、报告）。
3. 一个任务 = 一个 Ticket = 一个 git worktree = 一个可审计的 Report；跨 agent 的结果可比较、可汇总。
4. 默认安全：外部 CLI 在隔离 worktree 中运行，不自动 push、不自动 merge、不带绕过审批的开关。

**非目标（v1 明确不做）**

- 不做 GitHub/Feishu 事件源（那是 dsh-superagent-prototype 的域；v1 由人/DS 直接发起）。
- 不做自动合并、不做 CI 语义判断。
- 不做「让 codex 与 agy 互相评审」的多轮自治；v1 只做并行取证 + DS 汇总。
- 不替换 DSH 原生 subagent（轻任务仍走 subagent）。

## 1. 总体架构

```
                    ┌──────────────────────────────┐
   用户 ────────────►│  DSH 主会话 (DS / orchestrator) │
                    │  准入 · 拆解 · 汇总 · 汇报      │
                    └───────┬──────────────┬────────┘
                            │ tools        │ notices(pull)
                    ┌───────▼──────────────▼────────┐
                    │        dsh-fleet 插件          │
                    │  Scheduler · TicketStore ·     │
                    │  WorktreeManager · Reporter    │
                    └───┬──────────┬──────────┬─────┘
            Adapter.codex│ Adapter.agy│ Adapter.ds│
                    ┌───▼───┐  ┌───▼────┐  ┌──▼─────────────┐
                    │ codex │  │  agy   │  │ DSH Session     │
                    │ exec  │  │  acp   │  │ worker-<ticket> │
                    └───┬───┘  └───┬────┘  └──┬─────────────┘
                        └──────────┴──────────┘
                              worktree per ticket
```

**分层职责**

| 层 | 职责 | 不做什么 |
| --- | --- | --- |
| 主会话 prompt | 判断「谁干、干多大、何时停」 | 不写实现方案、不读代码、不替 worker 决策 |
| 插件 | 排队、隔离、协议、重试、持久化、观测 | 不做技术判断 |
| Adapter | 把一种 CLI 的协议翻译成统一事件流 | 不懂业务 |
| Worker | 真正干活 | 不越权改别人的 worktree |

## 2. 与 DSH 的接入点（已核实）

来自 prototype 的 `src/index.ts` 与本机实测：

```ts
export const name = 'dsh-fleet'
export const inject = ['agents', 'sessionController', 'sessionPersistence',
  'workspaceRegistry', 'permissionPresets', 'tools', 'systemPrompt',
  'skills', 'webServer', 'llm', 'subprocess', 'agentPresets']
export { Config }
export async function apply(ctx: Context, config: DeploymentConfig): Promise<void> { ... }
```

| 能力 | API | 用途 |
| --- | --- | --- |
| 建/取会话 | `ctx.sessionController.create({ sessionId, workspaceId, agentPreset })`、`resolveAgent(id)`、`rename` | ds adapter |
| 工作区 | `ctx.workspaceRegistry.create(cwd)` | 每个 ticket 的 worktree |
| Agent 句柄 | `ctx.agents.get(sessionId)` / `agent.ctx` | 工具限制、事件监听 |
| 权限 | `ctx.permissionPresets.set(agent.session, 'danger-full-access')` | worker 免审批（按需） |
| 工具 | `agent.ctx.tools.register({ name, description, parameters: lossless(z.toJSONSchema(schema)) })`、`ctx.tools.restrict({ allow })`、`ctx.tools.guard` | 主会话工具面 |
| 子进程 | `ctx.subprocess.spawn({ argv, cwd, env, stdio, graceMs, signal })` | codex 单向流；agy 需要双工则用 `node:child_process` |
| 事件 | `ctx.on('agent/created'\|'agent/disposed'\|'agent/status'\|'session/event')` | 恢复、健康、用量 |
| 面板 | `ctx.webServer` 路由 + client 注入 | 舰队面板 |

`cordis.patch.yml` 注册 `dsh-fleet`，宿主 profile 提供 `stateDir`、并发和模型路由配置。Web 根会话与 DS worker 分别绑定预设。新 worker 优先使用具备文件读写能力的原生预设，首选 `standard`。兼容矩阵见 [预设验收](../PRESETS.md)。

## 3. 领域模型与契约

```ts
type TicketId = string

interface Ticket {
  id: TicketId
  title: string
  brief: string                 // 原始需求，逐字保留，不允许 orchestrator 改写
  kind: 'codex' | 'agy' | 'ds'
  repo: string                  // 绝对路径（主仓库）
  cwd: string                   // worktree 路径
  branch: string                // fleet/<slug>-<short-id>
  state: TicketState
  createdAt: number
  assignment?: AssignmentId
  report?: Report
  attempts: number
  generation: number
  currentRunId?: string
  externalId?: string           // codex thread_id / acp sessionId
}

type TicketState =
  | 'queued' | 'running' | 'waiting' | 'ready'
  | 'blocked' | 'failed' | 'cancelled' | 'done'

interface Report {
  state: 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'
  summary: string                              // ≤ 400 字符
  artifacts?: { path: string; kind: 'diff' | 'file' | 'log' }[]
  tests?: { command: string; exitCode: number }[]
  question?: { text: string; options?: string[] }   // 新 blocked 报告必填，text 含非空白字符
  usage?: { inputTokens?: number; outputTokens?: number; model?: string }
  next?: string
}
```

`tickets.current_run_id` 指向当前或最近绑定的代次。旧库升级为 `generation = 0`，当前代次为空，原有外部会话 ID 和报告照常读取。`runs` 保存 `run_id`、`ticket_id`、工单内唯一的 `generation`、执行器、外部会话 ID、宿主标识、进程 PID 与启动时间、开始与结束时间、结果和原因。每次实际启动、续跑、重试及交接都会获得独立代次。交接先绑定尚未启动的新代次，目标执行器出队后填写开始时间。

`attention` 把待答问题绑定到工单、来源 `run_id` 和来源 `generation`。记录含独立 `attention_id`、问题、可选项、状态和时间戳。部分唯一索引限制每票最多一个 `pending`。本轮 blocked 报告结算时如有新问题，同一事务先把上一待答项标为 `withdrawn` 并记审计，再插入新问题。用户回答后状态为 `answered`，该行保留回答正文、`answered_at` 和全库唯一的 `request_id`。

新报告入口拒绝缺少有效问题的 blocked 报告，以 `invalid_report` 结算为失败。持久化报告仍使用宽松读取，缺少问题的 blocked 报告返回 `legacy: true`。历史报告与宿主核查记录可继续查看。只有带当前有效待答项的工单才接受回答。

**Adapter 契约（核心接口）**

```ts
type AgentKind = 'codex' | 'agy' | 'ds'

interface StartSpec {
  ticketId: string
  mode: 'plan' | 'implement'
  cwd: string
  prompt: string
  model?: string
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
  sandbox: 'read-only' | 'workspace-write'
  timeoutMs: number
  signal: AbortSignal
  onEvent(e: AgentEvent): void
}

interface ProbeSpec {
  cwd: string
  hostId: string
  pid: number | null
  pidStart: string | null
  signal: AbortSignal
}

interface AgentAdapter {
  readonly kind: AgentKind
  start(spec: StartSpec): Promise<RunHandle>
  resume?(spec: StartSpec, externalId: string): Promise<RunHandle>
  probe?(spec: ProbeSpec, externalId: string | null): Promise<'gone' | 'alive' | 'unknown'>
}

interface RunHandle {
  externalId: string
  done: Promise<RunResult>
  cancel(reason: string): Promise<void>   // 先礼后兵：cancel 通知 → 5s → SIGTERM → 5s → SIGKILL
}

type AgentEvent =
  | { type: 'spawned'; pid: number; pidStart: string }
  | { type: 'started'; externalId: string }
  | { type: 'message'; text: string }
  | { type: 'tool'; name: string; status: 'started' | 'completed' | 'failed'; summary?: string }
  | { type: 'usage'; inputTokens?: number; outputTokens?: number; model?: string }
  | { type: 'error'; code: string; message: string; retryable: boolean }

type RunResult =
  | { ok: true; finalText: string; report?: Report; usage?: Usage }
  | { ok: false; error: RunError }

type RunError = {
  code: string
  message: string
  retryable: boolean
  category?: 'transient' | 'provider' | 'timeout' | 'resume-unavailable' | 'task' | 'cancelled'
  processStopped?: true
}
```

## 4. 三个 Adapter 的协议实现

### 4.1 codex（`codex exec`）

```
codex exec --json -C <worktree> --skip-git-repo-check \
  -c model_reasoning_effort=<effort> <sandbox-or-auto-review> \
  --output-schema <report.schema.json> -o <last.json> -
```

- prompt 经 stdin 传入（`-`），避免 argv 长度与引号问题。
- 事件流（本机实测）：

```jsonl
{"type":"thread.started","thread_id":"01a23f61-..."}
{"type":"turn.started"}
{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"OK"}}
{"type":"turn.completed","usage":{"input_tokens":29486,"output_tokens":5,...}}
```

- `thread_id` 必须落库：续跑用 `codex exec resume <thread_id> --json ...`；`fork` 用于「同一上下文换假设」。
- 结构化汇报两条路：`--output-schema` + `-o`（推荐，用 schema 强约束），或末尾 fenced JSON（兜底）。
- `<sandbox-or-auto-review>` 默认是 `--approve-for-me`。关闭自动审查后传 `-s <sandbox>`，见 §7.3。
- 注意：默认 `xhigh` 极慢（实测一句 OK 超 45s），代码性任务用 `medium`。

### 4.2 agy（`agy acp`）

进程模型：**每 ticket 一个 ACP server**（`--process-per-session` 可再隔离），cwd 由 `session/new` 决定。

```
agy acp [--process-per-session] [--sandbox]
  env: AGY_CLI_DISABLE_AUTO_UPDATE=1
```

时序（已跑通，握手 0.11s，整轮 3.68s）：

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}
{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"<worktree>","mcpServers":[]}}
{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"...","prompt":[{"type":"text","text":"..."}]}}
```

接收侧（实测）：

```json
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"...","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"..."}}}}
{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call","toolCallId":"call_...","name":"write_file","kind":"edit","status":"in_progress","locations":[{"path":"/tmp/x"}]}}}
{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call_update","toolCallId":"call_...","status":"completed"}}}
{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn","usage":{"inputTokens":4390,"outputTokens":186,"totalTokens":30876}}}
```

客户端需要实现：

| 方法 | 策略 |
| --- | --- |
| `session/request_permission` | 默认 deny；白名单=worktree 内且非破坏性命令；`--dangerously-skip-permissions` 仅在 unsafe 模式 |
| `fs/read_text_file` / `fs/write_text_file` | v1 不声明能力（`clientCapabilities: {}`），让 agent 用自己的工具 |
| `session/cancel` | 取消：发 notification，等 `stopReason: cancelled`，超时再杀进程 |
| `session/list` / `resume` / `fork` | 续跑与分支，见 4.4 |

映射：`stopReason` → `end_turn`=完成、`max_tokens`/`refusal`=failed、`cancelled`=cancelled；`usage` 直接进 Report。
已知坑：Gemini 系模型曾因出口地区 400（`FAILED_PRECONDITION`），adapter 必须把它归为**不可重试 + 熔断**，提示「换出口节点」，而不是重试风暴。

### 4.3 ds（原生 Session）

Web 宿主通过 `sessionController` 查找 `fleet-<ticketId>`，在需要新建时传入 `sessionId` 和工单 worktree 的 `cwd`。宿主提供预设注册表时，Fleet 每次新建都重新核实工具能力并传入 `agentPreset`。优先选择具备读写能力的 `standard`，其次选择其他合格的原生预设，再回退到受限 PTC。没有可核实的合格预设时停止创建。宿主未提供注册表时由 DSH 决定预设。续跑沿用原会话的实际预设。

Fleet 在投递前绑定 worker 工具守卫，从最终助手消息解析 JSON 报告。无助手输出时记录 `ds_no_output`，报告解析失败时记录 `invalid_report`。

### 4.4 续跑（三条路径）

| agent | 续跑手段 | 约束 |
| --- | --- | --- |
| codex | `codex exec resume <thread_id>` | 沿用 cwd 和有效写权限。仅明确报告会话不存在或不可恢复时启动新会话，其余错误保留诊断并结束 |
| agy | 优先 ACP `session/load`，其次 `session/resume` | 仅两者明确报告会话不可恢复时新建 |
| ds | 同一 DSH Session 直接投递 | Session 持久化，天然可续 |

## 5. 状态机与生命周期

```
queued ──launch──► running ──report(ready)──► ready ──► done
                     │  │
                     │  └─report(waiting)──► waiting ──human──► running
                     │  └─report(blocked)──► blocked ──answer──► queued
                     │  └─error(retryable)──► queued (backoff)
                     │  └─error(final)──────► failed ──human──► queued
                     └─cancel──► cancelled
```

有问题的 blocked 工单由用户回答后重新入队。答复事务校验待答项归属、来源代次与 worktree 执行占用，保存回答并更新工单为 `queued`，将 `generation` 加一、`current_run_id` 清空、尝试次数重置。审计写入 `actor: host`、`action: answer`、`attentionId` 和 `requestId`。调度器随后认领预留代次。若宿主在提交后、调度入队前中断，下次启动从 SQLite 取回这张 queued 工单。重复请求返回最初分配的代次。

暂时无法确认上一轮结束的阻塞工单保留执行占用，可从面板详情重新核查。旧问题和已答问题无法再次提交回答。续跑保持原 brief、仓库、worktree、分支和执行器，优先续用可恢复的外部会话。执行器重试或恢复时按代次读取本轮回答，历史代次仍可查到各自收到的输入。

启动时对 `running` 工单查询当前代次，并重新核查当前 run 的 outcome 为 `alive` 或 `unknown` 的 blocked 工单。Codex 和 ACP 启动时记录 PID 与进程起始标记：Linux 读 `/proc/<pid>/stat` 第 22 字段，macOS 读内核启动时间加 `ps -o lstart=` 的哈希。宿主启动标识由启动 ID、PID 命名空间（macOS 为内核启动时间）及进程随机 ID 组成，保存到 `fleet.host` 并随代次记录。重启后，只在同一启动标识内核对进程记录。DS 结合当前 agent 与会话查询判断，单凭会话可解析或本地显示空闲无法证明上一轮已结束。

| 探测结果 | 恢复行为 |
| --- | --- |
| `gone` | 确认旧进程已退出或 PID 复用，释放该代次占用，重新排队并记 `recovered`。沿用原 worktree、已有外部会话 ID 和恢复注记。 |
| `alive` | 标记 `blocked`，摘要提示旧进程仍存活并附可用 PID。保留 worktree 和执行占用。 |
| `unknown` | 标记 `blocked`，摘要提示无法确定上一轮是否结束，待核查。保留 worktree 和执行占用。 |

重新核查复用执行器探测，单次上限为 5 秒。SQLite 事务校验工单仍为 `blocked`，且来源 run 仍是当前代次、无待答项。确认 `gone` 后，事务将旧 run 结算为 `recovered`，清空 `current_run_id`、预留下一代、更新为 `queued` 并写审计。探测为 `alive` 或 `unknown` 时，事务保存原因和核查审计，原因变化时更新面板报告。手动核查成功后立即交给调度器。若入队失败且工单仍在同一代排队，事务将工单结算为 `failed` 并写报告和审计，可用普通重试入口。

启动恢复按工单独立提交。单票恢复失败时记录错误，继续处理后续工单。恢复流程结束后，挂载流程读取 SQLite 中当前的 `queued` 工单。装载前的取消请求可在事务内将没有当前 run 的 `queued` 工单结算为 `cancelled` 并写审计。

关闭调度器时，先摘下尚未启动的工单，并以 `scheduler_closed` 结束本次内存中的 Promise。SQLite 保留这些排队工单的状态、代次和执行绑定。已启动的工单，包括正在退避或等待重试槽位的工单，按运行中工单取消并结算当前 run。

没有代次的旧工单按既有规则重新排队，审计标记 `legacy`。调度器在 SQLite 写事务中检查工单和 worktree 的未结束执行并认领代次。换代、降级、结算和报告写入都校验当前绑定，交接原子结束旧代次并绑定后继。迟到结果只追加 `stale_result` 审计与 trace。各代次拥有独立的 diff 产物路径。

## 6. 调度、并发与配额

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `slots.total` | 4 | 全局并发 |
| `slots.codex` / `slots.agy` / `slots.ds` | 2 / 2 / 2 | 分池，避免互相饿死 |
| `slots.humanReserve` | 1 | 人追加的需求可插队（继承 prototype 的额外槽思路） |
| `maxDurationMs` / `timeoutMs` | codex 30m / agy 15m / ds 30m | 总时限；`maxDurationMs` 优先，`timeoutMs` 为兼容别名。到点先取消再终结 |
| `idleTimeoutMs` | 5m 告警 / 10m 取消 | 仅结构化工具事件、实际文件差异变化、合法状态推进和新的进度摘要重置；普通 stdout/重复消息/相同摘要不重置 |
| 瞬态故障重试 | 最多 3 次尝试 | 首次执行后最多重试两次，分别等待 15s、60s，继续使用原 worktree |
| 供应商熔断 | 10 分钟 | 认证、地区或供应商限流故障触发对应执行器熔断 |

瞬态重试在退避开始时释放全局和执行器池槽位，并保持 SQLite 工单为 `running`，保留当前 run 和工作树租约。退避到期时从队尾参与正常调度，受当前并发上限和暂停状态约束。重新取得槽位后才校验并切换执行代次、递增尝试计数。取消、关闭或本轮超时会中止等候并按当前绑定结算。

**成本控制**：codex 用 `medium`；agy 用 `gemini-4-neon-high`（长上下文用 `xhigh`）；DS 只做汇总，不烧在实现上。

可写 Codex 工单在识别到瞬态故障并耗尽重试、遇到供应商错误，或超时且适配器已确认旧进程退出时，可降级到 Antigravity 一次。交接沿用原 worktree，重置尝试计数，按目标执行器的并发与暂停设置排队。Codex 返回 `unsupported_model` 或 `model_not_found` 等模型错误时，按 `config` 类别结算当前工单并提示检查模型配置。模型配置错误、`plan`、只读工单、取消、策略拒绝、无效报告、任务本身失败、未分类 CLI 错误、熔断拦截、执行器不受支持和其它续跑失败均排除在自动降级之外。

## 7. 权限模型：默认不打扰人，危险必拦

### 7.1 裁决路径

| 级 | 由谁决定 | 适用 | 延迟 |
| --- | --- | --- | --- |
| L0 静态策略 | Fleet 按工具、命令和路径分类 | 已知只读工具、许可范围内的写入、明确列出的命令形式和红带 | 同步 |
| L1 CLI 自带审查 | Codex 内置自动审查 | 适用于 `codex.autoReview: true` | CLI 管理 |
| L2 模型审查（judge） | 宿主 `llm` 服务 | ACP 权限请求和 DS 工具执行钩子中，可核实的灰区操作 | 默认超时 3s |
| L3 专用会话审查 | 禁用工具的 `fleet-reviewer` 会话，串行裁决 | L2 返回 `escalate`，或 `onUnavailable: escalate` | 默认超时 15s，含排队时间 |
| L4 人工裁决 | 尚未实现 | | |

L2 不可用、超时或响应无效时，`onUnavailable` 支持 `deny`（默认）和 `escalate`。L3 不可用、超时或响应无效时拒绝操作。旧 profile 中的 `allow` 需要改成有效值。SQLite 已保存的 `allow` 在启动时迁移为 `deny`，其余字段保留并记录一次审计。

### 7.2 三级放行带（决定 L0 的边界）

| 带 | 例子 | 处理 |
| --- | --- | --- |
| 绿：自动放行 | `read/grep/glob`、worktree 或 `/tmp` 内可核实的写入、指定参数的 `git status`、`pnpm test` 等 | L0 放行并记审计 |
| 黄：进入审查 | `pnpm install`、`docker build`、`curl` 到公网、写工具缺少路径、未知工具 | 可核实的灰区操作走 L2/L3，缺少可核实范围的请求拒绝 |
| 红：拦截 | 越界写入、`git push --force`、`sudo`、`curl` 管道接 shell、`git config --global` | 直接拒绝 |

红带清单硬编码在插件里，**任何审查者都不能放行**（避免模型审查被 prompt 注入绕过）。

### 7.3 各 agent 的接线

- Codex 新会话默认用 `--approve-for-me`，有效范围为 `workspace-write`。显式 `read-only` 要求 `autoReview: false`，否则启动报错。续跑用 `-c` 传入有效 `sandbox_mode` 与 `approval_policy="never"`。
- Antigravity 在 ACP `session/request_permission` 中应用 L0，必要时等待 L2/L3。实测 `write_file` 可以先执行再发 `tool_call` 通知。收到越界写入通知时会取消会话，已发生的写入无法回滚。
- DS worker 在 `tools/pre-execute` 中应用同一套 L0 和 L2/L3 裁决，裁决允许后才调用下一层。PTC worker 的外层 `run_code` 仅接受一条已声明的 SDK 调用及 JSON 对象参数。内层工具调用重新进入守卫，并单独记录裁决。程序级 sandbox 权限升级由 Fleet 拒绝。
- 工单记录 `write_scope`、`initiator_session` 和 `policy_revision`（当前为 `0`）。Codex 恢复同时遵守工单已保存的上限和当前配置。旧工单没有写权限记录时，当前配置要求只读则进入 `blocked`，否则按 `workspace-write` 恢复并审计。Antigravity 与 DS 无可证明的只读模式。交接会放宽写权限时，工单以 `failed` 结束，审计和 trace 记录拒绝原因。

### 7.4 审计与复用

- 审计用 `policy`、`judge`、`l3` 标明裁决来源。L2 和 L3 都记录策略修订号、层级和原因码。L2 另记录耗时、缓存命中及不可用原因，L3 记录专用会话 ID。旧审计显示版本未知。
- `fleet.judge` 保存覆盖项及整数修订号。旧设置从 0 开始。保存和恢复默认值在同一 SQLite 事务内提交覆盖项、递增修订号和设置审计。L2 按修订号、工单、工具、命令、路径和工作目录缓存有效裁决，默认 10 分钟，最多 200 条。
- L3 继承触发升级的 L2 修订号。ACP 在发送允许选项前、DS 在调用 `next()` 前同步复查当前持久化修订号。修订号已变化的裁决在本次调用中被拒绝并审计 `stale_verdict`，由后续请求按新设置重新审查。
- 面板可查看工单的审计与 trace。`fleet_cancel` 可取消排队中和执行中的工单，worktree 保留以供检查。
- 嵌套编排默认关闭：Codex 启动前探测 `multi_agent*` 特性并在启动/续跑参数中全部 `--disable`，探测失败拒绝派工；Agy 在 L0 拒绝 `swarm`/`teamwork`/`workflow`/`subagent` 等工具；执行期工具事件再次检查并记审计。超时停止先 SIGTERM，限时收集脱敏输出证据，再对进程组 SIGKILL；停止原因、预算、耗时和证据写入审计与 trace。

### 7.5 仍然保留的硬约束

1. **隔离**：worktree 在 `<stateDir>/work/<ticket>`，分支 `fleet/<slug>-<id>`；主仓库工作区永不被外部 agent 直接写。
2. **环境变量白名单**：`PATH, HOME, LANG, http_proxy, https_proxy, no_proxy, AGY_CLI_DISABLE_AUTO_UPDATE`；不传 API key。
3. **外部文本是数据**：CLI 输出、仓库内容、PR 评论一律不进调度决策；主会话只读 Report 的受限字段。
4. **不自动 push/merge**：v1 只产出 commit + 报告；push 与开 PR 属黄带，经审查后放行，merge 永不由 agent 执行。
5. **诚实性**：Report 未通过测试必须标 `failed`/未验证，插件不替 worker 美化结论。

## 8. 观测性

- 结构化事件逐行追加到 `<stateDir>/traces/<ticketId>.jsonl`，包含 `at`、`ticketId`、`kind`、`attempt` 和事件类型。执行阶段还带 `runId`。`error` 记录 `code`、`runId` 和 `generation`，身份不可用的字段取 `null`。工具事件记录名称和状态，重试和降级记录原因码，报告事件记录状态。`launch` 记录提示词模板版本、片段名和插件版本。提示词、命令和用户回答正文均在 trace 范围之外。
- `fleet_trace` 和详情从打开文件时的末尾向前按 64 KiB 读取，拼齐一整行后解码 UTF-8，收集到请求条数或到达文件头即停止。事件按追加顺序从新到旧返回，默认 50 条，最多 500 条。缺失文件返回空数组，损坏行跳过，原 JSONL 格式可直接读取。
- 面板默认展示待处理工单，详情显示当前代次的提示词元数据、最近 50 条 trace 和最近 100 条审计。`launch` 事件可按 `runId` 查找对应代次。调度控制区显示全局及各执行器的运行中和排队数量。

## 9. 测试策略

| 层 | 手段 |
| --- | --- |
| 单元 | 用 `FakeAdapter` 驱动调度器；store 用临时目录；report schema 用 zod 校验 |
| 契约 | 录制 codex JSONL 与 ACP 帧做 golden fixtures，回放断言事件映射 |
| 集成 | 起一个 mock ACP server（node 脚本），验证 initialize/new/prompt/cancel/错误码 |
| Web 预设 | 独立 Web profile 上运行 fixture 模型，验证原生工具、PTC SDK 和模型侧回包。另有可选的 PTC 真实 worker 验收，见 [复现命令](../PRESETS.md) |
| e2e | 临时 git 仓库 + 真 codex/真 agy 各跑一个 trivial 任务，断言 diff 与 Report |
| 混沌 | `kill -9` adapter 进程、断网、409/400，断言熔断与恢复注记 |
| 回归 | Ubuntu 和 macOS 的 CI 均运行无凭据的 `pnpm check`（typecheck + vitest + build），不含独立 Web 验收脚本 |

README 中的真实 DSH headless 验收记录仅覆盖 `0.1.3`。Sprint 1 回归使用 fake adapter、mock ACP、本地 CLI 替身与临时 SQLite，真实浏览器验收由 DS 侧执行。

## 10. 目录结构

```
dsh-fleet/
  package.json                 # dsh.bundle.patch 指向 cordis.patch.yml
  cordis.patch.yml             # Fleet bundle 补丁
  src/index.ts                 # apply(ctx, config)
  src/deployment.ts            # Config（schemastery/zod）
  src/store/{db.ts,migrations.ts}
  src/scheduler/{slots.ts,queue.ts,timers.ts}
  src/executors/{adapter.ts,codex.ts,agy.ts,ds.ts}
  src/worktree/manager.ts
  src/reports/{schema.ts,parse.ts}
  src/app/{runtime.ts,tools.ts,recovery.ts,panel.ts}
  src/client/panel.tsx
  tests/{adapters,store,e2e}
```

## 11. 主会话工具面（刻意做小）

| 工具 | 作用 | 返回 |
| --- | --- | --- |
| `fleet_delegate` | 按 `{ kind, brief, repo, mode?, title?, note?, context?, model?, effort? }` 派工 | `{ ticketId }` |
| `fleet_status` | 按 `{ ticketId?, needs?: true }` 查单票、最近工单或待处理工单 | ID、模式、状态、`stage`、耗时、摘要等 |
| `fleet_collect` | 取完整 Report | `Report` 与 `mode`，如有则含 `plan` 或产物 |
| `fleet_evidence` | 按票读取绑定 patch/report/tests/context/audit | 只读证据与 `evidenceDigest` |
| `fleet_review` | 记录通过/需修改/证据不足及 findings，可原票返工 | `{ ticketId, generation }` |
| `fleet_cancel` | 按 `{ ticketId, reason }` 取消 | `{ cancelled }` |
| `fleet_control` | 查看或调整派工暂停状态和并发限额 | `{ paused, limits, load }` |
| `fleet_trace` | 按 `{ ticketId, limit? }` 读结构化事件 | `{ events }` |

只有 header 已确认的用户根会话注册上述八个工具。`fleet-<ticketId>` 仅对匹配的 DS worker 绑定 guard，`fleet-reviewer` 仅绑定工具限制。无 header 时记录日志，等后续 `agent/created` 事件重新判定。

`mode` 默认 `implement`，SQLite 迁移为旧工单填充该默认值。`plan` 仅允许 `kind: 'codex'`，其他组合返回参数错误。规划工单持久化 `write_scope='read-only'`，Codex 首次启动使用 `-s read-only`，续跑以 `sandbox_mode="read-only"` 应用相同限制。规划关闭自动审批和审批升级，不向 agy 或 DS 交接。重试、回答和追加说明沿用原票的模式。面板详情显示「模式：规划」或「模式：实现」，并展示规划报告的各部分。审计记录规划委派和结果，结果包含方案，启动 trace 记录模式。

### 实现工单审阅约定

实现类工单完成后，DS 默认请 agy 审阅 diff 和执行报告。小任务或简单改动可由 DS 判断是否跳过，用户明确要求时以用户要求为准。审阅工单应附实现分支、明确的 diff 范围和验收点，并引用实现报告。这项约定由 DS 执行，插件不会自动创建审阅工单。

根会话可以按已知 `ticketId` 调用 `fleet_collect` 拉取最新完整报告和产物。面板与工具共用 `TicketStore.queryTickets`。状态、执行器与搜索筛选后，查询在切页前派生待处理阶段，待处理视图按下表顺序排列。同一阶段按创建时间倒序，原有全量和状态筛选继续按创建时间倒序。

| `stage` | 面板标签 | 派生条件 |
| --- | --- | --- |
| `attention` | 待回答 | blocked 且当前代次有 pending 问题 |
| `failedUnreviewed` | 待复查 | 工单为 failed |
| `readyUnreviewed` | 待阅读 | 工单为 ready，最新报告 ID 与已读位置不同 |
| `blockedLegacy` | 待核查 | blocked 且缺少当前代次的 pending 问题 |

面板默认打开「待处理」，显示全局待处理数量。详情在有 pending 问题时显示「回答并继续」，待核查时显示「缺少问题」，就绪时提供「标记已读」。已读位置保存在 `tickets.last_read_report_id`，标记相同报告可重复提交。

面板写接口要求 loopback、同源及 `x-fleet-request: 1`。

- `POST /fleet/api/tickets/:id/answer` 接收 `{ attentionId, requestId, answer }`，成功返回 `{ ticketId, attentionId, requestId, generation }`。同一请求 ID、工单、问题和回答字面值重试时返回原结果。请求 ID 与其他回答绑定、问题已处理或工单无法安全续跑时返回 409。未知问题返回 404，正文格式错误或仅有空白字符的回答返回 400。
- `GET /fleet/api/tickets/:id` 将最新报告的 SQLite 主键转换成十进制字符串 `reportId`，与 `report` 一同返回。无报告时两者均为 `null`。报告正文沿用原有 schema，详情附带数据库列中的 `report.runId` 和 `report.generation`。两列对旧报告保留 `null`。排队结算会使用已预绑定的运行，或创建一条未启动的已结束运行，与报告在同一事务内落库。
- `POST /fleet/api/tickets/:id/read` 接收页面当前展示的 `{ reportId }`。在同一事务内校验并更新文本型已读位置，ID 与最新报告匹配时返回 `{ read: true }`。已过期或该工单尚无报告时返回 409，包含 `read: false`、`stale: true`、`code: "stale_report"` 和 `ticketId`，已读位置保持原值。未知工单返回 404，非法请求体返回 400。工单写入新的 ready 报告后会重新出现在待阅读列表。
- HTTP 409 和 500 响应包含 `code` 与 `ticketId`，无工单上下文时 ID 为 `null`。回答、续跑和重新核查的冲突分别为 `attention_conflict`、`continuation_conflict` 和 `recheck_conflict`。重新核查入队失败返回 `recheck_enqueue_failed`，其他意外异常返回 `internal_error` 和通用文案。

### SQLite schema 升级

- SQLite 通过 `PRAGMA user_version` 保存 schema 版本。0 表示旧的无版本数据库，0 → 1 统一旧版的表与索引，1 → 2 增加报告关联列。超出支持范围的版本会被拒绝。
- 启动升级时先做 WAL checkpoint，再获取写锁并确认 WAL 没有新写入。已存在的库在任何迁移语句执行前备份为 `fleet.sqlite.bak-v<旧版本>`。已同步的临时文件通过重命名发布，同一旧版本重试时会在备份成功后更新该文件。
- DDL 与版本号在一个事务内逐级提交，迁移异常时一起回滚。WAL 未能完全刷入主库时，关闭其余 SQLite 连接后重试。回滚到旧插件时按 [README 的备份恢复步骤](../OPERATOR.md#sqlite-升级与回滚) 恢复升级前的文件。

## 12. 提示词契约（关键）

实现模式的提示词由插件拼装，包含任务、边界、验证和报告四个基本段落。有团队约定时，将其放在验证和报告之间。

```
[任务] <brief 逐字>

[边界] 只允许修改 <worktree>。不 push、不 merge、不装全局依赖。
[验证] 运行仓库已有的检查并记录真实结果。
[团队约定] <可选>

[报告] 最终必须给出 JSON：
{"state":"ready|waiting|blocked|failed|dropped","summary":"<=400字",
 "tests":[{"command":"...","exitCode":0}],
 "question":{"text":"..."}?, "next":"..."?}
```

回答作为独立输入置于四段之前，原 brief 逐字保留。恢复注记仍位于报告契约之后。

```
[补充] 上一轮的问题：<question>
[补充] 用户回答：<answer>
```

Codex 使用 `--output-schema` 约束结构。agy 和 DS 从本轮最终文本提取报告。三个执行器的报告解析都检查 blocked 的问题文本。

规划模式采用固定只读边界，要求执行器只检查工作树和历史，不改文件、不安装依赖、不启动服务。规划可采用团队约定，面板的实现边界和验证覆盖只用于实现模式。Codex 规划使用独立的严格输出 schema，报告字段必须齐全，`question` 和 `next` 可为 `null`。只有 `blocked` 可携带问题，问题的 `options` 无选项时填 `null`。形状如下。

```json
{"state":"ready|blocked|failed","summary":"...",
 "plan":{"goal":"...","steps":["..."],"files":["..."],"risks":["..."],"verification":["..."]},
 "question":null,"next":null}
```

模板版本以固定占位符渲染生效的边界、验证、团队约定、内置契约和可选注记，再计算 SHA-256 的前 16 位十六进制字符。实际 brief、路径和用户输入等运行数据与模板指纹无关。每次调用执行器前，当前 `runs` 行记录 `prompt_version`、`prompt_fragments`（`base`、`plan`、`recovery`、`fallback`、`answer`、`input`、`retry`）、`package_version`、`prompt_revision` 和 `prompt_overrides`（`boundary`、`verification`、`team`）。`launch` trace 记录同样的元数据。历史执行的模板版本保持原值，缺失的元数据保留空值。

### 提示词设置与升级

可编辑的 `boundary`、`verification` 各保存为 `{ text, baseVersion }`。`baseVersion` 是当前默认段正文的 SHA-256 前 16 位，边界默认正文和覆盖可用 `{cwd}` 表示运行时的工作树路径。`teamNotes` 保存正文，空白约定省略。`[任务]` 保留 brief，`[报告]` 继续使用内置契约。执行器权限由现有代码策略和沙箱控制。

- `GET /fleet/api/prompt` 返回 `settings`、`defaults`、`defaultVersions` 和当前来源 `from`。
- `POST /fleet/api/prompt` 接收部分更新，各段最多 4000 字符。覆盖需要非空白正文和当前 `baseVersion`，`null` 清除该段，缺省字段保留原值。旧指纹返回 409 `stale_base` 及当前 `defaultVersion`。
- `POST /fleet/api/prompt/reset` 清除所有覆盖和团队约定。保存和重置都接受可选的 `expectedRevision`，不匹配时返回 409 `revision_conflict` 和当前 `revision`。

三个入口沿用 loopback、同源及 `x-fleet-request: 1`。在同一 SQLite 事务中校验修订号、递增 `fleet.prompt` 的 `revision`、保存设置并向 `fleet.prompt.audit.*` 写入 `before` 和 `after`。默认正文升级后，历史覆盖继续生效。面板允许清除覆盖以跟随默认，或确认保留文本并更新指纹。调度器在每次启动执行器前读取已提交设置，正在运行的执行继续使用其原有模板。

## 13. 里程碑（估算 8–12 人天）

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| M0（1–2d） | 插件骨架 + store + worktree + codex adapter + delegate/collect | 派一个改 README 的任务，拿回 diff 与 Report |
| M1（2–3d） | agy ACP adapter + 流式工具事件 + cancel + 超时/重试 | 派一个调研任务，中途取消，断言进程与 worktree 状态 |
| M2（2–3d） | ds adapter + 分池调度 + 崩溃恢复 | 重启后，已结束的执行可续跑，存活或身份未知的执行待核查 |
| M3（2–4d） | 面板 + trace/指标 + 安全加固 + e2e/混沌测试 | `pnpm check` 全绿，面板可取消与查看报告 |

## 14. 风险与待定

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| `ctx.subprocess` 是否支持双工流 | ACP 需要双向 JSON-RPC | 先用 `node:child_process` 自建 transport，后续再看是否替换 |
| 真实 CLI 无法可靠探测旧执行，或 DS 会话无法确认活动归属 | 重跑可能同时改写 worktree | 按 §5 进入待核查，保留工单、worktree 与执行占用。恢复探测只读取进程身份和会话状态 |
| 保存审查设置时 L2/L3 仍在裁决 | 旧设置可能放行已收紧的操作 | 应用前按 §7.4 复查持久化修订号并拒绝过期裁决 |
| codex/agy 版本漂移（事件字段改名） | 解析失败 | 协议版本探测 + 启动自检（doctor） |
| agy 地区/额度限制 | 任务全挂 | 熔断 + 明确报错，不静默重试 |
| 无审批写仓库 | 误删/越界 | worktree + 分支 + 不 push + 保留现场 |
| 报告契约被模型忽略 | 汇总无结构化输入 | schema 强约束 + 解析失败降级为 failed 并附原文 |
| 主会话上下文被撑爆 | 判断质量下降 | notice+pull、summary 限长 |

**已决定（v0.1）**

| # | 问题 | 决定 | 理由 |
| --- | --- | --- | --- |
| 1 | store | `node:sqlite`（WAL）+ zod 校验 | 并发写、崩溃恢复、查询状态都需要；零依赖 JSON 日志在并发下会写坏 |
| 2 | codex 写权限 | 默认 `workspace-write` 自动写 | 隔离在 worktree + fleet 分支，写不出去；只读模式会让每个任务多一轮人工搬运 |
| 3 | agy 权限 | 自动放行（策略内），红带拒绝，灰区走 L2/L3 | 专用审查会话及不可用策略见 §7 |
| 4 | 面板 | v1 只有工具面；面板放 M3，且最小化 | 先用 `fleet_status/collect` 跑通闭环，面板不阻塞主链路 |
| 5 | 并发/超时 | 全局 4、单任务 30m，空闲 10m 取消 | 够两个人同时用；超时可配置 |
| 6 | codex 失败转 agy | 可写工单仅在已识别瞬态或供应商故障，或确认进程退出后的超时时交接一次 | 保留原 worktree，并按 §6 的排除项处理其它错误 |

## 15. M1 · 等待状态与运行进度（0.2.0）

- 工单生命周期由状态派生。`open` 包括 `queued`、`running` 和 `waiting`。收到 `waiting` 时，同一事务结束本轮、保存报告及审计、清空 `current_run_id`。执行代次、分支、worktree 和可恢复会话 ID 保留。调度器释放槽位，重启后保留等待状态。等待报告不会产生待答项，也不会触发失败重试、降级或熔断。
- `progress` 是中途事件。按当前 `runId` 校验后，覆盖该代次的摘要并追加审计和 trace。进度不结束本轮、不触发终态，也不写入完整报告历史。槽位仍由当前代次持有。列表、搜索和运行中详情显示当前进度摘要。运行结束后显示最新完整报告。旧代次的迟到事件和结果按 `stale_result` 丢弃。
- 面板的「进行中」查询 `state=open`。等待行显示「等待中」，详情显示「等待后续输入」。追加说明入口在 M2 接通。
- 在隔离的 DSH Web profile 中，Playwright 验证了三次进度更新后工单仍运行、等待工单不进入「待处理」，以及重启后的等待状态。运行中截图（历史路径 `screenshots/m1-progress.png`） · 重启后等待截图（历史路径 `screenshots/m1-waiting.png`）

| 执行器 | 中途进度 | 最终报告来源 |
| --- | --- | --- |
| `codex` | ✅ 校验 `--json` 流中完整的 `agent_message` | `--output-last-message` 文件 |
| `agy` | ✅ 自 0.2.8 起校验 ACP `agent_message_chunk` 累计文本中的完整 JSON，按当前代次的摘要去重，识别到最终报告后停止上报进度 | ACP 累计消息文本 |
| `ds` | ❌ 仅最终报告 | `DsHost.prompt()` 完成后读取 `transcript()` |

## 16. M2 · 重试与追加说明（0.2.1）

- `inputs` 以全局唯一的 `request_id` 保存操作、文本和首次接受的代次。SQLite 事务内检查工单状态、待答项和工作树租约，预留下一代、清空 `current_run_id`、更新工单为 `queued` 并写审计。重放返回首次接受的代次，调度器只接收新提交。进程重启后从持久化的排队工单继续派工。
- `POST /fleet/api/tickets/:id/retry` 只接受 `failed`，重置尝试次数，并保存本次重试所针对的失败摘要。`POST /fleet/api/tickets/:id/input` 接受 `waiting`、`ready` 和无待答项的 `blocked`，保存原样文本并保留累计尝试次数。每次追加从提交时的累计次数开始计算本轮自动重试额度。有待答项时使用 `/answer`。未确认退出的运行仍持有工作树租约。
- 同一工单、操作、请求 ID 和文本可安全重放。请求 ID 与已有记录冲突或当前状态无法接受时返回 409，未知工单返回 404，非法请求体返回 400。写接口沿用 loopback、同源和 `x-fleet-request: 1`。
- 执行器在原 brief 前收到 `[重试]` 或 `[补充]`，继续使用已登记的分支、worktree 和外部会话 ID。自动重试、降级和中断恢复携带本轮输入。新一轮回答通过既有的 `answer` 片段传入。面板详情可执行重试或追加，显示接受的代次与行内错误。
- 真实 Codex 和 Antigravity CLI 均验证了失败后重试就绪、再次追加说明后就绪以及工作树和分支复用。Codex 复用了原会话。Antigravity ACP 的两次恢复走现有的启动回退并取得新会话 ID。
- 隔离 DSH Web profile 中使用 Playwright 和受控执行器验证了重试、追加说明、行内 409 和重复请求。重试后就绪（历史路径 `screenshots/m2-retry-ready.png`） · 追加说明后继续执行（历史路径 `screenshots/m2-input-running.png`）

## 17. M3 · 系统健康（0.2.2）

- `GET /fleet/api/health` 使用现有的 loopback、同源和 `x-fleet-request: 1` 校验。响应聚合 `status`、`checkedAt`、`executors`、`circuit`、`queue` 和可选的 `lastFailure`。健康请求单独等待 CLI 探测，列表可以独立返回。
- 通过子进程并行调用 `codex --version`、`agy --version` 和 `dsh --version`。每个进程最多 2 秒，结果缓存 60 秒，并发健康请求共用同一轮探测。DeepSeek 的版本取自 DSH，是否可用随宿主 `sessionController` 状态变化。
- 执行器不可用、调度器熔断开启或工单本轮排队超过 5 分钟时返回 `degraded`。排队数与最早排队时间来自 SQLite，手动重试或追加输入重新起算。当前失败工单中最新的报告摘要保留 10 分钟，只作为提示。Codex 模型不可用可出现在失败摘要中，工单级 `config` 错误不触发熔断。
- 面板每 30 秒轮询。健康时只显示绿点，异常时显示最多三项可点击的筛选。未选择工单时收起详情并展开列表。首次探测受 2 秒时限控制，运行中的 CLI 变化受缓存与轮询周期约束。
- 隔离 DSH Web profile 中使用 Playwright 验证了正常与异常、三种告警筛选、健康请求失败后的显示保留、列表全宽与窄屏堆叠。真实 Codex 和 Antigravity 的四个端到端回归用例通过。正常（历史路径 `screenshots/m3-health-ok.png`） · 异常（历史路径 `screenshots/m3-health-degraded.png`） · 未选中工单（历史路径 `screenshots/m3-empty-detail.png`）

## 18. 发起会话的结果回传（0.2.4）

- `ready`、`blocked` 或 `failed` 的报告与通知在同一个 SQLite 事务中保存，提交后调度器立即触发一次补发检查。通知以执行轮次 `runId` 为主键，排队阶段提前结算使用 `queued.<ticketId>.<generation>`。旧版 `fleet.delivered.*` 记录沿用为去重标记，因为它们记录的是发送前的领取状态，无法确认是否已送达。`deliver.enabled: false` 停止入队和处理现有队列。
- 隔离的 DSH 0.2.2-rc.5 Web profile 实测，空闲时 `inject` 不开启回合，transcript 里也没有即时记录。`followup` 的 `fleet` 来源正文默认折叠，带前缀的 `user` 来源正文直接可见，因此使用后者。正在运行的会话在下一回合接收它。
- 回传内容取标题及单行摘要或待答问题，详情最多 120 字，整条最多 200 字。问题缺失或为空时取摘要。测试命令和产物路径保留在「派工」详情。
- 投递器启动时和每 5 秒领取一批最多 10 条到期记录。领取和设置 `sending` 锁使用同一事务。锁超过 60 秒的 `sending` 记录可重新领取，旧领取者无法覆盖新锁的状态。退出时停止轮询，在途的会话查询可在关闭后自行结束。
- 目标是 `initiatorSession` 指定的根会话。会话不存在、已删除或属于 worker、reviewer、子会话时标记 `dropped`。忙碌、网络等错误累加 `attempts`，按 `min(300s, 5s × 2^attempts)` 退避，第 5 次失败时终止并保留错误码。`pendingDeliveries` 统计待发和发送中，`stuckDeliveries` 统计其中已失败至少三次的记录，`droppedDeliveries` 统计已终止的记录。存在卡住或终止的记录即触发健康告警，面板优先显示投递告警。
- `GET /fleet/api/tickets/:id` 的 `delivery` 返回该工单最新入队记录的 `state`、`attempts`、`lastError`、`nextAt`、`createdAt` 和 `deliveredAt`。无记录时为 `null`。时间为 Unix 毫秒，尚未送达或没有错误时对应字段为 `null`。详情展示投递状态、失败计数及末次错误。
- 成功调用 DSH `followup` 后标记 `delivered`，宿主接受后到 SQLite 确认之间是至少一次投递的重复窗口。Fleet 重试时使用入队时持久化的 `messageId`，供宿主去重。这里的成功表示宿主接受了消息，宿主随后负责会话持久化和模型回合。
- 0.2.3 的隔离 Web 验收截图展示发起会话的回传和「派工」中的完整报告。会话回传（历史路径 `screenshots/deliver-conversation.png`） · 派工报告（历史路径 `screenshots/deliver-report.png`）

## 19. P3 · 派工台三段导航（0.3.1）

- 「待处理」是默认页，显示待处理总数和原有的四类分组。「工单」初始查询 `state=open`，可切换单个状态或查看全部。两个列表共享搜索、执行器和每页条数，各自保留页码，切换标签保留工单状态筛选。刷新页面回到「待处理」。
- 「设置」全宽展示派工控制、提示词和审查设置。各组沿用独立的保存和错误提示。三个标签可用左右方向键切换。窄屏下标签等宽，设置单列。工单导航见 0.15.0。
- 三页共用健康点和异常提示。点击可筛选的健康告警会打开「工单」并应用相应条件。
- 隔离 DSH Web profile 截图记录了三个页面。待处理（历史路径 `screenshots/p3-needs.png`） · 工单·进行中（历史路径 `screenshots/p3-tickets.png`） · 设置（历史路径 `screenshots/p3-settings.png`）

## 0.4.0 模型默认值与单次覆盖

- `fleet_delegate` 校验可选的 `model` 和 `effort` 后创建工单。旧 SQLite 库新增可空字段。票级值属于发起时选择的执行器，由重试、追加说明及续跑沿用。Codex → Antigravity 的交接保留原票配置，启动 Antigravity 时解析该执行器的默认值，并记录 `model dropped on fallback`。
- 模型和推理强度逐字段按单次派工、面板、Cordis 的顺序解析。调度器在每次 `launch` 读取 `fleet.models`，将模型、推理强度和各自来源写入 `runs` 和 trace。同一轮运行使用启动时的快照。旧运行记录的执行配置为空，继续派工时采用当时可用的默认值。
- Codex 在新建和续跑时传模型及推理强度。Antigravity 在 ACP 会话上选择模型，忽略派工传入的推理强度。ACP 选择失败时沿用会话模型并更新运行记录，若 ACP 未报告会话模型则显示执行器默认。DeepSeek 在复用的 DSH 会话中为下一轮写入模型和 `reasoningEffort`。
- `GET/POST /fleet/api/models` 复用同源请求保护。POST 在同一事务内检查 `expectedRevision`、更新指定组和增加修订号。置空单字段恢复继承，置空一组清除该组覆盖。设置与执行来源见 模型默认值（历史路径 `screenshots/models-settings.png`） 和 执行配置（历史路径 `screenshots/models-execution.png`）。

## 0.4.1 会话级模型设置

- SQLite `session_models` 以发起会话 ID 为主键，保存覆盖 JSON、修订号和更新时间。更新在同一写事务内合并指定字段并检查修订号。全部清除后仍保存新修订号，过期编辑继续返回 409。
- 派工只写 `initiatorSession` 和单次覆盖。调度器每次启动时查询对应会话，按单次、会话、面板、Cordis 逐字段解析，结果写入 `runs` 和 `launch` trace。交接时采用目标执行器的会话设置。旧票缺少发起会话时沿用面板和 Cordis 配置。
- `/fleet/api/session/models` 沿用面板接口的 loopback、同源与请求头限制。`settings` 和 `panel` 返回各自的覆盖，`defaults` 返回 Cordis 配置，`effective` 返回解析后的值与来源。
- 会话「派工」用折叠区展示设置。修改以会话为单位保存。修订号冲突恢复见 0.15.0。截图展示 会话设置（历史路径 `screenshots/session-models-settings.png`）、工单详情（历史路径 `screenshots/session-models-execution.png`） 和 窄屏单列（历史路径 `screenshots/session-models-narrow.png`）。

## 0.10.0 执行器模型目录

- 读取模型设置时，在同一 Fleet 运行时并行探测三个来源。Codex 运行 `codex debug models`，提取 `visibility` 为 `list` 的模型。Antigravity 运行 `agy models`，按制表符分隔模型 ID 和显示名。DeepSeek 通过宿主 `llm.listProviders()` 查找 `ds.provider`，用 `listModels()` 和 `resolveModelInfo()` 读取该 provider 的模型和 `reasoning.efforts`。目录条目包含模型 ID、显示名和 Fleet 支持的档位。
- 面板和会话 GET 共用当前 Fleet 运行时的目录缓存。各来源的缓存与刷新规则见 0.17.0。历史模型建议继续可用，设置写入直接使用已保存的配置。
- 已列出的模型只显示其支持的推理档位，模型和档位仍按各自的覆盖层级继承。更改模型时，草稿会清除与新模型不兼容的本级档位覆盖。Cordis、API、派工工具和保存的覆盖共用 `low`、`medium`、`high`、`xhigh`、`max`、`ultra` 六档。SQLite 的文本字段和覆盖 JSON 可直接保存新值。Codex 和 DeepSeek 透传档位，Antigravity 忽略派工档位并记录告警。
- 隔离 Web 验证使用空目录中捕获的 CLI 输出，回放时核对完整目录、按名称搜索、会话复用及档位切换。截图展开滚动区和原生档位选项以显示全量内容。Codex 模型（历史路径 `screenshots/model-catalog-codex.png`） · Codex 推理强度（历史路径 `screenshots/model-catalog-codex-efforts.png`） · Antigravity 模型（历史路径 `screenshots/model-catalog-agy.png`）

## 0.14.0 模型与推理档位校验

- 调度器在领取运行轮次前，按单次、会话、面板、Cordis 逐字段解析模型和档位。Codex 和 DeepSeek 与模型设置页共用目录缓存。调度器只刷新当前执行器的来源，尚无成功记录时最多等待 1 秒，停止等待后共享探测仍可继续。已有成功记录时直接使用缓存，过期后在后台刷新。Antigravity 派工跳过目录查询。各来源的探测期限和失败处理见 0.17.0。
- 已知模型的档位列表非空时，调度器校验实际传给执行器的档位。冲突以 `model_effort_unsupported`（`config`）结算，摘要列出两个字段的来源和可用档位。本轮执行器不启动，也不触发自动重试、熔断或交接。回答后续跑、手动重试和恢复重排经过同一入口。自动重试及续跑不可用后改为新建会话时，在创建下一轮前重新解析。Codex → Antigravity 交接沿用目标执行器设置，由 Antigravity 忽略档位。
- 留空模型沿用上一级。执行器默认模型、未知模型或空档位列表允许继续启动。面板与会话设置在保存草稿前检查已知能力，显示继承档位的兼容状态。切换模型会清除冲突的显式档位并回到继承。如果继承值仍有冲突，设置页标出可用档位并要求手动选择后保存。

## 0.15.0 会话集群、窄屏工单与设置冲突

- 集群入口注册在宿主会话标题的工具区。展开内容渲染为宿主标题内的独立网格行，列表和行内详情限制高度并独立滚动。桌面复用 DSH 原生「Agent 详情」标签，小于 768px 时在集群行内显示详情，以配合 DSH 的窄屏右栏切换。入口通过 aria-expanded 和 aria-controls 关联展开区，Esc 收起并还原焦点。动画使用 180ms ease-out，减少动态效果时关闭。桌面展开（历史路径 `screenshots/cluster-v3-expanded.png`） · 390px 详情（历史路径 `screenshots/cluster-v3-390-detail.png`）
- 集群优先读取 DSH 的会话 modelSelection 投影。投影无可用模型时显示当前会话的 Fleet DS 生效配置，来源标为「Fleet 执行默认」。外部运行统计继续独立于工单列表。
- 宽度不超过 640px 时，全局派工台和会话「派工」把选中的工单呈现为独立详情。列表保留在原视图中，返回时恢复外层与列表滚动位置和列表键盘焦点。方向键移动列表焦点，Enter 进入详情。待答、核查和取消在详情开头提供。390px 工单详情（历史路径 `screenshots/mobile-detail-390.png`）
- 模型编辑器在保存或重置收到 409 后行内提示，暂停该编辑器的写操作。「加载最新值」发起 GET，成功时替换设置与修订号并清除本地草稿。加载失败时可重试。面板按执行器组处理，会话按整个模型表单处理。重置冲突（历史路径 `screenshots/model-reset-conflict.png`）

## 0.16.0 Agent 集群主从布局

- 标题工具区保留集群入口，展开面板通过 portal 占用宿主 header 的完整网格行。展开时行高按 180ms ease-out 动画，跟随系统的减少动态效果设置。桌面高度上限为 `min(48dvh, 480px)`。
- 720px 起，工单列固定为 340px，详情列占用余宽。列表和详情内容分别滚动。工单切换复用原有详情渲染和请求逻辑，原生右栏可通过详情底部按钮打开。窄屏在同一行内切换全宽列表与详情，高度上限为 `min(42dvh, 360px)`。
- 列表用 `aria-current` 标记所选工单，只有一个工单按钮进入 Tab 顺序。详情区有独立名称并使用 `aria-live="polite"`。方向键在桌面选择，在窄屏移动焦点。窄屏进入详情时聚焦返回按钮，返回后聚焦所选工单。关闭按钮和 Esc 将焦点交还入口。桌面展开（历史路径 `screenshots/cluster-v4-expanded.png`） · 桌面详情（历史路径 `screenshots/cluster-v4-detail.png`） · 390px 列表（历史路径 `screenshots/cluster-v4-390.png`）

## 0.17.0 模型目录和外部运行状态

- Codex、Antigravity 和 DeepSeek 各自保存最近成功的目录、成功时间和最近一次失败信息。成功后缓存 10 分钟，包括成功读取空目录。每个来源的探测上限为 30 秒。失败或超时时保留最近成功数据，60 秒后由下一次设置 GET 或调度器对该来源的查询触发重试。同一来源的并发查询共享进行中的探测。超时后的响应会被丢弃。
- 面板与会话模型设置响应共用 `catalog` 和 `catalogStatus`。来源状态为 `ok`、`stale` 或 `error`，`updatedAt` 记录上次成功的 Unix 毫秒时间戳，尚无成功记录时为 `null`。错误信息使用固定文本。设置页在每个执行器旁显示状态。
- Linux 探测扫描当前 DSH 宿主进程树，过滤管理命令，通过 PID 和启动时间排除 Fleet 创建且仍在运行的子树。数据库中未结算的运行还需匹配宿主启动与 PID 命名空间。缺少启动时间的记录无法单独证明进程身份，PID 复用后的新进程可按当前命令计入。
- 外部探测结果缓存 3 秒，提供 `state`、`checkedAt` 和兼容计数 `count`、`byKind`。可靠计数的状态为 `ok`。非 Linux 返回 `unsupported`，扫描失败返回 `unavailable` 与固定错误信息，两种情况下集群都显示「外部 ?」。

## 0.19.0 集群预览、额度和派工台

- 集群使用带 `session` 和 `cluster=true` 的工单查询。SQLite 在分页前按运行中、等待输入或阻塞、排队、其他待处理、其余工单排序。同组按最近更新时间及创建顺序选择，预览和全量计数由同一查询返回。会话派工列表保留更新时间顺序。集群标题用两行布局，窄屏优先显示标题和状态。内联详情和宿主右栏的派工台入口通过 `ticketId` 精确载入工单。集群预览（历史路径 `screenshots/p2-cluster-scope.png`）
- `GET /fleet/api/quota` 使用各来源的独立缓存。`POST /fleet/api/quota` 共享同源校验与在途探测，手动探测间隔为 15 秒。各来源各自返回 `status`、`checkedAt` 和可用的错误码。弹窗逐源显示状态和检测时间，刷新期间禁用按钮。窄侧栏用文字和轮廓提示低额度。窄侧栏额度（历史路径 `screenshots/p2-quota-narrow.png`）
- 待处理或筛选列表为空时用全量工单数区分首次使用与筛选无结果。「如何派工」和低频设置说明使用原生折叠，单页隐藏分页。模型菜单在输入框下方预留布局空间，滚动容器在打开时将控件和菜单带入视口。方向键只滚动选项列表，Esc 关闭并保留输入焦点。强制配色使用轮廓标记当前键盘选项。390px 首次使用（历史路径 `screenshots/p2-empty-390.png`）
