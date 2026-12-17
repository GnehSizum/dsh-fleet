# dsh-fleet 架构精简独立评审报告

> **评审基线**：`dsh-fleet 0.29.15`（提交 `b850f22`，`DSH 0.3.0-rc.2`；M1–M5 已完成，M5-C2 已执行 v5，M6 规划加入只读多模型讨论室；团队默认关闭、Agy 禁用、成本门禁暂缓）
> **评审定位**：只读独立架构评审，评估 `dsh-fleet` 作为 DSH 插件是否过度冗余，以及如何收敛边界与精简复杂度
> **核查范围**：`docs/CLUSTER-ARCHITECTURE.md`、`docs/ROADMAP-cluster-implementation.md`、`docs/M5-M7-PLAN.md`、`docs/M6-DISCUSSION-ROOM.md`、`docs/adr/*`、`docs/reviews/AGY-2026-12-17.md`、`evals/stage1/formal/M5-C2-RESULTS.md`、`README.md`、`package.json`，以及 `src/` 全目录规模统计与核心源码抽查（`runtime.ts`、`scheduler.ts`、`store/{db,schema,cost}.ts`、`team/*`、`client/{index,panel-styles,fleet-pulse,quota,conversation-tabs}.*`、`app/{http,tools,judge,reviewer,verifier,verification,anti-cheat,quota,model-catalog,model-settings,prompt-settings,external-runs,ds-host,delivery,prompt}.ts`、`executors/*`、`permissions/policy.ts`、`worktree/*`、`evals/*`）

---

## 执行摘要

**一句话结论**：**是的，`dsh-fleet` 作为一个 DSH 插件已经显著过度膨胀。** 它的核心价值（单票 Durable Execution Plane + Gate 0/1 确定性/异构验证闭环）非常扎实且经评测证明有效，但目前同一个插件仓库内同时堆叠了 **6 个生命周期与职责截然不同的产品/子系统**——**持久执行平面（DEP）、DSH 宿主平台能力（额度/模型目录/进程监控/标签栏 DOM 补丁）、完整多页 Web 控制台、默认关闭的双存储静态团队编排、已禁用执行器（Agy）的整套协议与自动降级链路、以及近 8,000 行的研究评测基础设施**——而在 M6 还计划继续往里塞第 7 个产品（多模型只读讨论室 `fleet_room`）。

关键量化事实：
- **总代码规模**：`src/` **18,719 行**（74 文件）、`tests/` **18,778 行**、`evals/` **5,898 行**、`docs/` **2,354 行** + `README.md`（391 行 / ~60 KB）+ `CHANGELOG.md`（828 行），仓库总计 **~47,000 行**。
- **核心与外围比例失衡**：真正构成 DEP 核心护城河的代码仅约 **6,500–7,500 行（占 `src/` 35–40%）**；而 **仅 `src/client/` 就占 5,193 行（27.7%）**，默认关闭的 `src/team/` 占 **2,685 行（14.3%）** 并在核心文件中产生 **226 处符号耦合**。
- **9 套并存状态源**：单个插件同时维护 SQLite（16 张表 / 14 版迁移）、文件系统 JSON 账本+锁、独立审批文件+部署哈希、JSONL trace、文本 diff 产物、worktree/集成快照/review 目录、外挂密钥文件（`fleet-secrets.env` + `~/.codex/auth.json`）、DSH 会话树、以及 8 类内存缓存。

**核心建议**：
1. **先止血**：立即关闭默认 `codex -> agy` 自动 fallback；**明确拒绝把 M6 `fleet_room` 讨论室塞进 `dsh-fleet`**（应独立为轻量插件或脚本）。
2. **收口存储与冗余机制**：取消 `teams/<id>/ledger.json` + `.writer.lock` + `bindings.json` 作为主写入存储，合入 `fleet.sqlite` 并下线 v1 遗留账本；将 L3 独立会话 `Reviewer`（206 行）折叠进 L2 `ctx.llm.stream` 并在沙箱齐备后收窄运行期模型审查。
3. **瘦身控制台并归还宿主关注点**：合并 3 套重叠工单 UI 为 1–2 套，剥离额度侧栏、模型目录探测、Linux `/proc` 外部进程扫描与宿主标签栏 `MutationObserver`；将 `evals/` 与 `tests/eval-*`（共 7,860 行）解耦出主插件 CI 热路径。
4. **守住底线**：精简的目标是**砍掉“横生枝节的非 DEP 产品与双轨状态机制”**，绝不削弱 ADR-0002 三条硬边界、Gate 0/1 验证、路径租约、代次/证据绑定与人工最终拍板红线。

---

## 一、`dsh-fleet` 当前是否过度膨胀 / 冗余？

### 1.1 规模与职责分布画像

| 模块 / 目录 | 行数（LOC） | 占 `src/` 比例 | 当前定位与实际健康度 |
| --- | ---: | ---: | --- |
| `src/app/` | 6,140 | 32.8% | **核心与杂项混居**：`runtime.ts`（1,328）、`scheduler.ts`（1,282）呈巨石化；同时混入 `quota.ts`、`model-catalog.ts`、`external-runs.ts`、`reviewer.ts` 等非核心关注点 |
| `src/client/` | 5,193 | 27.7% | **明显过重**：`index.tsx`（2,529）+ `panel-styles.ts`（1,466）占 4,000 行；注入 7 个 DSH 槽位 + 1 个全局 DOM `MutationObserver`，存在 3 套重叠工单视图 |
| `src/team/` | 2,685 | 14.3% | **默认关闭但侵入核心**：13 个文件 + 向 `runtime/scheduler/db/tools` 泄漏 226 处引用；含双存储对账与 v1 遗留代码 |
| `src/store/` | 2,207 | 11.8% | **核心但过载**：`db.ts`（1,709）+ `schema.ts`（313，16 表 / 14 版迁移）；`settings` 与 `audit` 表被挪作配置审计、审批回执与团队影子状态机 |
| `src/executors/` | 1,383 | 7.4% | **核心 + 禁用执行器税**：`codex.ts`（256）、`ds.ts`（110）、`process.ts`（206）、`guard.ts`（205）为核心；`agy.ts`（348）+ `acp.ts`（118）占 33.7%，但 Agy 当前被禁用 |
| `src/worktree/` + `permissions/` + `reports/` | 765 | 4.1% | **高密度核心价值**：代码最精炼、安全 ROI 最高 |
| `src/*.ts`（根级共享类型与部署配置） | 346 | 1.8% | `deployment.ts`（109）聚合了调度、团队、验证、审查、预算、fallback、投递、3 执行器、L2/L3 judge 共 12 组顶层配置 |
| **非运行时仓库资产** | **28,249** | — | `tests/`（18,778，其中 `eval-*` 1,962）、`evals/`（5,898）、`docs/`（2,354）、`README.md`（391）、`CHANGELOG.md`（828） |

### 1.2 并存的 9 套状态源（复杂度放大的根源）

一个插件同时维护 9 套持久化/运行态状态源，是其难以维护的根本原因：

1. **`<stateDir>/fleet.sqlite`**（`src/store/schema.ts`）：16 张表（`tickets`、`runs`、`reports`、`attention`、`inputs`、`audit`、`settings`、`session_models`、`deliveries`、`cancellations`、`run_usage`、`reviews`、`evidence_snapshots`、`verification_results`、`path_leases`、`cost_events`），14 级迁移。且 `settings` 表被过载写入 `${key}.audit.*` 历史行和 `team.approval.<id>` 回执；`audit` 表被过载作为团队状态的机器可读事件表（`team_dispatch`、`team_accepted`、`team_evidence`、`team_verifier_failed`、`team_transient`、`integration_started`、`integration_result`）。
2. **`<stateDir>/teams/<teamId>/{ledger.json, bindings.json}` + `teams/.writer.lock`**（`src/team/ledger.ts`）：独立于 SQLite 的文件系统 JSON 账本与跨进程独占锁。
3. **`<stateDir>/team-approvals/<approvalId>.json` + 部署配置 `team.approvalHashes`**（`src/team/approval.ts`、`scripts/approve-team.ts`）：宿主审批文件与 SHA-256 白名单。
4. **`<stateDir>/traces/<ticketId>.jsonl`**（`src/app/trace.ts`）：追加式结构化事件日志。
5. **`<stateDir>/reports/<ticketId>.<runId>.diff.txt`**（`src/app/runtime.ts:233-248`）：每轮 diff 文本产物。
6. **文件系统隔离目录群**：`<stateDir>/work/<ticketId>`（Git worktree）、`<stateDir>/teams/<teamId>/integration-*`（集成快照）、`<stateDir>/review`（L3 reviewer cwd）、`<stateDir>/tmp/codex-*`（Codex schema/output 临时目录）。
7. **外部凭据直读**：`~/.codex/auth.json` 与 `~/.dsh/fleet-secrets.env`（`src/app/quota.ts:104-124, 213-226`）。
8. **DSH 宿主会话存储**：`fleet-<ticketId>`（DS worker）、`fleet-reviewer` / `fleet-reviewer-<hash>`（L3 reviewer）、`fleet-verifier-<uuid>`（Gate 1 verifier）。
9. **8 组进程内内存态缓存/注册表**：`quota`、`modelCatalog`、`externalRuns`、`health` 版本探测、`Judge` LRU 缓存、`seenEvidence` map、`CodexCapabilityGuard`/`AgyCapabilityGuard` 缓存、`Scheduler` 熔断器与冻结集合。

### 1.3 不可替代的核心价值（真正的 DEP，约 35–40% `src/`）

| 核心能力 | 关键文件 | 为什么不可替代 |
| --- | --- | --- |
| **持久工单、代次与幂等恢复** | `store/{db,schema}.ts`、`app/scheduler.ts`、`executors/process.ts`、`app/idle-monitor.ts` | 跨会话/跨重启保留工单、`generation`/`runId`/`requestId` 防重放与错配、PID+启动时间核验防双写、有效进展空闲超时与进程组回收 |
| **Worktree 隔离、路径租约与取证指纹** | `worktree/{manager,path-leases,evidence}.ts` | 一票一 worktree、符号链接别名解析（`resolvePrefix`/`O_NOFOLLOW`）、共享配置默认只读互斥、双遍 `evidenceDigest` 防 TOCTOU 漂移 |
| **Gate 0 实测 + 反作弊 + Gate 1 异构 Verifier** | `app/{verification,anti-cheat,review,verifier,model-identity}.ts` | 已被 Stage 1 / rev2 评测实证的核心质量收益（无 Verifier 0/24 vs 有 Verifier 24/24、0 误通过） |
| **执行器硬边界与嵌套关闸** | `executors/{adapter,codex,ds,guard,errors}.ts`、`permissions/policy.ts` | ADR-0002 硬边界落地：Codex `multi_agent*` 能力探测+禁用 fail-closed、L0 静态红带与写边界拦截 |
| **受控结果回传与审计追踪** | `app/{delivery,prompt,redact,trace}.ts`、`reports/{schema,parse}.ts` | `deliver.mode: status` 防间接提示词注入、at-least-once 投递队列、脱敏与结构化报告契约 |

### 1.4 冗余、重叠与越界的宿主关注点（约 60–65% `src/` + 外围资产）

#### (1) 越界承担的 DSH 宿主平台关注点（~1,400 行服务端 + 大量前端）
- **供应商额度探测与插件私设密钥文件**（`src/app/quota.ts` 285 行、`src/quota.ts` 24 行、`src/client/quota.tsx` 200 行、`sidebar.footer.action` 槽位）：直接解析 `~/.codex/auth.json` 调用 ChatGPT 非公开接口 `wham/usage`，执行 `agy -p /usage`，并发明 `~/.dsh/fleet-secrets.env` 读取 `DEEPSEEK_API_KEY`。账号余额/套餐额度属于**宿主平台级账户可观测性**，与工单执行平面正交，且把敏感凭据访问面带入插件。
- **模型目录抓取与 4 层模型配置管理**（`src/app/model-catalog.ts` 164 行、`src/app/model-settings.ts` 99 行、`src/model-settings.ts` 72 行、`src/client/model-input.tsx` 177 行、`src/client/model-settings.ts` 57 行、`session_models` 表、6 个 HTTP 路由、`client/index.tsx` ~280 行、`runtime.ts` ~100 行）：通过子进程拉取 `codex debug models`（30s 超时）和 `agy models`，维护“单次 > 会话 > 面板 > 配置”4 层继承与乐观锁 `expectedRevision`。模型列表与会话默认模型应由 DSH 宿主统一提供或退回静态配置文件。
- **Linux 专有 `/proc` 外部 CLI 扫描**（`src/app/external-runs.ts` 139 行、`GET /fleet/api/external`）：扫描 DSH 进程树里非 Fleet 启动的 `codex exec`/`agy`，macOS 直接返回 `unsupported`，不参与调度，却导致前端每 3 秒多一次轮询。
- **宿主 DOM 样式侵入补丁**（`src/client/conversation-tabs.ts` 69 行）：在 `document.body` 上挂全局 `MutationObserver` + `ResizeObserver`，给 DSH 自己的 `[data-conversation-tabs][role="tablist"]` 画选中下划线。纯宿主 UI chrome 职责。
- **绕过 DSH 宿主能力缺口的厚重适配层**（`src/app/ds-host.ts` 520 行）：为了防止 DS worker 落入 `tool-registry-ptc` 绕过 L0 策略，甚至专门引入第三方 `yaml` 依赖（`package.json:86`）手工解析 DSH preset YAML 文档；还包含大量旧版 headless `origin: 'subagent'` 兼容与事件流手工判定 `turn/end`。这表明 DSH 宿主缺少“非 PTC 受限 worker 会话”与“失败尝试 usage 遥测”（也是 M5-C2 成本不完整的根因）等原生原语。

#### (2) 过度膨胀的完整 Web 控制台（`src/client/` 5,193 行，占 `src/` 27.7%）
- **注入 7 个 DSH 槽位**（`src/client/index.tsx:2477-2529`）：`main`、`sidebar.panellist`、`sidebar.footer.action`、`conversation.session.header.utilities`、`conversation.view`、`sidebar.right.pane.tab`、`sidebar.right.pane.tab.title`。
- **3 套重叠的工单列表+详情视图**：
  1. 全局主面板 `Panel`（`index.tsx:1881-2219`，含分页/搜索/筛选/批量已读/4 组设置页）；
  2. 会话内「派工」标签页 `SessionFleetView`（`index.tsx:2220-2289`，再做一遍本会话工单列表+详情+本会话模型设置）；
  3. 会话顶栏「Agent 集群」折叠栏 `SessionCluster` + `FleetCluster`（`fleet-pulse.tsx` 225 行 + `ClusterTicketContent`/`ClusterTicketDetails` `index.tsx:2298-2450`，再做第三遍本会话工单列表+内联详情+右侧栏详情 Tab！）。
- **4 套带版本冲突解决的后台管理 CRUD**：`DispatchSettings`、`JudgeControl`、`ModelSettingsControl`/`SessionModelSettingsControl`、`PromptSettingsControl`（带 `baseVersion` 指纹漂移对比和 409 草稿保留），搭配 **1,466 行手写 CSS 字符串**（`panel-styles.ts`）与 **28 个 HTTP 端点**（`src/app/http.ts`）。这已经是一个独立 SaaS 管理后台的复杂度，远超 DSH 插件所需。

#### (3) 默认关闭却深度渗透核心的团队层与双存储税（`src/team/` 2,685 行 + 核心 226 处引用）
- `team.enabled` 默认 `false`，无 HTTP/UI 出口，但 `runtime.ts`（109 处）、`db.ts`（60 处）、`scheduler.ts`（32 处）、`tools.ts`（25 处）已布满团队特判分支（`teamBinding`、`gatedTeam`、`checkTeamScope`、`abortTeamJob`、`teamStopReason`、`settleTeamTicket`、`queueTeamRework`）。
- **双存储一致性税**：因为团队状态写在 `teams/<id>/ledger.json` 而工单/租约/审计写在 `fleet.sqlite`，系统不得不维护 `coordination.ts`（449 行，其中 `inspect`、`reconcile`、`quarantine` 绝大多数逻辑在防两库分裂）、`ledger.ts`（247 行 `.writer.lock`、`bindings.json`、`readAll()` 每次 `claimRequestId` 全盘扫描并 Zod 校验所有历史团队），并且实际上已经在 SQLite `audit`/`settings` 表里写了一套“影子账本”。
- **v1 遗留账本包袱**：`TeamService`（`src/team/service.ts` 165 行）及 `state.ts`/`ledger.ts`/`coordination.ts` 中大量 `schemaVersion === 1` 分支从未暴露为根工具，已被 v2 静态 Foreman 取代，却仍迫使每次改动维护两套不变量。

#### (4) 运行期审查机制（L2/L3）与禁用执行器（Agy）的维护税
- **L3 `Reviewer` 机制过重**（`src/app/reviewer.ts` 206 行）：仅为对一条灰区命令输出 200 字符 JSON `{"decision":"allow|deny"}`，却创建并维护长期 DSH 会话 `fleet-reviewer` / `fleet-reviewer-<cwd-hash>`、创建 `<stateDir>/review` 目录、串行排队、解档/归档、挂载双层工具禁用钩子并从消息流反查回复。与 L2 `Judge` 直接调 `ctx.llm.stream` 相比，**多出 180+ 行纯 DSH 会话生命周期胶水代码，而能力上只是换个更强模型做一次无工具单轮推理**。
- **Agy 维护税与安全策略矛盾**：Agy 当前在团队中硬禁止（`src/team/plan.ts:26`）、在架构基线中默认禁用且缺乏 OS 级文件沙箱（`README.md:46` 明确承认 `write_file` 可在通知前落盘且取消无法回滚）。但仓库仍维护 `agy.ts`（348 行）+ `acp.ts`（118 行）+ `guard.ts` Agy 分支（~70 行）+ `quota.ts`/`model-catalog.ts` Agy 探测 + **默认开启的 `codex -> agy` 自动 fallback**（`src/deployment.ts:83-87`、`scheduler.ts:1128-1183`）。

#### (5) 仓库内评测与文档资产过载
- `evals/`（5,898 行）+ `tests/eval-*.test.*`（11 文件，1,962 行）合计 **7,860 行**，虽然未打入 npm 包（`package.json:29-37`），但与插件源码同仓混跑 `pnpm check`，且 `README.md` 末尾（351–391 行）塞进了 M5 试点命令行手册和 rev2 样本 096 故障尸检记录。
- `docs/` 10 份主文档（2,354 行）存在多期历史叠加与重复声明（如 M2.5 No-Go 与默认关闭说明在 `CLUSTER-ARCHITECTURE.md`、`ROADMAP`、`M5-M7-PLAN`、`README.md` 重复出现 4 次以上）。

---

## 二、具体精简建议与架构边界

### 2.1 `dsh-fleet` 核心插件的合理边界

依据 ADR-0001 / ADR-0002，**`dsh-fleet` 核心插件只应做一件事：DSH 的 Durable Execution Plane（持久执行平面）**。

| 维度 | 应留在 `dsh-fleet` 核心 | 应移出 / 剥离 / 弱化 |
| --- | --- | --- |
| **执行状态** | SQLite 单一事实源（工单、运行、报告、注意力、路径租约、审查、证据快照、投递、精简成本事件） | 文件系统 `ledger.json` / `.writer.lock` / `bindings.json`、`session_models` 表、过载的 `settings` 审计键 |
| **隔离与验证** | Worktree、`ownedPaths` 租约、Gate 0（统一走 Linux `bwrap` 可配置隔离）+ 反作弊 + Gate 1 异构 Verifier | 宿主裸跑单票测试与团队沙箱的双轨分裂 |
| **执行器** | `AgentAdapter` 接口、`CodexAdapter`、`DsAdapter`、嵌套关闸 `guard.ts`、L0 静态 `policy.ts` | 默认 `codex -> agy` 自动 fallback；Agy 应降级为可选独立适配模块/插件 |
| **工具面** | 稳定 9–10 个单票 DEP 工具（`delegate/status/control/collect/answer/evidence/verify/review/trace/cancel`）+ 可选 `wait` | 将 `fleet_room` 等非执行平面工具塞进同一插件 |
| **UI 与 HTTP** | 1 套精简收件箱/详情面板 + 会话内轻入口 + 核心工单/控制/健康 API | 3 重工单视图、侧栏额度、模型目录选择器、4 套复杂设置 CRUD、`/proc` 外部进程扫描、DOM 标签栏补丁 |

> **瘦身预期**：在不损失任何已验证核心能力的前提下，可将 `dsh-fleet` 核心 `src/` 从 **18,719 行** 收敛至 **~9,000–10,500 行**（降幅约 **45–50%**），同时消除跨存储一致性漏洞和核心文件巨石化。

### 2.2 具体精简候选项分类

#### A. 合并（Merge / Consolidate）
1. **将团队账本合并入 `fleet.sqlite`**：新增 `teams`、`team_tasks`、`team_attempts`、`team_approvals` 4 张正规表（替代 `ledger.json`、`bindings.json`、`.writer.lock` 及塞在 `audit`/`settings` 里的影子标记），一次 SQLite 事务原子完成审批消费、工单创建与尝试预留。预计直接消除 `ledger.ts`（247 行）和 `coordination.ts` 中约 250 行跨库防分裂逻辑，并根治 O(N) 扫盘与锁残留死锁。
2. **合并 3 套前端工单视图为 1.5 套**：移除 `FleetCluster`（`fleet-pulse.tsx` 225 行）+ `ClusterTicketContent`/`ClusterTicketDetails`（`index.tsx:2298-2450`）+ 右侧栏 Tab 注册，仅在会话顶栏保留一个轻量计数徽章（点击直接切换至会话「派工」视图或全局面板并带 `session` 筛选）。同步清理 `panel-styles.ts` 中对应样式（约 400+ 行）。
3. **将 L3 `Reviewer` 折叠进 L2 `Judge`**：删除 `src/app/reviewer.ts`（206 行）及其专用 DSH 会话 `fleet-reviewer*`、`<stateDir>/review` 目录和 `runtime.ts` 中的 `owns/restrict` 分支；若保留升级复核，仅在 `Judge` 中配置第二组 `l3Provider/l3Model` 走同一条 `ctx.llm.stream` 无工具短调用（~20 行代码）。
4. **复用 `verification.ts` 的 `bwrap` 隔离到单票 Gate 0**：消除单票裸跑与团队集成沙箱的安全倒挂（M6 已规划），减少两套路径差异。

#### B. 迁移至 DSH 宿主或独立宿主插件（Migrate to Host）
1. **额度监控**（`src/app/quota.ts`、`src/quota.ts`、`src/client/quota.tsx`、`fleet-secrets.env` 读取）：迁移至 DSH 宿主账户模块或独立 `dsh-quota` 插件。若调度器需要低额度告警，改为消费宿主可选服务接口（如 `ctx.quota?.get(kind)`），而非由派工插件自读 `~/.codex/auth.json` 和自建 secrets 文件。
2. **模型目录与会话模型默认值**（`src/app/model-catalog.ts`、`src/client/model-input.tsx`、`session_models` 表、`/fleet/api/models` & `/fleet/api/session/models*`）：迁移至 DSH 宿主模型注册表。`dsh-fleet` 仅保留“单次派工参数 > `cordis.patch.yml` 配置默认”两层解析，彻底卸掉 30 秒 CLI 目录探测和前端 combobox/冲突合并 UI。
3. **宿主标签栏下划线装饰器**（`src/client/conversation-tabs.ts`）：交还 DSH 客户端 UI 宿主，插件不再在 `document.body` 上挂全局 `MutationObserver`。
4. **外部 CLI 进程扫描**（`src/app/external-runs.ts`、`GET /fleet/api/external`）：移出 `dsh-fleet`（可放入可观测性插件或直接下线）。
5. **DSH 原生非 PTC 受限 Worker 与失败重试遥测**：推动 DSH 宿主直接暴露“禁用 PTC 工具执行器”选项和失败尝试（`assistant/attempt`）的 usage 事件，从而移除 `ds-host.ts` 中解析 preset YAML 的 `yaml` 依赖及复杂回退逻辑，并解决 M5-C2 成本计量不完整问题。

#### C. 删除 / 下线（Delete / Deprecate）
1. **Team v1 遗留命令式账本**：移除 `src/team/service.ts` 中的 v1 写入接口（`createTeam`/`addTask`/`transitionTask`/`startAttempt`/`transitionAttempt`/`recordAttemptResult`/`finalizeAttempt`）、`bindings.json` 双写逻辑及 `state.ts`/`coordination.ts` 中的 `schemaVersion === 1` 分支（仅保留一次性的只读检测/拒绝提示）。
2. **默认 `codex -> agy` 自动 fallback**：立即将 `deployment.ts:84` `fallback.enabled` 默认改为 `false`；下一小版本移除自动跨执行器交接状态机（`scheduler.ts:1128-1183`、`fallbackFrom`/`modelKind` 追踪与 `[降级]` prompt 逻辑）。
3. **Web 端提示词覆写编辑器与 `baseVersion` 冲突机制**（`src/prompt-settings.ts`、`src/app/prompt-settings.ts`、`src/client/prompt-settings.ts`、`PromptSettingsControl`、`GET/POST /fleet/api/prompt*`）：保留 `cordis.patch.yml` 中的静态 `teamNotes`/可选覆写字段即可，无需为极低频操作在 SQLite 和前端维护一套带模板指纹比对的版本冲突编辑器。
4. **`README.md` 中的评测操作手册与故障尸检**：将第 351–391 行迁移至 `evals/stage1/formal/`，让 `README.md` 回归简洁的安装、配置、工具与运维文档。

#### D. 拆分为独立插件或子包（Split）
1. **`dsh-discussion-room`（独立插件，承载 M6 `fleet_room`）**：坚决不合入 `dsh-fleet`（详见第三节 3.4）。
2. **Team 编排层模块化边界（`@dsh-fleet/team` 子包或独立插件）**：先在同仓内把 `runtime.ts`/`scheduler.ts`/`db.ts` 中 226 处团队散落引用收敛到极窄的内部 DEP 接口（`submitTicket`、`queueRework`、`getEvidence`、`getReview`、`cancelTicket`、`subscribeTicket`、`createDerivedWorktree`），待 M6/M7 稳定后即可无缝拆成可选插件 `dsh-fleet-team`，让默认关闭的用户零加载成本。
3. **`dsh-fleet-agy`（可选执行器适配包）**：在 Agy CLI 补齐可验证 OS 文件沙箱之前，将 `agy.ts` + `acp.ts` + `AgyCapabilityGuard` 隔离到独立可选适配器入口，默认不注册，避免核心承担未启用执行器的协议演进税。
4. **`packages/evals` 或独立 `dsh-fleet-evals` 仓库**：把 `evals/`（5,898 行）与 `tests/eval-*.test.*`（1,962 行）移出主插件日常 `pnpm check`，通过独立脚本按需运行。

### 2.3 绝对不能牺牲的安全不变量

无论如何精简重构，以下 **7 条安全不变量** 必须 100% 保留并用自动化测试锁死：

1. **ADR-0002 三条硬边界**：DEP 单一执行主权、单一拆分责任方、厂商内部编排默认 fail-closed（`CodexCapabilityGuard` 探测 `multi_agent*` 并传 `--disable`，无法探测即拒派；运行期检测到 `nestedOrchestration` 立即终止并记审计）。
2. **代次 / 运行 / 报告 / 证据强绑定**：`generation`、`runId`、`reportId`、`baseCommit`、`head`、`evidenceDigest` 双遍校验与 `stale_result` / 409 拒绝机制，防止 TOCTOU 与过期审查误放行。
3. **写隔离与进程退出确认**：一票一 worktree；仓库级 `ownedPaths` 规范化、符号链接解析（`resolvePrefix`/`O_NOFOLLOW`）与共享配置互斥；**在确认旧进程及其进程组完全退出（`probe === 'gone'` 且 `ESRCH`）前绝不释放路径租约**。
4. **不可信数据隔离与宿主唯一授权**：worker 报告、patch、测试输出均视为不可信数据；`deliver.mode` 默认 `status`（不向根会话回传 worker 文本防注入）；团队审批仅认宿主代码层预批准哈希白名单 + 一次性回执；**永不自动 merge / commit 到主分支 / push**。
5. **Gate 0/1 Fail-Closed 与遥测诚实性**：宿主白名单实测、`integrityMismatch`、高置信反作弊阻断、`checks` 失败阻断、跨 provider/model family 异构 Verifier 校验、Verifier 不可用保持 `unreviewed`；未计量 token 保持 `null` 不伪造 `0`。
6. **无 OS 沙箱执行器的 L0 策略与 HTTP CSRF 边界**：DS/Agy 的 `policy.ts` 红带与工作树写边界校验、`stale_verdict` 修订号检查；HTTP 接口的 loopback + 同源 + `x-fleet-request: 1` 校验。
7. **故障域隔离**：团队、额度、模型目录等非核心/可选子系统的任何失败或损坏，**绝不得阻断普通单票队列的恢复与派工**（保持 M5-B 已修复的隔离边界）。

### 2.4 迁移风险与兼容性考量

| 风险点 | 潜在影响 | 缓解与兼容策略 |
| --- | --- | --- |
| **SQLite Schema 升级与回滚** | `schema.ts` 已有 14 版迁移且承诺 `fleet.sqlite.bak-v*` 备份回滚 | 仅做**向后兼容的增量迁移**（如 v15 新增 `teams*` 表），短期不 `DROP TABLE session_models`，避免回滚或旧快照读取报错 |
| **团队 JSON 账本迁入 SQLite** | 现有隔离环境可能留存历史 v2 `ledger.json` 或处于冻结态的团队 | 启动期做一次性只读扫描迁移；发现未终态或存在 `.writer.lock` / 冻结记录的旧账本时 **fail-closed 提示人工核查**，不自动抢锁或猜测迁移 |
| **工具名与无损 JSON 契约** | 根会话提示词、脚本与 `evals/` 依赖既有 10+3 个工具名和返回结构 | 10 个默认单票工具保持签名与语义稳定；废弃功能先从 UI/配置降级，不破坏工具层兼容 |
| **`cordis.patch.yml` 旧配置兼容** | 已有 profile 可能仍配置 `fallback`、`judge.l3`、`agy` 等键 | `deployment.ts` 的 Schemastery schema 对废弃键保持宽容解析并输出一次性 `logger.warn`，不导致插件启动崩溃 |
| **测试套件回归风险** | `tests/` 共 18,778 行，其中 `plugin.test.ts`（2,365）、`scheduler.test.ts`（1,761）、`team-foreman.test.ts`（1,714）强耦合内部实现 | 按阶段小步裁剪，每删/迁一个模块同步清理对应测试，严禁一次性大重写；将 7 条安全不变量单独归集为回归守卫套件 |
| **客户端槽位冲突** | `dsh-context` 已占用 `conversation.view` 的 `fleet` ID | 精简 UI 时保留 `agent-fleet` 视图 ID 和 `/fleet/api/tickets*` 核心路由兼容 |

---

## 三、六大争议议题的独立取舍

| 议题 | 独立结论 | 一句话理由 |
| --- | --- | --- |
| **1. 团队 `ledger.json` vs SQLite 双存储** | **合入 SQLite，废弃 JSON 主写** | SQLite 早已是事实上的影子账本，双存储只换来 500+ 行防分裂代码、`.writer.lock` 运维死锁和 O(N) 扫盘 |
| **2. Judge / Reviewer vs Verifier 重叠** | **不合并职责，但砍 L3 会话、缩 L2、收口 `fleet_review`** | 两者阶段不同（事前工具鉴权 vs 事后交付验收），真正冗余的是 206 行专用会话 L3 `Reviewer` 和过度复杂的 Judge UI |
| **3. 完整 Web 控制台（5,193 行）** | **大幅瘦身（砍 45–55%），保留收件箱核心** | 保留 `blocked` 回答/报告审查/健康告警，砍掉 3 重工单视图、4 套配置 CRUD 和宿主 chrome |
| **4. M6 多模型讨论室（`fleet_room`）** | **强烈反对放进 `dsh-fleet`，必须独立插件/脚本** | 只读多模型群聊零复用 DEP 核心（无 worktree/租约/Gate），塞进来就是把“执行平面”做回“万能大杂烩” |
| **5. 自动 Fallback（`codex -> agy`）** | **立即默认关闭，下阶段彻底删除** | 静默从 OS 沙箱降级到无文件沙箱的已禁用执行器，安全倒挂且制造大量状态/提示词/模型映射复杂度 |
| **6. `evals/` 与 `docs/` 资产** | **解耦不销毁，瘦身活文档** | 评测资产是避免拍脑袋改架构的护城河，应迁出主插件 CI 热路径而非删除；文档收敛为 4 份活文档 + 归档目录 |

### 3.1 团队 `ledger.json` 与 SQLite 双存储
- **现状痛点**：从 `src/team/coordination.ts`、`src/team/foreman.ts` 和 `src/store/db.ts` 可见，团队状态其实已经横跨两处——`team.approval.<id>` 存在 SQLite `settings` 表，`team_dispatch` / `team_accepted` / `team_evidence` / `team_verifier_failed` / `team_transient` / `integration_started` / `integration_result` 存在 SQLite `audit` 表，工单/运行/路径租约全在 SQLite，而任务状态机和尝试历史又单独写在 `teams/<id>/ledger.json`。
- **代价过高**：为弥补两阶段提交窗口，不得不写 `bindings.json`（v1 兜底）、`.writer.lock`（崩溃残留无法自愈）、`readAll()`（每次 `claimRequestId` 全目录解析校验所有历史账本）、以及 `coordination.ts` 中长达百余行的 `inspect()` / `reconcile()` / `quarantine()` 交叉核对。这直接违背了 `CLUSTER-ARCHITECTURE.md` 第 84 行“DEP 的 SQLite 是唯一事实源”的初衷。
- **取舍**：**全面迁入 `fleet.sqlite` 单库单事务**。如果人类或排障需要易读的文本视图，提供一个按需只读导出命令/接口（如导出团队快照 JSON）即可，绝不用 JSON 文件当主写存储。

### 3.2 Judge（L2）/ Reviewer（L3）与 Verifier（Gate 1）重叠
- **先澄清误区**：Judge/Reviewer 与 Verifier **不是同一件事**——前者是**运行期工具调用防火墙**（拦截 Agy/DS 的灰区 shell 命令），后者是**结束后交付物语义验收**（审 diff、测试、AC 与反作弊）。不能把两者硬合成一个模块。
- **真正的冗余点有三处**：
  1. **L3 `Reviewer`（`src/app/reviewer.ts` 206 行）高度冗余**：用完整 DSH 会话（目录、归档、排队、消息流解析）去干一件 `ctx.llm.stream` 20 行就能干完的单轮 JSON 裁决，且还要在 `runtime.ts` 维护 `owns()`/`restrict()` 特判。**建议删除 `reviewer.ts`，把升级裁决折叠为 L2 `Judge` 内的可选第二模型路由**。
  2. **L2 的存在前提正在萎缩**：Codex 自带 L1 沙箱，Agy 已被禁用，未来 L2 仅服务 DS worker 的灰区命令。只要 DSH 宿主或 Linux `bwrap` 能对 DS worker 命令层提供 OS 隔离，L2 就可以从“默认开启 + 独立设置页 + 修订号热更新”收缩为“默认关闭或极简配置的兜底钩子”。
  3. **`fleet_review` 与 `fleet_verify` 双入口**：团队模式已经拒绝手动 `fleet_review` 放行，仅认 `fleet_verify` 的独立 Verifier。建议保持 `fleet_verify` 为主路径，`fleet_review` 退化为精简的外部/人工审查写入原语，不再继续扩张手动审查逻辑。

### 3.3 完整 Web 控制台（`src/client/` 5,193 行）
- **保留不可删的 30%**：因为 `deliver.mode` 默认 `status`（不向聊天框吐 worker 文本），人类必须有一个 UI 来：① 查看完整报告/diff/审查结论；② 处理 `blocked` 问题（`AnswerCard`）与恢复核查（`recheck`）；③ 查看健康告警、取消/重试工单。
- **坚决裁剪的 50%+**：
  - 砍掉第 3 套重复视图（`SessionCluster` / `FleetCluster` 弹窗 + 右侧栏详情 Tab），会话顶栏仅留一个状态角标跳转到「派工」视图；
  - 迁出侧栏 `QuotaFooter`（200 行）与 `conversation-tabs.ts`（69 行）；
  - 砍掉设置页中的提示词覆写编辑器、模型目录 combobox（含会话级模型设置）和 Judge 详细参数表单，仅留极简运行控制（暂停/恢复 + 全局并发上限），其余配置归位 `cordis.patch.yml`。
  - 同步拆解 `index.tsx`（2,529 行）与 `panel-styles.ts`（1,466 行）。

### 3.4 M6 多模型讨论室（`fleet_room`）
- **鲜明立场：反对将其实现在 `dsh-fleet` 插件内部。**
- **四点理由**：
  1. **零共享核心抽象**：审读 `docs/M6-DISCUSSION-ROOM.md` 可知，讨论室是纯只读、无 worktree、无路径租约、无 Gate 0/1 验证、无工单代次、无 Foreman DAG 的多轮发言汇总器。它和 `dsh-fleet` 唯一的交集是“按单轮方式调一下 Codex/Agy/DS 并收集文本与 usage”。
  2. **引入第 10 套状态源和又一套完整垂直栈**：按 M6 规格，它将新增 `rooms.enabled`、`<stateDir>/rooms/<roomId>/messages.jsonl`（又是独立文件存储！）、主持人状态机、`/fleet/api/rooms*` 和前端房间视图——完全复刻了导致 `dsh-fleet` 膨胀的旧路径。
  3. **污染 DEP 边界**：ADR-0001 明确定义 DEP 为“持久执行/写入治理平面”。只读头脑风暴室是认知协作工具，放在 DEP 插件里会让“执行主权”与“讨论建议”在代码和用户心智上再次混淆。
  4. **Agy 策略冲突**：当前基线禁用 Agy，而讨论室把 DS/Codex/Agy 三方互见作为核心卖点，会迫使主插件继续背负 Agy ACP 的强耦合。
- **推荐做法**：单独建一个极轻的 **`dsh-discussion-room` 插件**（或先用 ~300 行独立 Node CLI 脚本验证真实使用频率），通过极薄的共享包（或直接调 `ctx.llm` + `codex exec` 只读单轮）运行；若讨论产出决策，由宿主人工审批后再输入 `dsh-fleet`。

### 3.5 自动 Fallback（`codex -> agy`）
- **鲜明立场：立即改默认关闭（`enabled: false`），并计划在下一大版本删除自动跨执行器交接。**
- **理由**：
  1. **安全等级静默降级**：Codex 运行在 CLI 沙箱中，而 Agy 无可验证 OS 文件沙箱。Codex 遇瞬态网络/限流故障时自动切到 Agy，等于在用户不知情的情况下放宽了写边界防线。
  2. **与当前治理政策直接冲突**：团队模式已明令禁用 Agy、整体基线也已禁用 Agy，却在 `deployment.ts:84` 保留 `fallback.enabled: true` 作为默认雷区。
  3. **代码收益为负**：为支持单次交接，`scheduler.ts`、`db.ts`、`model-settings.ts`、`prompt.ts`、`client/index.tsx` 处处维护 `fallbackFrom`、`modelKind`、`handoffRun`、`fallback_denied`、`model dropped on fallback` 和 UI 双标签，复杂度远高于“失败后由用户/根会话显式换执行器重派”。

### 3.6 `evals/` 与 `docs/` 资产
- **`evals/`（5,898 行）+ `tests/eval-*.test.*`（1,962 行）**：**有价值但放错位置**。它提供了 Stage 1 与 M5-C2 的实证基线，防止后续凭感觉堆机制；但放在插件主仓并绑进 `pnpm check`，让每次改 1 行插件代码都要跑 11 个评测脚本单测。**取舍**：拆为独立 workspace 子包（如 `packages/evals`）或独立仓库 `dsh-fleet-evals`，主插件 CI 只保留核心单测，评测包按需/夜间运行。
- **`docs/`（2,354 行）+ `README.md`（391 行 / 60 KB）**：**需要结构化瘦身**。
  - `README.md` 砍掉内部评测命令和样本故障排查（缩至 ~150 行，聚焦安装/配置/工具/常见问题）；
  - 将 10 份重叠文档收敛为 4 份单一事实源活文档：`docs/ARCHITECTURE.md`（合并架构与 ADR 索引）、`docs/VERIFIER.md`（验证与隔离契约）、`docs/ROADMAP.md`（仅留当前状态与下一阶段）、`docs/OPERATOR.md`（审批、恢复、解冻、升级回滚）；
  - 将已完成的历史阶段文档（`PLAN-subagent-collaboration.md`、`EVAL-stage1.md`、`M4-PILOT-REPORT.md`、`M5-M7-PLAN.md`、`design.md` 过时章节、历史评审）统一移入 `docs/archive/`。

---

## 四、推荐优先级、分阶段精简路线与反对项

### 4.1 分阶段精简路线（按 ROI 与风险排序）

| 阶段 | 核心目标 | 具体动作 | 预计减重 / 收益 | 风险与验收 |
| --- | --- | --- | --- | --- |
| **Phase 0：立即止血与边界冻结**（1–3 天） | 阻止继续膨胀，消除已知安全倒挂 | 1. `deployment.ts` 将 `fallback.enabled` 默认改 `false`<br>2. 架构拍板：**M6 `fleet_room` 独立建插件/脚本，不进 `dsh-fleet`**<br>3. `README.md` 移出 M5 试点 CLI 与 rev2 故障记录；旧里程碑文档归档至 `docs/archive/` | 阻止新增 ~1,500+ 行耦合代码；消除默认降级到无沙箱 Agy 的风险 | 极低风险；全部单票与团队现有测试保持全绿 |
| **Phase 1：存储收口与冗余机制删除**（1–2 周） | 消除双存储分裂与无用状态机 | 1. 团队状态迁入 `fleet.sqlite`（v15 迁移），移除 `ledger.json` 主写、`.writer.lock`、`bindings.json` 及 v1 遗留账本写入 API<br>2. 删除 `src/app/reviewer.ts`（L3 专用 DSH 会话），折叠进 L2 `Judge` 可选路由<br>3. 移除自动 `codex -> agy` fallback 状态机（保留配置字段兼容告警）<br>4. 补齐单票 Gate 0 Linux `bwrap` 隔离对齐与受审计的冻结解冻/worktree GC 工具 | 净减 **~1,000–1,400 行**高复杂度并发/恢复代码；彻底消除双存储崩溃窗口与锁死胡同 | 中等风险；须通过崩溃注入、旧库迁移回滚、冻结解冻与 7 条安全不变量回归 |
| **Phase 2：控制台瘦身与宿主能力归位**（2–3 周） | 把“平台大杂烩”瘦回“DEP 插件” | 1. 合并 3 套工单视图：移除 `FleetCluster` 弹窗与右侧栏详情 Tab，改会话顶栏轻角标<br>2. 移除 Web 端提示词覆写编辑器与 Judge 细项表单，仅留暂停/并发控制<br>3. 将 `quota`、`external-runs`、`conversation-tabs.ts` 迁出至宿主或独立 `dsh-quota` 插件；与 DSH 宿主对齐模型目录与非 PTC worker 原语后下线 `model-catalog.ts`、`session_models` 和 `yaml` 依赖 | 净减 **~3,000–3,800 行**（主要在 `src/client/` 与 `src/app/`），HTTP 路由从 28 个降至 ~14 个，UI 槽位从 7 个降至 3 个 | 中等风险（部分依赖 DSH 宿主配合）；无宿主配合时可先拆独立插件平滑过渡 |
| **Phase 3：仓库解耦与核心去巨石化**（1–2 周） | 提升长期可维护性与 CI 效率 | 1. 将 `evals/` + `tests/eval-*`（7,860 行）迁出至独立 workspace 包或仓库<br>2. 收敛 `runtime/scheduler/db` 对 `team/` 的 226 处引用为窄接口，可选拆出 `dsh-fleet-team` 与 `dsh-fleet-agy`<br>3. 按子域拆分巨石文件：`db.ts`（1,709）→ `tickets/runs/reviews/deliveries/leases/teams`、`runtime.ts`（1,328）、`scheduler.ts`（1,282） | 主插件 `src/` 稳定在 **~9,000 行**、单文件 ≤500 行、`pnpm check` 聚焦核心契约 | 低–中风险；纯结构重构，保持外部工具与数据库契约不变 |

### 4.2 明确反对或认为收益不足的精简建议

独立评审同样要警惕**“为了瘦身而把真正有价值的骨架砍伤”**。以下 8 项常见精简主张，本评审**明确反对**或认为**收益不足**：

1. **反对删除 Gate 0 / Gate 1 Verifier 或将 Verifier 折叠回根主循环**
   - **理由**：Stage 1 与 rev2 评测已给出压倒性证据（无 Verifier 组 0/24 vs 有 Verifier 组 24/24、0 误通过）。Gate 0/1 是 `dsh-fleet` 区别于“普通异步命令执行器”的核心质量壁垒，绝不能为了降代码量或省 token 而牺牲。
2. **反对删除 `ResultDeliveryQueue`（`delivery.ts`，173 行）或 `TraceStore`（`trace.ts`，118 行）**
   - **理由**：两者合计不足 300 行、高度内聚、故障隔离清晰，且直接支撑异步工单完成回传与事后排障；删除它们省不出可观代码，却会明显损害用户体验与可审计性。
3. **反对砍成单一 Codex 执行器（删除 `DsAdapter`）**
   - **理由**：异构跨家族验证（如 Codex Builder + DS Verifier，或反之）要求至少存在两个不同模型家族的执行/验证通道；保留 `codex` + `ds` 是最小异构集（与应隔离/可选化的 Agy 有本质区别）。
4. **反对过早把 DEP 核心拆成 5+ 个微插件（如独立 worktree 插件、独立 verifier 插件、独立 delivery 插件）**
   - **理由**：Cordis 跨插件边界会破坏 SQLite 单事务原子性（例如工单结算、报告写入、投递入队、路径租约释放必须在同一事务中提交），并引入版本错配与 DI 胶水。应保持 **DEP 核心单插件内聚**，只把真正正交的产品（`fleet-room`、`quota`、可选 `team`/`agy`）拆出去。
5. **反对引入 ORM（Drizzle/Prisma/Kysely）重写 `src/store/db.ts`**
   - **理由**：零外部依赖的 `node:sqlite` 同步事务是 `dsh-fleet` 可靠性极高的重要原因。解决 `db.ts` 1,709 行巨石问题的正确方式是按表领域拆分为多个小模块共用同一个 `DatabaseSync` 实例，而不是引入重型 ORM 依赖。
6. **反对彻底砍光 Web UI 做成纯工具/纯 CLI 插件**
   - **理由**：在默认 `deliver.mode: status` 的防注入约束下，用户必须有轻量界面来阅读完整报告/diff、回答 `blocked` 问题和触发 `recheck`/取消。正确做法是把 5,193 行“三视图 + 四后台 CRUD”瘦成 ~2,000 行“极简收件箱 + 详情”，而非彻底移除 UI。
7. **反对直接销毁 `evals/` 固定评测资产**
   - **理由**：没有离线固定题集、反作弊对抗集与 M5 指标脚本，后续所有“降本/精简/升级模型”决策都会退化为主观拍脑袋。正确做法是**迁出主插件 CI 路径并独立维护**，而不是删除。
8. **反对一刀切彻底废除 M3–M5 静态团队代码**
   - **理由**：M5-C2-v5 已实证在真实仓库双并发下实现 **1.8559× 加速、0 冲突、全量 Gate 0/1 + 集成检查通过**。问题不在于静态团队没有价值，而在于它当前**用双存储实现且深度渗漏进了核心单票代码**。把账本合入 SQLite、砍掉 v1 遗产并收口为窄接口（或可选插件），远比直接推倒重来更划算。

---

## 附录：关键代码规模与耦合核查索引

- **顶层规模统计**（commit `b850f22`）：
  - `src/`：18,719 行（`app` 6,140、`client` 5,193、`team` 2,685、`store` 2,207、`executors` 1,383、`worktree` 397、`permissions` 250、`reports` 118、根级 346）
  - `tests/`：18,778 行（其中 `tests/eval-*` 11 个文件共 1,962 行）
  - `evals/`：5,898 行（`formal/*.mjs` 3,282、`tasks/` 820、`formal/*.md` 538、`scenarios/` 323、`formal/*.json` 173 等）
  - `docs/`：2,354 行 + `README.md` 391 行 + `CHANGELOG.md` 828 行
- **巨石文件清单**：`src/client/index.tsx`（2,529）、`src/store/db.ts`（1,709）、`src/client/panel-styles.ts`（1,466）、`src/app/runtime.ts`（1,328）、`src/app/scheduler.ts`（1,282）、`src/team/foreman.ts`（549）、`src/app/ds-host.ts`（520）、`src/team/coordination.ts`（449）。
- **核心文件中的团队耦合引用数**：`src/app/runtime.ts`（109）、`src/store/db.ts`（60）、`src/app/scheduler.ts`（32）、`src/app/tools.ts`（25），合计 226 处。
- **关键核查锚点**：
  - 16 张 SQLite 表与 14 级迁移：`src/store/schema.ts:6-248`
  - 默认 `fallback.enabled: true`（`codex -> agy`）与 `team.enabled: false`：`src/deployment.ts:46-51, 83-87`
  - 7 个 DSH UI 槽位与全局 DOM `MutationObserver`：`src/client/index.tsx:2452-2529`、`src/client/conversation-tabs.ts:42-69`
  - 28 个 HTTP API 操作：`src/app/http.ts:114-347`
  - 外部凭据读取与私有密钥文件：`src/app/quota.ts:104-124, 213-238`
  - L3 专用 DSH 会话封装：`src/app/reviewer.ts:41-206`
  - 双存储锁、v1 `bindings.json` 与 `readAll()` 全量扫描：`src/team/ledger.ts:54-175`
  - SQLite `audit`/`settings` 过载存储团队绑定与审批回执：`src/store/db.ts:518-546`、`src/team/foreman.ts:70-75`
