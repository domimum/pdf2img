/**
 * 任务内存估算（纯函数，主进程和子进程都能用）。
 *
 * 数字来自本地实测（D:/PDF2Img/scratch-step0/mem-probe.js、big-probe.js）：
 *   页内最大图 660 万像素 → 预览任务内存 +126MB
 *   页内最大图 1200 万像素 → 预览任务内存 +184MB
 *   页内最大图 4800 万像素 → 预览任务内存 +896MB（图片再大，解码时占的内存涨得更快）
 * 估算公式取偏保守的一侧：1400 万像素以内按 55MB + 12MB/百万像素，更大按 55MB + 19MB/百万像素。
 */

const DEFAULT_JOB_MB = 150;     // 不知道图片尺寸时按常规任务算
const MAX_JOB_MB = 300;         // 单个任务允许的最大内存增量；超过的直接拒绝，不冒把服务器挤崩的险

function previewJobMB(imagePixels) {
  if (!imagePixels || !(imagePixels > 0)) return DEFAULT_JOB_MB;
  const mp = imagePixels / 1e6;
  return Math.round(55 + (mp <= 14 ? 12 : 19) * mp);
}

// 图片大到服务器处理不了：1200 万像素的手机照片可以（约 200MB），4800 万像素的不行
function isTooLarge(imagePixels) {
  return previewJobMB(imagePixels) > MAX_JOB_MB;
}

function wanPixels(imagePixels) {
  return Math.round(imagePixels / 1e4);
}

// 图片太大时的统一文案。who 是主语，如「这一页的图片」「这个 PDF 里的图片」
function tooLargeMessage(who, imagePixels) {
  return who + '太大（约 ' + wanPixels(imagePixels) + ' 万像素），服务器处理不了。请换小一点的图，或发微信时不要勾「原图」';
}

module.exports = { DEFAULT_JOB_MB, MAX_JOB_MB, previewJobMB, isTooLarge, wanPixels, tooLargeMessage };
