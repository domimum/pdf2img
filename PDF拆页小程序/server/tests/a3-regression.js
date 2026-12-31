// node server/tests/a3-regression.js（从小程序目录运行）。不访问线上、不读取密钥。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const Module = require('module');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'a3-regression-'));
process.env.A3_CACHE_DIR = tmp;
const cache = require('../cache');
const a3 = require('../a3');
const { renderPdf, getDeps } = require('../render');
const napi = getDeps().napi;

// 同一渲染流程生成无损参考和旧质量输出，避免把文件大小当作画质证明。
function encoderVariant(replacement) {
  const filename = require.resolve('../a3');
  const code = fs.readFileSync(filename, 'utf8').replace("canvas.toBuffer('image/jpeg', JPEG_QUALITY)", replacement);
  const mod = new Module(filename, module);
  mod.filename = filename;
  mod.paths = module.paths;
  mod._compile(code, filename);
  return mod.exports;
}
async function decode(base64) {
  const img = await napi.loadImage(Buffer.from(base64, 'base64'));
  const canvas = napi.createCanvas(img.width, img.height);
  canvas.getContext('2d').drawImage(img, 0, 0);
  return canvas;
}
function mse(a, b) {
  const x = a.getContext('2d').getImageData(0, 0, a.width, a.height).data;
  const y = b.getContext('2d').getImageData(0, 0, b.width, b.height).data;
  let sum = 0;
  for (let i = 0; i < x.length; i++) if (i % 4 !== 3) sum += (x[i] - y[i]) ** 2;
  return sum / (a.width * a.height * 3);
}
async function renderChecks() {
  const pdf = fs.readFileSync(path.resolve(__dirname, '../../../samples/样本.pdf'));
  const { fileKey } = cache.storeUpload(pdf);
  const pdfPath = cache.cachePathFor(fileKey);
  const prepared = await a3.prepare({ fileKey, pdfPath });
  assert.equal(prepared.pages.filter(p => p.isA3).length, 2);
  const input = { fileKey, pdfPath, page: 1, enhance: 50, width: 3100 };
  const whole = await a3.preview(input);
  assert(whole.width > whole.height, '整卷必须包含左右两版');
  assert.equal(whole.width, Math.min(3100, prepared.pages[0].srcWidth));
  const left = await a3.preview({ ...input, side: 'left', split: 50 });
  const right = await a3.preview({ ...input, side: 'right', split: 50 });
  assert.equal(left.width + right.width, whole.width);
  assert.equal(left.height, whole.height);
  const shifted = await a3.preview({ ...input, side: 'both', split: 60 });
  assert(shifted.halves[0].width > left.width);
  assert(shifted.halves[1].width < right.width);
  await assert.rejects(() => a3.preview({ ...input, page: 99 }), e => e.statusCode === 400);
  await assert.rejects(() => a3.preview({ ...input, fileKey: 'a'.repeat(64) }), e => e.statusCode === 410);

  const reference = await encoderVariant("canvas.toBuffer('image/png')").preview(input);
  const old = await encoderVariant("canvas.toBuffer('image/jpeg', 0.92)").preview(input);
  const refCanvas = await decode(reference.base64);
  const newCanvas = await decode(whole.base64);
  const oldCanvas = await decode(old.base64);
  const before = mse(oldCanvas, refCanvas), after = mse(newCanvas, refCanvas);
  assert(after < before / 4, '新 JPEG 应显著减少压缩误差');
  const legacy = await renderPdf(pdf, [1], 1200, 'jpeg');
  assert(legacy.thumbs[0].base64 && !legacy.thumbs[0].error, '首页存图仍可用');
  const legacyPng = await renderPdf(pdf, [1], 1200, 'png');
  assert(mse(await decode(legacy.thumbs[0].base64), await decode(legacyPng.thumbs[0].base64)) < 10,
    '首页 JPEG 也必须使用正确的质量单位');
  console.log(JSON.stringify({ whole: [whole.width, whole.height], half: [left.width, left.height], jpegMSE: { before, after } }));

  if (process.env.A3_TEST_ARTIFACTS) {
    const dir = process.env.A3_TEST_ARTIFACTS;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'whole-fixed.jpg'), Buffer.from(whole.base64, 'base64'));
    // 同位置、同尺寸的文字区域，便于人工核对压缩损伤。
    for (const [name, canvas] of [['before', oldCanvas], ['after', newCanvas]]) {
      const crop = napi.createCanvas(900, 600);
      crop.getContext('2d').drawImage(canvas, 100, 350, 900, 600, 0, 0, 900, 600);
      fs.writeFileSync(path.join(dir, name + '.png'), crop.toBuffer('image/png'));
    }
  }
}

async function pageChecks() {
  let def;
  const requests = [], writes = [], zooms = [];
  const wx = {
    env: { USER_DATA_PATH: '/local' },
    getWindowInfo: () => ({}),
    getFileSystemManager: () => ({ unlinkSync() {}, writeFile(o) { writes.push(o); o.success({}); } }),
    request: o => requests.push(o),
    previewImage: o => zooms.push(o),
  };
  const context = {
    Page: o => { def = o; }, wx, setTimeout, clearTimeout,
    require: p => p.endsWith('config.js') ? { SERVER_URL: 'http://local', RENDER_TOKEN: 'test' } : {},
  };
  const pagePath = path.resolve(__dirname, '../../pages/a3split/a3split.js');
  vm.runInNewContext(fs.readFileSync(pagePath, 'utf8'), context);
  const page = { ...def, data: { ...def.data }, setData(o) { Object.assign(this.data, o); } };
  page.onLoad();
  page._a3Pages = [{ page: 1 }, { page: 3 }];
  page._fileKey = 'x';
  page.data.outTotal = 4;
  assert.equal(page.data.previewMode, 'whole');
  const finish = (o, id = 'image') => o.success({ statusCode: 200, data: { base64: id, width: o.data.side ? 1500 : 3000, height: 2100 } });
  let promise = page.loadPreview();
  assert.equal(requests[0].data.side, undefined);
  finish(requests[0]); await promise;
  assert(page.data.previewPath);
  page.onSplitChanging({ detail: { value: 61 } });
  page.onSplitChange({ detail: { value: 61 } });
  assert.equal(page.data.splitPct, 61);
  assert.equal(requests.length, 1, '整卷拖分割线无需重新渲染');
  page.zoomPreview(); assert.equal(zooms.length, 1);
  page.nextPage(); assert.equal(page.data.outIdx, 2); assert.equal(requests[1].data.page, 3);
  page.nextPage(); assert.equal(requests.length, 2, '最后一张不再翻页');
  page.setHalfMode(); assert.equal(requests[2].data.side, 'left');
  page.nextPage(); assert.equal(requests[3].data.side, 'right');
  finish(requests[3], 'new'); await new Promise(r => setImmediate(r));
  const latest = page.data.previewPath;
  finish(requests[1], 'old'); finish(requests[2], 'old');
  await new Promise(r => setImmediate(r));
  assert.equal(page.data.previewPath, latest, '旧请求不能覆盖新页');
  page.setWholeMode(); assert.equal(page.data.outIdx, 2);
  page.prevPage(); assert.equal(page.data.outIdx, 0);
  page.reset(); finish(requests[4]); finish(requests[5]);
  await new Promise(r => setImmediate(r));
  assert.equal(page.data.previewPath, '');
  assert.equal(page.data.previewMode, 'whole');
  const wxml = fs.readFileSync(pagePath.replace('.js', '.wxml'), 'utf8');
  assert(wxml.includes('class="split-line"') && wxml.includes('left: {{splitPct}}%'));
  console.log('页面检查通过：整卷默认、实时分割线、左右页、翻页边界、放大、旧请求丢弃、重置');
}

(async () => {
  try { await renderChecks(); await pageChecks(); }
  finally { fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch(e => { console.error(e); process.exitCode = 1; });
