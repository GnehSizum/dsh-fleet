# Agy P1 实机验收记录

日期：2026-12-22。环境：Linux x64 bwrap，真实个人 OAuth，独立测试仓库与临时 profile/一次性宿主审批。以下为脱敏运行 ID 与结论，不包含凭据、邮箱、OAuth 内容或原始工具输出。

## 1. 单票、取消与超时

- 单票真实 Agy 冒烟：`AGY_FLEET_OK` 成功；
- 运行中取消：工单 `2fe7ac2a-93d4-4119-831c-cb766d78bf29` 取消成功，无残留进程；
- 总时限超时：真实 Agy 测试任务返回 `timeout`，临时 HOME 与子进程清理完成。

## 2. 团队审批与生产验收

- 最小团队审批冒烟：团队 `agy-p1-1797924724398` 成功，确认 `agyIsolationConfirmed: true`；
- 完整团队生产验收：团队 `agy-p1-final2-1797927208308`，工单 `cad64958-b4a9-4c43-b4ed-96de7f383426`，run `f5dd1cb0-e67b-4d38-a29e-420168140091`，成功：
  - Builder 为 Agy `gemini-4-neon-high`，独立验收器为 DeepSeek `deepseek-flash`，`crossFamily: true`、`crossProvider: true`、`degraded: false`；
  - Gate0 通过，反作弊无发现，集成检查 `npm test` 退出码 0；
  - `production.status = accepted`，`reasons = []`；
  - 同运行审计存在 `agy / bwrap-worktree / runId`，`sandbox_launch` 为 `outer-cage / bwrap-args`。

## 3. 隔离宿主重启与清理夹具

提交 `4ef8c4b` 新增可选真实 Agy 重启夹具；默认离线测试跳过实机用例。

- 正常停机（SIGTERM）：run `95b1d99f-d5de-4c89-ae69-bc75bf739b4c` 经 `Scheduler.close()` 取消，重启后保持 `cancelled`，无重复派发；ACP 管道、进程、fd、临时 HOME 与 OAuth 副本已清理；
- 异常中断（SIGKILL）：run `c61b1a47-73d4-4fc7-ba23-90070565bdf7` 重启对账时确认旧 worker 已退出，旧 run 记为 `recovered`，工单安全回到 `queued`，无重复 run/回执；强杀留下一个已确认归属的临时 OAuth HOME，按第 4 项人工核实归属和 inode 后清理。

## 4. live DSH Web 宿主重启

验证了两种重启方式：

1. 首次由外部重新拉起新宿主：旧宿主 PID `143829` 停止后，团队 `agy-p1-live-1797929443004`（工单 `8cbb421a-35c1-4d4d-b2cc-3b80146e42cc`，run `b1a4c2df-4410-4592-a8a4-e85956cecf43`）恢复为 `blocked` 后转 `failed / executor_exited`；旧审批 `25bb4f55-a3f3-45e9-88d2-14f75e0a42c3` 的 `fileHash` 与 `planDigest` 保持不变；只有一条 run，投递被撤回/丢弃，无重复派发；无 Agy/bwrap/临时 HOME 残留。
2. 自动编排重启：通过 systemd user unit 启动编排器，旧宿主 PID `2097748` 收到 SIGTERM 后优雅退出（`old_host_stopped graceful: true`），编排器用独立 systemd user unit `dsh-web-p1-1797930162750` 启动新 `dsh web --no-open`（PID `2102471`）。团队 `agy-p1-live2-1797930029603`（工单 `a0c58337-e465-455b-9adf-edd322675cfc`，run `1fb22575-6549-44e3-a262-5ce9c8ae038a`）恢复为 `failed / executor_exited`，恢复报告先 `blocked` 后 `failed`；审批 `9432093c-c6f7-49f8-b981-d91da9a34243` 的绑定保持；无重复 run/delivery，无残留 worker/HOME；编排器报告 `success: true`、`profileRestored: true`。

两次 live 重启都观察到宿主 SIGTERM 后旧 Agy worker 未在宿主退出瞬间清理完成，恢复路径按既有规则先进入待核查/blocked，确认退出后结算为 `failed / executor_exited`，没有重复执行或绕过审批。未对强杀 live 宿主做额外清扫；隔离 SIGKILL 夹具的临时 HOME 残留边界如上。

## 5. 边界与当前状态

- 全部临时 profile 覆盖、审批文件和备份已恢复/清理；默认团队仍关闭，Agy 保持 Linux x64 条件默认启用；
- 自动重启编排器托管在 systemd `--user`，它不是开机自启服务；本次新宿主由 transient unit `dsh-web-p1-1797930162750` 运行，重启机器后需重新启动 DSH Web；
- 未进行 shell 之外的网络/凭据代理，不涉及 ADR-0004 禁止项。
