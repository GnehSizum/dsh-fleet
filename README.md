# dsh-fleet

dsh-fleet 是 DeepSeek Harness（DSH）`0.3.0-rc.1` 的派工插件。它让 DSH 根会话把任务交给 Codex、Antigravity 或 DeepSeek，在独立 Git worktree 中执行。
适合希望由一个会话协调多个执行器、跟踪工单并收集报告和 Git 变更摘要的开发者。

> 本 README 为纯文字版，截图与演示稍后补充。

## 快速开始

1. 准备 Node.js 24、pnpm 11 和 Git。桌面版需要 DSH `0.3.0-rc.1` 或更高的 `0.3.x`；命令行版运行 `npm install -g @deepseek-ai/dsh@0.3.0-rc.1`。从将要启动 DSH 的终端确认 `dsh --version`，并确认所用的 `codex` 或 `agy` 在 `PATH` 中且已完成各自的登录。首次使用 DSH 根会话时，还需在 Web 界面登录有可用模型额度的 DeepSeek 账户，或配置该会话可用的模型。
2. 在 dsh-fleet 源码目录安装依赖并构建。

   ```sh
   pnpm install
   pnpm build
   ```

3. 把源码目录装入正在使用的 profile。桌面版在 **设置 → 插件 → 添加插件** 选择该目录；也可以在会话中让助手调用 `plugin_manager` 的 `install_bundle`，`target` 用该目录的绝对路径。命令行 profile 可运行 `dsh plugin --profile <name> add <目录绝对路径>`。

   插件自带默认 `stateDir`：`${DSH_FLEET_STATE_DIR:-~/.dsh/fleet}`，通常无需手工配置。需要自定义时，在 profile 的 `cordis.patch.yml` 中加入[最小配置](examples/cordis.patch.yml)，并把 `stateDir` 换成当前用户可写的绝对路径；每个运行中的 DSH 实例使用独立目录。

   ```yaml
   - id: dsh-fleet
     config:
       stateDir: /absolute/path/to/fleet-state
       maxConcurrent: 4
   ```

4. 重新加载插件（插件管理器会重建插件行，客户端 HMR 会推送新的前端资源），然后从侧边栏进入 **Agent Fleet**。新的状态目录应显示空派工台。
5. 在 Web 根会话中给助手发送一条包含执行器和 Git 仓库绝对路径的请求。例如，把路径换成已至少有一次提交的测试仓库，然后发送：「用 `fleet_delegate` 将查看 README 并摘要的任务派给已登录的 Codex，仓库是 `/absolute/path/to/repo`，返回工单 ID。」在侧边栏 **Agent Fleet → 工单 → 全部** 或该会话的「派工」中查看结果，也可让助手调用 `fleet_status` 和 `fleet_collect`。

## 执行器与能力

| 执行器 | 权限 | 中途进度 | 续跑 | 模型配置 |
| --- | --- | --- | --- | --- |
| Codex（`codex`） | Codex CLI 沙箱。默认 `workspace-write` 和 L1 自动审查，可配置 `read-only` | `--json` 流中完整的 `agent_message` | `codex exec resume`，明确无法续跑时在原工作树开新会话 | `codex.model`、`codex.effort`。模型省略时采用 CLI 设置 |
| Antigravity（`agy`） | ACP 权限请求经过 Fleet L0 策略和适用的 L2/L3 审查 | 从 ACP `agent_message_chunk` 识别完整 JSON，同轮相同摘要只上报一次 | 优先 `session/load`，其次 `session/resume` | `agy.model`，模型 ID 决定推理档位 |
| DeepSeek（`ds`） | DSH worker 在工具执行前经过 Fleet L0 策略和适用的 L2/L3 审查 | 本轮结束后提供最终报告 | 通过宿主 `sessionController` 复用 worker 会话 | `ds.provider`、`ds.model`、`ds.reasoningEffort` |

Codex 从 `--output-last-message` 文件读取最终报告，Antigravity 从 ACP 累计消息文本读取，DeepSeek 从宿主 transcript 读取。DS worker 使用 `fleet-<ticketId>` 会话，运行时标题为 `Fleet · <工单标题>`，执行结束后归档。续跑先恢复原会话。每次启动前，Fleet 将该轮解析出的模型和推理强度用于下一次执行。DeepSeek 通过宿主会话的模型选择接口更新，供应商沿用 `ds.provider`。

**嵌套编排默认关闸**：Codex 每次启动（含续跑）都要求能力探测确认 `multi_agent` 等特性可禁用，并显式传入 `--disable` 参数关闭所有 `multi_agent*` 特性；探测按 CLI 二进制指纹和配置指纹缓存，探测失败或无法确认时拒绝派工，不静默降级。Antigravity 的 `swarm`、`teamwork`、`workflow`、`subagent` 等嵌套编排工具由 L0 策略直接拒绝；执行期发现违规工具事件或 Codex 内部协作项时，以 `policy_violation` 中止并记录审计与 trace。

## 权限模型

- **L0 策略**检查 Antigravity 和 DeepSeek 的工具与作用范围。已知只读工具、边界内文件编辑及明确允许的命令可通过。红带命令和越界写入直接拒绝。缺少可核实范围的请求默认拒绝。Antigravity 在返回 ACP 权限选项前等待裁决，并在收到工作树和 `/tmp` 之外的写入通知时取消会话。**Antigravity 当前没有可强制执行的只读文件系统沙箱**：ACP 的 `--sandbox` 帮助仅声明终端限制，未提供可验证的文件工具强制隔离；Fleet 依赖 L0 拦截与独立 worktree，部分 `write_file` 可能在通知前写入，取消无法回滚已发生的写入。主工作区不受影响，但审阅/只读用途必须在合并前检查 diff；详情页也会显示此限制。DS worker 在工具执行前等待裁决。
- **L1 自动审查**由 Codex CLI 负责。新会话默认传 `--approve-for-me`，配合 `workspace-write`。设置 `codex.autoReview: false` 后使用 `-s <sandbox>`。续跑使用 `-c` 设置 `sandbox_mode` 和 `approval_policy="never"`，仍受派工时记录的写权限和当前配置约束。
- **L2 judge**通过宿主 `llm` 服务审查范围可核实的灰区命令。关闭 judge 时拒绝灰区请求。不可用、超时或响应格式错误时，按 `judge.onUnavailable` 处理，默认拒绝。`cacheTtlMs: 0` 关闭缓存。启用缓存时最多保留 200 条，按策略修订号、工单、工具、命令或路径及工作目录区分。
- **L3 复核**由 Judge 在 L2 返回 `escalate` 时发起，包括 `judge.onUnavailable: escalate` 指定的错误升级。每次升级都通过宿主 `llm` 独立调用一次，只发送当前工具的结构化审查数据，不带 L2 结论、会话历史或工具。L3 不创建或归档 DSH 会话，不缓存裁决。禁用、取消、超时、服务不可用、响应无效或再次升级均拒绝。升级前和执行前会核对设置修订号，变化时拒绝并记录 `stale_verdict`。Gate 1 Verifier 仍独立执行验收。
- **L4 人工裁决**尚未实现。
- **嵌套编排默认关闭**：见上节“嵌套编排默认关闸”；Codex 内部多代理与 Antigravity 的 swarm/teamwork/workflow 工具不属于单票执行单元，M1 不提供开启开关。

策略与审查决定写入审计，含层级、原因、修订号及适用的耗时和缓存命中。ACP 返回允许选项或 DS 执行工具前会复查裁决使用的设置修订号。期间设置变更时拒绝本次调用并记录 `stale_verdict`。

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

同一仓库内，未填或留空 `context.ownedPaths` 的工单独占整仓。指定互不重叠的路径后，不同工作树可在并发上限内同时执行。共享配置默认只读，明确覆盖时独占整仓。冲突工单排队等待，不占槽位。详见[路径租约和范围检查](docs/VERIFIER.md#路径租约和范围检查)。

地区、认证或供应商限流错误（如 HTTP 429）可触发对应执行器熔断 10 分钟。Codex 返回模型不存在或不受支持时，当前工单失败并提示检查模型配置，其他 Codex 工单可继续派发。

正常关闭时，尚未启动的工单保留排队状态、代次和已接受的输入，重启后按保存的调度设置继续派发。运行中的工单按关闭流程停止。

进程中断后，确认旧进程退出或 PID 被复用才安全重排。仍在运行或身份无法核实时，工单进入待核查并保留 worktree 和执行占用。宿主启动和面板「重新核查」都可重新探测。确认退出后，Fleet 结束旧轮次并自动排队。仍存活或在 5 秒内无法确认时，面板保留阻塞状态并显示原因。缺少代次的旧工单按历史规则恢复，审计标记 `legacy`。续跑时应检查 `git status`、近期提交和已有 diff，再沿用原分支。达到尝试上限后可结算为 `failed`。

## 结果回传与补发队列

`ready`、`blocked`、`failed` 的结果以「【Agent Fleet】」开头的短消息回传到仍存在的发起根会话。默认 `deliver.mode: status` 只发送固定状态、短工单 ID、标题和「派工」入口，不携带执行器生成的摘要、问题或命令输出，避免把执行器文本当成用户指令。消息来源标记为 `dsh-fleet` 并带工单 ID 与代次，前端可区别于用户输入；DSH 的 `followup` 仍会开启一次模型回合，忙碌时排入下一轮。完整报告仍可在「派工」查看。等待、进度和取消无需发送通知。

`deliver.mode` 可选 `status`（默认）、`summary`（附带脱敏后的摘要/问题）和 `panel`（不向会话发送消息，仅保留面板与角标）。

报告和通知在同一 SQLite 事务保存，每轮只入队一次。投递器在启动时和每 5 秒检查队列，重启后继续处理待发通知，发送中的锁超过 60 秒可重新领取。临时失败依次等待 10、20、40、80 秒再试，第 5 次失败后停止。会话不存在、已删除或属于 worker 时停止回传。

队列采用至少一次（at-least-once）投递。DSH 已接受消息而 Fleet 尚未来得及记录成功时，重启可能重复提交，同一轮重试复用持久化的 `messageId` 供宿主去重。将 `deliver.enabled` 设为 `false` 并重启，可暂停队列及停止新增通知。

## 提示词覆盖

在 **Agent Fleet → 设置 → 提示词** 覆盖 `[边界]`、`[验证]` 或追加 `[团队约定]`。每段最多 4000 字符，边界中的 `{cwd}` 会替换成工单工作树路径。Fleet 生成的 `[任务]` 和 `[报告]` 以及报告 JSON 契约固定。覆盖在下一次执行启动时生效，当前轮继续使用启动时的版本。

每次保存覆盖时记录默认正文的指纹 `baseVersion`。升级后旧覆盖继续生效，面板标记「默认内容已更新」，可查看新默认，选择「使用新默认」或「保留我的文本」。保存、重置会增加 `revision`。提交时携带开始编辑时的 `expectedRevision`，并发编辑或过期 `baseVersion` 返回 409，面板保留草稿。详情显示模板、插件版本与覆盖修订号，历史代次可按 `runId` 查看 trace 的 `launch` 事件。

## 面板

- **待处理**是默认页，按待回答、待复查、待阅读和待核查分组，标签显示待处理总数。列表支持勾选当前页、全选当前页和批量标记已读；批量已读只清除待阅读，待复查和待回答仍保留。
- **工单**的状态默认是「进行中」，包括排队、运行和等待。可切换到单个状态或查看全部。「待处理」和「工单」都支持执行器筛选、按标题或摘要搜索和 10、20、50 条分页，切换标签时保留筛选和搜索。
- **设置**包含派工控制、模型默认值、提示词与审查设置。各组独立保存。
- 首次使用时可展开「如何派工」。筛选无结果时可清除筛选，页数超过一页时才显示分页控件。
- 在「待处理」或「工单」选中一项后，桌面在右侧显示详情。窗口宽度不超过 640px 时直接进入详情，可从顶部返回原列表，保留筛选、分页、滚动和键盘焦点。待答、重新核查和取消位于详情上方。「执行配置」显示该轮的模型、推理强度及各自来源。详情还可查看执行代次、进度、最新报告、最近 100 条审计、50 条 trace，以及最新通知的投递状态、失败计数和末次错误。全局面板和会话「派工」跟随 DSH 深浅色主题，交接时同时显示当前和原执行器。
- 三页顶部均显示负载和健康，正常时只显示绿点。通知投递终止、仍待补发且已失败至少三次、执行器不可用、熔断或排队超过 5 分钟均会触发告警。最多显示三条，投递告警优先。可点击执行器、熔断、排队和近期失败告警跳到「工单」并应用对应筛选。
- 控制、列表和所选详情每 3 秒刷新一次。可见面板每 30 秒读取健康数据，请求失败时保留上次结果。
- 会话顶栏「派工」只显示当前会话发起的工单，支持回答、重试、追加说明、标记已读和取消。「打开 Agent Fleet 面板」可进入全局视图。

Web 接口要求 loopback、同源及 `x-fleet-request: 1`。`GET /fleet/api/health` 提供 `status`、`checkedAt`、`executors`、`circuit`、`queue`、`pendingDeliveries`、`stuckDeliveries`、`droppedDeliveries` 及可选的 `lastFailure`。工单操作位于 `POST /fleet/api/tickets/:id/` 下，`answer` 接收 `{ attentionId, requestId, answer }`，`retry` 接收 `{ requestId }`，`input` 接收 `{ requestId, text }`，说明最多 4000 字符且须含非空白字符。重复提交相同请求返回首次接受的代次，重启后仍然有效。请求 ID 冲突或当前状态不允许返回 409，未知工单或问题返回 404，非法请求体返回 400。

`GET /fleet/api/tickets/:id` 返回最新报告和独立的字符串 `reportId`，无报告时两者均为 `null`。`report.runId` 和 `report.generation` 标识生成报告的执行轮次。续跑中新报告尚未生成时，详情仍显示上一轮报告及其代次。历史报告的两个字段为 `null`，面板显示「未知」。详情中的 `delivery` 是该工单最新的投递记录，无记录时为 `null`。`POST /fleet/api/tickets/:id/read` 接收 `{ reportId }`，可重复确认同一份仍为最新的报告。报告已更新时返回 409 并保留已读位置。`POST /fleet/api/batch/read` 接收 `{ ticketIds }`（1–100，服务端去重），返回 `{ read, missing }`；不存在的 ID 不影响其他工单。

`POST /fleet/api/tickets/:id/recheck` 无需请求体。它核查无待答问题的 blocked 工单中未结束的恢复轮次，返回 200 和 `{ state, probe, reason }`。`state` 为 `queued` 表示已接受重排，为 `blocked` 表示仍待核查。状态或当前执行绑定冲突时返回 409。重排时同步入队出错会返回 500。入队出错的工单会保存失败报告，可在详情点击「重试」。

启动恢复期间，`POST /fleet/api/tickets/:id/cancel` 也可取消已保存到 SQLite 且尚未绑定执行轮次的 `queued` 工单，返回 `{ cancelled: true }`。启动装载队列时会跳过已取消的工单。

HTTP 409 和 500 响应包含稳定的 `code` 与 `ticketId`，无工单上下文时 `ticketId` 为 `null`。可用工单 ID 查看 trace，错误事件会记录错误码、运行 ID 和代次。

### Agent 集群

会话标题工具区的「Agent 集群」在收起时显示当前会话的工单总数，展开后在列表顶部显示已展示数与总数。预览最多 50 张，先选取活跃和待处理工单，再在同一优先级内按更新时间排序。窄屏优先保留工单标题和状态文字。展开时占满标题区的独立一行，为正文和输入区留出空间。720px 起，左侧选择工单，右侧查看内联详情。列表和详情可独立滚动，也可通过「在右侧栏打开」在 DSH 右栏查看。详情中的「打开派工台」按工单 ID 打开对应详情。小于 720px 时，单列显示列表或详情，通过「返回集群」回到列表。

列表支持上下方向键。桌面随焦点更新详情，窄屏按 Enter 打开详情。按 Esc 或点击关闭按钮可收起面板并将焦点还给集群入口。

模型优先显示 DSH 会话记录的模型，读不到时标为「Fleet 执行默认」。在 Linux 上，当前 DSH 进程树中的 `codex exec` 和 `agy` 运行计入「外部运行」；macOS 没有 `/proc`，该扫描返回 `unsupported`，集群显示「外部 ?」，不影响派工与工单统计。排除 Fleet 执行进程及其子树和 `agy models`、`codex debug models`、`agy -p /usage` 等管理命令。所有会话共享总数，展开集群可查看各 CLI 数量。

`GET /fleet/api/external` 使用相同的访问校验，返回 `{count, byKind, checkedAt, state, error?}`。`checkedAt` 是最近一次探测完成的 Unix 毫秒时间戳。`state` 为 `ok` 时可以使用计数。平台不支持时返回 `unsupported`，扫描失败时返回 `unavailable`，集群均显示「外部 ?」。计数每 3 秒刷新，浏览器页面隐藏时暂停轮询。


### 侧栏额度

DSH 侧栏底部显示 Codex 和 Antigravity 的最低窗口剩余比例，以及 DeepSeek 的首个币种余额。点击可查看各窗口的重置时间和全部币种。剩余低于 10% 时标为低额度。窄侧栏保留低额度文字与比例，强制配色下以文字和轮廓提示。

- **Codex** 从 `~/.codex/auth.json` 读取 ChatGPT 登录所需字段，向 ChatGPT 查询套餐、额度窗口和点数。登录过期后在 Codex CLI 重新登录，Fleet 无自动续期操作。[脱敏响应示例](https://github.com/openai/codex/issues/49349)
- **Antigravity** 通过 `PATH` 中的 `agy -p /usage` 查询 Gemini 与 Claude + GPT 的额度，要求 agy 1.1.11 或更高版本。macOS 上该命令约需 7 秒，探测超时因此为 20 秒。[Orca 用量说明](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/agents/usage-tracking.mdx)
- **DeepSeek** 优先使用 Web 进程的 `DEEPSEEK_API_KEY` 环境变量，其次匹配 `${DSH_HOME:-$HOME/.dsh}/fleet-secrets.env` 中的 `DEEPSEEK_API_KEY=...` 行，查询余额。没有配置 key 时侧栏显示「未配置」。[DeepSeek 余额接口](https://api-docs.deepseek.com/zh-cn/api/get-user-balance/)

`GET /fleet/api/quota` 使用与面板相同的 loopback、同源和请求头校验。各执行器独立探测，内存缓存为 5 分钟，失败和登录过期缓存为 1 分钟。弹窗按来源显示状态、检测时间和错误。「刷新」通过同源 POST 强制重探测，单个来源每 15 秒最多接受一次手动重探测，并发请求共用进行中的探测。Fleet 额度探测只使用上述凭据来源，响应和日志仅使用筛选后的额度数据与固定的状态描述。


### 模型默认值

模型和推理强度分别按 **单次派工 > 会话设置 > 面板默认 > Cordis 配置** 取值。Antigravity 只接受模型设置。

面板「模型默认值」和「本会话模型」优先显示执行器提供的完整目录，支持按显示名或模型 ID 搜索。已知模型档位时，只列出它支持的档位。「继承」显示实际档位，并标出不兼容的值。更换模型遇到档位不兼容时，面板清除显式档位并回到继承。继承档位仍不兼容时，需选择可用档位后保存。保存前，面板会标出不兼容的组合和可用档位。Antigravity 只显示模型。模型菜单在输入框下方展开，支持方向键、Enter 与 Esc。「使用说明」可按需展开。

目录不可用时，继续提供最多 8 个建议，来源依次为 Cordis 配置、面板默认值、已保存的会话设置及最近 100 条已启动记录。没有这些来源时使用该执行器的内置建议。可以手输模型 ID。目录缺失、模型未收录或档位未知时，可以使用 Fleet 支持的档位。

Fleet 在派工、回答后续跑、重试及恢复重新启动前，校验 Codex 和 DeepSeek 最终生效的模型与档位。已知组合不兼容时，工单以模型配置错误结算。摘要列出模型、档位、各自来源和可用档位。该错误发生在本轮执行器启动前，且只影响当前工单。

在会话顶栏打开「派工」，展开「本会话模型」即可编辑三个执行器的会话默认值。留空模型或将推理强度选为「继承」会使用面板默认值，面板也留空时沿用 Cordis 配置。点击「恢复默认」清除该会话的所有覆盖。保存后会显示每个字段的当前来源。面板和会话模型设置遇到修订号冲突时会在设置区提示，点击「加载最新值」会清除该组本地草稿并载入最新修订号，之后可继续保存或恢复默认。

设置在该会话的下一次执行启动时生效，已经启动的轮次保留当时的执行配置。重试、追加说明和续跑沿用该票的单次覆盖。显式开启自动交接后，Codex 交接到 Antigravity 时，使用会话或面板为 Antigravity 设置的值，最后回退到 Cordis 配置。每轮的实际值和来源可在工单详情查看。

`GET /fleet/api/models` 返回 `{settings, defaults, effective, revision, suggestions, catalog, catalogStatus}`。`defaults` 来自 Cordis，`effective` 包含生效值和来源，`suggestions` 保留 `codex`、`agy`、`ds` 三组模型 ID 数组。`catalog` 按同样的来源分组，每项包含 `{id, name, efforts?}`。

目录分别从 Codex CLI、Antigravity CLI 和宿主 `ds.provider` 读取。各来源成功后缓存 10 分钟，探测最多等待 30 秒（macOS 上 `codex debug models` 约 5 秒、`agy models` 约 7–12 秒，受网络影响）。失败时保留该来源最近一次成功的目录，60 秒后按需重试。`catalogStatus` 按来源返回 `{state, updatedAt, error?}`。`ok` 表示上次探测成功，`stale` 表示探测失败但仍使用缓存，`error` 表示尚无成功结果。`updatedAt` 是上次成功的 Unix 毫秒时间戳，尚无成功结果时为 `null`。面板与会话设置均显示来源状态，历史建议和手动填写仍可使用。

`POST /fleet/api/models` 合并提交的字段，例如 `{codex: {model: "example-model", effort: "low"}, expectedRevision: 0}`。传空字符串或 `null` 可清空字段，传 `{codex: null}` 可恢复整组。保存增加修订号，`expectedRevision` 与当前值冲突时返回 409。

会话接口 `GET /fleet/api/session/models?session=<id>` 返回 `{settings, effective, revision, panel, defaults, suggestions, catalog}`，与面板共用目录。`POST /fleet/api/session/models` 接收 `{session, codex?, agy?, ds?, expectedRevision?}`，清除字段和组的语义与面板接口一致。`POST /fleet/api/session/models/reset?session=<id>` 清除该会话全部覆盖，可携带 `{expectedRevision}`。保存或重置时修订号冲突返回 409。

## 配置参考

[完整配置](examples/fleet.config.yml)与[最小配置](examples/cordis.patch.yml)均可合入 profile 的 `cordis.patch.yml`。表中列出常用字段及其默认值。

| 字段 | 含义与默认值 |
| --- | --- |
| `stateDir` | 绝对路径，默认 `~/.dsh/fleet`，可由 `DSH_FLEET_STATE_DIR` 覆盖。SQLite 数据库（WAL）、worktree、报告产物和 trace 均放于此。 |
| `maxConcurrent` / `pools` | 全局上限为 4，`codex`、`agy`、`ds` 各为 2。面板修改的上限在 SQLite 中持久化。 |
| `schedule.repoConcurrency` | 默认 `0`，保持原队列顺序；正数启用按仓库轮转和每仓库并发上限，仓库内按 FIFO 选取，跳过等待路径租约的工单。 |
| `team.approvalHashes` | 宿主预批准文件的 SHA-256 字符串数组。缺省时不允许新建静态团队，已批准的运行可继续恢复。 |
| `team.enabled` / `team.maxConcurrency` | 团队账本默认关闭。每个团队的执行并发上限为 1 或 2，默认 2。v1 的等待尝试仍占用名额，静态团队等待验收不占执行名额。单票调度上限保持不变。 |
| `maxDurationMs` / `timeoutMs` / `baseRef` | `maxDurationMs` 优先，旧配置别名 `timeoutMs` 仍兼容；Codex 和 DeepSeek 单轮总时限默认 `1800000` ms。显式配置 `maxDurationMs` 时也统一覆盖 Agy 的默认 `900000` ms。新工作树基准默认 `HEAD`。 |
| `idleTimeoutMs` | 默认 `600000` ms（10 分钟，达到一半 5 分钟时记录 `idle_warning`）。只有结构化工具事件、实际文件差异变化和合法状态推进重置；普通 stdout/重复消息/相同进度摘要不重置。 |
| `verification.isolation` | 单票 Gate 0 默认 `bwrap`，要求 Linux 和可用的 `/usr/bin/bwrap`。仅宿主可显式设为 `host`，详见[单票验证隔离](#单票验证隔离)。 |
| `verification` | `enabled` 默认 `true`；`allowedCommands` 为安全测试/检查白名单；单条超时默认 `300000` ms，输出上限 `65536` 字节，最多 5 条。宿主实际执行的测试才计入 Gate 0；worker 额外自报的命令列为 `unverifiedCommands`，不算失败。 |
| `review` | 默认启用，`agentPreset` 默认 `minimal`（只读），超时 180000 ms，`maxReworks` 默认 2。`requireCrossFamily` 默认 `true`，仅非生产调试可按[审查配置](docs/VERIFIER.md)显式降级。 |
| `budget` | `maxTicketTokens` 默认 `0`（不限制），`lowQuotaPercent` 默认 `10`，`pauseOnLowQuota` 默认 `false`（仅告警）。 |
| `fallback` | 默认关闭。只有显式配置 `fallback: { enabled: true }` 才允许 `codex` → `agy` 单次交接。旧字段 `from: codex` 和 `to: agy` 仍兼容。开关不影响同一执行器的续跑、会话恢复和瞬态重试。适用于可写工单的瞬态故障重试耗尽、供应商错误或已确认旧进程退出的超时。模型配置错误、`plan`、只读、未知 CLI 错误、取消、策略拒绝、无效报告、任务失败、熔断拦截及其它续跑失败均不会交接。目标使用原工作树、重新计数，受目标执行器的池及暂停设置约束。 |
| `deliver.enabled` / `deliver.mode` | `enabled` 默认 `true`，控制结果回传及补发队列。`mode` 默认 `status`（固定状态 + 短 ID + 入口），可选 `summary`（附带脱敏摘要）或 `panel`（仅面板，不发送会话消息）。 |
| `codex` | `model` 默认由 CLI 选择。 `effort` 默认 `medium`，可选 `low`、`medium`、`high`、`xhigh`、`max`、`ultra`。 `sandbox` 支持 `workspace-write`（默认）与 `read-only`。使用只读时同时设置 `autoReview: false`，其默认值为 `true`。 |
| `agy` | `model: gemini-4-neon-high`，`timeoutMs: 900000`。 |
| `ds` | `provider: deepseek-account`，`model: deepseek-flash`，`reasoningEffort: high`。推理档位支持 `low`、`medium`、`high`、`xhigh`、`max`、`ultra`，具体档位取决于模型。 |
| `judge` | 默认启用，使用 `deepseek-account` / `deepseek-flash`，超时 `3000` ms，缓存 `600000` ms，`onUnavailable: deny`（也可选 `escalate`）。 `l3.enabled` 默认为 `true`，`l3.timeoutMs: 15000`。L3 默认继承当前 L2 路由，可在部署配置中分别覆盖 `judge.l3.provider`、`judge.l3.model`。旧 profile 的 `onUnavailable: allow` 需改为支持的值，SQLite 中旧的 `allow` 会在启动时迁移为 `deny`。 |

审查设置在 SQLite 中持久化，保存后用于后续裁决。「恢复默认」清除覆盖并使用 profile 配置。保存或恢复均增加 `fleet.judge` 修订号，同时记录变更前后的生效值。

Worktree 位于 `<stateDir>/work/<ticketId>`，分支为 `fleet/<slug>-<short-id>`，结束或取消后仍保留。每个代次的 `diff` 产物保存 `git status --porcelain` 和 `git diff --stat`，已提交改动可从工作树的分支历史查看。结构化 trace 追加到 `<stateDir>/traces/<ticketId>.jsonl`。派工及首次排队的 `attempt` 为 0，执行尝试从 1 开始，每个执行事件关联相应 `runId`。交接原子结束并绑定执行代次，迟到的事件或结果记为 `stale_result`。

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
    "teamId": "docs-01", "repo": "/srv/project", "maxConcurrency": 1, "totalBudgetTokens": 60000,
    "tasks": [{
      "taskKey": "doc", "title": "文档", "brief": "校对安装说明", "ownedPaths": ["README.md"],
      "executor": "codex", "model": "gpt-5", "effort": "medium", "dependsOn": [], "budgetTokens": 50000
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
- 两级预算均为正整数。任务成功、再次派发和集成判定前，宿主按运行累计所有尝试的已知用量，包括失败、返工、Verifier、通知和部分计数的已知下限。单任务超过预算或团队达到总预算时停止派发并取消未完成任务。任务恰好用满可完成，不能再重试或返工。末票触线也会止损。
- 团队终态以决策时已入库的用量为准。此后账本和 `fleet_wait` 的结算快照不变，`fleet_team_report` 的 `knownTokens` 反映查询时的已知下限，`lateUsage` 为终态后各尝试新增的已知量，已含在 `knownTokens` 中。缺测保留为 `null`。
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

**SQLite v15 与旧账本导入**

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

`standard`、`ptc` 和 `minimal` 的 Web 根会话默认注册十个 Fleet 工具。DS worker 会自动选择未挂载 `tool-registry-ptc` 的原生工具预设（优先 `standard`）：Fleet 的 L0 检查在每次工具调用前执行，而任意 `run_code` 程序都能通过 Node API 绕过它，因此 worker 不能运行在 PTC 预设下。若 profile 没有原生预设，worker 仍按 PTC 受限模式运行，只能使用单次 SDK 调用形式的 `run_code`。`minimal` 关闭原生 `read`、`write` 和 `edit`，依赖这些能力的 DS worker 任务应使用 `standard`。真实验收记录见 [docs/PRESETS.md](docs/PRESETS.md) 与 [CHANGELOG](CHANGELOG.md)。

## 平台支持

Linux 和 macOS 均可运行插件，构建目标为 Node.js 24。默认单票 Gate 0 和团队集成需要 Linux Bubblewrap。macOS 如需运行单票验证命令，须由宿主显式选择上述 `host` 模式。

- 进程存活判定在 Linux 读取 `/proc/<pid>/stat`，在 macOS 读取内核启动时间加 `ps -o lstart=` 的起始时间标记。DSH 重启后仍能识别同一轮次的进程，进程消失或被复用时释放工单。
- 可写的临时目录在 Linux 为 `/tmp`，在 macOS 同时接受 `/tmp` 与 `TMPDIR`。
- 外部运行扫描仅支持 Linux；macOS 上该入口返回 `unsupported`。
- 启动器从 Finder 启动时 `PATH` 可能缺少 `~/.local/bin`、Homebrew 等目录。确认 `codex`、`agy`、`git` 在 DSH 进程的 `PATH` 中，否则健康检查显示对应执行器不可用。

## 常见问题

- **插件未显示**。确认 tgz 装入正在使用的 profile，该 profile 的 Fleet 条目有可写的绝对 `stateDir`。修改后重启 DSH Web，并打开进程打印的 loopback 地址。
- **会话「派工」与其它插件重复或缺失**。Fleet 使用独立的会话视图 ID，与 dsh-context 共存。旧客户端仍有冲突时，确认已加载当前版本并重启 Web，再重新打开页面。
- **Codex 无法恢复原会话**。CLI 明确报告会话丢失、不可恢复或续跑协议不支持时，调度器在原工作树开新会话，审计与 trace 记录 `resume_fallback`。其它续跑错误按各自原因处理。
- **Antigravity 工具被拒绝**。检查工具名、路径与命令，查看 L0 审计及后续 Judge 的 L2/L3 裁决。灰区调用需要可核实的范围，judge 无法裁决时默认拒绝。
- **DeepSeek worker 不可用或无输出**。确认 profile 提供 `sessionController` 并有可用的模型配置和登录。无 assistant 输出时查看 `ds_no_output` 的会话事件统计。Headless profile 也需要同一服务才能创建 worker。
- **健康状态更新较慢**。版本探测单个命令最长 2 秒，服务端缓存 60 秒，面板每 30 秒轮询。变更可能要约 90 秒才显示。Codex 和 Antigravity 探测 CLI 版本，DeepSeek 检查宿主 `sessionController` 并显示 DSH 版本。这些信号反映 CLI 或服务存在情况。

## SQLite 升级与回滚

1. 升级前停止使用该 `stateDir` 的 DSH 实例，再用新版插件启动。首次启动会把 WAL 刷入主库，在同目录生成 `fleet.sqlite.bak-v<旧 schema 版本>`，然后逐级迁移。当前版本使用 schema 15，早期无版本标记的数据库按 schema 0 处理。启动失败时可根据错误中的版本和备份路径定位，迁移事务失败会回滚。
2. 回滚前停止 DSH。先将当前的 `fleet.sqlite` 和现存的 `fleet.sqlite-wal`、`fleet.sqlite-shm` 一并移到另一个目录留存；将与旧插件版本对应的升级前备份**复制**为原位置的 `fleet.sqlite`，再用旧插件启动。
3. 检查工单和近期报告。恢复的数据库停在备份创建时点，备份后写入的数据仍在第二步留存的数据库文件中。详见[数据库迁移设计](docs/design.md#sqlite-schema-升级)。

## 开发与验收

维护单票与团队行为时，沿用三个入口。每个运行时只创建一个调度器，工单与团队共用同一 SQLite 连接。

- [FleetRuntime](src/app/runtime.ts) 组装宿主服务。单票和团队共用[工作树双遍取证](src/worktree/evidence.ts)与[证据绑定](src/app/evidence-binding.ts)。团队按缓存重建摘要，[团队门禁](src/team/verification.ts)另行校验必选检查和独立审查回执。
- [Scheduler](src/app/scheduler.ts) 负责队列、并发和取消。[执行与结算](src/app/scheduler-execution.ts)在同一任务上处理重试及显式启用的交接，等待重新准入时保留路径租约。
- [TicketStore](src/store/db.ts) 通过[运行与租约](src/store/runs.ts)及[记录与事务](src/store/records.ts)操作同一账本。[成本汇总](src/store/cost.ts)保留两种预算口径。单票按步骤优先使用已报总数，团队逐次取总数与已知分项之和的较大值，并计入验收、通知等用量。缺测与实测零值分开记录。

```sh
pnpm check
RUN_E2E=1 RUN_E2E_AGY=1 pnpm check
```

`pnpm check` 做类型检查、Vitest 和构建。两个环境变量分别打开 Codex（含 resume）与 Antigravity（含 ACP permission gate）的真实 CLI 用例。运行前确认 CLI 登录、可用模型及额度。需要单独执行时，分别用 `RUN_E2E=1 pnpm test tests/e2e.test.ts tests/resume-e2e.test.ts` 和 `RUN_E2E_AGY=1 pnpm test tests/agy-e2e.test.ts tests/agy-gate-e2e.test.ts`。设置 `FLEET_E2E_CODEX_MODEL` 可让 Codex 新建与续跑用例显式指定测试模型。

[GitHub Actions CI](.github/workflows/ci.yml) 在推送和 PR 时使用 Node 24 与 pnpm 11，按锁文件缓存 pnpm store，并运行冻结安装、`pnpm check` 与 `pnpm build`。真实 CLI E2E 由上述环境变量单独启用。CI 使用 [pnpm 安装与缓存 action](https://github.com/pnpm/action-setup)。

验证安装时，把 `DSH_HOME` 指向新建的隔离目录，在这个环境中按快速开始安装本地 tgz，使用独立 `stateDir` 并选用空闲的 loopback 端口。用 Playwright 打开终端打印的地址，从侧栏打开 **Agent Fleet**，检查空列表、收起的详情和隔离 profile 中实际安装的插件版本。

## 工具与报告参考

默认十个工具仅向有会话 header、无 `parentSession` 且 `origin` 不是 `subagent` 的用户根会话注册。缺少 header 时会等待后续创建事件。Fleet 给匹配的 DS worker 绑定工具策略，禁用 Gate 1 Verifier 的工具。

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `fleet_delegate` | `{kind: 'codex' \| 'agy' \| 'ds', mode?: 'plan' \| 'implement', brief, repo, title?, note?, context?, model?, effort?}` | `{ticketId}`。默认 `implement`。`plan` 仅支持 Codex，并以只读方式产出方案。`repo` 是已提交基准的 Git 仓库绝对路径，`brief` 原样交给执行器，`context` 是结构化交接快照，`note` 写入审计。`model` 为最多 120 字符的非空白文本。`effort` 可选 `low`、`medium`、`high`、`xhigh`、`max`、`ultra`。Codex 和 DeepSeek 透传所选值，Antigravity 忽略它并记一条 trace 告警。非法参数返回工具错误。 |
| `fleet_status` | `{ticketId?, needs?: true}` | 指定 ID 返回 `{tickets}`。省略 ID 返回 `{tickets, total}`，默认最多 50 条，`needs: true` 按待处理优先级最多列出 50 条。摘要优先显示本代次进度，其次是最新报告。 |
| `fleet_control` | `{paused?, maxConcurrent?, pools?: {codex?, agy?, ds?}}` | `{paused, limits, load}`。空对象读取状态，提供字段时立即更新。 |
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

checks 由 root/Challenger 提供、宿主执行，不进入 worker 提示词。任一 check 失败或未执行都不能 `passed`。返工带 `expectedEvidenceDigest` 和幂等 `requestId`，同一工单最多两次且防重复 findings。流程见 [docs/VERIFIER.md](docs/VERIFIER.md)，评测矩阵见 [docs/EVAL-stage1.md](docs/EVAL-stage1.md)。

所有变更类型的 Verifier 输入都省略通过项的输出原文，同一命令的相同通过结果只发一份详情。未通过项保留诊断，`fleet_evidence` 和宿主门禁不变。离线字节测量与原门槛见 [M25-COST](evals/stage1/formal/M25-COST.md)。[rev2 真实复测](evals/stage1/formal/M25-REV2-RESULTS.md)维持 No-Go，1.5× 门禁暂缓。

[M5 离线指标](evals/stage1/formal/M5-METRICS.md)按最终成功次数分摊全组成本，分列执行、编排审查、返工与缺测。用 `node evals/stage1/formal/m5-metrics.mjs --summary <批次目录>` 查看摘要。仅有旧 status 时保留原对照。

M2.5 观测器收到根会话事件后才打开评测 SQLite。启动失败、无会话、根进程中断分别查看 `launch_failed` / `root_start_failed`、`no_root_session`、`root_failed`。正常结束后最多再等约 1 秒补读匹配的会话日志。模型取实际 `request/header`，用量优先取 `step_end`，只用已结束且计量完整的日志步骤补缺。仍缺测则记录 `missing_root_model` 或 `missing_root_usage`，未知值保持 `null`。观测异常可查 `diagnostic` 的阶段和错误码。

rev2 样本 096（01/r1/C）的事件文件为空，会话目录为空，SQLite 无工单，进程收到 SIGTERM。原 runner 在没有会话时也会追加模型缺测，并吞掉了最初的观测异常。现场残留回滚日志，离线排他锁可复现启动期读取失败，具体异常码无法从旧记录确认。保留原批次和成本口径。

源码仓库另有 [Stage 1 固定报告回放与版本绑定](evals/stage1/EVAL-INJECTION.md)，仅限评测，禁止用于普通工单。

执行器最终消息只输出一个 JSON 对象。`summary` 最多 400 字符。新 `blocked` 报告须给出 `question: {text, options?}`，其余填 `null`，旧缺问题报告标记 `legacy: true`。`next` 给出后续建议，无建议填 `null`。

- 实现报告的 `state` 为 `ready`、`waiting`、`blocked`、`failed` 或 `dropped`。`tests` 只列实际执行的 `{command, exitCode}`，无测试填 `null`。
- 规划报告的 `state` 为 `ready`、`blocked` 或 `failed`。`plan` 包含 `goal`、`steps`、`files`、`risks` 和 `verification`，其中 `verification` 是拟执行的验收方法。

### M5 试点宿主执行器

2026-12-17 的 [M5-C2-v5 历史结果](evals/stage1/formal/M5-C2-RESULTS.md)只对应[冻结协议](evals/stage1/formal/M5-PILOT.md)的被测提交 `54c3ebe` 与协议摘要 `48ebb050…`。本次默认行为变更未纳入该批次。以下执行说明仅适用于冻结版本，v1 至 v5 均已封存，禁止续跑、覆盖或重新判分。

Linux、可嵌套 bwrap、Node 24+、同一 Node 工具链下的 pnpm、DSH 和 Codex CLI、锁定依赖及 `pnpm build` 产物就绪后，在源码根目录运行以下**离线预检**。它断网使用空凭据，核实三组构建、隔离、空根会话的创建与续用、工具执行前拦截、单票阻塞等待及临时审批，输出 `singleWait: true`、`modelCalls: 0`。

```sh
runner=evals/stage1/formal/m5-pilot-runner.mjs
node --import ./tests/support/register-ts.mjs "$runner" --preflight
```

**以下每条 `--slot` 都会启动真实模型。** 宿主先单独留存绑定摘要、版本、账户、范围和预算的批次签字。执行器不核验外部签字。首次使用仓库外全新的私有目录，每次只选对应一行，检查结果后按顺序继续。每位独立建库和 profile，只读挂载本机 DSH 和 Codex 登录文件。团队审批绑定刚创建的 sessionId 和部署哈希，沿用 `fleet_wait`。单票关闭团队，仅用 `bash` 执行 `node m25-wait.mjs <ticketId>` 等待。

```sh
out="$HOME/.local/state/dsh-fleet-evals/M5-C2-v5"
node --import ./tests/support/register-ts.mjs "$runner" --slot single --out "$out"
node --import ./tests/support/register-ts.mjs "$runner" --slot serial --out "$out"
node --import ./tests/support/register-ts.mjs "$runner" --slot dual --out "$out"
node --import ./tests/support/register-ts.mjs "$runner" --report --out "$out"
```

每位上限 45 分钟和 120 万 token，整批含间隔共 3 小时和 360 万 token。迟报可越线。停止时向 runner 发送 SIGTERM，等待落盘。退出 2 表示中断，1 表示拒绝或异常，0 只表示流程完成。已占位目录禁止重跑，强杀后保留预约和现场。

**质量与成本分别判定。** 仅 DSH 丢弃的 `assistant/attempt` 缺 usage 且其余计量、身份、协议与验收全部通过时，可记录 `state=finished`、`success=true`。此时 `unmeteredAttempts>0`、`meteringComplete=false`、`tokens=null`，`knownTokens` 仅为下限。预算按 120 万与已知下限的较大值预留，未触线且预算允许时可继续下一位。已有 usage 的重试照常计费。已提交的 `assistant/message` 缺 usage、步骤缺测或用量无法核对仍以 `missing_telemetry` 中断并暂停批次。

逐位结果在 `results/001.json` 至 `003.json`，原始会话、审批、DB 与证据留在私有批次目录。仅分享 `--report` 每次新建的聚合 JSON 和 Markdown。报告中 ≥ 表示已知下限，计量不完整时无法判定完整 token 成本或相关比值。双并发峰值未达 2 时不判定加速。旧 1.5× 门禁、团队默认关闭与 Agy 禁用约束不变。
