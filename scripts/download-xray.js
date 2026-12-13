// 构建阶段(postinstall)下载官方 Xray-core 到项目 xray/ 目录,随产物一起部署。
// 固定版本 + 代码内写死的 SHA256 校验(不只信同源的 .dgst 文件);零依赖。
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const zlib = require('zlib');

const XRAY_VERSION = 'v26.11.9';
// 升级版本时同步更新这里的哈希(取自官方 release 的 .dgst 文件)
const ASSETS = {
  x64: {
    file: 'Xray-linux-64.zip',
    sha256: 'b651f7e1d9966ee2c1b1ee1bf8b52c72771824d3065dce96bbc8bcc19ed95f82',
  },
  arm64: {
    file: 'Xray-linux-arm64-v8a.zip',
    sha256: '64ed6858982a7f5eb85d88b811089063bd4f17561f4c8f44e0f1dc8e6f6430be',
  },
};
const BIN_DIR = path.join(__dirname, '..', 'xray');
const VERSION_FILE = path.join(BIN_DIR, '.version');
const MAX_BYTES = 128 * 1024 * 1024;
const TIMEOUT_MS = 60000;

function get(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return reject(new Error(`invalid url: ${url}`));
    }
    if (parsed.protocol !== 'https:') return reject(new Error(`refusing non-https url: ${url}`));
    const req = https.get(parsed, { headers: { 'User-Agent': 'FreeNexaNode' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('too many redirects'));
        return resolve(get(new URL(res.headers.location, parsed).toString(), redirects - 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total > MAX_BYTES) {
          req.destroy(new Error(`download exceeds ${MAX_BYTES} bytes`));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error(`download timed out after ${TIMEOUT_MS}ms`)));
    req.on('error', reject);
  });
}

// 最小 zip 解压:只提取 xray 和 geo 数据文件;带边界检查,坏包直接报错
function extractZip(buf, wanted) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('invalid zip: end of central directory not found');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) {
      throw new Error('invalid zip: bad central directory entry');
    }
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    if (off + 46 + nameLen > buf.length) throw new Error('invalid zip: truncated entry name');
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    if (wanted.includes(name)) {
      if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
        throw new Error(`invalid zip: bad local header for ${name}`);
      }
      const dataStart = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
      if (dataStart + compSize > buf.length) throw new Error(`invalid zip: truncated data for ${name}`);
      const comp = buf.subarray(dataStart, dataStart + compSize);
      if (method === 8) out[name] = zlib.inflateRawSync(comp);
      else if (method === 0) out[name] = Buffer.from(comp);
      else throw new Error(`unsupported zip compression method ${method} for ${name}`);
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function alreadyInstalled() {
  try {
    const marker = fs.readFileSync(VERSION_FILE, 'utf8').trim();
    const bin = path.join(BIN_DIR, 'xray');
    return marker === XRAY_VERSION && fs.statSync(bin).size > 0;
  } catch {
    return false;
  }
}

async function main() {
  if (process.platform !== 'linux') {
    throw new Error(`only linux is supported, got ${process.platform}`);
  }
  const asset = ASSETS[process.arch];
  if (!asset) {
    throw new Error(`unsupported architecture: ${process.arch} (supported: ${Object.keys(ASSETS).join(', ')})`);
  }
  if (alreadyInstalled()) {
    console.log(`[xray] ${XRAY_VERSION} already present, skip download`);
    return;
  }
  const url = `https://github.com/XTLS/Xray-core/releases/download/${XRAY_VERSION}/${asset.file}`;
  console.log(`[xray] downloading Xray-core ${XRAY_VERSION} (${asset.file})...`);
  const zip = await get(url);
  const hash = crypto.createHash('sha256').update(zip).digest('hex');
  if (hash !== asset.sha256) {
    throw new Error(`xray zip sha256 mismatch: got ${hash}, expected ${asset.sha256}`);
  }
  const files = extractZip(zip, ['xray', 'geoip.dat', 'geosite.dat']);
  if (!files.xray || files.xray.length === 0) throw new Error('xray binary not found in zip');
  fs.mkdirSync(BIN_DIR, { recursive: true });
  // 先写临时文件再改名,避免中断留下半个二进制被当成装好的
  for (const [name, data] of Object.entries(files)) {
    const tmp = path.join(BIN_DIR, `.${name}.tmp-${process.pid}`);
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, path.join(BIN_DIR, name));
  }
  fs.chmodSync(path.join(BIN_DIR, 'xray'), 0o755);
  fs.writeFileSync(VERSION_FILE, XRAY_VERSION + '\n');
  console.log('[xray] ready');
}

main().catch((e) => {
  console.error('[xray] download failed:', e.message);
  process.exit(1);
});
