# Agy bwrap 最小挂载探测（Stage 0）

日期：2026-12-19；基线：`8e0fb69`；只做无模型调用的本地探测，未读取真实凭据、未启动 ACP 会话或模型。

## 已确认

- `/usr/bin/bwrap` 可启动；最小探测试验使用 `--die-with-parent --unshare-pid --proc /proc --dev /dev --tmpfs /tmp`，只读挂载 `/usr`、`/bin`、`/sbin`、`/lib`、`/lib64`、`/etc` 和宿主 `agy` 可执行文件，`HOME=/tmp`、空写目录、`--chdir /tmp`。
- 在该空笼中 `agy --help` 可正常输出帮助并退出；`agy acp --help` 也可正常输出 ACP 子命令帮助并退出（stdin 关闭，未启动服务）。
- 说明 Agy 二进制本身不要求可见主仓或工单 worktree；候选 Stage 1 空笼只读审阅只需进一步收敛 `/etc`/认证/网络挂载，不应裸绑 `$HOME` 或仓库。

## 未验证/下一步

- 尚未验证 `agy acp` 实际会话、认证（Google 账户/凭据路径与写缓存）、模型网络访问、最小 `/etc` 子集、工作树写笼和 `.git` 绑定；这些必须在 Stage 1 实现前单独探测并 fail-closed。
- 在完成隔离验证前，`agy.enabled` 仍默认 false，静态团队与讨论室 Agy 继续拒绝；不因本探测提前启用。
