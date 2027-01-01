/**
 * PDF 结构扫描（只在工作子进程里用）：读每页的尺寸、旋转，以及页内图片的像素尺寸。
 *
 * 关键点：全程不解码图片。直接读 PDF 里图片对象的 /Width /Height。
 * 之前识别（prepare）用 pdfjs 低清渲染来触发解码、再读尺寸——那会把整张图完整解码一遍：
 * 实测 1200 万像素的照片要 200MB，4800 万像素的要 900MB，在 2G 的小服务器上会把别的项目挤崩。
 *
 * pdf-lib 用的是小程序包里同一份构建（lib/pdf-lib.js），不需要在服务器上额外 npm install。
 */

const pdfLib = require('./lib/pdf-lib.js');
const { isTooLarge, tooLargeMessage } = require('./estimate');

const { PDFName, PDFDict, PDFStream } = pdfLib;
// A3 双版页 = 两张竖版纸左右并排，所以判的是「每半页像不像一张竖版纸」：半页宽 ÷ 高在 0.60–0.80
// （A4 为 0.707、Letter 0.773、Legal 0.643），对应整页宽 ÷ 高 1.20–1.60。
// 2027-01-01 放宽（原 1.33–1.50，是按平板扫描件留的 ±6%）：手机扫描 App 做透视校正时不保证纸张比例，
// 一份 A3 卷子实测 4 页被压到 1.26–1.33，旧区间只认出 1 页（开发文档 4.4）。
const A3_RATIO_MIN = 1.20;
const A3_RATIO_MAX = 1.60;
const MAX_FORM_DEPTH = 4;                   // 表单 XObject 的嵌套层数上限

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * 扫描一份 PDF
 * @param {Uint8Array} bytes PDF 二进制
 * @returns {Promise<Array<{page:number, width:number, height:number, isA3:boolean,
 *   srcWidth:number|null, srcHeight:number|null, imageCount:number}>>}
 *   width/height 是显示方向上的尺寸（已含 /Rotate）；srcWidth/srcHeight 是页内最大那张图的像素尺寸
 */
async function scanPdf(bytes) {
  const doc = await pdfLib.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const ctx = doc.context;
  const pages = doc.getPages();
  const out = [];

  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];

    // 显示尺寸：优先用 CropBox（pdfjs 也是按它渲染的），没有再退回 MediaBox
    let w = page.getWidth();
    let h = page.getHeight();
    try {
      const cb = page.getCropBox();
      if (cb && cb.width > 0 && cb.height > 0) { w = cb.width; h = cb.height; }
    } catch (e) {}
    const rot = (((page.getRotation() || {}).angle % 360) + 360) % 360;
    if (rot === 90 || rot === 270) { const t = w; w = h; h = t; }
    const ratio = h > 0 ? w / h : 0;

    // 页内图片：页面资源里的 XObject，以及嵌在表单 XObject 里的
    let best = 0;
    let bestW = 0;
    let bestH = 0;
    let count = 0;
    const visited = new Set();
    const visit = (resources, depth) => {
      if (!resources || depth > MAX_FORM_DEPTH) return;
      let xobjects = null;
      try { xobjects = resources.lookupMaybe(PDFName.of('XObject'), PDFDict); } catch (e) { return; }
      if (!xobjects) return;
      for (const [, value] of xobjects.entries()) {
        let obj = null;
        try { obj = value instanceof PDFStream ? value : ctx.lookup(value); } catch (e) { continue; }
        if (!(obj instanceof PDFStream)) continue;
        let subtype = '';
        try {
          const s = obj.dict.get(PDFName.of('Subtype'));
          // 这份构建里 encodedName 带斜杠（'/Image'），统一去掉再比较
          subtype = String((s && s.encodedName) || s || '').replace(/^\//, '');
        } catch (e) {}
        if (subtype === 'Image') {
          let iw = 0;
          let ih = 0;
          try {
            iw = obj.dict.lookup(PDFName.of('Width')).asNumber();
            ih = obj.dict.lookup(PDFName.of('Height')).asNumber();
          } catch (e) {}
          if (iw > 0 && ih > 0) {
            count++;
            if (iw * ih > best) { best = iw * ih; bestW = iw; bestH = ih; }
          }
        } else if (subtype === 'Form' && !visited.has(obj)) {
          visited.add(obj);
          try { visit(obj.dict.lookupMaybe(PDFName.of('Resources'), PDFDict), depth + 1); } catch (e) {}
        }
      }
    };
    try { visit(page.node.Resources(), 0); } catch (e) {}

    out.push({
      page: i + 1,
      width: round2(w),
      height: round2(h),
      isA3: w > h && ratio >= A3_RATIO_MIN && ratio <= A3_RATIO_MAX,
      srcWidth: best ? bestW : null,
      srcHeight: best ? bestH : null,
      imageCount: count,
    });
  }
  return out;
}

/**
 * 渲染前的保险：指定页（空数组 = 全部页）里如果有大到服务器处理不了的图片，直接报 413。
 * 必须在 pdfjs 动工之前调用——pdfjs 一渲染就会把图片完整解码，4800 万像素的图要吃 900MB。
 * @param {Uint8Array} bytes
 * @param {number[]} pages 1-based 页码
 * @param {string} who 出错文案里的主语，如「这一页的图片」「这个 PDF 里的图片」
 */
async function assertRenderable(bytes, pages, who) {
  const list = await scanPdf(bytes);
  const wanted = Array.isArray(pages) && pages.length ? pages : list.map((p) => p.page);
  for (const pno of wanted) {
    const row = list[pno - 1];
    if (row && row.srcWidth && row.srcHeight && isTooLarge(row.srcWidth * row.srcHeight)) {
      throw Object.assign(new Error(tooLargeMessage(who, row.srcWidth * row.srcHeight)), { statusCode: 413 });
    }
  }
  return list;
}

module.exports = { scanPdf, assertRenderable };
