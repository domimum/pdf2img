const pdfLib = require('../../utils/pdf-lib.js');
const { appendJpegPage } = require('../../utils/a3-export.js');
const addHint = require('../../utils/add-hint.js');

// 与首页同款的自有服务器配置（真实值在不入库的 config.js）
let serverConfig = { SERVER_URL: '', RENDER_TOKEN: '' };
try { serverConfig = require('../../config.js'); } catch (e) {}
const SERVER_URL = serverConfig.SERVER_URL;
const RENDER_TOKEN = serverConfig.RENDER_TOKEN;

// 与服务端上传限制一致（server/index.js 的 multer 40MB），超了提前拦截
const MAX_FILE_SIZE = 40 * 1024 * 1024;
// 单次最多 20 张图片（与服务端单次 20 张 A3 的处理上限一致，手机端拼太大也吃力）
const MAX_IMAGES = 20;
// 单次最多处理的 A3 张数（生成时逐张请求 + 本地拼 PDF，太多手机内存吃力）
const MAX_A3_PER_RUN = 20;
// 对比度默认值（0–100）。0 = 原始扫描、不做增强；50 = 适中（用户 2026-12-11 定）。
// 原始扫描常是灰纸浅字，默认 0 时预览会显得发灰发软，所以默认给一档增强。
const DEFAULT_ENHANCE = 50;

// A3试卷转A4：默认整卷定位分割线，也可切换到左右页检查文字。
// 逐张请求裁切，JPEG 原字节嵌入 A4 PDF，普通页面保留原页。
Page({
  data: {
    viewState: 'empty',   // empty | loading | ready | error
    errMsg: '',
    loadingText: '正在读取 PDF…',
    fileName: '',
    pageCount: 0,
    fileMeta: '',
    statusBarH: 20,       // 状态栏高度 px（自定义导航栏避让用）
    navBarH: 44,          // 导航栏内容区高度 px

    // prepare（上传识别）状态
    prepStage: 'idle',    // idle | uploading | done | failed
    prepError: '',
    uploadPct: 0,

    // 识别结果
    a3Count: 0,           // A3 张数
    a3Note: '',           // 「共识别 N 张 A3 → M 页 A4；第 x 页不是 A3…」
    outIdx: 0,            // 当前预览第几页输出（0-based）：每张 A3 出 2 页，先左后右
    outTotal: 0,          // 输出总页数 = A3 张数 × 2
    outFrom: '',          // 这一页来自哪张 A3 的哪半边，如「第 1 张左页」

    // 预览
    previewPath: '',      // 当前整卷或半页的本地高清预览文件
    previewMode: 'whole', // whole | half：整卷 / 左右页
    previewLoading: false,
    previewError: '',
    previewCanRetry: true, // 预览出错后是否适合「点击重试」（图片太大被拒时不适合）

    // 滑杆
    splitPct: 50,         // 分割线位置 30–70
    enhance: DEFAULT_ENHANCE,   // 对比度 0–100，0 = 原始扫描
    exporting: false,
    exportProgress: '',
    exportError: '',
    pdfReady: false,
    pdfCount: 0,
  },

  onLoad() {
    let statusBarH = 20;
    try {
      const win = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      statusBarH = win.statusBarHeight || 20;
    } catch (e) {}
    this.setData({ statusBarH });
    this._previewSeq = 0;   // 预览请求序号：旧请求的结果直接丢弃，防连拖串图
    this._exportSeq = 0;
    this._sessionSeq = 0;
    // 打开右上角「···」里的「转发」「分享到朋友圈」，否则这两项是灰的
    if (wx.showShareMenu) {
      wx.showShareMenu({ withShareTicket: true, menus: ['shareAppMessage', 'shareTimeline'] });
    }
  },

  // 从预览/相册等原生界面回到本页时，补上「添加到我的小程序」的一次性轻提示
  onShow() {
    addHint.flush(400);
  },

  // 转发给好友 / 群：点开直接进本工具页
  onShareAppMessage() {
    const ready = this.data.viewState === 'ready' && this.data.fileName;
    return {
      title: ready
        ? '把「' + this.data.fileName + '」切成 A4 了，打印直接用'
        : 'A3 试卷转 A4：自动切两半，还能调对比度，打印直接用',
      path: '/pages/a3split/a3split',
    };
  },

  onShareTimeline() {
    return { title: 'A3 试卷转 A4：自动切两半，还能调对比度，打印直接用', query: '' };
  },

  // 左上角 ‹：有文件时回空状态，空状态时返回首页
  goBack() {
    if (this.data.exporting) {
      wx.showToast({ title: '正在生成，请稍候', icon: 'none' });
      return;
    }
    if (this.data.viewState !== 'empty') {
      this.reset();
      return;
    }
    wx.navigateBack({
      fail: () => wx.reLaunch({ url: '/pages/index/index' }),
    });
  },

  // ===== 入口一：从微信聊天里选一个 PDF 文件 =====
  // （与首页 chooseFile 同一套兼容处理：不传 extension、后缀自校验、
  //   路径字段兼容、隐私声明提示、取消提示、真实错误展示）
  chooseFile() {
    if (!wx.chooseMessageFile) {
      wx.showModal({ title: '微信版本过低', content: '当前微信不支持选择文件，请升级微信后再试', showCancel: false });
      return;
    }
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      success: (res) => {
        const f = res.tempFiles && res.tempFiles[0];
        if (!f) return;
        if (f.name && !/\.pdf$/i.test(f.name)) {
          wx.showModal({ title: '不是 PDF 文件', content: '请选择 .pdf 格式的文件', showCancel: false });
          return;
        }
        const p = f.path || f.tempFilePath;   // 兼容不同基础库字段名
        if (!p) {
          wx.showModal({ title: '选择文件失败', content: '未取到文件路径，请重试', showCancel: false });
          return;
        }
        if (f.size && f.size > MAX_FILE_SIZE) {
          wx.showModal({
            title: '文件太大',
            content: '这个 PDF 超过 40MB，无法处理。可以先用首页的「PDF存图助手」拆出需要的页再试',
            showCancel: false,
          });
          return;
        }
        this.loadPdf(p, f.name, f.size);
      },
      fail: (err) => this.handlePickFail(err),
    });
  },

  // ===== 入口二：从微信聊天里选卷子图片（1–20 张，JPG/PNG）=====
  chooseImages() {
    if (!wx.chooseMessageFile) {
      wx.showModal({ title: '微信版本过低', content: '当前微信不支持选择文件，请升级微信后再试', showCancel: false });
      return;
    }
    wx.chooseMessageFile({
      count: MAX_IMAGES,
      type: 'image',
      success: (res) => {
        const files = (res.tempFiles || []).filter(Boolean);
        if (!files.length) {
          wx.showToast({ title: '未选择图片', icon: 'none', duration: 1800 });
          return;
        }
        const totalSize = files.reduce((s, f) => s + (f.size || 0), 0);
        if (totalSize > MAX_FILE_SIZE) {
          wx.showModal({
            title: '文件太大',
            content: '选中的图片加起来超过 40MB，请分两次处理',
            showCancel: false,
          });
          return;
        }
        this.loadImages(files);
      },
      fail: (err) => this.handlePickFail(err),
    });
  },

  // 选文件/选图片共用的失败处理
  handlePickFail(err) {
    const msg = (err && err.errMsg) || '';
    if (msg.indexOf('cancel') > -1) {
      // 用户没选就退出了：轻提示一下，否则页面毫无反应
      wx.showToast({ title: '未选择文件', icon: 'none', duration: 1800 });
      return;
    }
    // 隐私协议未声明：微信在弹窗前直接拒绝，需管理员去后台补
    if (msg.indexOf('privacy') > -1 || msg.indexOf('scope') > -1) {
      wx.showModal({
        title: '缺少隐私声明',
        content: '小程序未配置「用户隐私保护指引」中的「选择文件」。请管理员在微信公众平台 → 设置 → 服务内容声明 → 用户隐私保护指引，勾选「选中的文件」并提交审核。',
        showCancel: false,
      });
      return;
    }
    this.setData({ viewState: 'error', errMsg: '选择失败，请重试' });
    wx.showModal({ title: '选择失败', content: msg || '未知错误，请重试', showCancel: false });
  },

  // PDF 流程：读字节、pdf-lib 解析页数、显示文件卡（零云端）
  async loadPdf(path, name, size) {
    this.setData({ viewState: 'loading', errMsg: '', loadingText: '正在读取 PDF…' });
    try {
      const fs = wx.getFileSystemManager();
      const ab = await new Promise((resolve, reject) => {
        fs.readFile({ filePath: path, success: (r) => resolve(r.data), fail: reject });
      });
      const bytes = new Uint8Array(ab);
      this._localPath = path;
      // 复制一份以原 PDF 名称命名的文件给 wx.openDocument 用：
      // 微信聊天文件是 hash 路径会显示乱码，用真实文件名命名后标题栏就能显示正确名称
      const fullPath = await this.writeNamedCopy(path, name);
      const doc = await pdfLib.PDFDocument.load(bytes, { ignoreEncryption: true });
      this._doc = doc;            // 后续拼 A4 PDF 时用它原样拷贝非 A3 页
      this._uploadPath = path;    // 上传用原文件
      this._fullPath = fullPath;
      this.setData({
        viewState: 'ready',
        fileName: name || '未命名.pdf',
        pageCount: doc.getPageCount(),
        fileMeta: '共 ' + doc.getPageCount() + ' 页' + (size ? ' · ' + (size / 1024 / 1024).toFixed(1) + ' MB' : ''),
      });
      this.prepare(false);   // 解析完立即上传识别
    } catch (e) {
      this.setData({
        viewState: 'error',
        errMsg: '无法读取这个 PDF，请确认文件没加密或损坏',
      });
    }
  },

  // 图片流程：逐张读出、本地包成一个 PDF，后续管线与 PDF 完全一致。
  // JPG/PNG 是原字节嵌入（pdf-lib 不重压缩），画质无损；按图片选择顺序组页。
  async loadImages(files) {
    this.setData({ viewState: 'loading', errMsg: '', loadingText: '正在处理图片…' });
    try {
      const fs = wx.getFileSystemManager();
      const doc = await pdfLib.PDFDocument.create();
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const ab = await new Promise((resolve, reject) => {
          fs.readFile({ filePath: f.path || f.tempFilePath, success: (r) => resolve(r.data), fail: reject });
        });
        const bytes = new Uint8Array(ab);
        try {
          const img = isJpg(bytes) ? await doc.embedJpg(bytes) : await doc.embedPng(bytes);
          const page = doc.addPage([img.width, img.height]);
          page.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
        } catch (e) {
          throw new Error('第 ' + (i + 1) + ' 张图片（' + (f.name || '未命名') + '）不是 JPG/PNG，无法处理');
        }
      }
      const outBytes = await doc.save({ useObjectStreams: false });

      // 写成本地文件：原生打开和后续上传都用它
      const outPath = wx.env.USER_DATA_PATH + '/卷子图片.pdf';
      try { fs.unlinkSync(outPath); } catch (e) {}   // 同名覆盖前先删，避免读到旧内容
      await new Promise((resolve, reject) => {
        fs.writeFile({
          filePath: outPath,
          data: outBytes.buffer.slice(outBytes.byteOffset, outBytes.byteOffset + outBytes.byteLength),
          success: resolve,
          fail: reject,
        });
      });

      const totalSize = files.reduce((s, f) => s + (f.size || 0), 0);
      this._doc = doc;            // 后续拼 A4 PDF 时用它原样拷贝非 A3 页
      this._uploadPath = outPath;
      this._fullPath = outPath;
      this._localPath = outPath;
      this.setData({
        viewState: 'ready',
        fileName: '卷子图片',
        pageCount: files.length,
        fileMeta: '共 ' + files.length + ' 张' + (totalSize ? ' · ' + (totalSize / 1024 / 1024).toFixed(1) + ' MB' : ''),
      });
      this.prepare(false);   // 包完立即上传识别
    } catch (e) {
      this.setData({
        viewState: 'error',
        errMsg: (e && e.message) || '图片处理失败，请重试',
      });
    }
  },

  // 复制一份以真实文件名命名的文件（wx.openDocument 标题栏显示文件名而不是乱码 hash）
  async writeNamedCopy(path, name) {
    const fs = wx.getFileSystemManager();
    try {
      const safeName = (name || '文档.pdf').replace(/[\\/:*?"<>|]/g, '_');
      const namedPath = wx.env.USER_DATA_PATH + '/' + safeName;
      try { fs.unlinkSync(namedPath); } catch (e) {}   // 同名覆盖前先删，避免读到旧内容
      fs.copyFileSync(path, namedPath);
      return namedPath;
    } catch (e) {
      return path;   // 复制失败退回原路径，至少能打开
    }
  },

  // 点文件卡：微信原生打开全文（秒开、全部页、可放大、免费）
  openFullPdf() {
    if (this.data.exporting) return;
    if (!this._localPath) {
      wx.showToast({ title: '文件已失效，请重新选择', icon: 'none' });
      return;
    }
    wx.openDocument({
      filePath: this._fullPath || this._localPath,
      fileType: 'pdf',
      showMenu: true,
      fail: () => wx.showToast({ title: '打开失败，请重新选择', icon: 'none' }),
    });
  },

  // ===== 上传识别（prepare）：整个 PDF 只上传一次，服务端缓存 30 分钟 =====
  async prepare(isRetry) {
    const session = this._sessionSeq;
    if (!SERVER_URL) {
      this.setData({ prepStage: 'failed', prepError: '服务器地址未配置（config.js）' });
      return;
    }
    if (!this._uploadPath) return;
    const reset = !isRetry;   // 首次进入重置滑杆和页码；410 自动重试时保留用户调好的参数
    if (reset) this._previewSeq++;   // 作废上一个文件还在路上的预览请求
    this.setData(Object.assign(
      { prepStage: 'uploading', prepError: '', uploadPct: 0 },
      reset ? { outIdx: 0, previewMode: 'whole', splitPct: 50, enhance: DEFAULT_ENHANCE, previewPath: '', previewError: '' } : {}
    ));
    try {
      const res = await new Promise((resolve, reject) => {
        const task = wx.uploadFile({
          url: SERVER_URL + '/a3/prepare',
          filePath: this._uploadPath,
          name: 'file',
          header: { 'x-render-token': RENDER_TOKEN },
          timeout: 120000,
          success: resolve,
          fail: reject,
        });
        if (task && task.onProgressUpdate) {
          let last = -5;
          task.onProgressUpdate((p) => {
            // 进度至少变化 3% 才刷新一次，避免 setData 刷屏
            if (p.progress - last >= 3 || p.progress >= 100) {
              last = p.progress;
              this.setData({ uploadPct: p.progress });
            }
          });
        }
      });
      let result;
      try { result = typeof res.data === 'string' ? JSON.parse(res.data) : res.data; } catch (e) {
        throw new Error('服务器返回格式错误，请检查域名配置');
      }
      if (session !== this._sessionSeq) return;
      if (result.error) throw new Error(result.error);

      const pages = result.pages || [];
      this._fileKey = result.fileKey;
      this._pages = pages;
      this._a3Pages = pages.filter((p) => p && p.isA3);
      const nonA3 = pages.filter((p) => p && !p.isA3).map((p) => p.page);

      let note = '共识别 ' + this._a3Pages.length + ' 张 A3 → ' + this._a3Pages.length * 2 + ' 页 A4';
      if (nonA3.length) note += '；第 ' + nonA3.join('、') + ' 页不是 A3，将原样保留';
      if (this._a3Pages.length > MAX_A3_PER_RUN) note += '；A3 超过 ' + MAX_A3_PER_RUN + ' 张，建议分批处理';

      this.setData({
        prepStage: 'done',
        a3Count: this._a3Pages.length,
        a3Note: note,
        outTotal: this._a3Pages.length * 2,
      });
      if (this._a3Pages.length > 0) this.loadPreview();
    } catch (e) {
      if (session !== this._sessionSeq) return;
      this.setData({
        prepStage: 'failed',
        prepError: (e && e.message) || '识别失败，请重试',
      });
    }
  },

  retryPrepare() {
    this.prepare(false);
  },

  // 整卷用于检查中缝，左右页用于检查字。两种视图都可点开放大。
  async loadPreview() {
    if (this.data.exporting || this._disposed) return;
    if (!this._a3Pages || !this._a3Pages.length) return;
    const seq = ++this._previewSeq;
    const total = this._a3Pages.length * 2;
    const idx = Math.min(Math.max(this.data.outIdx, 0), total - 1);
    const sheet = this._a3Pages[Math.floor(idx / 2)];
    const side = idx % 2 === 0 ? 'left' : 'right';
    const whole = this.data.previewMode === 'whole';
    this.setData({
      outFrom: '第 ' + (Math.floor(idx / 2) + 1) + ' 张' + (side === 'left' ? '左页' : '右页'),
      previewLoading: true,
      previewPath: '',
      previewError: '',
      previewCanRetry: true,
    });
    try {
      const params = {
        fileKey: this._fileKey,
        page: sheet.page,
        enhance: this.data.enhance,
        split: this.data.splitPct,
      };
      if (whole) params.width = 3100;
      else params.side = side;
      const result = await postJson(SERVER_URL + '/a3/preview', params);
      if (seq !== this._previewSeq) return;   // 已有更新的请求，丢弃旧结果
      // 左右页模式下拿到的必须是半张：分割线最多 70%，半张最多占整张宽度的 70%，所以一定比整张明显窄。
      // 拿到接近整张比例的图，说明服务端还是旧版（不认 side、返回整张 A3），直接说明，不展示看不清的图。
      // 不能只判「是不是竖图」：宽页（如 1.6:1）把分割线拉到 70% 时，左半页比高度略宽，也是正常结果。
      const sheetAspect = sheet.width > 0 && sheet.height > 0 ? sheet.width / sheet.height : 0;
      const gotAspect = result.width / result.height;
      const isWholeSheet = sheetAspect ? gotAspect >= sheetAspect * 0.9 : gotAspect > 1;
      if (!result.base64 || (!whole && isWholeSheet)) {
        throw new Error('服务端版本过旧，请先更新服务器');
      }

      const fs = wx.getFileSystemManager();
      const path = wx.env.USER_DATA_PATH + '/a3prev_' + seq + '.jpg';
      try { fs.unlinkSync(path); } catch (e) {}
      await new Promise((resolve, reject) => {
        fs.writeFile({ filePath: path, data: result.base64, encoding: 'base64', success: resolve, fail: reject });
      });
      if (seq !== this._previewSeq) {   // 写文件期间又来了新请求：删掉这份，不展示
        try { fs.unlinkSync(path); } catch (e) {}
        return;
      }
      // 删掉上一张预览的临时文件，本地不堆积
      if (this._lastPreviewFile && this._lastPreviewFile !== path) {
        try { fs.unlinkSync(this._lastPreviewFile); } catch (e) {}
      }
      this._lastPreviewFile = path;
      this.setData({ previewPath: path, previewLoading: false });
    } catch (e) {
      if (seq !== this._previewSeq) return;
      this.setData({ previewLoading: false });
      if (e && e.statusCode === 410 && !this._inRetry) {
        // 服务端缓存过期（30 分钟）：自动重新上传识别一次，用户无感
        this._inRetry = true;
        try {
          await this.prepare(true);
        } finally {
          this._inRetry = false;
        }
        return;
      }
      // 413 = 这一页的图片太大，服务器处理不了：重试也没用，不显示「点击重试」
      this.setData({
        previewError: (e && e.message) || '预览失败',
        previewCanRetry: !(e && e.statusCode === 413),
      });
    }
  },

  setWholeMode() {
    if (this.data.exporting) return;
    if (this.data.previewMode === 'whole') return;
    this.setData({ previewMode: 'whole', outIdx: Math.floor(this.data.outIdx / 2) * 2 });
    this.loadPreview();
  },
  setHalfMode() {
    if (this.data.exporting) return;
    if (this.data.previewMode === 'half') return;
    this.setData({ previewMode: 'half' });
    this.loadPreview();
  },

  // 整卷一次翻一张 A3；左右页一次翻一页 A4。
  prevPage() {
    if (this.data.exporting) return;
    if (this.data.outIdx > 0) {
      this.setData({ outIdx: Math.max(0, this.data.outIdx - (this.data.previewMode === 'whole' ? 2 : 1)) });
      this.loadPreview();
    }
  },
  nextPage() {
    if (this.data.exporting) return;
    const step = this.data.previewMode === 'whole' ? 2 : 1;
    if (this.data.outIdx + step < this.data.outTotal) {
      this.setData({ outIdx: this.data.outIdx + step });
      this.loadPreview();
    }
  },

  // ===== 滑杆 =====
  // 整卷的虚线直接跟随滑杆，不发渲染请求；左右页松手后才重新裁切。
  onSplitChanging(e) {
    if (this.data.exporting) return;
    this.clearPdfResult();
    this.setData({ splitPct: e.detail.value });
  },
  onSplitChange(e) {
    if (this.data.exporting) return;
    this.clearPdfResult();
    this.setData({ splitPct: e.detail.value });
    if (this.data.previewMode === 'half') this.schedulePreview();
  },
  // 对比度：松手后刷新预览
  onEnhanceChange(e) {
    if (this.data.exporting) return;
    this.clearPdfResult();
    this.setData({ enhance: e.detail.value });
    this.schedulePreview();
  },
  // 300ms 防抖：连续快速调整只发最后一次
  schedulePreview() {
    this._previewSeq++; // 滑杆改变后立即作废旧请求，防抖期间也不能回填旧参数图片
    if (this._previewTimer) clearTimeout(this._previewTimer);
    this._previewTimer = setTimeout(() => {
      this._previewTimer = null;
      this.loadPreview();
    }, 300);
  },

  // 点预览图：原生查看器打开当前整卷或半页，可双指放大。
  zoomPreview() {
    if (this.data.previewPath && !this.data.previewLoading) wx.previewImage({ urls: [this.data.previewPath] });
  },

  saveImages() { return this.runExport('images'); },
  savePdf() { return this.runExport('pdf'); },

  async ensurePhotoPermission() {
    const setting = await wxCall('getSetting');
    if (!setting.authSetting || setting.authSetting['scope.writePhotosAlbum'] !== false) return true;
    const answer = await wxCall('showModal', {
      title: '需要相册权限', content: '请允许保存到相册后重试', confirmText: '去设置',
    });
    if (!answer.confirm) return false;
    const opened = await wxCall('openSetting');
    return !!(opened.authSetting && opened.authSetting['scope.writePhotosAlbum']);
  },

  // 整次生成只允许自动重传一次；不调用 prepare，避免改变当前视图和生成参数。
  async requestExportPage(row, job) {
    const request = () => postJson(SERVER_URL + '/a3/split', {
      fileKey: job.fileKey, page: row.page, split: job.split, enhance: job.enhance,
    });
    let result;
    try { result = await request(); }
    catch (e) {
      if (e.statusCode !== 410 || job.reuploaded) throw e;
      job.reuploaded = true;
      const uploaded = await wxCall('uploadFile', {
        url: SERVER_URL + '/a3/prepare', filePath: job.uploadPath, name: 'file',
        header: { 'x-render-token': RENDER_TOKEN }, timeout: 120000,
      });
      this.assertExportActive(job);
      const info = typeof uploaded.data === 'string' ? JSON.parse(uploaded.data) : uploaded.data;
      if (uploaded.statusCode < 200 || uploaded.statusCode >= 300 || !info || !info.fileKey) {
        throw new Error((info && info.error) || '重新上传失败');
      }
      job.fileKey = info.fileKey;
      this._fileKey = info.fileKey;
      result = await request();
    }
    this.assertExportActive(job);
    const expected = row.isA3 ? ['left', 'right'] : ['whole'];
    if (!result || !Array.isArray(result.parts) || result.parts.length !== expected.length ||
        result.parts.some((p, i) => !p || p.side !== expected[i] || !p.base64 || !(p.width > 0 && p.height > 0))) {
      throw new Error('服务器返回图片不完整，请更新服务器后重试');
    }
    return result.parts;
  },

  assertExportActive(job) {
    if (this._disposed || job.seq !== this._exportSeq) throw new Error('生成已取消');
  },

  async runExport(kind) {
    if (this.data.exporting || this.data.prepStage !== 'done' || !this._pages || !this.data.a3Count) return;
    if (this.data.a3Count > MAX_A3_PER_RUN) {
      wx.showModal({ title: '试卷太多', content: '单次最多处理 20 张 A3，请分批选择', showCancel: false });
      return;
    }
    const job = {
      seq: ++this._exportSeq, split: this.data.splitPct, enhance: this.data.enhance,
      fileKey: this._fileKey, uploadPath: this._uploadPath,
    };
    const pages = this._pages.slice();
    const source = this._doc;
    const total = pages.length + pages.filter(p => p.isA3).length;
    const fs = wx.getFileSystemManager();
    const temporary = new Set();
    let saved = 0;
    this.setData({ exporting: true, exportProgress: '准备生成…', exportError: '' });
    // 作废在途预览并停止防抖，避免同一手机把预览和输出重复排入服务端。
    this._previewSeq++;
    if (this._previewTimer) { clearTimeout(this._previewTimer); this._previewTimer = null; }
    this.setData({ previewLoading: false });
    try {
      if (kind === 'images' && !(await this.ensurePhotoPermission())) return;
      this.assertExportActive(job);
      wx.showLoading({ title: '准备生成…', mask: true });
      const doc = kind === 'pdf' ? await pdfLib.PDFDocument.create() : null;
      for (let i = 0; i < pages.length; i++) {
        this.assertExportActive(job);
        const row = pages[i];
        const progress = '处理第 ' + (i + 1) + '/' + pages.length + ' 张';
        this.setData({ exportProgress: progress });
        wx.showLoading({ title: progress, mask: true });
        if (doc && !row.isA3) {
          const copied = await doc.copyPages(source, [row.page - 1]);
          doc.addPage(copied[0]);
          continue;
        }
        const parts = await this.requestExportPage(row, job);
        for (const part of parts) {
          this.assertExportActive(job);
          if (doc) await appendJpegPage(doc, part.base64);
          else {
            const imagePath = wx.env.USER_DATA_PATH + '/a3out_' + job.seq + '_' + saved + '.jpg';
            temporary.add(imagePath);
            await wxCallFs(fs, 'writeFile', { filePath: imagePath, data: part.base64, encoding: 'base64' });
            this.assertExportActive(job);
            await wxCall('saveImageToPhotosAlbum', { filePath: imagePath });
            saved++;
            try { fs.unlinkSync(imagePath); temporary.delete(imagePath); } catch (e) {}
          }
        }
      }
      this.assertExportActive(job);
      if (doc) {
        this.setData({ exportProgress: '正在合成 PDF…' });
        wx.showLoading({ title: '正在合成 PDF…', mask: true });
        const bytes = await doc.save({ useObjectStreams: false });
        this.assertExportActive(job);
        const baseName = (this.data.fileName.replace(/\.pdf$/i, '') || '卷子').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
        const outName = baseName + '-A4.pdf';
        // 独立目录防微信读到同名旧文件，目录内保留可读原名。
        const dir = wx.env.USER_DATA_PATH + '/a3pdf_' + Date.now() + '_' + job.seq;
        fs.mkdirSync(dir, true);
        const outPath = dir + '/' + outName;
        job.pdfDir = dir;
        temporary.add(outPath);
        await wxCallFs(fs, 'writeFile', {
          filePath: outPath, data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        });
        this.assertExportActive(job);
        this.clearPdfResult();
        this._outPdf = { path: outPath, name: outName, dir };
        temporary.delete(outPath);
        this.setData({ pdfReady: true, pdfCount: doc.getPageCount() });
        wx.hideLoading();
        addHint.mark();
        wx.showModal({
          title: '已生成 ' + doc.getPageCount() + ' 页 PDF', content: '可打开检查，或转发给微信好友保存',
          cancelText: '打开预览', confirmText: '转发保存',
          success: r => { if (!this._disposed && job.seq === this._exportSeq) { if (r.confirm) this.shareResultPdf(); else if (r.cancel) this.openResultPdf(); } },
        });
      } else {
        wx.hideLoading();
        if (saved) addHint.mark();
        wx.showModal({
          title: '已保存 ' + saved + ' 张图片', content: '已按原文件顺序保存到手机相册', showCancel: false,
          success: () => { if (saved) addHint.flush(350); },
        });
      }
    } catch (e) {
      if (!this._disposed && job.seq === this._exportSeq) {
        const reason = (e && (e.message || e.errMsg)) || '请重试';
        const detail = kind === 'images' ? ('已保存 ' + saved + '/' + total + ' 张。' + reason + (saved ? '；再次保存会从第一页开始' : '')) : reason;
        this.setData({ exportError: detail });
        wx.hideLoading();
        wx.showModal({ title: '导出未完成', content: detail, showCancel: false });
      }
    } finally {
      for (const p of temporary) { try { fs.unlinkSync(p); } catch (e) {} }
      if (job.pdfDir && (!this._outPdf || this._outPdf.dir !== job.pdfDir)) { try { fs.rmdirSync(job.pdfDir); } catch (e) {} }
      if (!this._disposed && job.seq === this._exportSeq) {
        wx.hideLoading();
        this.setData({ exporting: false, exportProgress: '' });
        if (!this.data.previewPath && this._a3Pages && this._a3Pages.length) this.loadPreview();
      }
    }
  },

  openResultPdf() {
    if (!this._outPdf) return;
    wx.openDocument({ filePath: this._outPdf.path, fileType: 'pdf', showMenu: true,
      fail: e => wx.showModal({ title: '打开失败', content: e.errMsg || '请尝试转发保存', showCancel: false }) });
  },
  shareResultPdf() {
    if (!this._outPdf) return;
    if (!wx.shareFileMessage) {
      wx.showModal({ title: '微信版本过低', content: '请升级微信后转发，或先打开预览', showCancel: false });
      return;
    }
    wx.shareFileMessage({ filePath: this._outPdf.path, fileName: this._outPdf.name,
      success: () => addHint.flush(400),
      fail: e => {
        if (!/cancel/.test(e.errMsg || '')) wx.showModal({ title: '转发失败', content: e.errMsg || '请重试', showCancel: false });
        else addHint.flush(500);
      } });
  },
  clearPdfResult() {
    if (this._outPdf) {
      const fs = wx.getFileSystemManager();
      try { fs.unlinkSync(this._outPdf.path); } catch (e) {}
      try { fs.rmdirSync(this._outPdf.dir); } catch (e) {}
      this._outPdf = null;
    }
    this.setData({ pdfReady: false, pdfCount: 0, exportError: '' });
  },
  onUnload() {
    this._disposed = true;
    this.reset();
    wx.hideLoading();
  },

  reset() {
    this._sessionSeq++;
    this._exportSeq++;
    this.clearPdfResult();
    this.setData({
      viewState: 'empty', errMsg: '', fileName: '', pageCount: 0, fileMeta: '',
      prepStage: 'idle', prepError: '', uploadPct: 0,
      a3Count: 0, a3Note: '', outIdx: 0, outTotal: 0, outFrom: '',
      previewPath: '', previewMode: 'whole', previewLoading: false, previewError: '', previewCanRetry: true,
      splitPct: 50, enhance: DEFAULT_ENHANCE,
      exporting: false, exportProgress: '', exportError: '',
    });
    if (this._previewTimer) { clearTimeout(this._previewTimer); this._previewTimer = null; }
    this._previewSeq++;
    const fs = wx.getFileSystemManager();
    if (this._lastPreviewFile) {
      try { fs.unlinkSync(this._lastPreviewFile); } catch (e) {}
      this._lastPreviewFile = null;
    }
    this._doc = null;
    this._localPath = null;
    this._fullPath = null;
    this._uploadPath = null;
    this._fileKey = null;
    this._a3Pages = null;
    this._pages = null;
    this._inRetry = false;
  },
});

function wxCall(method, options) {
  return new Promise((resolve, reject) => {
    wx[method](Object.assign({}, options, { success: resolve, fail: reject }));
  });
}
function wxCallFs(fs, method, options) {
  return new Promise((resolve, reject) => fs[method](Object.assign({}, options, { success: resolve, fail: reject })));
}

// POST JSON 的小封装：2xx 返回 data，其它抛错并带上 statusCode
function postJson(url, data) {
  return new Promise((resolve, reject) => {
    wx.request({
      url,
      method: 'POST',
      data,
      header: { 'content-type': 'application/json', 'x-render-token': RENDER_TOKEN },
      timeout: 30000,
      success: (res) => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(res.data || {});
        } else {
          const err = new Error((res.data && res.data.error) || ('HTTP ' + res.statusCode));
          err.statusCode = res.statusCode;
          reject(err);
        }
      },
      fail: (e) => reject(new Error((e && e.errMsg) || '网络请求失败')),
    });
  });
}

// 魔数判断图片格式（比扩展名可靠：聊天文件扩展名不总是规范）
function isJpg(bytes) {
  return bytes.length > 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF;
}
function isPng(bytes) {
  return bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47;
}
