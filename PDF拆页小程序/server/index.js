/**
 * PDF 存图助手渲染服务（主进程）
 * POST /render      —— 上传 PDF + 页码，返回渲染好的图片 base64（首页「存图片」在用）
 * POST /a3/prepare  —— A3试卷转A4：接收整份 PDF，缓存并返回每页是否 A3
 * POST /a3/preview  —— A3试卷转A4：整卷或裁切后的 A4 预览（已按对比度处理）
 * GET  /health      —— 健康检查（浏览器打开看是否正常；带内存读数）
 *
 * 主进程只做：收请求、校验、缓存落盘、派任务。所有重活（pdfjs 渲染、裁切）都在
 * 子进程里做，见 runner.js / worker.js——这个文件不要 require render.js / a3.js。
 */

const express = require('express');
const multer = require('multer');
const cors = require('cors');
const fs = require('fs');
const runner = require('./runner');
const cache = require('./cache');
const { MB, availableMemoryBytes, rssBytes } = require('./meminfo');
const { previewJobMB, isTooLarge, tooLargeMessage } = require('./estimate');

const app = express();
const PORT = process.env.PORT || 3000;
const TOKEN = process.env.RENDER_TOKEN || '';   // 设在环境变量里，留空则不校验（本地测试用）
const SERVICE_VERSION = '1.3.1';                // 1.3.1：A3 识别放宽到宽高比 1.20–1.60（扫描件被压扁也能认出）

app.use(cors());

// 内存上传，限制 40MB（教材 PDF 一般几 MB）
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 40 * 1024 * 1024 },
});

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    service: 'pdf-render',
    version: SERVICE_VERSION,
    features: ['render', 'a3', 'a3-split'],
    // 内存读数：线上排查「服务器繁忙」时看这里
    mem: Object.assign(
      { availMB: Math.round(availableMemoryBytes() / MB), mainRssMB: Math.round(rssBytes() / MB) },
      runner.status()
    ),
    time: new Date().toISOString(),
  });
});

// ===== 公用中间件：token 校验 + PDF 文件头校验（/render 与 /a3/* 共用）=====
function requireToken(req, res, next) {
  // 简单的 token 校验，防止别人盗用你的服务器
  if (TOKEN && req.headers['x-render-token'] !== TOKEN) {
    return res.status(403).json({ error: '无权访问' });
  }
  next();
}

function requirePdfFile(req, res, next) {
  if (!req.file) {
    return res.status(400).json({ error: '缺少 PDF 文件' });
  }
  // 校验是 PDF（读文件头 %PDF）
  const head = req.file.buffer.slice(0, 5).toString();
  if (head.indexOf('%PDF') !== 0) {
    return res.status(400).json({ error: '文件不是有效的 PDF' });
  }
  next();
}

// 统一出错响应：带 statusCode 的按它来（4xx 原样给用户看），其余按 500
function sendError(res, e, tag) {
  const status = (e && e.statusCode) || 500;
  if (status >= 500) console.error(tag, (e && e.stack) || e);
  res.status(status).json({ error: String((e && e.message) || e) });
}

app.post('/render', requireToken, upload.single('file'), requirePdfFile, async (req, res) => {
  const tmpPath = cache.tmpPath('render');
  try {
    // pages: "1,2,3"，height: px，format: png|jpeg
    const pages = String(req.body.pages || '')
      .split(',').map((s) => parseInt(s, 10)).filter((n) => n > 0);
    const height = parseInt(req.body.height, 10) || 1200;
    const format = req.body.format === 'jpeg' ? 'jpeg' : 'png';

    fs.writeFileSync(tmpPath, req.file.buffer);
    const result = await runner.run('render', { pdfPath: tmpPath, pages, height, format });
    res.json(result);
  } catch (e) {
    sendError(res, e, '[render error]');
  } finally {
    try { fs.unlinkSync(tmpPath); } catch (e) {}
  }
});

// ===== A3试卷转A4（服务端只收 PDF；卷子图片由小程序本地包成 PDF）=====
app.post('/a3/prepare', requireToken, upload.single('file'), requirePdfFile, async (req, res) => {
  try {
    // 主进程落盘缓存（按内容哈希命名），子进程只按路径读
    const stored = cache.storeUpload(req.file.buffer);
    // prepare 只解析结构、不解码图片，内存主要看文件大小：按 80MB + 每MB文件 2MB 估
    const estimateMB = Math.max(150, Math.round(80 + (req.file.buffer.length / MB) * 2));
    const result = await runner.run('prepare', { fileKey: stored.fileKey, pdfPath: cache.cachePathFor(stored.fileKey) }, { estimateMB });
    res.json(Object.assign({ cached: stored.cached }, result));
  } catch (e) {
    sendError(res, e, '[a3 prepare error]');
  }
});

async function handleA3Image(req, res, exporting) {
  try {
    const body = req.body || {};
    const pdfPath = cache.cachedPdfPath(body.fileKey);
    if (!pdfPath) {
      // 不存在或已过期（30 分钟）：小程序收到 410 会自动重新上传
      return res.status(410).json({ error: '缓存已过期，请重新上传' });
    }
    // 按这一页里最大图片的像素数估任务内存：太大的直接拒绝，大的换新子进程来做
    const pno = parseInt(body.page, 10);
    const row = cache.readSidecar(body.fileKey);
    const info = row && row[pno - 1];
    const pixels = info && info.srcWidth && info.srcHeight ? info.srcWidth * info.srcHeight : 0;
    if (pixels && isTooLarge(pixels)) {
      return res.status(413).json({ error: tooLargeMessage('这一页的图片', pixels) });
    }
    const estimateMB = previewJobMB(pixels) + (exporting ? 70 : 0);
    if (exporting && estimateMB > 300) {
      return res.status(413).json({ error: '这一页的图片太大，高清输出内存不足，请换较小的扫描图' });
    }
    const result = await runner.run(exporting ? 'split' : 'preview', {
      fileKey: body.fileKey,
      pdfPath,
      page: body.page,
      enhance: body.enhance,
      split: body.split,
      side: body.side,
      width: body.width,
    }, { estimateMB });
    res.json(result);
  } catch (e) {
    sendError(res, e, '[a3 preview error]');
  }
}
app.post('/a3/preview', requireToken, express.json({ limit: '64kb' }), (req, res) => handleA3Image(req, res, false));
app.post('/a3/split', requireToken, express.json({ limit: '64kb' }), (req, res) => handleA3Image(req, res, true));

// ===== 缩略图：整份 PDF 上传一次并缓存，之后只按 fileKey + 页码分批渲染 =====
// 小程序端不再反复用 pdf-lib 抽小 PDF（那既慢又把内存顶爆）
app.post('/thumb/prepare', requireToken, upload.single('file'), requirePdfFile, (req, res) => {
  try {
    const stored = cache.storeUpload(req.file.buffer);
    res.json({ fileKey: stored.fileKey, cached: stored.cached });
  } catch (e) {
    sendError(res, e, '[thumb prepare error]');
  }
});
app.post('/thumb', requireToken, express.json({ limit: '16kb' }), async (req, res) => {
  try {
    const body = req.body || {};
    const pdfPath = cache.cachedPdfPath(body.fileKey);
    if (!pdfPath) {
      return res.status(410).json({ error: '缓存已过期，请重新上传' });
    }
    const pages = (Array.isArray(body.pages) ? body.pages : [])
      .map((n) => parseInt(n, 10)).filter((n) => n > 0);
    if (!pages.length) return res.status(400).json({ error: '缺少页码' });
    const height = Math.min(360, Math.max(120, parseInt(body.height, 10) || 260));
    // 缩略图只需要小画布，内存余量按 140MB 估（高清存图仍走 /render 的 200MB）
    const result = await runner.run('render', { pdfPath, pages, height, format: 'jpeg' }, { estimateMB: 140 });
    res.json(result);
  } catch (e) {
    sendError(res, e, '[thumb error]');
  }
});

//  multer 上传超限等错误处理
app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'PDF 文件超过 40MB 限制' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: '请求格式错误' });
  }
  console.error('[server error]', err);
  res.status(500).json({ error: '服务器错误' });
});

app.listen(PORT, () => {
  console.log(`[pdf-render] 服务已启动: http://localhost:${PORT}`);
  console.log(`[pdf-render] 健康检查: http://localhost:${PORT}/health`);
  if (!TOKEN) console.warn('[pdf-render] 警告: 未设置 RENDER_TOKEN，任何人都能调用（本地测试可忽略）');
});
