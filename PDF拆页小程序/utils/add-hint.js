// 「添加到我的小程序」一次性轻提示
// 需求（2026-12-26）：首次生成成功后提示一次「添加到我的小程序，下次下拉就能找到」，
// 整个小程序只提示一次（Storage 记住），且提示不要和成功弹窗/打开预览/转发面板抢在同一刻。
// 用法：
//   生成成功时（弹成功弹窗前） addHint.mark();
//   回到页面能看见时（onShow / 转发面板关闭后 / 弹窗点掉后） addHint.flush(延迟ms);
const KEY = 'add_hint_v1';
let pending = false;   // 模块级：本次运行内是否有一条待展示的提示

function alreadyShown() {
  try { return !!wx.getStorageSync(KEY); } catch (e) { return true; }   // 读不到状态就当已提示过，宁可少提示不反复打扰
}

// 登记一条待提示（已经提示过则忽略）
function mark() {
  if (!alreadyShown()) pending = true;
}

// 在安全时机展示；没有待提示时什么都不做
function flush(delay) {
  if (!pending) return;
  const run = () => {
    if (!pending || alreadyShown()) { pending = false; return; }
    pending = false;
    try { wx.setStorageSync(KEY, 1); } catch (e) {}
    wx.showToast({
      title: '点右上角 ··· 添加到我的小程序，下次下拉就能找到',
      icon: 'none',
      duration: 3000,
    });
  };
  if (delay > 0) setTimeout(run, delay); else run();
}

module.exports = { mark, flush };
