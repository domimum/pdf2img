/**
 * 工作子进程：真正干重活的地方（pdfjs 渲染、裁切、对比度）。
 * 主进程（runner.js）把任务派过来，这里做完一个把结果发回去，并附上自己的内存占用；
 * 内存超过阈值时主进程会结束这个进程——进程一退出，内存就全部还给系统。
 * 这个文件只在子进程里运行，不要在 index.js 里 require（会把 pdfjs/canvas 加载进主进程）。
 */

const fs = require('fs');
const { releaseMemory } = require('./meminfo');
const { renderPdf } = require('./render');
const { assertRenderable } = require('./pdfscan');
const a3 = require('./a3');

function send(msg) {
  try { process.send(msg); } catch (e) {}
}

function rss() {
  try { return process.memoryUsage().rss; } catch (e) { return 0; }
}

// 这个子进程有史以来的内存峰值（给 /health 看线上真实数字用）
function peakRss() {
  try { return process.resourceUsage().maxRSS * 1024; } catch (e) { return 0; }
}

process.on('message', async (msg) => {
  if (!msg || !msg.id) return;
  const { id, type, payload } = msg;
  let ok = true;
  let out;
  try {
    if (type === 'prepare') {
      out = await a3.prepare({ fileKey: payload.fileKey, pdfPath: payload.pdfPath });
    } else if (type === 'preview') {
      out = await a3.preview(payload);
    } else if (type === 'split') {
      out = await a3.split(payload);
    } else if (type === 'render') {
      // 老的「存图片」接口：PDF 由主进程写成临时文件传路径，避免大 buffer 走进程通信
      const bytes = fs.readFileSync(payload.pdfPath);
      // 先把关再渲染：页里有太大的图片就拒绝，不让 pdfjs 去解码
      await assertRenderable(new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)), payload.pages, '这个 PDF 里的图片');
      out = await renderPdf(bytes, payload.pages, payload.height, payload.format);
    } else {
      throw Object.assign(new Error('未知任务类型: ' + type), { statusCode: 500 });
    }
  } catch (e) {
    ok = false;
    out = { message: String((e && e.message) || e), statusCode: (e && e.statusCode) || 500 };
    if (out.statusCode >= 500) console.error('[worker error]', type, (e && e.stack) || e);
  }
  // 任务做完立刻回收：画布和解码图片要等回收才释放
  releaseMemory();
  send({ id, ok, result: ok ? out : undefined, error: ok ? undefined : out, rss: rss(), peak: peakRss() });
});

// 主进程退出（或主动断开）时跟着退出，不留孤儿进程占内存
process.on('disconnect', () => process.exit(0));

// 依赖加载完才算就绪
send({ type: 'ready', rss: rss(), peak: peakRss() });
