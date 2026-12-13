# Web 预设验收

验收环境为 dsh-fleet `0.21.0`、DSH `0.3.0-rc.1` 和 Node.js 24。三个根会话均使用独立 Web profile、Fleet 状态目录和随机 loopback 端口。

| 预设 | 根会话 Fleet 工具 | PTC 投影 | DS worker |
| --- | --- | --- | --- |
| `standard` | 通过。六个原生 schema 均出现在首轮请求，`fleet_status({})` 的空工单结果回到模型 | 不适用 | 已有多轮真实宿主验证，本轮未重跑 |
| `ptc` | 通过。首轮请求声明六个 Fleet SDK 绑定，`run_code` 调用 `fleet_status({})` 后空工单结果回到模型 | 通过 | 修复前真实模型调用复现外层 `run_code` 被拒。修复后隔离 Web fixture 验证了 worktree 内写入与越界拒绝，真实模型复验待授权 |
| `minimal` | 通过。六个原生 schema 均出现在首轮请求，`fleet_status({})` 的空工单结果回到模型 | 不适用 | 未运行真实 worker。原生 `read`、`write` 和 `edit` 关闭，依赖这些能力的任务使用 `standard` |

`0.1.30` 的真实 PTC worker 收到 `Tool scope could not be verified`。审计显示 Fleet 将外层 `run_code` 归为 `unknown_tool`。默认 PTC 运行时能调用 Node API，因此 Fleet worker 只接受 `return await tools.name({...})` 形式的一条已声明的 SDK 调用，参数须为 JSON 对象，程序级权限升级会被拒绝。实际的内层工具调用仍逐次经过 Fleet 策略。根会话使用 DSH 的常规 PTC 规则。自定义预设若关闭 Fleet 依赖的 `tools` 服务，或隔离了根会话所需的工具作用域，Fleet 工具不可用。

## 复现

在源码目录完成 `pnpm build`，并把 `dsh` 放到 `PATH`。也可通过 `DSH_BIN` 指定 DSH CLI 的 Node 入口。

```sh
pnpm build
for preset in standard ptc minimal; do
  PRESET="$preset" node tests/presets-acceptance.mjs || exit 1
done
```

脚本默认在 `/tmp` 创建独立的 `DSH_HOME`，Fleet 状态放在其 `state` 子目录。可通过 `PROFILE_DIR` 和 `STATE_DIR` 分别指定空目录，避免跨验收复用状态。脚本在本地注册 fixture 适配器，校验工具调用 ID 和模型收到的 `{"tickets":[],"total":0}`，打印 `PRESET_ACCEPTANCE_PASSED <id>` 或 `PRESET_ACCEPTANCE_FAILED <id> <reason>`。Web 进程在完成或超时后退出，隔离目录保留用于排查。

真实模型验收使用已有的 DSH 登录，需有可用的 DeepSeek 账户及模型额度。给 `DSH_CREDENTIALS_FILE` 传入账户凭据文件的路径。脚本只把副本放进独立 profile，退出时移除副本。

```sh
PRESET=ptc LIVE_DS=1 DSH_CREDENTIALS_FILE=/path/to/.credentials.yaml \
  node tests/presets-acceptance.mjs
```

根会话发出的 `fleet_delegate` 由 fixture 固定，worker 通过真实 provider 执行。脚本验证工单为 `ready`、报告符合 schema、`ptc-worker.txt` 内容为 `ok`、worker 采用 PTC 预设，并在该工单审计中核对 `write` 或 `bash` 的允许记录。成功时输出 `PTC_WORKER_ACCEPTANCE_PASSED`，并附工单 ID、工具名和 `run_code` 调用证据。可识别的 provider 不可用会输出 `PTC_WORKER_ACCEPTANCE_SKIPPED` 及原因，其余失败输出 `PTC_WORKER_ACCEPTANCE_FAILED`。
