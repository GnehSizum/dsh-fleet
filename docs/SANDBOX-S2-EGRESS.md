# S2 · Linux x64 独立出口原型

2026-12-22，基线 `769b2cc`。已验证[选型实验](SANDBOX-S2-SPIKE.md)提出的预连接 fd 路径。仅限本地假 HTTP 服务。没有部署开关，也没有接入 Agy、Codex、Grok、Verifier 或 Gate 0。

## 如何复验

在已安装锁定依赖的 Linux x64 仓库运行 `pnpm exec vitest run tests/egress.test.ts tests/sandbox.test.ts`。核对出口文件的 12 项全部执行。非 Linux x64 或缺 bwrap 时只运行其中两项策略测试，跳过不能作为验收。需要可用的用户命名空间、seccomp、IPv4/IPv6 回环和 S1 固定运行库。实验额外挂载 Node 所需的 libatomic.so.1、libstdc++.so.6 和 libgcc_s.so.1。未引入 npm 依赖，无需 slirp4netns、socat、网卡或宿主防火墙规则。

本次实测 Linux 7.0.0-44-generic x86_64、bwrap 0.9.0、Node 26.15.0。全套复验在另一个断网 bwrap 中使用空 HOME 和 tmpfs /tmp。此层承载假服务，工作负载再建独立命名空间。[测试](../tests/egress.test.ts)只用内存合成记录、随机标记和临时端口。

| 检查 | 实测结果 |
| --- | --- |
| 正向与隔离 | 预连接通道获取 200 和预期正文，目标看到原 Host。笼内直连宿主 IPv4、IPv6 监听器均 ECONNREFUSED，关桥后 IPv4 仍失败。新建 Unix socket 得 EPERM |
| 授权 | 并发四笼访问同一服务，仅授权工单命中。认证头、字面量、错误 Host、非批准域、跨目标跳转均无额外命中。重定向后混入 ULA 时拒绝下一跳 |
| 回收 | 成功和非零退出后 bwrap PID 消失。超时、取消、宿主断桥时，挂起的上游连接归零，bwrap 和观测到的后代 PID 消失，含独立进程组的子进程。未创建代理监听端口、文件 socket 或凭据文件 |

## 接口与边界

- [startEgressExperiment](../src/app/linux-egress.ts) 必须给出 `experimental: true`、策略、合成解析器、Node 源码和 1–60000 ms 超时，可传 AbortSignal。返回 pid、done、disconnect。源码走 stdin，使用空环境，不转发 stdout、stderr 或异常正文。done 报告进程结果，不能证明客户端实际发过请求。
- 复用 [LinuxBwrapCage](../src/app/linux-bwrap.ts) 的空探针布局、固定二进制 fd、私有 tmpfs、PID 隔离和 x64 过滤器。保持 `--unshare-all`，拒绝 `--share-net`。仅实验调用追加匿名双向 fd 5。宿主 HTTP 解析器仅接收这一条连接，不调用 listen。每次调用独立持有策略、请求取消器和计时器。断桥或取消会中止请求并终止进程组，等待子进程 close。客户端自行关闭空闲通道后只剩离线执行能力。
- [compileLabPolicy](../src/app/egress-policy.ts) 要求 allow、deny、host、address、port。仅 ASCII `.test` 名和最左 `*.` 非空子域，配置统一小写并移除单个尾点。deny 优先，空 allow 全拒，空 deny 不额外拒绝。allowLocal 默认 false。打开后仍只接受指定规范域名、1024–65535 端口和单一回环 IP，限 127.0.0.1 或 ::1。每跳分别取全部 A 与 AAAA，空集、错误族、任一地址不等于固定 IP 均拒绝。私网、链路本地、映射地址和元数据地址都无法获得例外。解析异常返回 502，绝不回退到系统解析。
- 仅串行绝对 HTTP GET，路径限字母、数字、下划线、短横线和单斜杠分隔。要求唯一匹配的 Host，仅容许额外的 Connection 头。逐跳重建请求，用数值 IP 拨号，保留 Host，最多三次同源跳转。只回传成功正文（最多 64 KiB），不透传响应头。无 CONNECT、TLS、凭据注入或代理环境继承。须由可信测试方持有假服务端口至工单结束，未验证端口被重新占用的服务身份。

## 生产接入前

1. 当前仅支持识别 fd 5 的 Node 实验客户端。若 CLI 需要普通 TCP 代理，先验证独立桥的进程隔离、失联和替代通道。不能占用 [Agy](../src/app/agy-cage.ts) 的 HOME fd 5 或工作树 fd 6/7。工作树与空笼分别复测 Git、文件和后代清理。
2. 补测可达私网、真实受控 DNS 与 CNAME、UDP、TLS 证书与 SNI、宿主崩溃、恶意资源消耗和长连接。ARM64、macOS 均未验证。Agy Auth Proxy 仍受端点、认证、签发与撤销协议阻塞。
3. [规划器](../src/app/sandbox.ts) 继续精确匹配。生产 Agy 外笼仍为 unrestricted / oauth-copy，预检仍为 offline / none，原生 CLI 网络仍为 unverified。实验不发布能力或回执。仅在独立核验和显式授权后评审 restricted，认证能力单独验收。
4. 若可直连、禁用目标被命中、出现泄漏、残留或原隔离退化，立即 disconnect 并等待 done，停止调用实验入口。要求新能力的请求继续拒绝启动，禁止回落到共享网络或 OAuth 副本。无需修改生产配置。
