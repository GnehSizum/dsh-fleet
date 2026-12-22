# dsh-fleet → dsh-fishpond 重命名与迁移计划

**状态：待执行。** 本文件先固定命名、历史例外、旧状态处置和执行顺序，尚未执行重命名。

## 已确认决策

- 新项目名：`dsh-fishpond`。
- 工具前缀：`pond_*`；显示名 `Fishpond`，短命名空间 `Pond`/`pond`。
- 旧状态 `~/.dsh/fleet` 保留只读归档，新状态 `~/.dsh/fishpond` 从干净开始，不迁移旧 tickets/worktrees/审批。
- 冻结历史资产、旧验收记录及归档中的旧 `fleet` 字样作为明确的历史例外保留。
- 新建 GitHub 仓库；保留原 GitHub 仓库不动，不重写 Git 历史。
- `/home/muzs/.dsh/AGENTS.md` 一并更新为新工具名和规则。

初步盘点：当前仓库约 181 个文件出现 `fleet`（含文档、测试、脚本、配置与代码），另有三个独立子代理插件目录 `dsh-fleet-subagent-*` 和当前 profile 的本地 link 安装。本文档是执行前的基线。

## 1. 统一命名映射

| 当前 | 新命名 | 备注 |
| --- | --- | --- |
| 仓库目录 `plugins/dsh-fleet` | `plugins/dsh-fishpond` | 本地目录一并改名 |
| 包名 `dsh-fleet` | `dsh-fishpond` | `package.json`、lockfile、profile 依赖同步 |
| Cordis/plugin id `dsh-fleet`、`include:dsh-fleet` | `dsh-fishpond`、`include:dsh-fishpond` | profile patch 同步更新 |
| `dsh-fleet-subagent-codex` | `dsh-fishpond-subagent-codex` | 目录、包名、Cordis id、README 同步 |
| `dsh-fleet-subagent-antigravity` | `dsh-fishpond-subagent-antigravity` | 工具名 `subagent_antigravity` 不含 fleet，保持不变 |
| `dsh-fleet-subagent-grok` | `dsh-fishpond-subagent-grok` | 工具名 `subagent_grok` 不含 fleet，保持不变 |
| 公开展示名 `Fleet` / 中文“舰队” | `Fishpond` / “鱼塘”或“工作池”（按上下文） | 当前架构/文案统一替换；历史归档例外 |
| 工具 `fleet_*` | `pond_*` | 如 `pond_delegate`、`pond_wait`、`pond_verify`、`pond_team_start`；Phase 0 生成完整清单 |
| CLI `fleet-ops` | `fishpond-ops` | `package.json` 的 `bin` 与文档同步 |
| HTTP API `/fleet/api/*` | `/pond/api/*` | 客户端请求路径、同源检查、文档同步 |
| 默认状态目录 `~/.dsh/fleet` | `~/.dsh/fishpond` | 旧目录归档后新目录干净启动 |
| SQLite 文件名 `fleet.sqlite` | `fishpond.sqlite` | 新状态库从空库开始 |
| 环境变量 `DSH_FLEET_STATE_DIR`、`DSH_FLEET_*` | `DSH_FISHPOND_STATE_DIR`、`DSH_FISHPOND_*` | 包括子代理插件的 `DSH_FLEET_SUBAGENT_*` |
| 配置/setting key `fleet.*` | `fishpond.*` | 例如 `fleet.host`；新库无需旧 key 迁移 |
| Worker 会话前缀 `fleet-<ticketId>` | `pond-<ticketId>` | `pond-` 前缀；DS 会话、审计和恢复同步 |
| Verifier 会话前缀 `fleet-verifier-` | `pond-verifier-` | 同步测试与文档 |
| Git 分支前缀 `fleet/<slug>-<id>` | `pond/<slug>-<id>` | 新工单使用新分支；旧分支归档不迁移 |
| 工作树目录 `<stateDir>/work/<ticketId>` | `~/.dsh/fishpond/work/<ticketId>` | 由新状态目录自然产生 |
| 内部类型/变量 `Fleet*`、`fleet*` | `Fishpond*`、`fishpond*` / `Pond*` | 保留语义、统一风格；Phase 0 用清单逐项确认 |
| 当前文档、README、脚本、测试、eval 运行器中的当前命名 | 新命名 | 历史冻结资产和旧验收记录除外，见第 2 节 |

目标：在当前代码、当前配置、当前文档、当前 profile 和当前工具 API 中不再保留 `dsh-fleet` / `fleet_*` / `Fleet` 产品命名；只保留第 2 节明确列出的历史例外。

## 2. 历史例外与冻结资产

允许继续出现旧 `fleet` 字样、但不得被当前运行路径依赖的范围：

1. **Git 历史**：不重写历史提交、标签、旧提交中的文件内容。
2. **旧 GitHub 仓库**：原 `GnehSizum/dsh-fleet` 保留只读或归档状态，不删除；新仓库承载后续开发。
3. **冻结历史资产**：`evals/**` 中冻结协议/审计夹具/历史快照、锁定的既有结果，以及任何被冻结 hash 直接或间接绑定的历史文本。Phase 0 必须生成精确路径清单；不能为了改名悄悄重算冻结 hash。
4. **归档验收/评审记录**：`docs/AGY-P1-ACCEPTANCE.md`、`docs/archive/**`、历史评审和已发布的验收记录可保留旧名；当前架构与操作文档应改用新名并注明历史引用。
5. **旧状态归档**：见第 3 节，归档目录/压缩包内保留旧目录结构和 `fleet` 名称。
6. **旧测试仓库与旧工作树**：`fleet-logo-candidates`、旧 `~/.dsh/fleet/work/*`、旧 `fleet/*` 分支属于历史验收痕迹，不迁移到新项目；是否离线清理另行确认。
7. **旧状态相关外部文件**：`~/.dsh/fleet-state`、`~/.dsh/fleet-secrets.env` 等不在 `~/.dsh/fleet` 内；Phase 0 只做只读盘点，不读取/打印凭据内容，确认是否仍被引用后再决定归档或保留。

**执行规则**：历史例外必须有显式清单（建议 `docs/RENAME-EXCEPTIONS.md` 或计划附表的精确路径），并用搜索守卫验证“例外之外无残留”。冻结 hash 若受当前命名变更影响，先停止并单独评审；不得静默修改冻结断言。

## 3. 旧状态归档与新状态

### 归档

- 执行重命名前停止 DSH Web 和 Fleet 插件，确认没有活动 ticket/team/worker/Verifier/审批等待；等待进程退出并保存 DB 一份一致性快照。
- 将现有 `~/.dsh/fleet` 迁移到只读归档位置，建议 `~/.dsh/archive/dsh-fleet-20261222`（实际执行日用当天日期），原子移动后移除写权限并生成清单/哈希；归档内保留原目录结构和旧命名，作为历史证据。
- 归档中的 Git linked worktree 元数据会因路径移动失效；归档只用于查阅/取证，不再挂载或继续执行，也不要用新 Fleet/Fishpond 恢复它们。
- 旧审批文件和哈希不迁移、不复用；旧分支不迁入新默认流程。
- 若归档复制/移动校验失败，停止重命名，不删除原目录；保留回滚现场。

### 新状态

- 新默认目录 `~/.dsh/fishpond`，首次由新插件按需初始化空 SQLite `fishpond.sqlite`；不导入旧 ticket、team、report、audit、approval 或交付记录。
- 新 Worker 会话、Verifier 会话、分支和工作树全部使用新命名；旧状态不会出现在新面板中。
- 验收证据和相关 ID 仍保留在历史验收文档与只读归档中；新项目文档可引用其为历史记录。

## 4. 分阶段执行顺序

### Phase 0：盘点、备份与例外清单（不改功能）

- 盘点所有 `fleet` / `Fleet` / `FLEET` / `dsh-fleet` 引用，按“当前公开接口、当前内部实现、当前文档/测试、冻结历史、外部状态”分类。
- 生成完整旧→新映射表（包括所有 `fleet_*` 工具、API 路由、环境变量、配置 key、类名、文件名、locale 文案、测试断言、脚本和 profile 项）。
- 生成 `docs/RENAME-EXCEPTIONS.md`（或在计划后附精确清单），覆盖冻结 eval/历史文档/旧状态归档/旧仓库。
- 完成旧状态归档演练与哈希校验；确认新 `~/.dsh/fishpond` 路径可创建且为空。
- 检查 `~/.dsh/AGENTS.md` 的 Fleet 派工段落、profile 的 `package.json`/`cordis.patch.yml`、三个子代理插件和所有外部引用（含 `fleet-secrets.env` 仅检查元数据）。
- 本阶段只产生文档、清单和归档，不改生产代码；归档完成前保留旧状态作为回滚依据。

### Phase 1：包、插件与 profile 改名

- 将目录 `plugins/dsh-fleet` → `plugins/dsh-fishpond`，更新 `package.json` 名称、exports、bin、构建产物路径和 lockfile。
- 同步重命名三个子代理插件目录、包名、Cordis id、README；保留 `subagent_*` 工具名（不含 fleet）。
- 更新 profile 的 `package.json`、`cordis.patch.yml`、link/install 依赖和插件管理器条目：移除 `dsh-fleet` 相关旧项，安装/启用 `dsh-fishpond` 及新子代理插件；更新 `AGENTS.md` 派工规则与工具名。
- 重载/启停插件，确认新插件 id 加载成功、旧插件条目不再注册、新状态目录初始化正常；在旧状态归档完成前不要写入新状态到旧目录。

### Phase 2：公开接口、配置与状态改名

- 将全部 `fleet_*` Fleet 工具改为 `pond_*`，更新 schema、注册、调用方、错误码文案、客户端、prompt 和文档。
- `fleet-ops` → `fishpond-ops`；`/fleet/api/*` → `/pond/api/*`；同源校验和前端请求同步。
- 默认状态目录/env/DB/setting key/session prefix/verifier prefix/branch prefix 全部切换为 Fishpond/Pond 命名。
- 当前架构、操作、验证、路线、工作模式等文档中的当前项目名和界面文案改用新名；历史归档保持旧名并加历史说明。
- 不提供旧 `fleet_*` 工具别名；新状态不迁移，避免旧工具名和旧数据路径残留。

### Phase 3：内部实现、测试与守卫

- 重命名 `FleetRuntime`、`FleetStore`、`Fleet*` 等内部类型/变量/文件名、日志文案、locale、样式/组件中的产品命名；保留 `foreman`、`Gate`、`worker` 等非 Fleet 语义词。
- 更新所有当前测试、fixture、脚本和 eval 运行器；冻结历史文件按例外清单不改；如当前 prompt 文本中的名称变化导致 `templateVersion`/hash 变化，按新协议重新记录当前测试，但不得修改冻结历史断言。
- 新增一个命名守卫（测试或脚本）：在排除 `RENAME-EXCEPTIONS.md` 所列路径后，当前 tracked 文件不得出现 `fleet`（大小写不敏感）；同时检查 package/profile/AGENTS 中不再有旧插件名。
- 执行 `pnpm typecheck`、`pnpm test`、`pnpm check:eval`、`pnpm build`；复核冻结资产 hash 和旧协议兼容断言；确认没有真实模型调用或凭据访问。
- 新插件离线加载/工具清单检查：确认 `pond_*` 工具存在、旧 `fleet_*` 不注册、状态目录为 `~/.dsh/fishpond`。真实模型/E2E 不因改名自动执行，需另行授权。

### Phase 4：新 GitHub 仓库与收口

- 创建新 GitHub 仓库，建议 `GnehSizum/dsh-fishpond`（最终 owner/名称按你的 GitHub 账号确认）；将当前 Git 历史完整推送到新仓库，不重写历史、不强制覆盖旧仓库。
- 本地 `origin` 切换到新仓库；旧 `dsh-fleet` remote 可保留为只读 `legacy` 或按你确认后移除；旧仓库保持归档/只读。
- 验证从新仓库重新 clone 的项目可安装/构建；更新当前 profile 为新仓库/新本地 link；确认旧 profile 链接、旧状态目录不再被使用。
- 清理本次产生的临时文件、旧插件缓存和旧归档验证副本；不删除历史归档；最后复核例外清单，记录最终 commit/仓库 URL/归档路径。

## 5. 验收门槛

- 当前 tracked 文件中 `fleet` 搜索结果只命中历史例外清单；当前插件名、工具名、API、状态目录、DB/env/session/branch 前缀全部为新命名。
- `package.json`、profile、`cordis.patch.yml`、`/home/muzs/.dsh/AGENTS.md` 中不再有旧 `dsh-fleet` / `fleet_*` 当前配置。
- `pnpm typecheck` / `pnpm test` / `pnpm check:eval` / `pnpm build` 通过；冻结历史资产 hash 未变，旧协议断言保持兼容（或有明确批准的升级记录）。
- 旧 `~/.dsh/fleet` 已转入只读归档并校验，新 `~/.dsh/fishpond` 干净初始化；恢复/取消不会读取旧状态。
- 新 GitHub 仓库可 clone、安装、加载新插件；旧仓库未改写。
- 无活动 DSH/Fleet/Fishpond 运行/临时进程或凭据泄漏；所有临时配置、审批、归档验证文件按计划清理或保留。

## 6. 回滚与风险

- **回滚策略**：重命名在独立提交/阶段完成后验证；切换 profile 前保留旧插件安装和归档状态。若新插件无法加载或严重回归，恢复旧 profile 链接、旧目录与旧 remote（打包/归档不删除），停止使用新状态目录；不把新状态写回旧库。
- **冻结协议风险**：历史 eval/审计资产可能绑定旧字符串或 hash；Phase 0 先识别，冻结文件保持不动；不能为了过测试重算旧 hash。
- **工作树/归档风险**：移动旧 `~/.dsh/fleet` 会使旧 worktree 的 Git 元数据路径失效；归档仅作证据，不继续执行、不运行 `git worktree prune` 影响旧仓库历史。
- **Profile/AGENTS 风险**：旧工具名在更新 `AGENTS.md` 前可能让代理按旧提示调用失败；Phase 1 同步更新并在新会话验证。
- **GitHub 风险**：新仓库创建/权限需要你的 GitHub 认证；不读取或打印凭据；新仓库 push 前先在本地完成测试。
- **范围外项**：`~/.dsh/fleet-state`、`~/.dsh/fleet-secrets.env`、`fleet-logo-candidates` 和旧子代理插件的应用数据先只读盘点，涉及删除/改名/凭据操作另行确认。

## 7. 待最终确认的小项

- 新 GitHub owner/repo 完整路径（默认建议 `GnehSizum/dsh-fishpond`）。
- `fishpond-ops` 作为新 CLI 名是否接受（与 `pond_*` 工具前缀不同，但延续原 `fleet-ops` 与项目名的对应关系）。
- 冻结例外精确路径清单在 Phase 0 盘点后确认；若要求连历史归档也必须去掉旧名，需另行决定打破冻结兼容和重写历史的范围。
- 旧 `~/.dsh/fleet-state` / `fleet-secrets.env` 及 `fleet-logo-candidates` 的最终处置方式。
