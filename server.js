// FreeNexaNode: NexaCloud 免费容器上的 VLESS 节点(XHTTP + WS)。
// Node 外壳只做三件事:发订阅、转发流量给本机 Xray、守护 Xray 进程。
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const UUID = (process.env.UUID || '').trim();

function parsePort(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    console.error(`环境变量 ${name} 必须是 1-65535 的整数,当前值无效`);
    process.exit(1);
  }
  return n;
}

const PORT = parsePort('PORT', 3000);
const XRAY_PORT = parsePort('XRAY_PORT', 10000);
const XHTTP_PORT = parsePort('XHTTP_PORT', 10001);
if (XRAY_PORT === XHTTP_PORT || XRAY_PORT === PORT || XHTTP_PORT === PORT) {
  console.error('PORT / XRAY_PORT / XHTTP_PORT 不能相同');
  process.exit(1);
}
const XHTTP_PATH = '/' + UUID + '-xhttp';
const XRAY_BIN = process.env.XRAY_BIN || path.join(__dirname, 'xray', 'xray');
const WS_PATH = '/' + UUID;
const EARLY_DATA = 2048;

if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(UUID)) {
  console.error('环境变量 UUID 必须是合法 UUID,请在 NexaCloud 控制台添加:名字 UUID,值填你的 UUID');
  process.exit(1);
}

function writeConfig() {
  const config = {
    log: { loglevel: 'warning' },
    inbounds: [{
      listen: '127.0.0.1',
      port: XRAY_PORT,
      protocol: 'vless',
      settings: { clients: [{ id: UUID }], decryption: 'none' },
      streamSettings: {
        network: 'ws',
        wsSettings: { path: WS_PATH, maxEarlyData: EARLY_DATA, earlyDataHeaderName: 'Sec-WebSocket-Protocol' },
      },
      sniffing: { enabled: true, destOverride: ['http', 'tls'] },
    }, {
      // XHTTP 入站:普通 HTTP 请求形态,绕开平台反代对 WebSocket 的限制
      listen: '127.0.0.1',
      port: XHTTP_PORT,
      protocol: 'vless',
      settings: { clients: [{ id: UUID }], decryption: 'none' },
      streamSettings: {
        network: 'xhttp',
        xhttpSettings: { path: XHTTP_PATH, mode: 'packet-up' },
      },
      sniffing: { enabled: true, destOverride: ['http', 'tls'] },
    }],
    outbounds: [{ protocol: 'freedom', tag: 'direct' }],
  };
  // 配置里含 UUID:用私有临时目录 + 0600,避免同机其他进程/实例读到或互相覆盖
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freenexanode-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  return file;
}

let xrayProc = null;
let xrayAlive = false;
let restartDelay = 1000;
let shuttingDown = false;
let restartTimer = null;

function startXray(configFile) {
  if (shuttingDown) return;
  const proc = spawn(XRAY_BIN, ['run', '-c', configFile], {
    cwd: path.dirname(path.resolve(XRAY_BIN)),
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  xrayProc = proc;
  console.log('[xray] started, pid', proc.pid);
  const stable = setTimeout(() => { restartDelay = 1000; }, 60000);
  let restarting = false;
  const restart = (why) => {
    if (restarting || shuttingDown) return;
    restarting = true;
    if (xrayProc === proc) xrayAlive = false;
    clearTimeout(stable);
    console.warn(`[xray] ${why}, restarting in ${restartDelay}ms`);
    restartTimer = setTimeout(() => startXray(configFile), restartDelay);
    restartDelay = Math.min(restartDelay * 2, 30000);
  };
  proc.on('spawn', () => { if (xrayProc === proc) xrayAlive = true; });
  proc.on('error', (e) => restart(`spawn failed: ${e.message}`));
  proc.on('exit', (code, signal) => restart(`exited (code=${code} signal=${signal})`));
}

// 订阅节点:XHTTP 直连 + WS 直连 + Cloudflare 优选入口(域名确认走 CF 前置)。
// 环境变量 YX 可覆盖优选列表,格式 IP:端口,IP:端口(端口可省,默认 443)。
const DEFAULT_YX = [
  '104.16.123.96:443', '104.17.209.21:443', '104.18.32.7:443', '104.19.45.10:443',
  '104.20.18.5:443', '104.21.64.1:443', '104.24.112.9:443', '104.25.80.3:443',
  '104.26.10.8:443', '104.27.200.4:443', '172.64.155.209:443', '172.66.40.12:443',
  '162.159.38.1:443', '162.159.44.1:443', '198.41.208.1:443', '104.16.80.1:8443',
  '104.17.100.1:8443', '104.18.200.1:8443', '104.19.120.1:2053', '104.20.90.1:2053',
  '104.21.30.1:2053', '104.24.60.1:2083', '104.25.140.1:2083', '104.26.50.1:2083',
  '104.27.90.1:2087', '172.64.80.1:2087', '172.66.120.1:2087', '162.159.60.1:2096',
  '162.159.80.1:2096', '198.41.220.1:2096', '104.16.200.1:2053', '104.18.90.1:2087',
  '104.19.200.1:8443', '104.21.150.1:2083', '172.64.200.1:2053', '172.66.200.1:2096',
  'cf.090227.xyz:443', 'cf.877774.xyz:443', 'cf.515188.xyz:443', 'cf.345673.xyz:443',
  'cdn.2020111.xyz:443', 'www.visa.com.sg:443', 'www.shopify.com:443', 'www.udemy.com:443',
  'cloudflare.seeck.cn:443', 'ctcc.cloudflare.seeck.cn:443', 'cmcc.cloudflare.seeck.cn:443',
  'cucc.cloudflare.seeck.cn:443', 'shopify.com:443', 'nexusmods.com:443', 'store.ubi.com:443',
  'hk443.018881.xyz:443', 'jp443.018881.xyz:443',
];

// 解析一条优选入口:host / host:port / [IPv6]:port;端口须 1-65535,host 只许域名或 IP。
// 解析不了的条目返回 null(跳过),不让一条写错的 YX 污染整份订阅。
function parseEntry(item) {
  let host;
  let port = 443;
  const v6 = item.match(/^\[([0-9a-fA-F:]+)\](?::(\d+))?$/);
  if (v6) {
    host = v6[1];
    if (v6[2]) port = Number(v6[2]);
    if (!net.isIPv6(host)) return null;
  } else {
    const m = item.match(/^([A-Za-z0-9._-]+)(?::(\d+))?$/);
    if (!m) return null;
    host = m[1];
    if (m[2]) port = Number(m[2]);
    if (!net.isIPv4(host) && !/^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(host)) return null;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { server: host, port };
}

function buildNodes(host) {
  const nodes = [
    { name: 'FreeNexaNode-XHTTP', server: host, port: 443, transport: 'xhttp' },
    { name: 'FreeNexaNode-WS', server: host, port: 443, transport: 'ws' },
  ];
  const yxList = (process.env.YX || '').trim()
    ? process.env.YX.split(',').map((s) => s.trim()).filter(Boolean)
    : DEFAULT_YX;
  const seen = new Set();
  let idx = 0;
  for (const item of yxList) {
    const parsed = parseEntry(item);
    if (!parsed) continue;
    const key = `${parsed.server}:${parsed.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    idx += 1;
    nodes.push({ name: `FreeNexaNode-优选${idx}`, server: parsed.server, port: parsed.port, transport: 'xhttp' });
  }
  return nodes;
}

function vlessLink(node, host) {
  const params = new URLSearchParams({
    encryption: 'none', security: 'tls', sni: host, fp: 'chrome',
    type: node.transport, host,
    path: node.transport === 'xhttp' ? XHTTP_PATH : `${WS_PATH}?ed=${EARLY_DATA}`,
    ...(node.transport === 'xhttp' ? { mode: 'packet-up' } : {}),
  });
  const server = net.isIPv6(node.server) ? `[${node.server}]` : node.server;
  return `vless://${UUID}@${server}:${node.port}?${params.toString()}#${encodeURIComponent(node.name)}`;
}

function clashConfig(nodes, host) {
  const j = JSON.stringify;
  const proxies = nodes.map((n) => `  - ${j({
    name: n.name, type: 'vless', server: n.server, port: n.port, uuid: UUID, udp: true,
    tls: true, servername: host, 'client-fingerprint': 'chrome', network: n.transport,
    ...(n.transport === 'xhttp'
      ? { 'xhttp-opts': { path: XHTTP_PATH, host, mode: 'packet-up' } }
      : { 'ws-opts': { path: WS_PATH, headers: { Host: host }, 'max-early-data': EARLY_DATA, 'early-data-header-name': 'Sec-WebSocket-Protocol' } }),
  })}`).join('\n');
  const names = nodes.map((n) => j(n.name)).join(', ');
  return `mixed-port: 7890
allow-lan: false
mode: rule
log-level: info
ipv6: false
dns:
  enable: true
  ipv6: false
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  default-nameserver: [223.5.5.5, 119.29.29.29]
  nameserver: ['https://223.5.5.5/dns-query', 'https://doh.pub/dns-query']
proxies:
${proxies}
proxy-groups:
  - {name: 节点选择, type: select, proxies: [自动选择, ${names}]}
  - {name: 自动选择, type: url-test, url: 'https://www.gstatic.com/generate_204', interval: 300, tolerance: 50, proxies: [${names}]}
rules:
  - GEOIP,LAN,DIRECT,no-resolve
  - GEOSITE,cn,DIRECT
  - GEOIP,CN,DIRECT
  - MATCH,节点选择
`;
}

// sing-box 不支持 XHTTP 传输,这里只能给 WS 节点;
// NexaCloud 反代下 WS 数据面可能不通,优先用通用/Clash 订阅里的 XHTTP 节点。
function singboxConfig(allNodes, host) {
  const nodes = allNodes.filter((n) => n.transport === 'ws');
  const outbounds = nodes.map((n) => ({
    type: 'vless', tag: n.name, server: n.server, server_port: n.port, uuid: UUID,
    tls: { enabled: true, server_name: host, utls: { enabled: true, fingerprint: 'chrome' } },
    transport: { type: 'ws', path: WS_PATH, headers: { Host: host }, max_early_data: EARLY_DATA, early_data_header_name: 'Sec-WebSocket-Protocol' },
  }));
  const tags = nodes.map((n) => n.name);
  return JSON.stringify({
    log: { level: 'warn' },
    dns: {
      servers: [
        { type: 'https', tag: 'remote', server: '1.1.1.1', detour: '节点选择' },
        { type: 'https', tag: 'local', server: '223.5.5.5' },
      ],
      rules: [{ rule_set: 'geosite-cn', server: 'local' }],
      final: 'remote', strategy: 'ipv4_only',
    },
    inbounds: [
      { type: 'tun', tag: 'tun-in', address: ['172.19.0.1/30'], auto_route: true, strict_route: true },
      { type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 2080 },
    ],
    outbounds: [
      { type: 'selector', tag: '节点选择', outbounds: ['自动选择', ...tags] },
      { type: 'urltest', tag: '自动选择', outbounds: tags, url: 'https://www.gstatic.com/generate_204', interval: '5m', tolerance: 50 },
      ...outbounds,
      { type: 'direct', tag: 'direct' },
    ],
    route: {
      rule_set: [
        { tag: 'geosite-cn', type: 'remote', format: 'binary', url: 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-cn.srs', download_detour: '节点选择' },
        { tag: 'geoip-cn', type: 'remote', format: 'binary', url: 'https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-cn.srs', download_detour: '节点选择' },
      ],
      rules: [
        { action: 'sniff' },
        { protocol: 'dns', action: 'hijack-dns' },
        { ip_is_private: true, outbound: 'direct' },
        { rule_set: ['geosite-cn', 'geoip-cn'], outbound: 'direct' },
      ],
      final: '节点选择', auto_detect_interface: true, default_domain_resolver: 'local',
    },
  }, null, 2);
}

const HOME_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>山茶小站</title>
<style>body{font-family:system-ui,sans-serif;margin:0;background:#f7f3ec;color:#3d362c;display:grid;place-items:center;min-height:100vh}
main{max-width:560px;padding:40px 28px;text-align:center}h1{font-size:34px;margin:0 0 14px}p{line-height:1.9;color:#6b6152}</style></head>
<body><main><h1>山茶小站</h1><p>记录山里的茶、雨后的路,和一些慢慢来的日子。<br>站点建设中,敬请期待。</p></main></body></html>`;

// 订阅链接里的域名只能来自合法 Host;伪造/畸形 Host 一律回退 localhost,
// 避免有人拿你的 UUID 路径生成指向别处的订阅。
function safeHost(req) {
  const raw = String(req.headers.host || '').trim().toLowerCase();
  const host = raw.startsWith('[') ? raw.slice(1, raw.indexOf(']')) : raw.split(':')[0];
  if (net.isIP(host)) return host;
  if (/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(host)) return host;
  return 'localhost';
}

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'proxy-authorization', 'proxy-authenticate',
]);
function stripHopByHop(headers) {
  const out = {};
  const connTokens = String(headers.connection || '').toLowerCase().split(',').map((s) => s.trim());
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (HOP_BY_HOP.has(key) || connTokens.includes(key)) continue;
    out[k] = v;
  }
  return out;
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    return res.end('bad request');
  }
  const host = safeHost(req);

  if (url.pathname === '/healthz') {
    // Xray 没在跑就报 503,别让平台以为服务健康
    res.writeHead(xrayAlive ? 200 : 503, { 'Content-Type': 'text/plain' });
    return res.end(xrayAlive ? 'ok' : 'xray down');
  }

  // XHTTP 数据面:路径必须正好是 XHTTP_PATH 或其子路径,不能只看前缀
  // (否则 /<uuid>-xhttp任意后缀 也会被转发)。方法不限(packet-up 用 GET/POST)。
  if (url.pathname === XHTTP_PATH || url.pathname.startsWith(XHTTP_PATH + '/')) {
    const upstream = http.request({
      host: '127.0.0.1', port: XHTTP_PORT, method: req.method, path: req.url,
      headers: stripHopByHop(req.headers),
    }, (up) => {
      res.writeHead(up.statusCode, stripHopByHop(up.headers));
      up.pipe(res);
      up.on('error', () => res.destroy());
    });
    upstream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end('bad gateway');
      } else {
        res.destroy();
      }
    });
    req.on('aborted', () => upstream.destroy());
    res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
    req.pipe(upstream);
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain', Allow: 'GET, HEAD' });
    return res.end('method not allowed');
  }

  if (url.pathname === `/${UUID}/sub`) {
    const nodes = buildNodes(host);
    const target = (url.searchParams.get('target') || '').toLowerCase();
    const headers = { 'cache-control': 'no-store', 'profile-update-interval': '6' };
    let body;
    if (['clash', 'clashmeta', 'mihomo', 'stash'].includes(target)) {
      headers['Content-Type'] = 'text/yaml; charset=utf-8';
      body = clashConfig(nodes, host);
    } else if (['singbox', 'sing-box'].includes(target)) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      body = singboxConfig(nodes, host);
    } else {
      headers['Content-Type'] = 'text/plain; charset=utf-8';
      body = Buffer.from(nodes.map((n) => vlessLink(n, host)).join('\n')).toString('base64');
    }
    res.writeHead(200, headers);
    return res.end(req.method === 'HEAD' ? undefined : body);
  }
  if (url.pathname === `/${UUID}`) {
    const base = `https://${host}/${UUID}/sub`;
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    return res.end([
      'FreeNexaNode 订阅链接(复制到 v2rayN / v2rayNG 添加订阅):',
      base, '',
      'Clash / mihomo 订阅:',
      `${base}?target=clash`, '',
      'sing-box 订阅(只有 WS 节点,平台反代下可能不通,优先用上面的 XHTTP):',
      `${base}?target=singbox`, '',
      `订阅里共 ${buildNodes(host).length} 个节点。`,
    ].join('\n'));
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(req.method === 'HEAD' ? undefined : HOME_PAGE);
});

// XHTTP/WS 是长连接:关掉 Node 默认的 5 分钟 requestTimeout,免得长流被掐;
// headersTimeout 保留默认,防慢速请求头占连接。
server.requestTimeout = 0;
server.timeout = 0;

server.on('upgrade', (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return socket.destroy();
  }
  if (url.pathname !== WS_PATH) return socket.destroy();
  socket.setNoDelay(true);
  const upstream = net.connect(XRAY_PORT, '127.0.0.1');
  upstream.setNoDelay(true);
  // Xray 没起来时别让客户端一直挂着
  const connectTimer = setTimeout(() => { upstream.destroy(); socket.destroy(); }, 10000);
  upstream.once('connect', () => {
    clearTimeout(connectTimer);
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on('error', () => { clearTimeout(connectTimer); socket.destroy(); });
  socket.on('error', () => upstream.destroy());
  socket.on('close', () => upstream.destroy());
});

server.on('error', (e) => {
  console.error(`[http] listen failed: ${e.message}`);
  process.exit(1);
});
server.listen(PORT, '0.0.0.0', () => console.log(`[http] listening on ${PORT}`));
startXray(writeConfig());

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[http] ${signal}, shutting down`);
  if (restartTimer) clearTimeout(restartTimer);
  if (xrayProc) xrayProc.kill('SIGTERM');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
