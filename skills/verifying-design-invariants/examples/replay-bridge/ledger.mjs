// 真实实现：帐本 + 房间视图。S2 要把它接到 TLC 的反例上。
//
// 这里刻意写成「纯函数 + 一个薄薄的 store」：
//   - 纯函数能被回放器逐步调用
//   - store 只存状态，不含业务判断
// 这样模型的一步就能对上代码的一次调用，不需要 instrument 任何东西。

export const MAX_LEN = 1;

// 视图该显示几条：帐本有 n 条时取最后 MAX_LEN 条
export const wanted = (n) => (n === 0 ? 0 : Math.min(n, MAX_LEN));

export function createStore() {
  let lines = [];
  let viewCount = 0;

  return {
    // 追加一条：写完帐本立刻把视图刷新到最新
    appendLine(text) {
      lines = [...lines, text];
      viewCount = wanted(lines.length);
      return { count: lines.length, viewCount };
    },

    // 进程重启：从帐本重建视图
    // 这一行就是模型 Rebuild 动作的对应物。
    // 写成 wanted(lines.length) 是正确版；写成 lines.length 就是 ViewWindowBug 那个 bug。
    rebuildView() {
      viewCount = wanted(lines.length);
      return { count: lines.length, viewCount };
    },

    snapshot() {
      return { count: lines.length, viewCount };
    },
  };
}

// —— 动作映射表：这是 S2 桥接的正文 ——
// 左边是 TLA+ 里的动作名（必须与 .tla 逐字一致），右边是真实代码的一次调用。
// 少一条 = 模型里有一个代码里没有的动作（抽象过头），回放器会报 FAIL 而不是跳过。
export const actions = {
  AppendLine: (store) => store.appendLine("line"),
  Rebuild: (store) => store.rebuildView(),
};

// 模型与实现共有的变量。模型里另有纯控制状态 pc（idle/appended/ready），
// 那是「算法走到哪一步」，真实代码没有对应字段——合法的抽象，不该被拿来比对。
// 反过来漏掉一个实现字段会漏抓 bug，所以这份清单显式写出来，靠人看。
export const compared = ["count", "viewCount"];
