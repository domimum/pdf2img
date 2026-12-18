const pdfLib = require('./pdf-lib');
const A3_WIDTH = 1190.55;
const A3_HEIGHT = 841.89;

function sequentialPairs(count) {
  if (!Number.isInteger(count) || count < 1) throw new Error('PDF 没有有效页面');
  const pairs = [];
  for (let n = 1; n <= count; n += 2) pairs.push([n, n + 1 <= count ? n + 1 : null]);
  return pairs;
}

// CropBox 与 MediaBox 取交集，遵循阅读器显示范围；嵌入时保留文字、矢量和原图片。
function visibleBox(page) {
  const m = page.getMediaBox(), c = page.getCropBox();
  const left = Math.max(m.x, c.x), bottom = Math.max(m.y, c.y);
  const right = Math.min(m.x + m.width, c.x + c.width);
  const top = Math.min(m.y + m.height, c.y + c.height);
  if (!(right > left && top > bottom)) throw new Error('页面裁切范围无效');
  return { left, bottom, right, top };
}

async function buildA3(source, pairs, options = {}) {
  const count = source.getPageCount();
  if (!Array.isArray(pairs) || !pairs.length || pairs.some(pair => !Array.isArray(pair) || pair.length !== 2 ||
      pair[0] === null || pair.some(n => n !== null && (!Number.isInteger(n) || n < 1 || n > count)))) {
    throw new Error('请选择有效的左右页码');
  }
  const out = await pdfLib.PDFDocument.create();
  // 同一源页仅嵌入一次，重复使用不会重复压缩。
  const embedded = new Map();
  const active = () => { if (options.isCancelled && options.isCancelled()) throw new Error('拼接已取消'); };
  for (let i = 0; i < pairs.length; i++) {
    active();
    const sheet = out.addPage([A3_WIDTH, A3_HEIGHT]);
    for (let side = 0; side < 2; side++) {
      const n = pairs[i][side];
      if (n === null) continue;
      const page = source.getPage(n - 1);
      // 没有内容流的真正空白页直接留白，避免 embedPage 报错。
      if (!page.node.Contents()) continue;
      if (!embedded.has(n)) {
        const box = visibleBox(page);
        const rotation = ((page.getRotation().angle % 360) + 360) % 360;
        if (![0, 90, 180, 270].includes(rotation)) throw new Error('第 ' + n + ' 页旋转角度无效');
        embedded.set(n, { image: await out.embedPage(page, box), rotation });
      }
      const { image, rotation } = embedded.get(n);
      const turned = rotation === 90 || rotation === 270;
      const displayW = turned ? image.height : image.width;
      const displayH = turned ? image.width : image.height;
      const scale = Math.min((A3_WIDTH / 2) / displayW, A3_HEIGHT / displayH);
      let x = side * A3_WIDTH / 2 + (A3_WIDTH / 2 - displayW * scale) / 2;
      let y = (A3_HEIGHT - displayH * scale) / 2;
      // PDF /Rotate 顺时针；drawPage 正角度逆时针，补平移使旋转后仍落在对应半张内。
      if (rotation === 90) y += image.width * scale;
      if (rotation === 180) { x += image.width * scale; y += image.height * scale; }
      if (rotation === 270) x += image.height * scale;
      sheet.drawPage(image, { x, y, xScale: scale, yScale: scale, rotate: pdfLib.degrees(-rotation) });
    }
    if (options.onProgress) await options.onProgress(i + 1, pairs.length);
  }
  active();
  const bytes = await out.save({ useObjectStreams: false });
  active();
  return bytes;
}
module.exports = { sequentialPairs, buildA3, A3_WIDTH, A3_HEIGHT };
