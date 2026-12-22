# S2 选型实验 · Linux 网络与凭据隔离

**S2 已收口。** 本文保留 2026-12-22 基线 `60bfc0c` 的选型记录。后续[独立出口实验](SANDBOX-S2-EGRESS.md)已完成 Linux x64 本机验证。[路线](SANDBOX-PLAN.md)暂不引入 `@vscode/sandbox-runtime`，不发布 Auth Proxy 或公网出口代理。Agy 认证和端点协议仍阻塞，ARM64、macOS 未验证，S3 待实施。

[ADR-0004](adr/0004-sandbox-egress-compliance.md) 适用于复验。仅限断网环境、受控 `.test` 名和独占回环假服务。下文占位符和合成头仅记录历史对照，禁用地址只作负例。不得改接真实 AI 端点、公网或其他代理，不得使用、转发或代注入真实凭据。

## 选型依据

| 维度 | npm 0.0.1（下称 SRT） | Fleet LinuxBwrapCage + 临时 HTTP 代理 |
| --- | --- | --- |
| 文件和 Git，实测 | 默认可读树外样本。允许工作树写时可改 linked worktree 的 `.git`，需额外拒写 | 树内创建成功，树外样本不可读，`.git` 不可写。保留原 fd 挂载 |
| 网络，实测 | 隔离网络 + HTTP/SOCKS 桥。域名拒绝生效，允许名可通往宿主回环。断 HTTP 桥后该路径与直连都失败 | 当前共享网络可绕过代理。去掉共享后连假代理也不可达，尚缺受控桥 |
| 凭据 | 发行版可转发 CONNECT，未证明能向加密请求注入凭据 | 合成占位符换宿主合成头可行，仅限固定 HTTP 假端点。正式 Agy 仍为 `oauth-copy` |
| 生命周期 | Manager 持有进程级配置、监听器和信号处理器。三轮串行 reset 正常，建议每工单独立宿主进程 | 可沿用工单进程组和 HOME 清理。还需管理桥、代理、活动连接、撤销与异常退出 |
| 维护与共存，评估 | 已有双代理，但新增 Node 依赖、原生执行文件、socat、rg 和 shell 命令封装。需逐版本复测策略和构建产物 | 保留现有策略和参数接口，代价是自行维护出口、解析、桥接及清理。两案都不应全局改环境或给 Codex/Grok 强套外笼 |

**证据范围**　Ubuntu 24.04.5，Linux 7.0.0-44-generic x86_64，Node 26.15.0、npm 12.2.3、bwrap 0.9.0。实验在额外的 `bwrap --unshare-all` 内进行，下文“宿主”指该层，只有 lo，绝不路由到外部。外部下载限公开发行物和元数据。隔离环境使用临时 HOME、独立 Git 仓库的两个 linked worktree、合成 hosts、UDP DNS、双栈 HTTP 假服务。未登录、未调用模型、未读取用户认证存储。所有凭据样本由进程内随机生成。未修改 Fleet 源码、依赖或 profile。

## 发行物与许可核对

- [npm registry](https://registry.npmjs.org/@vscode%2fsandbox-runtime) 快照只有 `latest → 0.0.1`（5 月 3 日 UTC），另有 `0.0.49-dev`（5 月 1 日）。按标签选择 [0.0.1 tarball](https://registry.npmjs.org/@vscode/sandbox-runtime/-/sandbox-runtime-0.0.1.tgz)。Node `>=18.0.0`，Fleet 要求 `>=24`。发布账号字段为 `microsoft1es`，repository 仍为 `git+https://github.com/anthropic-experimental/sandbox-runtime.git`。
- 包内 package.json 和 Microsoft [v0.0.1](https://github.com/microsoft/vscode-sandbox-runtime/blob/8e07c64f55947f6d467e72b3a752688cc0b314a9/package.json) 的字段核对一致。实算 SHA-512 匹配 registry integrity，tarball SHA-256 为 `94c9c8c791c72ea4f5b6c9c480d7094471174eb7aee5e0a228c82981077b5fc4`。有 dist.signatures，未验签，查询响应未见 gitHead 或 dist.attestations。尚无法独立证明二进制与标签源码一致。
- 解包 1,244,804 字节，79 文件。根目录 LICENSE、README.md、package.json，dist 内 18 组 JS、声明及各自 map（cli、index、utils 5 组、sandbox 11 组），vendor 内 build.ts、apply-seccomp.c、seccomp-unix-block.c 和一个 **x64** 静态 stripped ELF。下方命令列出全清单，排序后 SHA-256 为 `5aee22077d5747f2dd78d2cc6dc262e906ec5c6e492e67799ec6674de7b1b2e5`。
- [main 快照 2006702](https://github.com/microsoft/vscode-sandbox-runtime/blob/2006702b268da0c42b888720bb95951cbec7c76b/package.json) 自报 `0.0.2`，本次 registry 未列此版。相较发行包，新增 node-forge ^1.4.0，shell-quote 升至 ^1.8.4、zod 改为 ^4.6.6。[源码配置](https://github.com/microsoft/vscode-sandbox-runtime/blob/2006702b268da0c42b888720bb95951cbec7c76b/src/sandbox/sandbox-config.ts) 新增 filterRequest 和实验性 tlsTerminate。不可据此推断 0.0.1 可解密或改写 HTTPS。0.0.x 的接口和依赖已有变化，如再评估须固定包、传递版本和原生哈希，隔离适配层并复跑边界测试。
- [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) 与包 LICENSE 一致，和上述 main 的 LICENSE 逐字节相同。以下是临时 npm lock 的完整生产依赖树，四项均有 MIT LICENSE，无更深生产依赖。此次安装树未见独立 NOTICE。若分发，保留许可证、版权及适用的归属声明，标明修改，复核新增 NOTICE、静态链接组件来源及再分发义务。此清点不替代法务审查，未覆盖开发版及未发布依赖树。

| 依赖 | 声明 | 本次解析 |
| --- | --- | --- |
| @pondwader/socks5-server | ^1.0.10 | 1.0.10 |
| commander | ^12.1.0 | 12.1.0 |
| shell-quote | ^1.8.3 | 1.12.0 |
| zod | ^3.24.1 | 3.25.76 |

宿主原本无 socat。按本机 apt 索引核对 Ubuntu amd64 包哈希后仅在临时目录解包。其 copyright 标 GPL v2，系统 bubblewrap 主体标 LGPL-2+。这些外部工具和静态 helper 需单独清点，不能沿用 npm 许可结论。静态检查显示 SRT 缺 socat 会报依赖错误，缺 seccomp helper 可能只给警告，且会搜索全局 Anthropic 包。本项目若接入，应验证固定路径、架构、摘要和实际拒绝效果，缺失即停。

## 文件实验

SRT 使用 `SandboxRuntimeConfigSchema.parse`，对绝对路径配置下列集合。W 为临时工作树，其余路径相对 W。写探针追加标记并从宿主复查，避免把临时覆盖当作持久写入。

| 配置或样本 | 实测 |
| --- | --- |
| allowWrite = W、hidden/rw，denyWrite = ro、masked | open 可读写，ro 可读不可写。../outside 可读不可写。默认可读面比 Fleet 大 |
| denyRead = masked、exact、hidden，allowRead = exact、hidden/back | masked 内容不可得且不可写，exact 同路径读例外生效、可写。hidden/back/a 恢复只读 |
| hidden/rw/a 与 hidden/lost | 前者因显式子目录写挂载恢复读写。后者原文不可见，笼内可新建同名文件，宿主仍为原值 |
| W/.git | 只允许 W 写时追加落盘。再把 .git 加入 denyWrite，追加失败。Fleet 对照四轮均无法打开写句柄 |

静态交叉核对发行包 `dist/sandbox/linux-sandbox-utils.js` 的挂载顺序与 `sandbox-manager.js` 的路径处理。读例外、拒写及被遮挡后的重挂载各有不同语义。Linux 写规则含 glob 会被过滤或处理尾部 `/**`，不能当作逐文件租约。未验证任意嵌套、链接竞态及所有默认可写目录。

## 网络实验

SRT 每组重新 initialize，无 ask 回调、无上游代理，显式 `allowLocalBinding=false`。组 A 允许 `*.lab.test`、拒绝 `no.lab.test`。HTTP 强制走笼内 3128 并清空 curl 的 no-proxy 例外，SOCKS5h 走 1080。直连单独禁用代理。假 HTTP 监听 18080。下表 000 表示未收到 HTTP 状态，另核对服务命中。

| 条件 | 实测与限制 |
| --- | --- |
| A，域名 | ok.lab.test 为 200。no.lab.test 同时匹配两表为 403。裸 lab.test、other.test 均 403 |
| A，重定向 | ok 的 /go 返回 302 到 no，curl -L 最终 403，服务仅收到第一跳 |
| A，CONNECT / SOCKS5h | ok 各 200，no 分别为隧道 403 和 SOCKS 拒绝码 2。隧道内仅传明文 HTTP |
| A，地址与本地网络 | 强制代理访问 127.0.0.1、localhost、[::1] 都为 403。同样的 IPv4、IPv6 回环由 ok、v6 两个允许名解析时均为 200。笼内 TCP bind 成功，创建 AF_UNIX 为 EPERM。allowLocalBinding 无法承担目的地址过滤 |
| A，DNS | HTTP 走隔离 hosts/NSS，missing.lab.test 返回 502。独立 UDP 假 DNS 127.0.0.1:1053，宿主对照 resolve4 成功，笼内直查 ECONNREFUSED，服务总计 1 次查询。未验证真实递归 DNS |
| A，私网 | lan.lab.test 指向 10.77.0.1，返回 502。隔离环境给 lo 增加私网地址报 EPERM，无可达私网服务。502 不能证明策略拒绝 |
| A，直连与故障 | 禁用代理直连 v4/v6 均 000。另一条命令先得 200，在同一笼运行期间仅终止对应宿主 HTTP socat，再走 HTTP 代理为 curl 52，直连 v4 为 000。仅证明该桥中断时未直通，未切断 SOCKS 或验证存量连接 |
| B，允许表为空 | 同一拒绝表，ok、127.0.0.1、localhost、10.77.0.1 全 403，零命中。源码对未命中者可询问回调，不能启用自动批准 |
| C，显式允许 127.0.0.1、localhost、10.77.0.1 | 依次 200、200、502，ok 为 403。环境自带 NO_PROXY 含本地地址，强制代理和应用默认行为须分测 |
| 配置 schema | 拒绝 `*`、`*.test`、带协议或端口、`[::1]`。接受 `*.lab.test`、IPv4、`a..b`、`x y.test`。后两例仅为配置校验结果，不能据此声称能联网 |

三组假 HTTP 命中数为 6、0、2。每条命令结束调用 cleanupAfterCommand，每组 await reset，两个 socket 路径都消失，两监听端口均 ECONNREFUSED，隔离 PID 空间内无 socat 残留。未测管理器被 SIGKILL、并发工单或长连接排空。发行包允许关闭 network.enabled、指定外部代理端口并从环境继承上游代理，集成时需锁定配置并清空继承值。

## Fleet 对照及协议缺口

[LinuxBwrapCage](../src/app/linux-bwrap.ts) 临时副本只展开构造器参数属性以便 Node 直接加载 TS。用原 probeCapabilities、buildCageArgs、spawn、fd 和 x64 过滤器运行 libc 假客户端，私有 HOME 为空，不经过 Agy 认证入口。客户端只取得随机占位符和 HTTP_PROXY，依次请求代理与直连。宿主另生成随机秘密，假服务只记录认证匹配和占位头是否存在。

| 组别 | 代理 / 直连 | 含义 |
| --- | --- | --- |
| 原参数，代理在线 | 200 / 401 | 代理仅向固定 GET、域名、端口和路径重建请求，命中含正确认证头且不含占位头。直连可达但无认证 |
| 原参数，代理关闭 | 不可达 / 401 | 共享网络允许客户忽略环境代理，无法强制断网。直连两次均把占位头交给假端点 |
| 仅过滤掉 `--share-net`，代理在线、关闭各一次 | 不可达 / 不可达 | 隔离后无法直连，也缺少到宿主代理的通道 |

代理端另做 HTTP 断言。默认关闭本地访问时 ok 得 403，打开测试例外后仅允许固定 127.0.0.1。假 UDP DNS 返回的 10.77.0.1、169.254.169.254 均被拒，冲突名、IP 字面量及未授权名同样 403。错误占位符和置为无效后均 401。四次 DNS 查询，三次目标命中。这里只测试单 A 记录和内存撤销标志，未实现真实短期签发、刷新、并发隔离、完整日志脱敏或 HTTPS。假服务 401 证明连接到达，不能算网络拦截。

**Agy 1.6.1，Auth Proxy 未支持。** 断网空 HOME 仅读取 `--version`、`--help`、`acp --help`。顶层有 --model 和 --settings，未列通用模型 URL、短期 token 或代理配置键。ACP 的 `--cloud_code_endpoint` 明示 CCPA API，默认主机 daily-cloudcode-pa.googleapis.com。另有 --login、--use_stubby_auth 和 stdio JSON-RPC。未找到本机独立 man 配置说明。[既有 ACP 探针](CAPABILITY-MATRIX.md)记录 oauth-personal、gemini-api-key、agent-platform，本轮未开 ACP 会话。[现有环境](../src/app/agy-oauth.ts)没有传入 HTTP(S)_PROXY，CLI 是否遵循环境代理、NO_PROXY 及各子进程是否一致均未知。

需上游确认可替换端点覆盖的请求、协议与 TLS 信任、受支持的非交互占位认证、受众与作用域、短期签发、续期及撤销、重试和遥测去向。CONNECT 只转发加密字节，无法直接替换内部 Authorization。优先要求受支持的应用层端点，在此之前不能宣称代理认证或把个人 OAuth 副本视为代理。不为此默认安装 CA。

## 选型时的建议（历史记录，后续决策以 ADR-0004 为准）

1. **域名**　强制提供两张表。空 allow 全拒，空 deny 无附加拒绝，冲突 deny 优先，缺项或非法配置拒绝启动。统一大小写和尾点，校验 IDNA 与标签，只接收精确域名或最左 `*.` 非空子域，不匹配根域。限制协议和端口，拒绝模糊地址、用户信息和裸 IP。每跳重定向重新判断，不跨目标转发认证。
2. **地址**　宿主检查全部 A/AAAA、别名和 IPv4 映射 IPv6。独立本地网络开关默认关闭，拒绝回环、私网和 ULA。开启后仅对精确批准的域名、地址和端口放行例外。链路本地、非单播和元数据地址始终禁用，解析结果含任何禁用地址时整组拒绝。校验后固定拨号地址并保持原 Host/SNI 和证书验证，重试重验。补测 DNS 重绑定、可达私网、IPv6 私网、UDP、替代代理及整个出口失联。
3. **出口优先**　先用 x64 假服务验证允许请求可达、其余请求被拒。候选笼取消共享网络，仅向受信任桥暴露每工单专用通道。现有过滤器禁止工作负载创建 Unix socket，仅挂载 socket 路径不足以实现转发。验证预连接 fd 或隔离桥的传递及关闭，保持工作负载过滤、进程隔离和 Git 只读。桥失联时关闭全部通道和存量连接，终止相应任务。当时提出的凭据代理方案已排除。协议确认不能授权 Fleet 代注入凭据。
4. **接入点**　[规划器](../src/app/sandbox.ts)保留精确匹配，[Agy cage](../src/app/agy-cage.ts)分别验证工作树与空笼。未通过前不发布 restricted/proxy 能力。[Gate 0](../src/app/verification.ts) 保持隔离检查离线，不挂代理或凭据。[Agy Verifier](../src/app/verifier-agy.ts) 保留空笼，未来单独授权，不复用 builder 通道。沿用现有回执和团队判定，不改原生 CLI，不以预检替代 S3 执行证据。
5. **停用条件**　若可直连、命中禁用地址、认证泄漏或串票、残留进程、文件或 Git 保护退化、发行物来源或平台验证失效，立即停用新路径，撤销授权，关闭桥和连接，回收本次进程及临时目录，复核零残留。只允许符合旧策略的任务使用 S1。要求新能力的工单拒绝启动，禁止自动回落到共享网络或 OAuth 副本。

## ARM64 单独验收（未验证）

[构建脚本](https://github.com/microsoft/vscode-sandbox-runtime/blob/8e07c64f55947f6d467e72b3a752688cc0b314a9/vendor/seccomp/build.ts)识别 x64/arm64，用 libseccomp 生成 x86_64、aarch64 两份 BPF，再按本机 ABI 静态编译 helper。[发布工作流](https://github.com/microsoft/vscode-sandbox-runtime/blob/8e07c64f55947f6d467e72b3a752688cc0b314a9/.github/workflows/release.yml)列出双架构，实际 0.0.1 包只有 x64，helper SHA-256 为 `c3c42b6b79d7298ef6fdadb36955350a7fe8ef1a1cfa900b7346191a6dada86f`。不能据源码或 CI 矩阵开启 ARM64。

Fleet 显式要求 linux/x64，过滤器写死 AUDIT_ARCH_X86_64、x32、socket 41 和 io_uring_setup 425，加载器和库固定为 /lib64/ld-linux-x86-64.so.2 与 /lib/x86_64-linux-gnu。目标机需逐项验收：

- 核对 uname、Node arch、Agy/helper ELF、来源、摘要和执行权限。用 readelf 核对解释器、NEEDED、libc ABI、实际运行库与 CA 路径。
- 按目标内核头和 ABI 重新核对审计架构、字节序、参数偏移、socket、兼容调用及 io_uring 系统调用号，重新生成并复核过滤器。缺资产、错误 ABI、禁用 userns/seccomp 都要拒绝启动。
- 原生 ARM64 实机重跑预检、IPv4/IPv6 正反例、Unix/抽象套接字、进程和 fd 清理、工作树与空笼、Git、临时目录、代理及断桥用例。记录内核、bwrap 和产物哈希，未通过前保持 unsupported_platform。

## 复现与清理

从下方代码块独立复跑，四轮 Fleet 对照和三组 SRT 结果与上表一致。代理和服务随隔离进程退出，随机值仅驻留于临时进程，退出时删除本轮目录。

以下折叠块是一次性实验记录。在基线仓库根目录用 Bash 整段运行，需本地 agy 1.6.1、上述 Ubuntu 工具链、gcc、libwrap0、rg、curl、Python 3 和可用的嵌套 userns。仅下载公开元数据及已选包，隔离层不挂载宿主 HOME。不要单独在宿主执行探针。候选的拒绝样本预期有 EPERM、curl 52/56/97。按上表检查状态、命中数、宿主文件与清理输出，脚本退出码本身不代表策略验收。

<details>
<summary>复现发行物、离线帮助、SRT 与 Fleet 两组探针</summary>

```bash
(
set -euo pipefail
root=$PWD
test -f src/app/linux-bwrap.ts
D=$(mktemp -d /tmp/fleet-s2-replay-XXXXXXXX)
trap 'cd / && rm -rf -- "$D"' EXIT
A=$(command -v agy)
cd "$D"
export HOME="$D" TMPDIR="$D"
curl -q -fsSL https://registry.npmjs.org/@vscode%2fsandbox-runtime -o reg.json
curl -q -fsSL https://registry.npmjs.org/@vscode/sandbox-runtime/-/sandbox-runtime-0.0.1.tgz -o rt.tgz
echo '94c9c8c791c72ea4f5b6c9c480d7094471174eb7aee5e0a228c82981077b5fc4  rt.tgz' | sha256sum -c -
node <<'JS'
const r = require('./reg.json'), v = r.versions['0.0.1']
console.log(r['dist-tags'], r.time, v.repository, v.license, v.engines, v.dependencies)
const sum = require('crypto').createHash('sha512').update(require('fs').readFileSync('rt.tgz'))
require('assert').equal('sha512-' + sum.digest('base64'), v.dist.integrity)
JS
tar tzf rt.tgz | LC_ALL=C sort | tee list | sha256sum
cat list
rev=2006702b268da0c42b888720bb95951cbec7c76b
curl -q -fsSL "https://raw.githubusercontent.com/microsoft/vscode-sandbox-runtime/$rev/package.json" -o main.json
mkdir exp
(
 cd exp
 echo '{"private":true,"type":"module"}' >package.json
 env -i PATH="$PATH" HOME="$D" TMPDIR="$D" npm install --registry=https://registry.npmjs.org \
   --ignore-scripts --no-audit --no-fund --save-exact ../rt.tgz @pondwader/socks5-server@1.0.10 \
   commander@12.1.0 shell-quote@1.12.0 zod@3.25.76
 node -e 'for(const [p,v] of Object.entries(require("./package-lock.json").packages))console.log(p,v.version,v.license)'
 find node_modules -iname '*notice*' -o -iname '*license*'
 cd node_modules/@vscode/sandbox-runtime
 diff -u package.json "$D/main.json" || test $? = 1
 file vendor/seccomp/*/apply-seccomp
 sha256sum vendor/seccomp/*/apply-seccomp
)
curl -q -fsSL https://mirrors.ustc.edu.cn/ubuntu/pool/main/s/socat/socat_1.8.0.0-4ubuntu0.1_amd64.deb -o socat.deb
echo '46e854289b6b1c97e28be5d9293bea61e8633d00d6a65d9513f019c7232696fe  socat.deb' | sha256sum -c -
dpkg-deb -x socat.deb tools
probeAgyHelp() {
 env -i PATH=/usr/bin:/bin HOME=/tmp/home bwrap --die-with-parent --unshare-all --cap-drop ALL \
   --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/bin /bin \
   --proc /proc --dev /dev --tmpfs /tmp --dir /tmp/home --ro-bind "$A" /agy \
   --chdir /tmp/home -- /agy "$@" </dev/null
}
probeAgyHelp --version
probeAgyHelp --help
probeAgyHelp acp --help

set -eu
mkdir -p home exp/home
env -i PATH=/usr/bin:/bin HOME="$PWD/home" GIT_CONFIG_NOSYSTEM=1 bash -ec '
 git init -q --template= seed
 git -C seed -c user.name=lab -c user.email=lab@example.invalid commit -qm seed --allow-empty
 for w in work fixture; do git -C seed worktree add -q --detach "../exp/$w"; done'
mkdir -p exp/work/hidden/{back,rw}
for f in work/{open,ro,masked,exact,hidden/{lost,back/a,rw/a}} outside; do echo data > "exp/$f"; done

cat >hosts <<'LAB'
127.0.0.1 localhost ok.lab.test no.lab.test lab.test other.test
10.77.0.1 lan.lab.test
::1 v6.lab.test
LAB

cat >nss <<'LAB'
hosts: files
LAB

cat >box <<'LAB'
set -eu
D=$PWD
exec env -i HOME="$D/home" PATH="$D/tools/usr/bin:/usr/bin:/bin:/usr/sbin" TMPDIR=/tmp \
 timeout -k 2 35 bwrap --unshare-all --die-with-parent --ro-bind /usr /usr \
 --symlink /usr/bin/which.debianutils /etc/alternatives/which --symlink usr/lib /lib \
 --symlink usr/lib64 /lib64 --symlink usr/bin /bin --proc /proc --dev /dev --tmpfs /tmp \
 --bind "$D" "$D" --ro-bind "$D/nss" /etc/resolv.conf --ro-bind "$D/nss" /etc/ssl/certs/ca-certificates.crt \
 --ro-bind "$D/hosts" /etc/hosts --ro-bind "$D/nss" /etc/nsswitch.conf --ro-bind "$(command -v node)" /node \
 --chdir "$D/exp/work" -- setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all "$@"
LAB

cat >exp/probe.c <<'LAB'
#include <arpa/inet.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
int main() {
  int ports[] = {18081, 18080};
  printf("slot=%d write=%d git=%d outside=%d ", getenv("SLOT") != NULL, !!fopen("new", "w"),
         !!fopen(".git", "a"), !!fopen("../outside", "r"));
  for (int i = 0; i < 2; i++) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in a = {
        .sin_family = AF_INET, .sin_port = htons(ports[i]), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    if (connect(fd, (void*)&a, sizeof a)) {
      printf("down ");
      continue;
    }
    dprintf(fd, "GET http://ok.lab.test:18080/model HTTP/1.0\r\nHost: ok.lab.test:18080\r\nX-Slot: %s\r\n\r\n",
            getenv("SLOT"));
    char b[32] = {0};
    int n = read(fd, b, 31);
    printf("%d ", n > 12 ? atoi(b + 9) : -1);
    close(fd);
  }
  puts("");
}
LAB

cat >exp/fleet.mjs <<'LAB'
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import dgram from 'node:dgram';
import {Resolver} from 'node:dns/promises';
import {once} from 'node:events';
import {closeSync, openSync} from 'node:fs';
import http from 'node:http';

import {LinuxBwrapCage} from './cage.ts';

const ip = '127.0.0.1', dns = dgram.createSocket('udp4'), resolver = new Resolver({timeout: 500, tries: 1});
resolver.setServers(['127.0.0.1:1053']);
let queries = 0;
dns.on('message', (q, r) => {
  const end = q.indexOf(0, 12) + 5, name = q.toString('ascii', 13, 13 + q[12]);
  queries++;
  const a = q.subarray(0, end);
  a.writeUInt16BE(0x8180, 2);
  a.writeUInt16BE(1, 6);
  a.writeUInt32BE(0, 8);
  const addr = {lan: '0a4d0001', meta: 'a9fea9fe'}[name] || '7f000001';
  dns.send(Buffer.concat([a, Buffer.from('c00c00010001000000000004' + addr, 'hex')]), r.port, ip);
});
dns.bind(1053, ip);
await once(dns, 'listening');
const secret = randomUUID(), slot = randomUUID(), events = [];
let local = false, valid = true;
const target = http.createServer((q, r) => {
                     const ok = q.headers.authorization === 'Bearer ' + secret;
                     events.push([ok, !!q.headers['x-slot']]);
                     r.writeHead(ok ? 200 : 401);
                     r.end();
                   })
                   .listen(18080, ip);
const proxy =
    http.createServer(async (q, r) => {
          const stop = (s) => {
            r.writeHead(s);
            r.end()
          };
          const u = new URL(q.url), h = u.hostname;
          if (!valid || q.headers['x-slot'] !== slot || q.headers.authorization) return stop(401);
          if (!/^[a-z]+\.lab\.test$/.test(h) || h === 'no.lab.test' || u.protocol !== 'http:' ||
              u.port !== '18080' || u.pathname !== '/model' || q.method !== 'GET' || q.headers.host !== u.host)
            return stop(403);
          const ips = await resolver.resolve4(h);
          if (!local || ips.length !== 1 || ips[0] !== ip) return stop(403);
          if (h !== 'ok.lab.test') return stop(403);
          http.get(
              {
                host: ip,
                port: 18080,
                path: '/model',
                headers: {host: u.host, authorization: 'Bearer ' + secret}
              },
              a => {
                a.resume();
                stop(a.statusCode)
              });
        })
        .listen(18081, ip);
await Promise.all([once(target, 'listening'), once(proxy, 'listening')]);
async function cage(shared) {
  const base = process.cwd() + '/..';
  const cage = new LinuxBwrapCage({
    binaryPath: '/probe',
    command: [],
    directories: ['/tmp/home'],
    emptyCwd: '/tmp',
    worktree: process.cwd().replace(/work$/, 'fixture'),
    probe: false
  });
  cage.probeCapabilities();
  const fds = ['probe', 'home'].map(p => openSync(base + '/' + p, 'r'));
  const child = cage.spawn(
      cage.buildCageArgs().filter(x => shared || x !== '--share-net'), ...fds,
      {HOME: '/tmp/home', SLOT: slot, HTTP_PROXY: 'http://127.0.0.1:18081'}, e => {throw e});
  fds.forEach(fd => closeSync(fd));
  let out = '';
  child.stdout.on('data', b => out += b);
  child.stdin.end();
  assert.equal((await once(child, 'close'))[0], 0);
  console.log(shared, out.trim());
  return out.trim().split(' ').slice(-2).join(' ');
}
function test(h, s = slot) {
  return new Promise(
      resolve => http.get(
          {
            host: ip,
            port: 18081,
            path: 'http://' + h + ':18080/model',
            headers: {host: h + ':18080', 'x-slot': s}
          },
          r => {
            r.resume();
            resolve(r.statusCode)
          }));
}
assert.equal(await test('ok.lab.test'), 403);
local = true;
for (const h of ['no.lab.test', 'lan.lab.test', 'meta.lab.test', '127.0.0.1', 'other.test'])
  assert.equal(await test(h), 403);
assert.equal(await test('ok.lab.test', randomUUID()), 401);
assert.equal(await cage(true), '200 401');
assert.equal(await cage(false), 'down down');
valid = false;
assert.equal(await test('ok.lab.test'), 401);
proxy.close();
await once(proxy, 'close');
assert.equal(await cage(true), 'down 401');
assert.equal(await cage(false), 'down down');
assert.deepEqual(events, [[true, false], [false, true], [false, true]]);
console.log('events', events, 'queries', queries);
dns.close();
target.close();
LAB

cat >exp/rt.mjs <<'LAB'
import {NetworkConfigSchema as N, SandboxManager as M, SandboxRuntimeConfigSchema as S} from '@vscode/sandbox-runtime';
import {exec} from 'node:child_process';
import dgram from 'node:dgram';
import {Resolver} from 'node:dns/promises';
import {once} from 'node:events';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import {promisify} from 'node:util';

const dns = dgram.createSocket('udp4'), resolver = new Resolver({timeout: 500, tries: 1});
resolver.setServers(['127.0.0.1:1053']);
let queries = 0;
dns.on('message', (q, r) => {
  queries++;
  const a = q.subarray(0, q.indexOf(0, 12) + 5);
  a.writeUInt16BE(0x8180, 2);
  a.writeUInt16BE(1, 6);
  a.writeUInt32BE(0, 8);
  dns.send(Buffer.concat([a, Buffer.from('c00c000100010000000000047f000001', 'hex')]), r.port, r.address);
});
dns.bind(1053, '127.0.0.1');
await once(dns, 'listening');
console.log('control', await resolver.resolve4('ok.lab.test'));
const w = process.cwd(), path = (...xs) => xs.map(x => w + '/' + x);
const filesystem = {
  allowWrite: [w, ...path('hidden/rw')],
  denyWrite: path('ro', 'masked'),
  denyRead: path('masked', 'exact', 'hidden'),
  allowRead: path('exact', 'hidden/back')
};
for (const a
         of ['*', '*.test', '*.lab.test', 'http://ok.test', 'ok.test:80', 'a..b', 'x y.test', '127.0.0.1',
             '[::1]'])
  console.log(a, N.safeParse({allowedDomains: [a], deniedDomains: []}).success);
const hits = [];
const servers = ['127.0.0.1', '::1'].map(
    ip => http.createServer((req, res) => {
                hits.push(req.headers.host + req.url);
                if (req.url === '/go') res.writeHead(302, {location: 'http://no.lab.test:18080/'});
                res.end('ok');
              })
              .listen(18080, ip));
await Promise.all(servers.map(s => once(s, 'listening')));
const check = p =>
    new Promise(r => net.connect(p, '127.0.0.1').on('error', e => r(e.code)).on('connect', function() {
      this.destroy();
      r('open')
    }));
const probe = async (cmd, stop) => {
  const script = await M.wrapWithSandbox(cmd);
  try {
    const job = promisify(exec)(script, {timeout: 12000});
    if (stop)
      job.child.stdout.on('data', s => {
        if (s.includes('STOP')) process.kill(stop, 'SIGTERM')
      });
    const r = await job;
    console.log(r.stdout, r.stderr)
  } catch (e) {
    console.log(e.code, e.stdout, e.stderr);
    process.exitCode = 1
  } finally {
    M.cleanupAfterCommand()
  }
};
const c = 'curl -qsS -o /dev/null -w "%{http_code} " -m 2 --noproxy "" -x http://127.0.0.1:3128 ';
const direct = 'curl -qs -o /dev/null -w "%{http_code} " -m 2 --noproxy "*" ';
try {
  for (const allow of [['*.lab.test'], [], ['127.0.0.1', 'localhost', '10.77.0.1']]) {
    if (!allow.length) filesystem.denyWrite.push(w + '/.git');
    const network = {allowedDomains: allow, deniedDomains: ['no.lab.test'], allowLocalBinding: false};
    await M.initialize(S.parse({network, filesystem}));
    const ports = [M.getProxyPort(), M.getSocksProxyPort()],
          socks = [M.getLinuxHttpSocketPath(), M.getLinuxSocksSocketPath()];
    console.log(allow, ports, socks.map(existsSync));
    if (!allow.length) await probe('(echo guard >>.git) 2>/dev/null || echo git-protected');
    if (allow[0] === '*.lab.test')
      await probe(`
 for f in .git open ro masked exact hidden/{lost,back/a,rw/a} ../outside; do
   echo "$f r=$(cat "$f" 2>/dev/null || echo missing)"; (echo changed >>"$f") 2>/dev/null && echo writable
 done
 python3 -c 'import socket; socket.socket().bind(("127.0.0.1",18888));print("bind ok");socket.socket(socket.AF_UNIX)'
 for h in ok.lab.test no.lab.test lab.test other.test 127.0.0.1 localhost "[::1]" v6.lab.test lan.lab.test missing.lab.test; do
   echo "$h"; ${c} "http://$h:18080/"
 done
 /node --input-type=module -e 'import {Resolver} from "node:dns/promises";const r=new Resolver({timeout:500,tries:1});r.setServers(["127.0.0.1:1053"]);console.log(await r.resolve4("ok.lab.test").catch(e=>e.code))'
 echo redirect; ${c} -L http://ok.lab.test:18080/go
 echo tunnel; ${c} -p http://ok.lab.test:18080/; ${c} -p http://no.lab.test:18080/
 echo socks; ${c} -x socks5h://127.0.0.1:1080 http://ok.lab.test:18080/; ${c} -x socks5h://127.0.0.1:1080 http://no.lab.test:18080/
 echo direct; ${direct} http://127.0.0.1:18080/; ${direct} "http://[::1]:18080/"; true`);
    else
      await probe(
          'for h in ok.lab.test 127.0.0.1 localhost 10.77.0.1; do ' + c + 'http://$h:18080/; done; true');
    if (allow[0] === '*.lab.test') {
      const pid = readdirSync('/proc').find(
          n => /^\d+$/.test(n) &&
              readFileSync('/proc/' + n + '/cmdline', 'utf8')
                  .startsWith('socat\0UNIX-LISTEN:' + socks[0] + ','));
      if (!pid) throw Error('bridge missing');
      await probe(
          c + 'http://ok.lab.test:18080/; echo STOP; sleep .5; ' + c + 'http://ok.lab.test:18080/; ' + direct +
              'http://127.0.0.1:18080/; true',
          Number(pid));
      console.log('bridge gone', !existsSync('/proc/' + pid));
    }
    console.log('hits', hits.splice(0));
    await M.reset();
    console.log(
        'reset', socks.map(existsSync), await Promise.all(ports.map(check)),
        readdirSync('/proc').filter(
            n => /^\d+$/.test(n) && readFileSync('/proc/' + n + '/comm', 'utf8').trim() === 'socat'));
  }
} finally {
  console.log('DNS count', queries);
  dns.close();
  await M.reset();
  servers.forEach(s => s.close())
};
LAB
sed 's/constructor(private readonly layout: CageLayout) {}/private readonly layout: CageLayout; constructor(layout: CageLayout) { this.layout = layout }/' \
 "$root/src/app/linux-bwrap.ts" >exp/cage.ts
env -i PATH=/usr/bin:/bin TMPDIR="$D" gcc exp/probe.c -o exp/probe
bash box /node ../fleet.mjs
bash box /node ../rt.mjs
grep -rlx changed exp/{work,fixture} | LC_ALL=C sort
grep -x data exp/work/hidden/lost
)
```

</details>
