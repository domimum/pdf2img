/**
 * 任务派发（主进程）。同一时刻只有一个工作子进程，任务排队串行执行。
 *
 * 为什么要有子进程：画布、解码后的图片只有等 JS 包装对象被回收才释放，而渲染服务的 JS 堆很小，
 * V8 自己很久才回收一次；就算强制回收，原生库那层的内存也会一个任务涨约 20MB 不还。
 * 实测在同一个进程里连续做 8 个预览任务，内存从 133MB 涨到 617MB，在 2G 的小服务器上
 * 会把其它项目的内存挤掉。把重活放进子进程、按内存回收，上限就是确定的，和有没有泄漏无关。
 *
 * 规则（数字都可以用环境变量覆盖；默认值是本地实测的，脚本 D:/PDF2Img/scratch-step0/mem-probe.js）：
 *   1) 子进程做完一个任务，内存超过 WORKER_RECYCLE_AT_MB（默认 190）就立刻结束它，内存全部归还。
 *      所以空闲着的子进程占用一定 ≤ 190MB。实测（Windows）：新进程加载完依赖 62MB；连续做预览，
 *      做完第 1 个 136MB、第 2 个 163MB、第 3 个 188MB、第 4 个 213MB —— 即一个子进程连做 3 个预览后换新的。
 *      每换一次要重新加载依赖，所以这条线别定太低
 *   2) 一个任务进行中最多再涨「余量」：识别 / 预览 150MB，老「存图片」200MB
 *      （WORKER_HEADROOM_MB 统一覆盖）。实测增量：预览 +126MB、识别（已改成不解码图片）很小、老「存图片」2 页 +171MB。
 *      更吃内存的任务（老「存图片」、大图的预览）一律用全新的子进程做，峰值 = 62MB + 任务增量
 *   3) 派任务前看系统可用内存：要 ≥ 余量 + 安全垫（WORKER_SAFETY_MB，默认 60MB），否则回 503。
 *      子进程已经占着的内存不用再算
 *   4) 一个子进程最多干 WORKER_MAX_JOBS（默认 200）个任务；闲置超过 WORKER_IDLE_SEC（默认 60 秒）也结束
 */

const { fork } = require('child_process');
const path = require('path');
const { MB, availableMemoryBytes } = require('./meminfo');

const RECYCLE_AT = (parseInt(process.env.WORKER_RECYCLE_AT_MB, 10) || 190) * MB;
const HR = parseInt(process.env.WORKER_HEADROOM_MB, 10) || 0;
const HEADROOM = {
  prepare: (HR || 150) * MB,
  preview: (HR || 150) * MB,
  split: (HR || 300) * MB,
  render: (HR || 200) * MB,
};
const MAX_HEADROOM = Math.max(HEADROOM.prepare, HEADROOM.preview, HEADROOM.render);
const SAFETY = (parseInt(process.env.WORKER_SAFETY_MB, 10) || 60) * MB;
const MAX_JOBS = parseInt(process.env.WORKER_MAX_JOBS, 10) || 200;
// 闲置多久就结束子进程：用户调完滑杆离开后，内存要还给系统（WORKER_IDLE_SEC，默认 60 秒）
const IDLE_RETIRE_MS = (parseInt(process.env.WORKER_IDLE_SEC, 10) || 60) * 1000;
const COLD_RSS = 80 * MB;          // 新子进程加载完依赖的大致内存，用于它还没报告时的显示
const BOOT_TIMEOUT_MS = 30000;
const JOB_TIMEOUT_MS = 100000;     // 要小于 Nginx 的 120 秒读超时，客户端才能拿到明确的错误

let child = null;                  // 当前子进程（null = 没有，下一个任务会拉起）
let readyDone = null;              // 当前子进程「就绪」Promise 的 resolve / reject
let draining = null;               // 正在被结束的旧子进程「真正退出」的 Promise
let jobs = 0;                      // 当前子进程已完成的任务数
let workerRss = 0;                 // 当前子进程最近一次报告的内存
let workerPeak = 0;                // 当前子进程报告过的内存峰值
let recycled = 0;                  // 一共回收过多少个子进程（诊断用）
let idleTimer = null;              // 闲置回收的定时器
let seq = 0;
const pending = new Map();         // id → { resolve, reject, timer }
const queue = [];
let busy = false;

function httpError(status, message) {
  return Object.assign(new Error(message), { statusCode: status });
}

// 当前子进程占用：还没报告过时按新进程的冷启动内存估
function currentRss() {
  if (!child) return 0;
  return workerRss || COLD_RSS;
}

function settleReady(err) {
  if (!readyDone) return;
  const d = readyDone;
  readyDone = null;
  if (err) d.reject(err);
  else d.resolve();
}

function failAllPending(err) {
  for (const [id, p] of pending) {
    clearTimeout(p.timer);
    p.reject(err);
  }
  pending.clear();
}

function clearWorkerState() {
  child = null;
  workerRss = 0;
  workerPeak = 0;
  jobs = 0;
}

// 每个任务做完后重新计时：闲置超过 IDLE_RETIRE_MS 就结束子进程，把内存还给系统。
// 用户一般是一阵一阵地调滑杆，中间停下来的那段时间不该占着内存
function armIdleRetire() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (!child) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (child && !busy) draining = retire(child);
  }, IDLE_RETIRE_MS);
  if (idleTimer.unref) idleTimer.unref();
}

// 把 c 从「当前子进程」位置摘掉并结束它；返回它真正退出（进程消失、内存归还）的 Promise。
// 摘掉之后新的任务不会再到它手上；新子进程要等它退出才启动，避免两个重进程同时存在。
function retire(c) {
  if (child === c) {
    clearWorkerState();
    settleReady(httpError(503, '服务重启中，请重试'));
    recycled++;
  }
  failAllPending(httpError(503, '处理进程已结束，请重试'));
  try { c.kill('SIGKILL'); } catch (e) {}
  c.retired = true;
  return new Promise((resolve) => {
    if (c.exitCode !== null || c.signalCode !== null) { resolve(); return; }
    c.once('exit', () => resolve());
    const t = setTimeout(resolve, 5000);
    if (t.unref) t.unref();
  });
}

function spawnWorker() {
  const c = fork(path.join(__dirname, 'worker.js'), [], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: Object.assign({}, process.env, {
      // 只影响子进程的 glibc：大块内存用 mmap、释放即归还系统，不留在进程堆里
      MALLOC_ARENA_MAX: '2',
      MALLOC_TRIM_THRESHOLD_: String(4 * MB),
      MALLOC_MMAP_THRESHOLD_: String(4 * MB),
    }),
  });
  child = c;
  jobs = 0;
  workerRss = 0;
  workerPeak = 0;

  c.on('message', (msg) => {
    if (!msg || child !== c) return;
    if (msg.type === 'ready') {
      workerRss = msg.rss || 0;
      workerPeak = msg.peak || 0;
      settleReady(null);
      return;
    }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    jobs++;
    workerRss = msg.rss || workerRss;
    workerPeak = Math.max(workerPeak, msg.peak || 0);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(httpError((msg.error && msg.error.statusCode) || 500, (msg.error && msg.error.message) || '处理失败'));
    // 做完一看内存超线（或者干得太久）：立刻结束这个进程，不等下一个任务。
    // 这样空闲着的子进程占用有确定上限（≤ RECYCLE_AT），一个任务的峰值 ≤ RECYCLE_AT + 余量
    if (workerRss > RECYCLE_AT || jobs >= MAX_JOBS) draining = retire(c);
    armIdleRetire();
  });

  // 没被主动回收却退出 / 出错：按崩溃处理。等着的任务全部报错，下一个任务重新拉起
  const onGone = (why) => {
    if (child !== c) return;        // 是已被主动回收的旧进程，正常
    if (!c.retired) console.error('[worker] 子进程异常：' + why);
    settleReady(httpError(503, '处理进程异常，请稍后重试'));
    failAllPending(httpError(503, '处理进程意外退出，请重试'));
    clearWorkerState();
  };
  c.on('error', (err) => onGone((err && err.message) || String(err)));
  c.on('exit', (code, signal) => onGone('退出 code=' + code + ' signal=' + signal));

  const p = new Promise((resolve, reject) => { readyDone = { resolve, reject }; });
  const t = setTimeout(() => {
    if (child === c && readyDone) {
      console.error('[worker] 子进程启动超时');
      draining = retire(c);
    }
  }, BOOT_TIMEOUT_MS);
  if (t.unref) t.unref();
  return p;
}

async function ensureWorker() {
  if (draining) { await draining; draining = null; }
  if (!child) await spawnWorker();
}

async function pump() {
  if (busy) return;
  const job = queue.shift();
  if (!job) return;
  busy = true;
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  try {
    // 这个任务进行中最多会涨多少内存：调用方按页内图片像素估过的用估的，否则用该类型的默认值
    const headroom = job.estimate || HEADROOM[job.type] || MAX_HEADROOM;
    // 比「常规预览」更吃内存的任务（大图、老「存图片」）：用一个全新的子进程来做——
    // 起点最低（加载完依赖约 62MB），峰值 = 起点 + 任务增量，不会叠在上一轮的占用上
    const needFresh = job.type === 'render' || job.type === 'split' || headroom > HEADROOM.preview;

    // 内存保护：系统可用内存要够这个任务涨起来的部分，再加一块安全垫。不够就直接拒绝，
    // 而且**先于拉起子进程**——内存紧张的时候连加载依赖的 70MB 都不该再占。
    // 这个任务本来就要换新子进程的话，旧子进程占着的内存马上会还回来，可以算进可用
    const willRetire = !!(child && jobs > 0 && needFresh);
    let avail = availableMemoryBytes();
    if (willRetire) avail += currentRss();
    if (avail < headroom + SAFETY) {
      console.warn('[mem] 拒绝任务 ' + job.type + '：系统可用 ' + Math.round(avail / MB) + 'MB，需要 ' +
        Math.round((headroom + SAFETY) / MB) + 'MB（子进程已占 ' + Math.round(currentRss() / MB) + 'MB）');
      throw httpError(503, '服务器繁忙，请稍后再试');
    }

    await ensureWorker();
    if (willRetire) {
      draining = retire(child);
      await ensureWorker();
    }

    const id = ++seq;
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // 卡死的任务连同子进程一起结束，否则它会一直占着内存
        pending.delete(id);
        reject(httpError(504, '处理超时，请重试'));
        draining = retire(child);
      }, JOB_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      try {
        child.send({ id, type: job.type, payload: job.payload });
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(httpError(503, '处理进程异常，请稍后重试'));
      }
    });
    job.resolve(result);
  } catch (e) {
    job.reject(e);
  } finally {
    busy = false;
    pump();
  }
}

/**
 * 派一个任务给子进程，返回结果。主进程同一时刻只跑一个任务，多出来的自动排队。
 * @param {'prepare'|'preview'|'split'|'render'} type
 * @param {object} payload
 * @param {{estimateMB?:number}} [opts] 调用方估出的任务内存增量（MB）；不传用该类型的默认值
 */
function run(type, payload, opts) {
  return new Promise((resolve, reject) => {
    queue.push({ type, payload, estimate: opts && opts.estimateMB ? opts.estimateMB * MB : 0, resolve, reject });
    pump();
  });
}

// 给 /health 看的诊断信息
function status() {
  return {
    workerRssMB: Math.round(currentRss() / MB),
    workerPeakMB: Math.round(workerPeak / MB),
    workerJobs: child ? jobs : 0,
    recycled,
    hardLimitMB: Math.round((RECYCLE_AT + MAX_HEADROOM) / MB),
    idleRetireSec: Math.round(IDLE_RETIRE_MS / 1000),
    queued: queue.length + (busy ? 1 : 0),
  };
}

module.exports = { run, status };
