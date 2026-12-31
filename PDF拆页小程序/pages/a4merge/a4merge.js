const pdfLib = require('../../utils/pdf-lib');
const { sequentialPairs, buildA3 } = require('../../utils/a4-merge');
const addHint = require('../../utils/add-hint.js');
const MAX_FILE_SIZE = 40 * 1024 * 1024;
const io = (fs, method, options) => new Promise((resolve, reject) => fs[method](Object.assign({}, options, { success: resolve, fail: reject })));
Page({
  data: {
    statusBarH: 20, navBarH: 44, viewState: 'empty', fileName: '', pageCount: 0,
    mode: 'all', pages: [], pairs: [], leftPage: 1, rightPage: 2, activeSide: 'left',
    exporting: false, progress: '', error: '', resultReady: false, resultCount: 0,
  },
  onLoad() {
    this._seq = 0;
    try { this.setData({ statusBarH: (wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()).statusBarHeight || 20 }); } catch (e) {}
    // 打开右上角「···」里的「转发」「分享到朋友圈」，否则这两项是灰的
    if (wx.showShareMenu) {
      wx.showShareMenu({ withShareTicket: true, menus: ['shareAppMessage', 'shareTimeline'] });
    }
  },
  onShow() { addHint.flush(400); },
  // 转发给好友 / 群：点开直接进本工具页
  onShareAppMessage() {
    const ready = this.data.viewState === 'ready' && this.data.fileName;
    return {
      title: ready
        ? '把「' + this.data.fileName + '」拼成 A3 了，打印直接用'
        : 'A4 试卷拼 A3 打印：整份顺序拼，或任选两页拼一张',
      path: '/pages/a4merge/a4merge',
    };
  },
  onShareTimeline() {
    return { title: 'A4 试卷拼 A3 打印：整份顺序拼，或任选两页拼一张', query: '' };
  },
  chooseFile() {
    if (this.data.exporting) return;
    if (!wx.chooseMessageFile) { this.showError('请升级微信后再选择文件'); return; }
    wx.chooseMessageFile({ count: 1, type: 'file', success: r => {
      const file = r.tempFiles && r.tempFiles[0];
      if (!file) return;
      if (file.name && !/\.pdf$/i.test(file.name)) { this.showError('请选择 PDF 文件'); return; }
      if (file.size > MAX_FILE_SIZE) { this.showError('PDF 超过 40MB，请先拆分后处理'); return; }
      this.loadPdf(file.path || file.tempFilePath, file.name);
    }, fail: e => { if (!/cancel/.test(e.errMsg || '')) this.showError(e.errMsg || '选择文件失败'); } });
  },
  async loadPdf(path, name) {
    const seq = ++this._seq;
    this.clearResult();
    this.setData({ viewState: 'loading', error: '' });
    try {
      const read = await io(wx.getFileSystemManager(), 'readFile', { filePath: path });
      if (read.data.byteLength > MAX_FILE_SIZE) throw new Error('PDF 超过 40MB，请先拆分后处理');
      const doc = await pdfLib.PDFDocument.load(new Uint8Array(read.data));
      if (seq !== this._seq) return;
      const count = doc.getPageCount();
      const pairs = sequentialPairs(count);
      this._doc = doc;
      this._sourcePath = path;
      this.setData({ viewState: 'ready', fileName: name || '试卷.pdf', pageCount: count,
        mode: 'all', leftPage: 1, rightPage: count > 1 ? 2 : 1, activeSide: 'left',
        pages: Array.from({ length: count }, (_, i) => i + 1),
        pairs: pairs.map(p => ({ left: p[0], right: p[1] })),
      });
    } catch (e) {
      if (seq === this._seq) this.setData({ viewState: 'error', error: '无法读取 PDF：' + (e.message || e.errMsg || '请确认文件未加密或损坏') });
    }
  },
  setMode(e) {
    if (this.data.exporting || e.currentTarget.dataset.mode === this.data.mode) return;
    this.clearResult();
    this.setData({ mode: e.currentTarget.dataset.mode });
  },
  selectSide(e) { if (!this.data.exporting) this.setData({ activeSide: e.currentTarget.dataset.side }); },
  selectPage(e) {
    if (this.data.exporting) return;
    const n = Number(e.currentTarget.dataset.page);
    if (!Number.isInteger(n) || n < 1 || n > this.data.pageCount) return;
    this.clearResult();
    const left = this.data.activeSide === 'left';
    this.setData(left ? { leftPage: n, activeSide: 'right' } : { rightPage: n, activeSide: 'left' });
  },
  swapPages() {
    if (this.data.exporting) return;
    this.clearResult();
    this.setData({ leftPage: this.data.rightPage, rightPage: this.data.leftPage });
  },
  openOriginal() {
    if (this._sourcePath && !this.data.exporting) wx.openDocument({ filePath: this._sourcePath, fileType: 'pdf', showMenu: true,
      fail: e => this.showError(e.errMsg || '打开失败') });
  },
  async previewPage(e) {
    if (!this._doc || this.data.exporting) return;
    const n = Number(e.currentTarget.dataset.page);
    if (!Number.isInteger(n) || n < 1 || n > this.data.pageCount) return;
    const seq = this._seq;
    try {
      const doc = await pdfLib.PDFDocument.create();
      const copied = await doc.copyPages(this._doc, [n - 1]);
      doc.addPage(copied[0]);
      const bytes = await doc.save({ useObjectStreams: false });
      if (seq !== this._seq) return;
      const fs = wx.getFileSystemManager();
      this._previewDir = this._previewDir || wx.env.USER_DATA_PATH + '/a4preview_' + Date.now();
      try { fs.mkdirSync(this._previewDir, true); } catch (e) {}
      const path = this._previewDir + '/第' + n + '页.pdf';
      await io(fs, 'writeFile', { filePath: path, data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
      if (seq !== this._seq) { try { fs.unlinkSync(path); } catch (e) {} return; }
      wx.openDocument({ filePath: path, fileType: 'pdf', showMenu: true, fail: e => this.showError(e.errMsg || '打开失败') });
    } catch (e) { if (seq === this._seq) this.showError(e.message || e.errMsg || '预览失败'); }
  },
  async generate() {
    if (this.data.exporting || !this._doc || this.data.viewState !== 'ready') return;
    const seq = ++this._seq;
    const pairs = this.data.mode === 'all' ? sequentialPairs(this.data.pageCount) : [[this.data.leftPage, this.data.rightPage]];
    const name = (this.data.fileName.replace(/\.pdf$/i, '') || '试卷').replace(/[\\/:*?"<>|]/g, '_').slice(0, 70) +
      (this.data.mode === 'pair' ? '-第' + this.data.leftPage + '页+第' + this.data.rightPage + '页' : '') + '-A3.pdf';
    this.setData({ exporting: true, error: '', progress: '正在拼接…' });
    let dir;
    try {
      const bytes = await buildA3(this._doc, pairs, { isCancelled: () => seq !== this._seq,
        onProgress: async (done, total) => {
          if (seq !== this._seq) return;
          this.setData({ progress: '拼接第 ' + done + '/' + total + ' 张 A3' });
          await new Promise(r => setTimeout(r, 0));
        },
      });
      if (seq !== this._seq) return;
      const fs = wx.getFileSystemManager();
      dir = wx.env.USER_DATA_PATH + '/a4merge_' + Date.now() + '_' + seq;
      fs.mkdirSync(dir, true);
      const path = dir + '/' + name;
      await io(fs, 'writeFile', { filePath: path, data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
      if (seq !== this._seq) { try { fs.unlinkSync(path); fs.rmdirSync(dir); } catch (e) {} return; }
      this.clearResult();
      this._result = { path, name, dir };
      this.setData({ resultReady: true, resultCount: pairs.length });
      addHint.mark();
      wx.showModal({ title: '已生成 ' + pairs.length + ' 张 A3', content: '打印请选择 A3 横向、每张纸 1 页；双面打印可在打印机中设置。',
        cancelText: '打开预览', confirmText: '转发保存', success: r => {
          if (seq !== this._seq) return;
          if (r.confirm) this.shareResult(); else if (r.cancel) this.openResult();
        } });
    } catch (e) {
      if (dir) { try { wx.getFileSystemManager().rmdirSync(dir, true); } catch (ignored) {} }
      if (seq === this._seq) this.showError(e.message || e.errMsg || '拼接失败，请重试');
    } finally { if (seq === this._seq) this.setData({ exporting: false, progress: '' }); }
  },
  openResult() {
    if (this._result) wx.openDocument({ filePath: this._result.path, fileType: 'pdf', showMenu: true, fail: e => this.showError(e.errMsg || '打开失败') });
  },
  shareResult() {
    if (!this._result) return;
    if (!wx.shareFileMessage) { this.showError('请升级微信后转发，或先打开预览'); return; }
    wx.shareFileMessage({ filePath: this._result.path, fileName: this._result.name,
      success: () => addHint.flush(400),
      fail: e => {
        if (!/cancel/.test(e.errMsg || '')) this.showError(e.errMsg || '转发失败');
        else addHint.flush(500);
      } });
  },
  showError(message) { this.setData({ error: message }); wx.showModal({ title: '提示', content: message, showCancel: false }); },
  clearResult() {
    if (this._result) { try { wx.getFileSystemManager().rmdirSync(this._result.dir, true); } catch (e) {} this._result = null; }
    this.setData({ resultReady: false, resultCount: 0, error: '' });
  },
  reset() {
    this._seq++;
    this.clearResult();
    if (this._previewDir) { try { wx.getFileSystemManager().rmdirSync(this._previewDir, true); } catch (e) {} this._previewDir = null; }
    this._doc = null; this._sourcePath = null;
    this.setData({ viewState: 'empty', fileName: '', pageCount: 0, pages: [], pairs: [], exporting: false, progress: '' });
  },
  goBack() {
    if (this.data.exporting) { wx.showToast({ title: '正在拼接，请稍候', icon: 'none' }); return; }
    if (this.data.viewState !== 'empty') this.reset();
    else wx.navigateBack({ fail: () => wx.reLaunch({ url: '/pages/index/index' }) });
  },
  onUnload() { this.reset(); },
});
