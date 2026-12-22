# S2 · Linux x64 独立出口实验

2026-12-22，基线 `e757cf0`。在[选型实验](SANDBOX-S2-SPIKE.md)的预连接 fd 上增加一次性回环中转。标准 Node 客户端已在真实 bwrap 空笼和链接工作树内访问本地假 HTTP、HTTPS 服务。仅供离线实验，无部署开关，未接入 Agy、Codex、Grok、Verifier、规划器或 Gate 0。

## 接口与进程边界

[实验入口](../src/app/linux-egress.ts)共用 `experimental: true`、`policy`、合成解析器 `resolve`、客户端 Node 源码 `source`、1–60000 ms 的 `timeoutMs` 和可选 `signal`。返回 `{ pid, done, disconnect }`。源码走 stdin，不转发 stdout、stderr 或异常正文。调用方持有假服务端口至工单结束，并独立检查请求命中与结果。`done` 仅报告进程结果。

- `startEgressExperiment(options)` 保留旧空笼入口。实验客户端直接识别 fd 5，可串行 GET，无 TCP 代理或 CONNECT。
- `startProxyExperiment({ ...options, mode, worktree? })` 要求显式选择 `http` 或 `connect`。每次运行只接收一条 TCP 连接。省略工作树时工作目录为私有 /tmp。指定时须是可信调用方独占的规范链接工作树，沿用嵌套挂载、硬链接、特殊文件等检查。仅挂载工作树及其只读 .git 指针，Git 共享目录留在笼外。

[LinuxBwrapCage](../src/app/linux-bwrap.ts) 保留 `--unshare-all`、PID 隔离、`--die-with-parent`、全部丢弃 capabilities、私有 tmpfs 和 x64 seccomp。没有 `--share-net`。本机 bwrap 已启用私有 lo，无需 ip、路由或 NET_ADMIN。socket 仍仅放行 IPv4/IPv6，禁止新建 Unix socket 和 io_uring。客户端可以在本笼内建立 IP 连接。通往宿主假服务的唯一网络路径是宿主预连接通道。

1. 宿主固定 fd 3 的过滤器、fd 4 的 Node 可执行文件，单独为实验提供双向 fd 5。工作树和 .git 分别使用 fd 6/7。生产 Agy 仍用 fd 5 挂载 HOME，不能叠加此通道。
2. 以空环境运行只读 /node，用固定 `-e` 程序启动中转，禁用 SIGUSR1 调试入口。程序不拼接客户端源码，不从工作树加载脚本。先监听本笼 `127.0.0.2:0`，再用 /node 和 `--use-env-proxy` 启动客户端，仅传入生成的 HTTP_PROXY、HTTPS_PROXY 和标准流。监听失败则不启动客户端。第一次接入即关闭监听，双向转发字节。
3. 中转与客户端同 UID、同 PID 和网络命名空间。客户端可能干扰中转，授权检查全部留在宿主。宿主只把已连接流送入 HTTP 解析器，不开启代理端口。取消、超时、disconnect 中止上游并终止 bwrap 进程组，等待 close。通道关闭会销毁隧道。中转退出时由 PID 命名空间回收后代。失联不重连，不提供直连回退。

## 授权与协议限制

[compileLabPolicy](../src/app/egress-policy.ts) 要求 allow、deny、host、address、port。仅 ASCII `.test` 名和最左 `*.` 非空子域，配置统一小写并移除单个尾点。deny 优先，空 allow 全拒，空 deny 不额外拒绝。allowLocal 默认 false。打开后仍只接受指定规范域名、1024–65535 端口和单一回环 IP，限 127.0.0.1 或 ::1。每次拨号取完整 A 与 AAAA，空集、错误族、任一地址不等于固定 IP 均拒绝。私网、链路本地、映射地址和元数据地址都无法获得例外。解析异常返回 502，不回退到系统解析。

明文代理请求必须有唯一一致的 Host，仅允许额外的 Connection 及中转模式下的 Proxy-Connection，值限 close 或 keep-alive。不转发客户端头。拒绝认证、Cookie、请求体和升级。

- `http` 只接收绝对 HTTP GET，路径限字母、数字、下划线、短横线和单斜杠分隔。逐跳重建请求，数值 IP 拨号并保留 Host，最多三次同源跳转。只回传成功正文（最多 64 KiB），不透传响应头。拒绝 CONNECT。
- `connect` 只允许精确的 `域名:端口`，拒绝随头预送的隧道数据，建立上游连接后才回复 200。此授权允许向固定端点传输任意 TCP 字节。宿主不终止 TLS，无法强制 TLS、检查 SNI、认证头、隧道内 Host 或重定向。仅允许在独占的假服务上验证，不用于共享 IP、多租户服务或凭据代理。

## 如何复验

在 /tmp 之外、有 Git 元数据且已安装锁定依赖的仓库运行 `pnpm exec vitest run tests/egress.test.ts tests/sandbox.test.ts`。出口文件的 26 项须全部执行。非 Linux x64 或缺 bwrap 时只运行两项策略测试，跳过不能作为验收。需用户命名空间、seccomp、双栈回环、S1 固定运行库、libatomic.so.1、libstdc++.so.6、libgcc_s.so.1、支持环境代理的 Node、Git 和 OpenSSL。未新增 npm 依赖。

实测 Linux 7.0.0-44-generic x86_64、bwrap 0.9.0、Node 26.15.0、OpenSSL 3.0.13。外层断网 bwrap 使用空 HOME、独立 tmpfs /tmp 及 /mnt 下的测试副本。假服务在外层随机端口监听，工作负载再建独立命名空间。[测试](../tests/egress.test.ts)只用合成解析记录和临时证书，私钥留在测试进程内存。

| 检查 | 实测结果 |
| --- | --- |
| 两种布局的标准客户端 | 原生 http.get 经同源跳转取得 200 和预期正文，假服务看到原 Host。https.get 经 CONNECT，客户端信任临时自签证书并验证域名，取得 200 和预期正文 |
| 文件和网络 | 两种布局下写根目录失败，私有 /tmp 可写，Unix socket 得 EPERM。工作树可写，.git 写入和删除均失败，共享目录不可见。代理使用前后直连宿主 IPv4 均 ECONNREFUSED，用后代理端口也拒绝连接。旧 fd 测试另覆盖 IPv6 和主动关桥后直连 |
| 拒绝 | 13 组 CONNECT 负例均返回 403，假服务累计 TCP 连接为零。覆盖错域、字面量、错端口、错 Host、认证、错误模式、策略冲突、空 allow、默认关闭本地及混合禁用记录。HTTP 拒绝跨目标跳转和重新解析后的禁用地址 |
| 回收 | 两种布局分别在活动 TLS 请求中超时、取消、主动断桥和杀死中转。假服务活动连接归零，bwrap、中转、客户端和另建进程组的后代 PID 均消失 |

## 生产接入前

1. 独立核验真实 Agy 的端点、代理协议、长连接、并发与失败语义。另行设计 HOME 和通道的 fd 分配。Auth Proxy 仍受认证、签发、刷新和撤销协议阻塞，未做凭据注入。
2. 补测可达私网、受控 DNS 与 CNAME、UDP、TLS/SNI 与服务身份、端口重占、宿主崩溃和恶意资源消耗。Linux ARM64、macOS 未验证。
3. [规划器](../src/app/sandbox.ts)继续精确匹配。生产 Agy 外笼仍为 unrestricted / oauth-copy，预检仍为 offline / none，原生 CLI 网络仍为 unverified。实验不发布能力或回执。按工单核验执行证据并获明确授权后再评审 restricted，认证能力单独验收。
4. 若可直连、禁用目标被命中、出现泄漏、残留或原隔离退化，立即 disconnect 并等待 done，停止调用实验入口。要求新能力的请求继续拒绝启动，禁止回落到共享网络或 OAuth 副本。无需修改生产配置。
