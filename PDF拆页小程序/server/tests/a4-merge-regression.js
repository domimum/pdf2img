const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const pdf = require('../../utils/pdf-lib');
const { buildA3, sequentialPairs, A3_WIDTH, A3_HEIGHT } = require('../../utils/a4-merge');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'a4-merge-test-'));
let passed = 0;
function check(ok, name) { assert(ok, name); passed++; console.log('PASS ' + name); }
function images(doc) {
  return doc.context.enumerateIndirectObjects().map(([, obj]) => obj).filter(obj => obj instanceof pdf.PDFRawStream &&
    String(obj.dict.get(pdf.PDFName.of('Subtype'))) === '/Image').map(obj => crypto.createHash('sha256').update(obj.contents).digest('hex')).sort();
}
async function main() {
  const bytes = fs.readFileSync(path.resolve(__dirname, '../../../samples/A4转A3样本.pdf'));
  const source = await pdf.PDFDocument.load(bytes);
  check(source.getPageCount() === 6, '样本包含 6 页');
  assert.deepStrictEqual(sequentialPairs(6), [[1, 2], [3, 4], [5, 6]]);
  check(true, '整份顺序为 1+2、3+4、5+6');
  assert.deepStrictEqual(sequentialPairs(5), [[1, 2], [3, 4], [5, null]]);
  check(true, '奇数页最后右侧留白');
  const progress = [];
  const output = await buildA3(source, sequentialPairs(6), { onProgress: n => progress.push(n) });
  const result = await pdf.PDFDocument.load(output);
  check(result.getPageCount() === 3 && result.getPages().every(p => p.getWidth() === A3_WIDTH && p.getHeight() === A3_HEIGHT), '样本输出 3 张标准横向 A3');
  assert.deepStrictEqual(progress, [1, 2, 3]);
  check(true, '每张提供进度');
  assert.deepStrictEqual(images(result), images(source));
  check(true, '样本图片压缩流逐字节保留，没有降低画质');
  const pair = await buildA3(source, [[6, 2]]);
  check((await pdf.PDFDocument.load(pair)).getPageCount() === 1, '任意顺序 6+2 拼成一张 A3');
  check((await pdf.PDFDocument.load(await buildA3(source, [[3, 3]]))).getPageCount() === 1, '可将同一页放在左右两侧');
  for (const invalid of [[], [[0, 1]], [[1, 7]], [[1, 2.5]], [[null, 2]]]) {
    await assert.rejects(() => buildA3(source, invalid), /有效/);
  }
  check(true, '空选择、越界和非法页码被拒绝');
  await assert.rejects(() => buildA3(source, [[1, 2]], { isCancelled: () => true }), /取消/);
  check(true, '离开时可停止生成');
  const fixture = await pdf.PDFDocument.create();
  for (const rotation of [0, 90, 180, 270]) {
    const page = fixture.addPage([400, 500]);
    page.setCropBox(50, 60, 300, 400);
    page.setRotation(pdf.degrees(rotation));
    page.drawRectangle({ x: 50, y: 60, width: 300, height: 400, color: pdf.rgb(.95, .95, .95) });
    page.drawText('ROTATE ' + rotation, { x: 65, y: 400, size: 20 });
    page.drawText('BOTTOM', { x: 65, y: 80, size: 18 });
  }
  fixture.addPage([595, 842]); // 无内容流的空白页
  // 真机入口读取的是已保存 PDF，先保存再加载，确保字体对象已落入文档。
  const fixtureSourceBytes = await fixture.save();
  const fixtureSource = await pdf.PDFDocument.load(fixtureSourceBytes);
  const fixtureBytes = await buildA3(fixtureSource, sequentialPairs(5));
  check((await pdf.PDFDocument.load(fixtureBytes)).getPageCount() === 3, '旋转、非零 CropBox 和空白页可生成');
  const dir = process.env.A4_TEST_ARTIFACTS;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sample-sequential-A3.pdf'), output);
    fs.writeFileSync(path.join(dir, 'sample-pages-6-2-A3.pdf'), pair);
    fs.writeFileSync(path.join(dir, 'rotation-source.pdf'), fixtureSourceBytes);
    fs.writeFileSync(path.join(dir, 'rotation-A3.pdf'), fixtureBytes);
  }
  await pageTests(source, bytes);
  console.log('全部通过：' + passed + ' 项检查');
}
async function pageTests(source, bytes) {
  let definition;
  const sourcePath = path.join(tmp, 'source.pdf');
  fs.writeFileSync(sourcePath, bytes);
  const modals = [], opened = [], shared = [];
  const state = { failWrite: false };
  const api = {
    mkdirSync: (p, recursive) => fs.mkdirSync(p, { recursive }),
    rmdirSync: (p, recursive) => recursive ? fs.rmSync(p, { recursive: true }) : fs.rmdirSync(p),
    unlinkSync: p => fs.unlinkSync(p),
    readFile(o) { const b = fs.readFileSync(o.filePath); o.success({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }); },
    writeFile(o) { if (state.failWrite) { o.fail({ errMsg: '空间不足' }); return; } fs.writeFileSync(o.filePath, Buffer.from(o.data)); o.success({}); },
  };
  const wx = { env: { USER_DATA_PATH: tmp }, getWindowInfo: () => ({}), getFileSystemManager: () => api,
    showModal: o => modals.push(o), openDocument: o => opened.push(o), shareFileMessage: o => shared.push(o), showToast() {},
  };
  const file = path.resolve(__dirname, '../../pages/a4merge/a4merge.js');
  new Function('require', 'Page', 'wx', fs.readFileSync(file, 'utf8'))(p => require(path.resolve(path.dirname(file), p)), p => { definition = p; }, wx);
  const page = { ...definition, data: { ...definition.data }, setData(o) { Object.assign(this.data, o); } };
  page.onLoad();
  await page.loadPdf(sourcePath, '试卷.pdf');
  check(page.data.viewState === 'ready' && page.data.pairs.length === 3, '读取样本后默认整份拼接');
  await page.generate();
  check(page.data.resultReady && page.data.resultCount === 3 && !page.data.exporting, '页面成功输出整份并解锁');
  page.openResult(); page.shareResult();
  check(opened[0].filePath === page._result.path && shared[0].fileName === '试卷-A3.pdf', '打开和分享指向生成结果');
  const oldPath = page._result.path;
  page.setMode({ currentTarget: { dataset: { mode: 'pair' } } });
  check(!fs.existsSync(oldPath) && !page.data.resultReady, '切换模式清理旧结果');
  page.selectPage({ currentTarget: { dataset: { page: 6 } } });
  page.selectPage({ currentTarget: { dataset: { page: 2 } } });
  check(page.data.leftPage === 6 && page.data.rightPage === 2, '手动选择左右页的先后位置');
  page.swapPages();
  check(page.data.leftPage === 2 && page.data.rightPage === 6, '交换左右位置');
  await page.generate();
  check(page.data.resultCount === 1 && page._result.name.includes('第2页+第6页'), '手动结果为一张且文件名注明页码');
  await page.previewPage({ currentTarget: { dataset: { page: 6 } } });
  check((await pdf.PDFDocument.load(fs.readFileSync(opened[1].filePath))).getPageCount() === 1, '页码查看功能打开所选单页');
  state.failWrite = true;
  await page.generate();
  check(page.data.error.includes('空间不足') && !page.data.exporting, '写入失败显示原因并可重试');
  state.failWrite = false;
  await page.generate();
  check(page.data.resultReady, '写入失败后重试成功');
  const run = page.generate();
  await page.generate();
  page.selectPage({ currentTarget: { dataset: { page: 1 } } });
  check(page.data.leftPage === 2, '生成中锁定选择并防重复点击');
  page.onUnload(); await run;
  check(!page._result && page.data.viewState === 'empty', '退出时取消结果并清理文件');
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
