# dsh-fleet

dsh-fleet 是 DeepSeek Harness（DSH）`0.3.0-rc.1` 的派工插件。它让 DSH 根会话把任务交给 Codex、Grok、DeepSeek 或显式启用的 Antigravity，在独立 Git worktree 中执行。
适合希望由一个会话协调多个执行器、跟踪工单并收集报告和 Git 变更摘要的开发者。

## 快速开始

1. 准备 Node.js 24、pnpm 11 和 Git。桌面版需要 DSH `0.3.0-rc.1` 或更高的 `0.3.x`；命令行版运行 `npm install -g @deepseek-ai/dsh@0.3.0-rc.1`。从将要启动 DSH 的终端确认 `dsh --version`，并确认所用的 `codex`、`grok` 或 `agy` 在 `PATH` 中且已完成各自的登录。首次使用 DSH 根会话时，还需在 Web 界面登录有可用模型额度的 DeepSeek 账户，或配置该会话可用的模型。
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
5. 在 Web 根会话中给助手发送一条包含执行器和 Git 仓库绝对路径的请求。例如，把路径换成已至少有一次提交的测试仓库，然后发送：「用 `fleet_delegate` 将查看 README 并摘要的任务派给已登录的 Codex，仓库是 `/absolute/path/to/repo`，返回工单 ID。」在侧边栏 **Agent Fleet → 工单 → 全部** 查看结果，也可在右侧栏「派工」标签查看本会话工单。无 Web 时可让助手调用 `fleet_status` 和 `fleet_collect`。

## 核心工具与审批

默认向用户根会话注册十二个工具。完整参数与返回值见[工具参考](docs/OPERATOR.md#工具与报告参考)。

| 操作 | 工具 |
| --- | --- |
| 派工、查询、查看待决事项、收取报告 | `fleet_delegate`、`fleet_status`、`fleet_pending`、`fleet_collect` |
| 回答、暂停或调整并发、取消 | `fleet_answer`、`fleet_control`、`fleet_cancel` |
| 查事件、取证、记录审查、自动验证 | `fleet_trace`、`fleet_evidence`、`fleet_review`、`fleet_verify` |
| 只读分段读取证据补丁 | `fleet_evidence_file` |

`fleet_delegate` 可带可选的 `requestId`：同一会话、同一 `requestId` 和相同规范化输入返回原 `ticketId`；复用该 ID 但输入不同返回 409 `request_conflict`。`fleet_cancel` 可带 `expectedGeneration` / `expectedRunId` / `requestId`，只取消调用方看到的代次，过期目标不会误取消新运行。`fleet_evidence_file` 不传 `path` 时返回文件与行数清单，传 `path` + `offset` / `limit` 读取该文件补丁的逐行分页；传入 `fleet_evidence` 返回的 `expectedEvidenceDigest` 可以拒绝漂移，它不运行宿主命令或模型。

用 `fleet_status({needs: true})` 找到 `stage: "attention"` 的工单，再用 `fleet_collect` 读取问题和 `attentionId`。授权由用户决定，根会话只能通过 `fleet_answer` 转交用户明确给出的答案，worker 和 Verifier 不能自行授权。每次新回答使用唯一的 `requestId`。重试时原样提交全部参数可取回首次成功的代次，不会重复排队。复用请求 ID 更换工单、问题或答案，或对已失效、已回答的问题发起新请求，均返回 409。

也可以用 `fleet_pending({})` 或同源 `GET /fleet/api/pending?session=...` 查看[本会话待决事项](docs/OPERATOR.md#统一待决事项)。待回答、失败未确认、就绪报告未读和待核查的阻塞工单一起按最旧优先列出。读取不标记已读，动作提示仅用于导航。团队审批仍由宿主签发并核验一次性回执。

`ready` 表示实现者已提交结果。可调用 `fleet_verify` 自动取证并委托独立只读 Verifier，或手动调用 `fleet_evidence` 和 `fleet_review`。两条路径均检查增量反作弊信号和实际模型家族。高置信发现阻断通过，中置信发现交审查者复核。生产验收须核对当前代次与证据，并要求 `productionAccepted: true`。调试降级和缺少模型证明的旧记录均不计入。

## 安全与配置

- Grok 默认启用。请先在宿主机登录 Grok Build CLI，确保 DSH 的 `PATH` 可找到 `grok`。示例请求「用 `fleet_delegate`，指定 `kind="grok"`、`mode="plan"`、`repo="/absolute/path/to/repo"`，只读规划 README 更新」。实施工单使用独立 worktree 和 Grok 的 `workspace` 沙箱，规划使用 `read-only`。CLI 使用 `bypassPermissions`，禁用网络搜索、子代理和记忆。Fleet 不读取 Grok 登录文件内容。额度面板通过 Grok Build 的 `/usage` 展示剩余比例，探测要求和限制见[操作手册](docs/OPERATOR.md#grok-额度)。
- `pools.grok` 默认 2，`grok.model` 留空时使用 CLI 默认模型，`grok.effort` 默认为 `high`，可选 `low`、`medium`、`high`、`xhigh`。派工台支持全局和会话覆盖。健康检查只查询版本，模型列表来自 `grok models`。长时间无输出且工作树无变化时可能触发空闲超时。
- [配置示例](examples/fleet.config.yml)列出模型、并发与验证选项。Antigravity（Agy）默认禁用。要直接派工，在 Fleet 部署配置中设置 `agy: { enabled: true }`。旧配置的 `agy.model`、`agy.timeoutMs` 和 `pools.agy` 仍可解析，均不会启用适配器。Codex → Agy 自动交接还需单独设置 `fallback: { enabled: true }`，默认关闭。Agy 无强制只读文件系统沙箱，独立 worktree 和路径租约不能替代权限隔离。
- 单票 Gate 0 默认使用 Linux Bubblewrap，隔离失败即报错。显式选择宿主执行会以宿主账号运行代码，详见[隔离要求](docs/OPERATOR.md#单票验证隔离)。
- 请在合并前自行核对 diff 和验收记录。Fleet 不自动合并或推送。

### 团队账本与静态派发

团队默认关闭。启用后新建团队需要宿主预批准的静态计划，见[审批与恢复](docs/OPERATOR.md#团队账本与静态派发)。静态计划支持 Codex、Grok 和 DeepSeek。Agy 还需要启用 bwrap 隔离。

订阅制建议成果优先。单票默认不限 token，低配额默认不自动暂停。静态计划保留 `"totalBudgetTokens": null` 和每个任务的 `"budgetTokens": null` 即可不设上限，按量 API 可分层设置正整数上限。计量缺口单独展示，不阻断生产验收。

DSH 0.3.0-rc.3 的 `dsh-agent-team` 为共享检出目录的子代理提供任务板和任务归属更新。Fleet 静态团队还要协调独立工作树、路径租约、审批、恢复和验收。审批回执、建队与工单尝试绑定依赖同一 SQLite 事务（当前 schema v17，自动迁移旧数据库），变更通知在提交后发布，旧 v1/v2 账本只读导入。

暂不拆出 `dsh-fleet-team`。后续可把 Foreman 的启动、等待、报告和取消作为可选接口，核心保留事务、调度与证据校验。M6 讨论室后续按独立插件或脚本推进，本阶段不创建 `dsh-discussion-room`，也不接入核心审批和租约。

### 升级到 P2-B

请先阅读[旧配置处理](docs/OPERATOR.md#升级到-p2-b)和[数据库备份与回滚](docs/OPERATOR.md#sqlite-升级与回滚)。

## 验证与文档

- `pnpm check` 执行类型检查、核心单测和构建。真实 CLI E2E 默认跳过。
- [架构与 ADR](docs/ARCHITECTURE.md) · [验收契约](docs/VERIFIER.md) · [运维手册](docs/OPERATOR.md) · [预设兼容](docs/PRESETS.md)
- [路线与归档](docs/ROADMAP.md) · [变更记录](CHANGELOG.md)

### M5 试点宿主执行器

评测测试按需运行 `pnpm check:eval`。冻结协议、预检与历史执行说明见[评测手册](evals/README.md#m5-试点宿主执行器)。
