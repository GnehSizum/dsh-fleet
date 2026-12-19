# 离线评测与历史记录

从仓库根目录使用已有开发依赖。评测复用根工具链，不随插件发布。

```sh
pnpm check:eval
pnpm exec vitest run evals/tests/eval-fixtures.test.ts
node --import ./tests/support/register-ts.mjs evals/stage1/formal/m5-pilot.mjs --preflight
```

第一条检查评测 TypeScript 并运行全部评测单测，第二条示范单文件执行。最后一条仅检查冻结协议和临时夹具，预期 `modelCalls: 0`，协议摘要为 `48ebb050e9031e5a352b9aa823a3fc1e13106a04ec6930016a97f7d5b2533629`。宿主预检另见下文。

[Stage 1 资产](stage1/README.md)与[评测矩阵](../docs/archive/EVAL-stage1.md)保留历史口径。历史命令中的 `pnpm test tests/eval-…` 或 `npm test -- tests/eval-…` 请改用 `pnpm exec vitest run evals/tests/eval-…`。混跑时仅给评测文件加 `evals/` 前缀。`tests/m25-input.test.ts` 验证产品输入，预设验收验证宿主集成，均留在核心目录。共享临时仓库和 TS 加载器也沿用原路径。

## M2.5 计量与排障

所有变更类型的 Verifier 输入都省略通过项的输出原文，同一命令的相同通过结果只发一份详情。未通过项保留诊断，`fleet_evidence` 和宿主门禁不变。离线字节测量与原门槛见 [M25-COST](stage1/formal/M25-COST.md)。[rev2 真实复测](stage1/formal/M25-REV2-RESULTS.md)维持 No-Go，1.5× 门禁暂缓。

[M5 离线指标](stage1/formal/M5-METRICS.md)按最终成功次数分摊全组成本，分列执行、编排审查、返工与缺测。用 `node evals/stage1/formal/m5-metrics.mjs --summary <批次目录>` 查看摘要。仅有旧 status 时保留原对照。

M2.5 观测器收到根会话事件后才打开评测 SQLite。启动失败、无会话、根进程中断分别查看 `launch_failed` / `root_start_failed`、`no_root_session`、`root_failed`。正常结束后最多再等约 1 秒补读匹配的会话日志。模型取实际 `request/header`，用量优先取 `step_end`，只用已结束且计量完整的日志步骤补缺。仍缺测则记录 `missing_root_model` 或 `missing_root_usage`，未知值保持 `null`。观测异常可查 `diagnostic` 的阶段和错误码。

rev2 样本 096（01/r1/C）的事件文件为空，会话目录为空，SQLite 无工单，进程收到 SIGTERM。原 runner 在没有会话时也会追加模型缺测，并吞掉了最初的观测异常。现场残留回滚日志，离线排他锁可复现启动期读取失败，具体异常码无法从旧记录确认。保留原批次和成本口径。

源码仓库另有 [Stage 1 固定报告回放与版本绑定](stage1/EVAL-INJECTION.md)，仅限评测，禁止用于普通工单。

## M6-Pilot 离线预检

在 Linux 上使用 Node 24+、Git、锁定依赖和可用的 `/usr/bin/bwrap`。从仓库根目录执行。

```sh
node --import ./tests/support/register-ts.mjs evals/m6/m6-pilot.mjs --preflight
node --import ./tests/support/register-ts.mjs evals/m6/m6-pilot-runner.mjs --preflight
```

两条命令及空参数均只做离线预检。成功时退出 0，输出 `modelCalls: 0`、`hostApproval: "pending"` 和[冻结协议](m6/M6-PILOT.md)的摘要。临时仓库验证轻量审批、只读依赖、缺陷及参考修复，合成记录只在内存中汇总。

宿主按[批次批准流程](m6/M6-PILOT.md#宿主批次批准)运行 `scripts/approve-m6-pilot.mjs --out DIR --approved-by NAME --reason TEXT [--ttl-ms N]`，只签字、不执行模型。真实 runner 每组都须显式提供 `--slot GROUP --out DIR --approval PATH`，启动前检查签字、时效、私有目录与批次顺序。预检和报告禁止传入 `--approval`。可用 `node --import ./tests/support/register-ts.mjs evals/m6/m6-pilot-runner.mjs --report --out <M6私有批次目录>` 校验已有记录并在该目录新建报告。禁止复用 M5 目录。

## M5 试点宿主执行器

2026-12-17 的 [M5-C2-v5 历史结果](stage1/formal/M5-C2-RESULTS.md)只对应[冻结协议](stage1/formal/M5-PILOT.md)的被测提交 `54c3ebe` 与协议摘要 `48ebb050…`。后续默认行为变更未纳入该批次。以下执行说明仅适用于冻结版本，v1 至 v5 均已封存，禁止续跑、覆盖或重新判分。

当前分支请使用页首的 `m5-pilot.mjs --preflight`。下方宿主 runner 的 `checkBuild` 会对照 `54c3ebe` 检查源码、包清单和构建配置，当前分支存在差异，预期拒绝。不要绕过版本检查。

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
