// 第三种失败模式的被测对象：**动作表少了一条**。
//
// 这是 S2 最常见的假通过：模型里有 Rebuild 这一步，真实代码里忘了接。
// 回放器必须报「第 N 步的动作在真实代码里没有对应调用」，而不是跳过这一步，
// 更不是把整条轨迹跑完就算通过。
//
// 业务逻辑与 ledger-bug.mjs 完全相同（都是带 bug 的版本），唯一差别是 actions 表：
//   ledger-bug.mjs    有 Rebuild
//   ledger-unmapped.mjs 没有 Rebuild  ← 只有这一处差异
// 所以「回放器拦住了什么」是干净的：它拦的是**映射缺失**，不是行为差异。

export const MAX_LEN = 1;

export const wanted = (n) => (n === 0 ? 0 : Math.min(n, MAX_LEN));

export function createStore() {
  let lines = [];
  let viewCount = 0;

  return {
    appendLine(text) {
      lines = [...lines, text];
      viewCount = wanted(lines.length);
      return { count: lines.length, viewCount };
    },

    rebuildView() {
      viewCount = lines.length;
      return { count: lines.length, viewCount };
    },

    snapshot() {
      return { count: lines.length, viewCount };
    },
  };
}

// 只有 AppendLine：Rebuild 这一步没有对应的真实调用
export const actions = {
  AppendLine: (store) => store.appendLine("line"),
};

export const compared = ["count", "viewCount"];
