// 实际 HTTP + 工作子进程 + 小程序页面代码 + 真 pdf-lib；仅系统相册/分享 UI 使用模拟。
// 从仓库根目录：node PDF拆页小程序/server/tests/a3-export-regression.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const { spawn } = require('child_process');
const pdfLib = require('../../utils/pdf-lib');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'a3-export-'));
const cacheDir = path.join(root, 'cache');
const sample = fs.readFileSync(path.resolve(__dirname, '../../../samples/样本.pdf'));
let server;
let logs = '';
let url;
let passed = 0;
function check(ok, label) { assert(ok, label); passed++; console.log('PASS ' + label); }
const delay = ms => new Promise(r => setTimeout(r, ms));
async function post(endpoint, data, token = 'test') {
  const r = await fetch(url + endpoint, { method: 'POST', headers: { 'content-type': 'application/json', 'x-render-token': token }, body: JSON.stringify(data) });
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

function makePage(prepared, source, options = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'phone-'));
  const uploadPath = path.join(dir, 'source.pdf');
  fs.writeFileSync(uploadPath, options.bytes || sample);
  const stats = { saved: [], modals: [], requests: [], uploads: 0, shares: [], opened: [], active: 0, maxActive: 0 };
  const state = { deny: false, allowSettings: true, failSaveAt: 0, networkFailure: false, corrupt: false, hold: null, ...options };
  const fileApi = {
    readFile(o) {
      try { const b = fs.readFileSync(o.filePath); o.success({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }); }
      catch (e) { o.fail(e); }
    },
    mkdirSync: (p, recursive) => fs.mkdirSync(p, { recursive }),
    rmdirSync: p => fs.rmdirSync(p),
    unlinkSync: p => fs.unlinkSync(p),
    writeFile(o) {
      try { fs.writeFileSync(o.filePath, typeof o.data === 'string' ? o.data : Buffer.from(o.data), o.encoding); o.success({}); }
      catch (e) { o.fail(e); }
    },
  };
  let def;
  const wx = {
    env: { USER_DATA_PATH: dir }, getWindowInfo: () => ({}), getFileSystemManager: () => fileApi,
    showLoading() {}, hideLoading() {}, showToast() {},
    getSetting(o) { o.success({ authSetting: state.deny ? { 'scope.writePhotosAlbum': false } : {} }); },
    openSetting(o) { o.success({ authSetting: { 'scope.writePhotosAlbum': state.allowSettings } }); },
    showModal(o) { stats.modals.push(o); if (o.title === '需要相册权限') o.success({ confirm: state.allowSettings }); },
    saveImageToPhotosAlbum(o) {
      if (state.failSaveAt === stats.saved.length + 1) { o.fail({ errMsg: '相册保存失败（模拟）' }); return; }
      stats.saved.push(fs.readFileSync(o.filePath)); o.success({});
    },
    shareFileMessage(o) { stats.shares.push(o); }, openDocument(o) { stats.opened.push(o); },
    request(o) {
      stats.requests.push(o.data); stats.active++; stats.maxActive = Math.max(stats.maxActive, stats.active);
      (async () => {
        try {
          if (state.hold) await state.hold;
          if (state.networkFailure) { o.fail({ errMsg: '模拟断网' }); return; }
          if (state.alwaysExpired) { o.success({ statusCode: 410, data: { error: '缓存已过期' } }); return; }
          const result = await post(new URL(o.url).pathname, o.data);
          if (state.corrupt && result.data.parts) result.data.parts.pop();
          o.success(result);
        } catch (e) { o.fail(e); } finally { stats.active--; }
      })();
    },
    uploadFile(o) {
      stats.uploads++;
      upload(fs.readFileSync(o.filePath)).then(info => o.success({ statusCode: 200, data: JSON.stringify(info) }), o.fail);
      return {};
    },
  };
  const pagePath = path.resolve(__dirname, '../../pages/a3split/a3split.js');
  // 与 pdf-lib 在同一 JS realm 执行，匹配真机，避免老版本 instanceof Array 的跨 VM 误报。
  new Function('require', 'Page', 'wx', fs.readFileSync(pagePath, 'utf8'))(
    p => p.endsWith('config.js') ? { SERVER_URL: url, RENDER_TOKEN: 'test' } : require(path.resolve(path.dirname(pagePath), p)),
    p => { def = p; }, wx,
  );
  const page = { ...def, data: { ...def.data }, setData(o) { Object.assign(this.data, o); } };
  page.onLoad();
  Object.assign(page, { _doc: source, _pages: prepared.pages, _a3Pages: prepared.pages.filter(p => p.isA3), _fileKey: prepared.fileKey, _uploadPath: uploadPath });
  Object.assign(page.data, { viewState: 'ready', prepStage: 'done', a3Count: page._a3Pages.length,
    outTotal: page._a3Pages.length * 2, fileName: '样本.pdf', previewPath: 'existing-preview.jpg' });
  return { page, stats, state, dir };
}

async function tests() {
  const source = await pdfLib.PDFDocument.load(sample);
  const prepared = await upload(sample);
  const input = { fileKey: prepared.fileKey, page: 1, split: 50, enhance: 50 };
  check((await post('/a3/split', input, 'wrong')).statusCode === 403, '裁切接口验证 token');
  check((await post('/a3/split', { ...input, page: 99 })).statusCode === 400, '非法页码拒绝');
  check((await post('/a3/split', { ...input, fileKey: 'a'.repeat(64) })).statusCode === 410, '缓存缺失返回 410');
  const split = await post('/a3/split', input);
  check(split.statusCode === 200 && split.data.parts.map(p => p.side).join() === 'left,right', '真实子进程输出左右页且顺序正确');
  check(split.data.parts[0].width === 1510 && split.data.parts[0].height === 2133, '样本保持源图分辨率');
  const shifted = await post('/a3/split', { ...input, split: 55, enhance: 0 });
  check(shifted.data.parts[0].width > split.data.parts[0].width && shifted.data.parts[1].width < split.data.parts[1].width, '分割线调整改变裁切宽度');
  const sidecarPath = path.join(cacheDir, prepared.fileKey + '.json');
  const originalSidecar = fs.readFileSync(sidecarPath);
  const oversized = JSON.parse(originalSidecar);
  oversized[0].srcWidth = 4000; oversized[0].srcHeight = 4000;
  fs.writeFileSync(sidecarPath, JSON.stringify(oversized));
  check((await post('/a3/split', input)).statusCode === 413, '高清输出超出内存预算时在渲染前拦截');
  fs.writeFileSync(sidecarPath, originalSidecar);

  const p = makePage(prepared, source);
  await p.page.savePdf();
  check(p.page.data.pdfReady && !p.page.data.exporting, '页面完成 PDF 并释放操作锁');
  const generated = fs.readFileSync(p.page._outPdf.path);
  const doc = await pdfLib.PDFDocument.load(generated);
  check(doc.getPageCount() === 4 && doc.getPages().every(pg => Math.abs(pg.getWidth() - 595.28) < .01 && Math.abs(pg.getHeight() - 841.89) < .01), '样本生成 4 页标准 A4');
  check(p.page._outPdf.name === '样本-A4.pdf', '保留原文件名并追加 A4');
  p.page.openResultPdf(); p.page.shareResultPdf();
  check(p.stats.opened[0].filePath === p.page._outPdf.path && p.stats.shares[0].fileName === '样本-A4.pdf', '预览和分享使用生成文件');
  check(p.stats.maxActive === 1 && p.stats.requests.map(r => r.page).join() === '1,2', '逐张请求且不重复上传原 PDF');
  if (process.env.A3_TEST_ARTIFACTS) {
    fs.mkdirSync(process.env.A3_TEST_ARTIFACTS, { recursive: true });
    fs.writeFileSync(path.join(process.env.A3_TEST_ARTIFACTS, 'sample-A4.pdf'), generated);
  }
  const previous = p.page._outPdf.path;
  await p.page.savePdf();
  check(!fs.existsSync(previous) && fs.existsSync(p.page._outPdf.path), '重复生成清理上一份 PDF');
  p.page.onSplitChange({ detail: { value: 55 } });
  clearTimeout(p.page._previewTimer);
  check(!p.page.data.pdfReady && !p.page._outPdf, '参数改变后清除旧结果');

  const images = makePage(prepared, source);
  await images.page.saveImages();
  check(images.stats.saved.length === 4 && !images.page.data.exportError, '存图保存全部 4 张');
  check(!fs.readdirSync(images.dir).some(n => n.startsWith('a3out_')), '存图后清理临时 JPEG');
  check(images.stats.saved[0].equals(Buffer.from(split.data.parts[0].base64, 'base64')) && images.stats.saved[1].equals(Buffer.from(split.data.parts[1].base64, 'base64')), '保存图片顺序为第一张左页、右页');

  const denied = makePage(prepared, source, { deny: true, allowSettings: false });
  await denied.page.saveImages();
  check(!denied.page.data.exporting && denied.stats.requests.length === 0 && denied.stats.saved.length === 0, '拒绝相册权限时无渲染且释放锁');
  const partial = makePage(prepared, source, { failSaveAt: 2 });
  await partial.page.saveImages();
  check(partial.stats.saved.length === 1 && partial.page.data.exportError.includes('1/4') && !partial.page.data.exporting, '部分保存失败准确报告数量');
  check(!fs.readdirSync(partial.dir).some(n => n.startsWith('a3out_')), '保存失败仍清理临时图片');
  const offline = makePage(prepared, source, { networkFailure: true });
  await offline.page.savePdf();
  check(offline.page.data.exportError.includes('模拟断网') && !offline.page.data.pdfReady && !offline.page.data.exporting, '断网不产生残缺 PDF 且可重试');
  offline.state.networkFailure = false;
  await offline.page.savePdf();
  check(offline.page.data.pdfReady, '断网恢复后重试成功');
  const malformed = makePage(prepared, source, { corrupt: true });
  await malformed.page.savePdf();
  check(malformed.page.data.exportError.includes('图片不完整') && !malformed.page.data.pdfReady, '服务器缺少右页时不生成残缺文件');

  const expired = makePage(prepared, source);
  fs.unlinkSync(path.join(cacheDir, prepared.fileKey + '.pdf'));
  await expired.page.savePdf();
  check(expired.stats.uploads === 1 && expired.page.data.pdfReady, '410 自动重传一次并完成生成');
  const repeated = makePage(prepared, source, { alwaysExpired: true });
  await repeated.page.savePdf();
  check(repeated.stats.uploads === 1 && repeated.page.data.exportError && !repeated.page.data.exporting, '持续 410 不会无限上传重试');

  let release;
  const holding = new Promise(r => { release = r; });
  const concurrent = makePage(prepared, source, { hold: holding });
  const run = concurrent.page.savePdf();
  await delay(20);
  await concurrent.page.saveImages();
  concurrent.page.onSplitChange({ detail: { value: 60 } });
  check(concurrent.stats.requests.length === 1 && concurrent.page.data.splitPct === 50, '处理中防重复点击且锁定参数');
  concurrent.page.onUnload(); release(); await run;
  check(!concurrent.page._outPdf && !concurrent.page.data.pdfReady && !concurrent.page.data.exporting, '页面退出时丢弃在途生成结果');

  const mixedDoc = await pdfLib.PDFDocument.create();
  const original = mixedDoc.addPage([400, 600]);
  original.drawText('ORIGINAL A4 PAGE', { x: 20, y: 500, size: 24 });
  for (const pg of await mixedDoc.copyPages(source, [0])) mixedDoc.addPage(pg);
  for (const pg of await mixedDoc.copyPages(mixedDoc, [0])) mixedDoc.addPage(pg);
  const mixedBytes = await mixedDoc.save();
  const mixedInfo = await upload(mixedBytes);
  const mixed = makePage(mixedInfo, mixedDoc, { bytes: mixedBytes });
  await mixed.page.savePdf();
  assert(mixed.page._outPdf, mixed.page.data.exportError || JSON.stringify(mixed.stats.modals));
  const mixedResult = await pdfLib.PDFDocument.load(fs.readFileSync(mixed.page._outPdf.path));
  check(mixedResult.getPageCount() === 4 && mixedResult.getPage(0).getWidth() === 400 && mixedResult.getPage(3).getWidth() === 400, '混合 PDF 的普通页保留尺寸及前后顺序');
  check(mixed.stats.requests.map(r => r.page).join() === '2', '普通 PDF 页不渲染，直接复制');
  await mixed.page.saveImages();
  check(mixed.stats.saved.length === 4 && mixed.stats.requests.slice(1).map(r => r.page).join() === '1,2,3', '混合文件存图包含普通页');

  const vector = await pdfLib.PDFDocument.create();
  const vectorPage = vector.addPage([842, 595]);
  vectorPage.drawText('LEFT PAGE', { x: 40, y: 450, size: 32 });
  vectorPage.drawText('RIGHT PAGE', { x: 450, y: 450, size: 32 });
  const vectorInfo = await upload(await vector.save());
  const high = await post('/a3/split', { ...input, fileKey: vectorInfo.fileKey, enhance: 0 });
  check(high.data.parts.every(p => p.width >= 2479 && p.height <= 3508), '数字版试卷按 A4 300dpi 上限输出');
  const large = makePage(prepared, source);
  large.page.data.a3Count = 21;
  await large.page.savePdf();
  check(large.stats.requests.length === 0 && large.stats.modals[0].title === '试卷太多', '超过 20 张提前拦截');
  const imageInput = makePage(prepared, source);
  const wholeImage = await post('/a3/preview', { ...input, enhance: 0 });
  const jpgPath = path.join(imageInput.dir, 'scan.jpg');
  fs.writeFileSync(jpgPath, Buffer.from(wholeImage.data.base64, 'base64'));
  await imageInput.page.loadImages([{ path: jpgPath, name: 'scan.jpg', size: fs.statSync(jpgPath).size }]);
  for (let i = 0; i < 100 && imageInput.page.data.prepStage !== 'done'; i++) await delay(100);
  assert.equal(imageInput.page.data.prepStage, 'done', imageInput.page.data.prepError);
  await imageInput.page.savePdf();
  check(imageInput.page.data.pdfReady && imageInput.page.data.pdfCount === 2, '聊天图片本地组 PDF 后同样支持裁切导出');
  const health = await (await fetch(url + '/health')).json();
  check(health.version === '1.3.0' && health.features.includes('a3-split'), '健康检查可核对新功能已部署');
  console.log('工作子进程峰值 RSS：' + health.mem.workerPeakMB + ' MB（本机）');
  console.log('全部通过，共 ' + passed + ' 项检查');
}

(async () => {
  try { await start(); await tests(); }
  catch (e) { console.error(e); console.error(logs); process.exitCode = 1; }
  finally {
    if (server && server.exitCode === null) {
      const exited = new Promise(r => server.once('exit', r)); server.kill(); await exited;
    }
    await delay(300);
    fs.rmSync(root, { recursive: true, force: true });
  }
})();
