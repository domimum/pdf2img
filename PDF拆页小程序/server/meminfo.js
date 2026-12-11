/**
 * 内存读数与释放。主进程和诊断都用，不依赖 pdfjs / canvas（重依赖只在工作子进程里加载）。
 */

const fs = require('fs');
const os = require('os');

const MB = 1024 * 1024;

// 系统可用内存：Linux 读 MemAvailable（含可回收缓存，比 os.freemem 更接近真实余量）
function availableMemoryBytes() {
  try {
    if (process.platform === 'linux') {
      const m = fs.readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+(\d+)\s*kB/m);
      if (m) return parseInt(m[1], 10) * 1024;
    }
  } catch (e) {}
  try { return os.freemem(); } catch (e) { return Infinity; }
}

function rssBytes() {
  try { return process.memoryUsage().rss; } catch (e) { return 0; }
}

// 主动触发一次垃圾回收。画布、解码后的图片这类大对象要等 JS 包装对象被回收，内存才还给系统；
// 而渲染服务的 JS 堆很小，V8 自己很久才回收一次（实测连续 8 个任务进程从 133MB 涨到 617MB）。
// 这里在运行时打开 gc，不依赖启动参数 --expose-gc；打不开就静默跳过。
let gcFn = null;
try {
  require('v8').setFlagsFromString('--expose-gc');
  gcFn = require('vm').runInNewContext('gc');
} catch (e) {
  gcFn = null;
}

function releaseMemory() {
  if (gcFn) { try { gcFn(); } catch (e) {} }
}

module.exports = { MB, availableMemoryBytes, rssBytes, releaseMemory };
