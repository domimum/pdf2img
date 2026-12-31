/**
 * 上传文件的磁盘缓存。主进程用，不依赖 pdfjs / canvas。
 * 文件名 = PDF 内容的 SHA-256（fileKey）；有效期 30 分钟；总量超过 500MB 时删最旧的。
 * 不进数据库，服务器重启后可以整个目录清掉。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CACHE_DIR = process.env.A3_CACHE_DIR || path.join(__dirname, 'cache');
const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX_BYTES = 500 * 1024 * 1024;

function ensureCacheDir() {
  try { fs.mkdirSync(CACHE_DIR, { recursive: true }); } catch (e) {}
}

// fileKey 必须是 64 位十六进制（sha256），防止路径穿越
function isValidFileKey(key) {
  return typeof key === 'string' && /^[a-f0-9]{64}$/.test(key);
}

function cachePathFor(fileKey) {
  return path.join(CACHE_DIR, fileKey + '.pdf');
}

// 每页信息（尺寸、是否 A3、主图像素尺寸），prepare 时写入，preview / split 读
function sidecarPathFor(fileKey) {
  return path.join(CACHE_DIR, fileKey + '.json');
}

// 清理缓存：删过期文件；总量超上限时从最旧的开始删
function cleanCache() {
  let names = [];
  try { names = fs.readdirSync(CACHE_DIR); } catch (e) { return; }
  const now = Date.now();
  let total = 0;
  const items = [];
  for (const name of names) {
    const p = path.join(CACHE_DIR, name);
    try {
      const st = fs.statSync(p);
      if (!st.isFile()) continue;
      if (now - st.mtimeMs > CACHE_TTL_MS) {
        try { fs.unlinkSync(p); } catch (e) {}
        continue;
      }
      items.push({ p, mtime: st.mtimeMs, size: st.size });
      total += st.size;
    } catch (e) {}
  }
  items.sort((a, b) => a.mtime - b.mtime);
  for (const it of items) {
    if (total <= CACHE_MAX_BYTES) break;
    try { fs.unlinkSync(it.p); total -= it.size; } catch (e) {}
  }
}

/**
 * 存入一份上传的 PDF，返回 { fileKey, cached }
 * 「存在且未过期」才算命中；过期文件会被 cleanCache 删掉，必须重写——
 * 否则会出现「prepare 刚成功返回、preview 立刻 410」的时序问题（实测踩过）。
 */
function storeUpload(buffer) {
  const fileKey = crypto.createHash('sha256').update(buffer).digest('hex');
  ensureCacheDir();
  const target = cachePathFor(fileKey);
  let cached = false;
  try {
    const st = fs.statSync(target);
    cached = Date.now() - st.mtimeMs <= CACHE_TTL_MS;
  } catch (e) {}
  if (!cached) {
    // 先写临时名再改名，避免并发上传同一份内容时读到半截文件
    const tmpPath = target + '.tmp' + process.pid;
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, target);
  }
  cleanCache();
  return { fileKey, cached };
}

// 取缓存里 PDF 的路径；不存在或已过期返回 null（路由层转 410，小程序会自动重传）
function cachedPdfPath(fileKey) {
  if (!isValidFileKey(fileKey)) return null;
  const p = cachePathFor(fileKey);
  try {
    const st = fs.statSync(p);
    if (Date.now() - st.mtimeMs > CACHE_TTL_MS) return null;
    return p;
  } catch (e) {
    return null;
  }
}

// 读 prepare 写下的每页信息（主进程用它估算任务内存）；没有返回 null
function readSidecar(fileKey) {
  if (!isValidFileKey(fileKey)) return null;
  try {
    const info = JSON.parse(fs.readFileSync(sidecarPathFor(fileKey), 'utf8'));
    return Array.isArray(info) ? info : null;
  } catch (e) {
    return null;
  }
}

module.exports = {
  CACHE_DIR,
  CACHE_TTL_MS,
  isValidFileKey,
  cachePathFor,
  sidecarPathFor,
  cleanCache,
  storeUpload,
  cachedPdfPath,
  readSidecar,
  ensureCacheDir,
  tmpPath(prefix) {
    // 临时文件（如老 /render 接口传给子进程的 PDF）。放在缓存目录：和缓存一起按时间清理，
    // 也避免写进 /tmp——有的系统 /tmp 是内存盘，40MB 的文件等于占内存
    ensureCacheDir();
    return path.join(CACHE_DIR, '.' + prefix + '-' + process.pid + '-' + Date.now() + '-' +
      Math.random().toString(36).slice(2, 8) + '.pdf');
  },
};
