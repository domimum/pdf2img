// A3 识别回归：手机扫描 App 导出的 A3 卷子，透视校正后宽高比会被压扁（实测一份卷子 4 页在 1.26–1.33），
// 旧规则（1.33–1.50）只认得出其中一部分。这里固定住放宽后的规则和整条链路。
// 不依赖测试样本：页面几何用 pdf-lib 现做；识别 → 页面提示 → 裁切导出走真实 HTTP + 工作子进程 + 页面代码。
// 从仓库根目录：node PDF拆页小程序/server/tests/a3-detect-regression.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const { spawn } = require('child_process');
const pdfLib = require('../lib/pdf-lib');
const { scanPdf } = require('../pdfscan');
const napi = require('@napi-rs/canvas');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'a3-detect-'));
const cacheDir = path.join(root, 'cache');
let server;
let logs = '';
let url;
let passed = 0;
function check(ok, label) { assert(ok, label); passed++; console.log('PASS ' + label); }
const delay = ms => new Promise(r => setTimeout(r, ms));

async function post(endpoint, data) {
  const r = await fetch(url + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-render-token': 'test' }, body: JSON.stringify(data),
  });
  return { statusCode: r.status, data: await r.json() };
}
async function upload(bytes) {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: 'application/pdf' }), 'test.pdf');
  const r = await fetch(url + '/a3/prepare', { method: 'POST', headers: { 'x-render-token': 'test' }, body: form });
  assert.equal(r.status, 200);
  return r.json();
}
async function start() {
  const probe = net.createServer();
  await new Promise(r => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise(r => probe.close(r));
  url = 'http://127.0.0.1:' + port;
  server = spawn(process.execPath, ['index.js'], { cwd: path.resolve(__dirname, '..'), env: {
    ...process.env, PORT: String(port), RENDER_TOKEN: 'test', A3_CACHE_DIR: cacheDir, WORKER_IDLE_SEC: '1',
  }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', b => { logs += b; });
  server.stderr.on('data', b => { logs += b; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(url + '/health')).ok) return; } catch (e) {}
    if (server.exitCode !== null) throw new Error(logs);
    await delay(100);
  }
  throw new Error('本地服务启动超时\n' + logs);
}

// 用户那份卷子 4 页的真实页盒：宽都是 3840，高随每页切边变化（宽高比 1.319 / 1.258 / 1.332 / 1.281）
const CASES = [[3840, 2912], [3840, 3052], [3840, 2884], [3840, 2998]];

// 做一页「扫描件」：整页一张图，页盒按上面的真实尺寸。图上左半页中央画黑块、右半页中央画黑圈，
// 两者都离中线远远的——裁对了就各自完整落在一侧，裁错了会掉进另一张图。
async function addScanPage(doc, w, h) {
  const iw = 960;
  const ih = Math.round(h / 4);
  const canvas = napi.createCanvas(iw, ih);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, iw, ih);
  ctx.fillStyle = '#000';
  ctx.fillRect(iw * 0.20, ih * 0.40, iw * 0.20, ih * 0.20);
  ctx.beginPath();
  ctx.arc(iw * 0.70, ih * 0.50, ih * 0.10, 0, Math.PI * 2);
  ctx.fill();
  const img = await doc.embedJpg(canvas.toBuffer('image/jpeg', 92));
  const page = doc.addPage([w, h]);
  page.drawImage(img, { x: 0, y: 0, width: w, height: h });
}
async function scanDoc(sizes, extra) {
  const doc = await pdfLib.PDFDocument.create();
  for (const [w, h] of sizes) await addScanPage(doc, w, h);
  if (extra) extra(doc);
  return doc.save();
}

// 裁切图上相对位置 (fx, fy) 处是不是深色
async function dark(part, fx, fy) {
  const img = await napi.loadImage(Buffer.from(part.base64, 'base64'));
  const canvas = napi.createCanvas(img.width, img.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const d = ctx.getImageData(Math.floor(img.width * fx), Math.floor(img.height * fy), 1, 1).data;
  return d[0] + d[1] + d[2] < 300;
}

// 加载页面代码（a3split.js）。wx 用模拟：文件系统落在本机临时目录，上传和请求打上面的真实本地服务；
// hook 可以替换个别接口（比如把 request 换成手动应答）。
function makePage(dir, hook = {}) {
  const modals = [];
  const fileApi = {
    readFile(o) {
      try {
        const b = fs.readFileSync(o.filePath);
        o.success({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
      } catch (e) { o.fail(e); }
    },
    copyFileSync: (a, b) => fs.copyFileSync(a, b),
    mkdirSync: (p, recursive) => fs.mkdirSync(p, { recursive }),
    rmdirSync: p => fs.rmdirSync(p),
    unlinkSync: p => fs.unlinkSync(p),
    writeFile(o) {
      try {
        fs.writeFileSync(o.filePath, typeof o.data === 'string' ? o.data : Buffer.from(o.data), o.encoding);
        o.success({});
      } catch (e) { o.fail(e); }
    },
  };
  const wx = {
    env: { USER_DATA_PATH: dir },
    getWindowInfo: () => ({}),
    getFileSystemManager: () => fileApi,
    getStorageSync: () => true, setStorageSync() {},
    showLoading() {}, hideLoading() {}, showToast() {}, showShareMenu() {},
    showModal(o) { modals.push(o); },
    request(o) {
      post(new URL(o.url).pathname, o.data).then(o.success, o.fail);
    },
    uploadFile(o) {
      upload(fs.readFileSync(o.filePath)).then(
        info => o.success({ statusCode: 200, data: JSON.stringify(info) }), o.fail);
      return {};
    },
    ...hook,
  };
  let def;
  const pagePath = path.resolve(__dirname, '../../pages/a3split/a3split.js');
  // 页面代码和 pdf-lib 在同一个 JS realm 里执行，与真机一致
  new Function('require', 'Page', 'wx', fs.readFileSync(pagePath, 'utf8'))(
    p => p.endsWith('config.js') ? { SERVER_URL: url, RENDER_TOKEN: 'test' } : require(path.resolve(path.dirname(pagePath), p)),
    p => { def = p; }, wx);
  const page = { ...def, data: { ...def.data }, setData(o) { Object.assign(this.data, o); } };
  page.onLoad();
  return { page, modals };
}

async function ruleChecks() {
  const cases = [
    [3840, 2912, true, '卷子第 1 页 1.319'],
    [3840, 3052, true, '卷子第 2 页 1.258（压得最扁）'],
    [3840, 2884, true, '卷子第 3 页 1.332'],
    [3840, 2998, true, '卷子第 4 页 1.281'],
    [1190.55, 841.89, true, '标准 A3 横向'],
    [842, 595, true, '扫描件样本 1.415'],
    [1200, 1000, true, '下限 1.20'],
    [1600, 1000, true, '上限 1.60'],
    [1199, 1000, false, '1.199 低于下限'],
    [1601, 1000, false, '1.601 高于上限'],
    [595, 842, false, 'A4 竖向'],
    [1000, 1000, false, '正方形'],
    [1920, 1080, false, '16:9 横图'],
    [3000, 1000, false, '超宽条幅'],
  ];
  const doc = await pdfLib.PDFDocument.create();
  for (const [w, h] of cases) doc.addPage([w, h]);
  const list = await scanPdf(new Uint8Array(await doc.save()));
  const wrong = cases.filter((c, i) => list[i].isA3 !== c[2]);
  check(!wrong.length, '比例规则：' + cases.length + ' 种页形判定正确' + (wrong.length ? '，出错：' + wrong.map(c => c[3]).join('、') : ''));
  check(list.every(p => p.srcWidth === null && p.imageCount === 0), '纯矢量页没有主图，srcWidth 为空');

  const rotated = await pdfLib.PDFDocument.create();
  rotated.addPage([2912, 3840]).setRotation(pdfLib.degrees(90));   // 竖盒横放：显示成 3840×2912
  rotated.addPage([3840, 2912]).setRotation(pdfLib.degrees(90));   // 横盒竖放：显示成 2912×3840
  const rot = await scanPdf(new Uint8Array(await rotated.save()));
  check(rot[0].isA3 && rot[0].width === 3840 && rot[0].height === 2912 && !rot[1].isA3, '按显示方向（含 /Rotate）判定');

  const cropped = await pdfLib.PDFDocument.create();
  cropped.addPage([3840, 3840]).setCropBox(0, 464, 3840, 2912);    // 方盒里只显示中间一条横页
  const crop = await scanPdf(new Uint8Array(await cropped.save()));
  check(crop[0].isA3 && crop[0].width === 3840 && crop[0].height === 2912, '按 CropBox 判定');
}

async function endToEnd() {
  const info = await upload(await scanDoc(CASES));
  check(info.pages.length === 4 && info.pages.every(p => p.isA3), '识别：4 页压扁的 A3 卷全部判为 A3');
  check(info.pages.map(p => p.srcWidth + 'x' + p.srcHeight).join() === '960x728,960x763,960x721,960x750',
    '识别：主图像素尺寸照常读出（不解码图片）');

  const heights = [728, 763, 721, 749];   // 渲染宽度按主图原生宽 960 封顶 → 缩放 0.25
  for (let i = 0; i < CASES.length; i++) {
    const r = await post('/a3/split', { fileKey: info.fileKey, page: i + 1, split: 50, enhance: 0 });
    assert.equal(r.statusCode, 200, JSON.stringify(r.data).slice(0, 200));
    const [left, right] = r.data.parts;
    const sized = left.side === 'left' && right.side === 'right' &&
      left.width === 480 && right.width === 480 && left.height === heights[i] && right.height === heights[i];
    const placed = sized && await dark(left, 0.60, 0.50) && !await dark(left, 0.95, 0.50) &&
      await dark(right, 0.40, 0.50) && !await dark(right, 0.05, 0.50);
    check(placed, '裁切：第 ' + (i + 1) + ' 页左右各 ' + left.width + '×' + left.height + '，黑块归左页、黑圈归右页');
    if (process.env.A3_TEST_ARTIFACTS) {
      fs.mkdirSync(process.env.A3_TEST_ARTIFACTS, { recursive: true });
      fs.writeFileSync(path.join(process.env.A3_TEST_ARTIFACTS, 'p' + (i + 1) + '-left.jpg'), Buffer.from(left.base64, 'base64'));
      fs.writeFileSync(path.join(process.env.A3_TEST_ARTIFACTS, 'p' + (i + 1) + '-right.jpg'), Buffer.from(right.base64, 'base64'));
    }
  }

  // 页面整条链路：选 PDF → 上传识别 → 提示 → 存 PDF（混一页普通 A4，确认它仍原样保留）
  const mixedBytes = await scanDoc([[3840, 3052]], doc => doc.addPage([595, 842]));
  const dir = fs.mkdtempSync(path.join(root, 'phone-'));
  const src = path.join(dir, '卷子.pdf');
  fs.writeFileSync(src, mixedBytes);
  const { page, modals } = makePage(dir);
  page.loadPdf(src, '期末复习题.pdf', mixedBytes.length);
  for (let i = 0; i < 100 && page.data.prepStage !== 'done' && page.data.prepStage !== 'failed'; i++) await delay(100);
  assert.equal(page.data.prepStage, 'done', page.data.prepError);
  check(page.data.a3Count === 1 && page.data.a3Note === '共识别 1 张 A3 → 2 页 A4；第 2 页不是 A3，将原样保留',
    '页面提示：' + page.data.a3Note);
  await page.savePdf();
  check(page.data.pdfReady && page.data.pdfCount === 3 && !page.data.exporting, '页面存 PDF：压扁的 A3 页出 2 页 A4，普通 A4 页原样保留');
  const out = await pdfLib.PDFDocument.load(fs.readFileSync(page._outPdf.path));
  const outPages = out.getPages();
  const isA4 = p => Math.abs(p.getWidth() - 595.28) < 0.01 && Math.abs(p.getHeight() - 841.89) < 0.01;
  check(isA4(outPages[0]) && isA4(outPages[1]) && outPages[2].getWidth() === 595 && outPages[2].getHeight() === 842,
    '导出的 PDF：前 2 页标准 A4，第 3 页保持原尺寸');
  check(modals.some(m => m.title === '已生成 3 页 PDF'), '完成弹窗页数正确');
  page.onUnload();
}

// 页面靠比例区分「旧服务端不认 side、返回了整张」。不能只看是不是竖图：
// 宽页（1.6:1）把分割线拉到 70% 时，左半页是 1.12:1 的横图，这是正常结果。
async function pageChecks() {
  const requests = [];
  const { page } = makePage(fs.mkdtempSync(path.join(root, 'probe-')), { request: o => requests.push(o) });
  Object.assign(page, { _fileKey: 'k', _a3Pages: [{ page: 1, width: 1600, height: 1000 }] });
  page.data.outTotal = 2;
  page.data.previewMode = 'half';
  page.data.splitPct = 70;
  const reply = (req, width, height) => req.success({ statusCode: 200, data: { base64: 'img', width, height } });
  let run = page.loadPreview();
  assert.equal(requests[0].data.side, 'left');
  reply(requests[0], 1120, 1000);
  await run;
  check(page.data.previewPath && !page.data.previewError, '左右页：宽页 + 分割线 70% 的左半页（1.12:1）正常显示');

  page.data.outIdx = 1;
  run = page.loadPreview();
  assert.equal(requests[1].data.side, 'right');
  reply(requests[1], 1600, 1000);   // 旧服务端：忽略 side，返回整张
  await run;
  check(!page.data.previewPath && page.data.previewError === '服务端版本过旧，请先更新服务器', '左右页：返回整张时仍判定为旧服务端');
  page.onUnload();
}

(async () => {
  try {
    await ruleChecks();
    await start();
    await endToEnd();
    await pageChecks();
    const health = await (await fetch(url + '/health')).json();
    check(health.version === '1.3.1' && health.features.includes('a3-split'), '健康检查版本号为 1.3.1');
    console.log('全部通过，共 ' + passed + ' 项检查');
  } catch (e) {
    console.error(e);
    console.error(logs);
    process.exitCode = 1;
  } finally {
    if (server && server.exitCode === null) {
      const exited = new Promise(r => server.once('exit', r));
      server.kill();
      await exited;
    }
    await delay(300);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) {}
  }
})();
