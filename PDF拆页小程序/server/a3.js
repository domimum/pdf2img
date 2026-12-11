/**
 * A3试卷转A4 —— 计算核心。只在工作子进程（worker.js）里加载。
 *   prepare：扫描每页尺寸、判定 A3 双版页、读页内最大图片的像素尺寸（不解码图片）
 *   preview：渲染整卷或裁切后的单页，并做对比度处理
 *   split：按打印规格输出左右页；非 A3 页面输出整页
 *
 * 服务端只接收 PDF：卷子图片由小程序本地包成 PDF 后走同一接口。
 * 上传文件的缓存在 cache.js，由主进程落盘；这里只按主进程给的路径读。
 *
 * 内存：pdfjs 渲染时会把页内图片完整解码，内存和图片像素数成正比（1200 万像素约 +184MB，
 * 4800 万像素约 +896MB）。所以 prepare 绝不解码（用 pdfscan 读尺寸），preview 动工前先按像素数把关。
 */

const fs = require('fs');
const { getDeps } = require('./render');
const { sidecarPathFor, isValidFileKey } = require('./cache');
const { scanPdf } = require('./pdfscan');
const { isTooLarge, tooLargeMessage } = require('./estimate');
const { releaseMemory } = require('./meminfo');

// ===== 配置 =====
const PREVIEW_WIDTH = 3100;                 // 整卷保留细节，实际按源图宽度封顶
const PAGE_MAX_WIDTH = 3100;                // 分页模式：整页渲染宽度封顶
const HALF_MAX_WIDTH = 1800;                // 分页模式：单页输出宽度封顶（源图特别高清时才触发）
const JPEG_QUALITY = 92;                    // napi canvas 的 toBuffer 用 0–100，不能传浏览器的 0–1

function fail(status, message) {
  const e = new Error(message);
  e.statusCode = status;
  throw e;
}

function toUint8(buf) {
  return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

// 读 sidecar（prepare 时写入的每页信息）；文件不存在返回 null
function readSidecar(fileKey) {
  if (!isValidFileKey(fileKey)) return null;
  try {
    const info = JSON.parse(fs.readFileSync(sidecarPathFor(fileKey), 'utf8'));
    return Array.isArray(info) ? info : null;
  } catch (e) {
    return null;
  }
}

/**
 * prepare：扫描缓存里那份 PDF 的每页信息，并写 sidecar。不解码任何图片。
 * @param {{fileKey:string, pdfPath:string}} input
 * @returns {Promise<{fileKey:string, pages:Array<{page:number, width:number, height:number,
 *   isA3:boolean, srcWidth:number|null, srcHeight:number|null, imageCount:number}>}>}
 */
async function prepare({ fileKey, pdfPath }) {
  if (!isValidFileKey(fileKey)) fail(400, 'fileKey 不合法');
  const pages = await scanPdf(toUint8(fs.readFileSync(pdfPath)));
  // 每页信息落盘 sidecar（fileKey.json）：preview 直接读主图原生宽，免重复扫描
  try { fs.writeFileSync(sidecarPathFor(fileKey), JSON.stringify(pages)); } catch (e) {}
  return { fileKey, pages };
}

/**
 * preview：渲染预览图并按滑杆强度做对比度处理。
 * 分页模式（side = left / right / both）：只渲染要的那一页（按分割线算出视口偏移，
 * 不整页渲染再裁——省内存），宽度 = 源图原生分辨率（封顶 1800），与最终打印输出一致。
 *   side=left/right → {page, width, height, mime, base64}
 *   side=both       → {page, split, halves:[{side, width, height, base64}, …]}
 * 整页模式（不传 side）：width 指定整页宽，最高 3100px 且按源图宽度封顶。
 * @param {{fileKey:string, pdfPath:string, page:number|string, enhance:number|string,
 *          width?:number|string, split?:number|string, side?:string}} params
 */
async function preview({ fileKey, pdfPath, page, enhance, split, side, width }, print = false) {
  if (!isValidFileKey(fileKey)) fail(400, 'fileKey 不合法');
  const pno = parseInt(page, 10);
  if (!Number.isFinite(pno) || pno < 1) fail(400, '页码不合法');
  const strength = clampEnhance(enhance);
  const reqWidth = Math.min(PAGE_MAX_WIDTH, Math.max(600, parseInt(width, 10) || PREVIEW_WIDTH));
  const splitPct = Math.min(70, Math.max(30, parseInt(split, 10) || 50));
  const wantHalves = side === 'left' || side === 'right' || side === 'both';
  if (side !== undefined && !wantHalves) fail(400, 'side 参数不合法');

  // sidecar 文件不存在 = 缓存没了；文件在但没有这一页 = 页码超范围
  const info = readSidecar(fileKey);
  if (!Array.isArray(info)) fail(410, '缓存已过期，请重新上传');
  const row = info[pno - 1];
  if (!row) fail(400, '页码超出范围');
  // 动工前把关：图片太大就不渲染（pdfjs 一渲染就会完整解码）
  if (row.srcWidth && row.srcHeight && isTooLarge(row.srcWidth * row.srcHeight)) {
    fail(413, tooLargeMessage('这一页的图片', row.srcWidth * row.srcHeight));
  }
  const srcWidth = row.srcWidth;

  const data = toUint8(fs.readFileSync(pdfPath));   // 主进程已确认文件存在且未过期
  const { pdfjsLib, napi } = getDeps();
  let doc = null;
  try {
    doc = await pdfjsLib.getDocument({ data, verbosity: 0 }).promise;
    const pageObj = await doc.getPage(pno);
    try {
      if (wantHalves) {
        const sides = side === 'both' ? ['left', 'right'] : [side];
        const halves = [];
        for (const s of sides) {
          halves.push(await renderHalf(pageObj, s, splitPct, strength, srcWidth, napi, print));
          releaseMemory();
        }
        if (side === 'both') return { page: pno, split: splitPct, halves };
        return Object.assign({ page: pno, mime: 'image/jpeg' }, halves[0]);
      }
      const vp = pageObj.getViewport({ scale: 1 });
      const wholeWidth = print ? Math.min(2480, 3508 * vp.width / vp.height) : reqWidth;
      return await renderWhole(pageObj, Math.min(wholeWidth, srcWidth || wholeWidth), strength, napi);
    } finally {
      try { pageObj.cleanup(); } catch (e) {}
    }
  } finally {
    if (doc) { try { await doc.destroy(); } catch (e) {} }
  }
}

async function split(params) {
  const info = readSidecar(params.fileKey);
  if (!info) fail(410, '缓存已过期，请重新上传');
  const pno = Number(params.page);
  if (!Number.isInteger(pno) || pno < 1 || !info[pno - 1]) fail(400, '页码不合法');
  const result = await preview(Object.assign({}, params, {
    side: info[pno - 1].isA3 ? 'both' : undefined,
  }), true);
  return { page: pno, parts: result.halves || [Object.assign({ side: 'whole' }, result)] };
}

// 渲染一页 A4（整张 A3 的一半）。
// 偏移必须取整到整数像素：不是整数时渲染会做半像素插值，字会发虚（实测对比过）。
async function renderHalf(page, side, splitPct, strength, srcWidth, napi, print = false) {
  const vp0 = page.getViewport({ scale: 1 });        // 页面显示方向上的尺寸（已含 /Rotate）
  const maxFullWidth = print ? 4960 : PAGE_MAX_WIDTH;
  const maxHalfWidth = print ? 2480 : HALF_MAX_WIDTH;
  let scale = Math.min(srcWidth || (print ? 4960 : 2400), maxFullWidth) / vp0.width;
  const xSplitUnits = vp0.width * splitPct / 100;
  const units = side === 'left' ? xSplitUnits : vp0.width - xSplitUnits;
  if (units * scale > maxHalfWidth) scale = maxHalfWidth / units;
  if (print && vp0.height * scale > 3508) scale = 3508 / vp0.height;
  const fullW = Math.floor(vp0.width * scale);
  const fullH = Math.floor(vp0.height * scale);
  const leftW = Math.max(1, Math.min(fullW - 1, Math.round(xSplitUnits * scale)));
  const w = side === 'left' ? leftW : fullW - leftW;
  const offset = side === 'left' ? 0 : leftW;

  const vp = page.getViewport({ scale, offsetX: -offset });
  const canvas = napi.createCanvas(w, fullH);
  const ctx = canvas.getContext('2d');
  await page.render({ canvasContext: ctx, viewport: vp }).promise;

  if (strength > 0) {
    const imgData = ctx.getImageData(0, 0, w, fullH);
    // 底色估计的块大小按整页宽度算，和整页处理时保持一致
    enhanceImageData(imgData.data, w, fullH, strength, Math.max(96, Math.round(fullW / 16)));
    ctx.putImageData(imgData, 0, 0);
  }
  return { side, width: w, height: fullH, base64: encodeJpeg(canvas) };
}

// 整页模式：整张页面按指定宽度渲染，分割虚线由前端叠加，不写进图片。
async function renderWhole(page, targetW, strength, napi) {
  const vp0 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: targetW / vp0.width });
  const w = Math.max(1, Math.floor(vp.width));
  const h = Math.max(1, Math.floor(vp.height));
  const canvas = napi.createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  if (strength > 0) {
    const imgData = ctx.getImageData(0, 0, w, h);
    enhanceImageData(imgData.data, w, h, strength);
    ctx.putImageData(imgData, 0, 0);
  }
  return { width: w, height: h, mime: 'image/jpeg', base64: encodeJpeg(canvas) };
}

function encodeJpeg(canvas) {
  return Buffer.from(canvas.toBuffer('image/jpeg', JPEG_QUALITY)).toString('base64');
}

// ===== 对比度（背景归一化 + 色阶拉伸，开发文档 4.3）=====

// 滑杆值 0–100 → 强度 0–1
function clampEnhance(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n)) / 100;
}

// 从亮度低端累计，返回 p%（0–1）分位所在档
function percentile(hist, total, p) {
  const target = total * p;
  let cum = 0;
  for (let v = 0; v < 256; v++) {
    cum += hist[v];
    if (cum >= target) return v;
  }
  return 255;
}

// 对比度增强：背景归一化（扫描软件同款思路）。
// 样本卷实测暴露的问题：整页只用一个全局白点时，纸面 / 纸外白边 / 阴影会互相打架——
// 特别浅的扫描（纸面亮度 ~160、白边 255）无论用 95 分位还是上半段众数当白点，
// 线性拉伸都会把纸面拉得更灰。改成按「每处的纸张底色」归一化：
//   1) 分块求均值估计底色。块必须明显大于字笔画和插图色块，否则均匀的中灰区域会把
//      「自己」当成底色、被除法抬成白色（样本实测出过白斑）；但仍要小于光照渐变的
//      尺度，才能抹平阴影。块大小取 max(96px, 页宽/16)。
//      ⚠️ 不能用 drawImage 缩放来做这个低通：大比例缩小时 skia 稀疏采样而非面积平均，
//      采到笔画会让整块底色发黑，那一带的纸和字会被除成白斑（样本实测出过）。
//   2) 每像素按所在位置的底色做除法 c → c×255÷bg：纸面处处变白，
//      光照不均、阴影、纸外白边同时被抹平；R/G/B 各除各的底色，颜色基本保留
//   3) 除完的结果做色阶拉伸：黑点 = 2 分位 → 0（把字压黑），白点固定 255；
//      黑点高于 225（页面上几乎没有深色内容）时跳过拉伸，防止放大噪点
//   4) 输出 = 原值 + strength ×（处理后 − 原值），strength 0–1
// blockPx：底色估计的块大小（像素），不传按宽度自动算
function enhanceImageData(data, width, height, strength, blockPx) {
  const K = blockPx || Math.max(96, Math.round(width / 16));
  const bgW = Math.max(1, Math.ceil(width / K));
  const bgH = Math.max(1, Math.ceil(height / K));
  const bg = new Float32Array(bgW * bgH * 3);
  for (let by = 0; by < bgH; by++) {
    const y0 = by * K;
    const y1 = Math.min(height, y0 + K);
    for (let bx = 0; bx < bgW; bx++) {
      const x0 = bx * K;
      const x1 = Math.min(width, x0 + K);
      let sr = 0;
      let sg = 0;
      let sb = 0;
      for (let y = y0; y < y1; y++) {
        let i = (y * width + x0) * 4;
        for (let x = x0; x < x1; x++, i += 4) {
          sr += data[i];
          sg += data[i + 1];
          sb += data[i + 2];
        }
      }
      const cnt = (y1 - y0) * (x1 - x0);
      const o = (by * bgW + bx) * 3;
      bg[o] = sr / cnt;
      bg[o + 1] = sg / cnt;
      bg[o + 2] = sb / cnt;
    }
  }

  const n = width * height;
  const divided = new Uint8Array(n * 3);
  const hist = new Uint32Array(256);
  const sx = width > 1 ? (bgW - 1) / (width - 1) : 0;
  const sy = height > 1 ? (bgH - 1) / (height - 1) : 0;

  // 第 1 遍：按底色做除法，存入 divided，并统计除后亮度直方图
  let di = 0;
  for (let y = 0; y < height; y++) {
    const fy = y * sy;
    const y0 = Math.floor(fy);
    const y1 = y0 + 1 < bgH ? y0 + 1 : bgH - 1;
    const wy = fy - y0;
    for (let x = 0; x < width; x++) {
      const fx = x * sx;
      const x0 = Math.floor(fx);
      const x1 = x0 + 1 < bgW ? x0 + 1 : bgW - 1;
      const wx = fx - x0;
      const i = (y * width + x) * 4;
      let lum = 0;
      for (let ch = 0; ch < 3; ch++) {
        const b00 = bg[(y0 * bgW + x0) * 3 + ch];
        const b10 = bg[(y0 * bgW + x1) * 3 + ch];
        const b01 = bg[(y1 * bgW + x0) * 3 + ch];
        const b11 = bg[(y1 * bgW + x1) * 3 + ch];
        const top = b00 + (b10 - b00) * wx;
        const bot = b01 + (b11 - b01) * wx;
        let bgv = top + (bot - top) * wy;
        if (bgv < 50) bgv = 50;   // 底色下限，避免暗区除法放大噪点
        let v = (data[i + ch] * 255) / bgv;
        if (v < 0) v = 0; else if (v > 255) v = 255;
        divided[di++] = v;
        if (ch === 0) lum = v * 299;
        else if (ch === 1) lum += v * 587;
        else { lum += v * 114; hist[(lum / 1000) | 0]++; }
      }
    }
  }

  // 第 2 遍：色阶拉伸 + 按强度混合，写回像素
  const B = percentile(hist, n, 0.02);
  const stretch = 255 - B >= 30;   // 几乎没有深色内容的页不拉伸
  const k = stretch ? 255 / (255 - B) : 1;
  di = 0;
  for (let i = 0; i < data.length; i += 4) {
    for (let ch = 0; ch < 3; ch++) {
      const orig = data[i + ch];
      const dv = divided[di++];
      let st = (dv - B) * k;
      if (st < 0) st = 0; else if (st > 255) st = 255;
      st = Math.round(st);
      data[i + ch] = Math.round(orig + strength * (st - orig));
    }
  }
}

module.exports = { prepare, preview, split, enhanceImageData };
