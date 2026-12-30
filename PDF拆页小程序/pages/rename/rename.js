const addHint = require('../../utils/add-hint.js');
const MAX_NAME_LEN = 60;
const ILLEGAL_RE = /[\\/:*?"<>|]/g;

// 清理文件名：去掉非法字符和首尾点，去掉用户自己带的 .pdf 后缀
function cleanName(raw) {
  let s = String(raw == null ? '' : raw)
    .replace(ILLEGAL_RE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  s = s.replace(/\.pdf$/i, '');
  s = s.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  return s.slice(0, MAX_NAME_LEN);
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return Math.max(0, n) + ' B';
}

// 校验 PDF 文件头：在前 1024 字节内查找 %PDF
// 说明：以前用 openSync+readSync 按 Node 的位置参数读文件头，但小程序的 readSync 只接受
// 对象参数（{ fd, arrayBuffer, offset, length, position }），调用必然抛错被 catch 吞掉，
// 导致任何 PDF 都被判成"不是有效的 PDF 文件"。改用 readFileSync 的 position/length 只读文件头。
function isPdfFile(fs, path, sizeHint) {
  let bytes = null;
  try {
    const len = Math.min(1024, Math.max(5, Number(sizeHint) || 1024));
    const buf = fs.readFileSync(path, undefined, 0, len);
    if (buf) bytes = new Uint8Array(buf);
  } catch (e) {
    bytes = null;
  }
  if (!bytes) return true;   // 读不到文件头时不拦，交给后面打开时再判断，避免误杀正常 PDF
  for (let i = 0; i + 4 <= bytes.length; i++) {
    if (bytes[i] === 0x25 && bytes[i + 1] === 0x50 && bytes[i + 2] === 0x44 && bytes[i + 3] === 0x46) return true;  // %PDF
  }
  return false;
}

Page({
  data: {
    statusBarH: 20,
    navBarH: 44,
    viewState: 'empty',   // empty | error | ready
    srcName: '',
    srcSizeText: '',
    newName: '',          // 不含 .pdf 后缀
    exporting: false,
    error: '',
    resultReady: false,
    resultName: '',
  },

  onLoad() {
    this._seq = 0;
    this._srcPath = null;
    this._result = null;
    try {
      const win = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      this.setData({ statusBarH: win.statusBarHeight || 20 });
    } catch (e) {}
    // 打开右上角「···」里的「转发」「分享到朋友圈」，否则这两项是灰的
    if (wx.showShareMenu) {
      wx.showShareMenu({ withShareTicket: true, menus: ['shareAppMessage', 'shareTimeline'] });
    }
  },

  onShow() {
    addHint.flush(400);
  },

  // 转发给好友 / 群：点开直接进本工具页
  onShareAppMessage() {
    return {
      title: 'PDF 重命名：选一份 PDF 改个名字，导出副本再转发',
      path: '/pages/rename/rename',
    };
  },

  onShareTimeline() {
    return { title: 'PDF 重命名：选一份 PDF 改个名字，导出副本再转发', query: '' };
  },

  chooseFile() {
    if (this.data.exporting) return;
    if (!wx.chooseMessageFile) { this.showError('请升级微信后再选择文件'); return; }
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      success: (r) => {
        const file = r.tempFiles && r.tempFiles[0];
        if (!file) return;
        if (file.name && !/\.pdf$/i.test(file.name)) { this.showError('请选择 PDF 文件'); return; }
        const path = file.path || file.tempFilePath;
        if (!path) { this.showError('没拿到文件，请重试'); return; }
        // 校验文件头 %PDF，避免改后缀的假文件和损坏文件
        let ok = false;
        try {
          ok = isPdfFile(wx.getFileSystemManager(), path, file.size);
        } catch (e) {
          ok = true;   // 校验本身出错时不拦
        }
        if (!ok) { this.showError('不是有效的 PDF 文件'); return; }
        const base = cleanName(file.name || '文档.pdf') || '文档';
        this.clearResult();
        this._srcPath = path;
        this.setData({
          viewState: 'ready',
          srcName: file.name || '文档.pdf',
          srcSizeText: formatSize(file.size),
          newName: base,
          error: '',
        });
      },
      fail: (e) => {
        const msg = (e && e.errMsg) || '';
        if (/cancel/.test(msg)) return;
        this.showError(msg || '选择文件失败');
      },
    });
  },

  onNameInput(e) {
    if (this.data.resultReady) this.clearResult();
    this.setData({ newName: e.detail.value });
  },

  onNameBlur() {
    // 失焦时把非法字符清掉，让用户直接看到最终会用到的名字
    const cleaned = cleanName(this.data.newName);
    if (cleaned !== this.data.newName) this.setData({ newName: cleaned });
  },

  async generate() {
    if (this.data.exporting || this.data.viewState !== 'ready' || !this._srcPath) return;
    const name = cleanName(this.data.newName);
    if (!name) {
      wx.showToast({ title: '请输入文件名', icon: 'none' });
      return;
    }
    if (name !== this.data.newName) this.setData({ newName: name });
    const finalName = name + '.pdf';
    const seq = ++this._seq;
    this.clearResult();
    this.setData({ exporting: true, error: '' });
    wx.showLoading({ title: '正在生成…', mask: true });
    const fs = wx.getFileSystemManager();
    const dir = wx.env.USER_DATA_PATH + '/rename_' + Date.now() + '_' + seq;
    try {
      fs.mkdirSync(dir, true);
      const outPath = dir + '/' + finalName;
      await new Promise((resolve, reject) => {
        fs.copyFile({ srcPath: this._srcPath, destPath: outPath, success: resolve, fail: reject });
      });
      if (seq !== this._seq) { try { fs.rmdirSync(dir, true); } catch (e) {} return; }
      wx.hideLoading();
      this._result = { dir, path: outPath, name: finalName };
      this.setData({ exporting: false, resultReady: true, resultName: finalName });
      addHint.mark();
      wx.showModal({
        title: '已重命名',
        content: finalName,
        cancelText: '打开预览',
        confirmText: '转发保存',
        success: (r) => {
          if (seq !== this._seq) return;
          if (r.confirm) this.shareResult();
          else if (r.cancel) this.openResult();
        },
      });
    } catch (e) {
      try { fs.rmdirSync(dir, true); } catch (ignored) {}
      if (seq !== this._seq) return;
      wx.hideLoading();
      this.setData({ exporting: false });
      this.showError('生成失败，请重试' + (e && e.errMsg ? '：' + e.errMsg : ''));
    }
  },

  openOriginal() {
    if (!this._srcPath || this.data.exporting) return;
    wx.openDocument({
      filePath: this._srcPath,
      fileType: 'pdf',
      showMenu: true,
      fail: (e) => this.showError(e.errMsg || '打开失败'),
    });
  },

  openResult() {
    if (!this._result) return;
    wx.openDocument({
      filePath: this._result.path,
      fileType: 'pdf',
      showMenu: true,
      fail: (e) => this.showError(e.errMsg || '打开失败'),
    });
  },

  shareResult() {
    if (!this._result) return;
    if (!wx.shareFileMessage) { this.showError('请升级微信后转发，或先打开预览'); return; }
    wx.shareFileMessage({
      filePath: this._result.path,
      fileName: this._result.name,
      success: () => addHint.flush(400),
      fail: (e) => {
        if (!/cancel/.test((e && e.errMsg) || '')) this.showError((e && e.errMsg) || '转发失败');
        else addHint.flush(500);
      },
    });
  },

  showError(message) {
    this.setData({ error: message });
    wx.showModal({ title: '提示', content: message, showCancel: false });
  },

  clearResult() {
    if (this._result) {
      try { wx.getFileSystemManager().rmdirSync(this._result.dir, true); } catch (e) {}
      this._result = null;
    }
    if (this.data.resultReady || this.data.resultName) {
      this.setData({ resultReady: false, resultName: '' });
    }
  },

  reset() {
    this._seq++;
    this.clearResult();
    this._srcPath = null;
    this.setData({ viewState: 'empty', srcName: '', srcSizeText: '', newName: '', exporting: false, error: '' });
  },

  goBack() {
    if (this.data.exporting) { wx.showToast({ title: '正在生成，请稍候', icon: 'none' }); return; }
    if (this.data.viewState !== 'empty') this.reset();
    else wx.navigateBack({ fail: () => wx.reLaunch({ url: '/pages/index/index' }) });
  },

  onUnload() {
    this.reset();
  },
});
