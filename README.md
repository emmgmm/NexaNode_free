# FreeNexaNode

🎬 **视频教程**:[0元白嫖亚马逊服务器!24X7在线,不用绑卡无需实名,纯小白一键自建个人专属高速VPN,55节点｜NexaCloud保姆级教程](https://www.youtube.com/watch?v=PDnS148dGQY)

在 [NexaCloud](https://nexaclouds.online/) 免费容器上跑一个自己的 VLESS 节点(XHTTP + WebSocket):Node 外壳发订阅、转发连接,流量由官方 Xray-core 内核处理。

> 本仓库 fork 自 [KJGX66F/FreeNexaNode](https://github.com/KJGX66F/FreeNexaNode),并修复了原版的若干问题,见文末「与原版的差异」。

## 免费额度(NexaCloud 官方,2026-12 核对)

- 免费档:5 个项目、每项目 1 个自定义域名(带 HTTPS)、每月 100 万次请求、100GB 流量,无需绑卡
- 容器在美东(US East),支持 WebSocket 长连接和后台守护进程
- 条款未点名禁止代理/VPN(只禁违法、钓鱼、恶意软件、垃圾邮件、攻击),但免费平台政策随时可能变,请勿当长期主力

## 部署(全程点鼠标)

1. 注册 NexaCloud(可用 GitHub / Google / 邮箱登录),新建项目,选择从 GitHub 导入本仓库,框架选 **Server / Node.js**(纯文件版,构建时自动下载 Xray 内核,不用 Docker)。
2. 在项目 **Environment variables** 里添加变量:`UUID` = 你自己生成的 UUID(不要用别人的,不要截图发出来)。
3. 点部署,等状态变 Live。打开 `https://你的项目名.nexaclouds.online/你的UUID`,页面上就是订阅链接,复制到 v2rayN / v2rayNG / Clash Verge / FlClash 添加订阅即可。

如果走 GitHub Actions 部署(`.github/workflows/nexacloud.yml`),先在仓库 **Settings → Secrets and variables → Actions → Variables** 里添加变量 `NC_PROJECT`,值填你自己的 NexaCloud 项目名(子域名那一段),再去 Actions 页启用工作流、运行「手动部署（点我运行）」。

## 说明

- 订阅含 XHTTP 直连、WS 直连和 Cloudflare 优选入口共 55 个节点(域名走 CF 前置)。注意:NexaCloud 反代下 WS 数据面不通,请优先用 XHTTP 节点。环境变量 `YX` 可覆盖优选列表,格式 `IP:端口,IP:端口`(端口可省,默认 443;IPv6 写 `[地址]:端口`)。写错的条目会被跳过,不会污染整份订阅。
- sing-box 订阅只有 WS 节点(sing-box 不支持 XHTTP 传输),在 NexaCloud 反代下可能不通,优先用通用/Clash 订阅。
- `/healthz` 是健康检查接口:Xray 内核没在跑时返回 503。
- 首页是普通小站页面,节点路径只有知道 UUID 的人能访问。
- Xray-core 版本在 `scripts/download-xray.js` 里固定,校验用代码内写死的 SHA256;升级时改 `XRAY_VERSION` 并同步更新 `ASSETS` 里的哈希(取自官方 release 的 `.dgst` 文件)。
- 可选环境变量:`PORT`(默认 3000)、`XRAY_PORT`(默认 10000,WS 入站)、`XHTTP_PORT`(默认 10001)。

## 与原版的差异(修复清单)

- **部署工作流不再指向原作者项目**:原版 `nexacloud.yml` 把项目名写死成原作者的,fork 后会往别人的项目部署(或直接失败);改为读仓库变量 `NC_PROJECT`,未设置时明确报错。
- **去掉 `pull_request` 触发部署**:原版 PR 代码会在带 `id-token: write` 的 job 里被检出并执行构建脚本,任何人提 PR 都能借 CI 身份部署;现在只在 push main / 手动触发时部署。
- **XHTTP 路径只认正好匹配**:原版用前缀匹配,`/<uuid>-xhttp任意后缀` 也会被转发给内核;现在必须是路径本身或其子路径。
- **订阅域名校验 Host**:原版直接拿请求头里的 Host 拼订阅链接和 SNI,可被伪造指向别处;现在只接受合法域名/IP,畸形 Host 回退 localhost。
- **健康检查反映内核状态**:原版 Xray 挂了 `/healthz` 照样回 ok;现在内核不在跑回 503。
- **长连接不被掐**:关掉 Node 默认 5 分钟 `requestTimeout`(原版 XHTTP 长流会被中途切断);WS 转发加连接超时,Xray 没起来时不再让客户端无限挂着;XHTTP 转发去掉 hop-by-hop 头、处理客户端断开,避免连接泄漏。
- **畸形请求不崩进程**:URL 解析失败回 400(原版未捕获会抛错);非 GET/HEAD 访问订阅/首页回 405。
- **优选列表校验**:端口越界、host 非法、重复条目会被跳过/去重(原版照单全收,生成无效节点);支持 `[IPv6]:端口` 写法。
- **内核下载更稳**:架构只认 x64/arm64 并明确报错(原版其他架构会下错包、启动即崩还无限重启);下载加超时、大小上限、只许 https 重定向;SHA256 写死在代码里(原版只和同源 `.dgst` 对比,防不了源被换);装好后写版本标记,升级版本会重新下载(原版只要文件存在就跳过,升不了级、半截文件也算装好);写入先落临时文件再改名。
- **含 UUID 的配置不再落固定路径**:原版写 `/tmp/freenexanode-config.json`(固定名、默认权限);改为私有临时目录 + 0600。
- **端口变量校验**:`PORT`/`XRAY_PORT`/`XHTTP_PORT` 非法或互相冲突时启动即明确报错(原版 NaN 监听、报错看不懂);关机处理补上 SIGINT、停掉重启计时器,避免退出途中又拉起内核。
