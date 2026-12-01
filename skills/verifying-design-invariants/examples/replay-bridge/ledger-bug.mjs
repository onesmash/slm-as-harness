// 真实实现，**带 ViewWindowBug 那个 bug**。
//
// 与 ledger.mjs 的唯一差别是 rebuildView 这一行：
//   ledger.mjs      viewCount = wanted(lines.length)      ← 正确
//   ledger-bug.mjs  viewCount = lines.length              ← 破坏变体
// 这和 ViewWindow.tla → ViewWindowBug.tla 的 diff 是同构的：
//   /\ viewCount' = Wanted(count)   →   /\ viewCount' = count
//
// S2 的出口判据要求「同一条违规在真实代码上有可重放的失败用例」。
// 这个文件就是那个「失败用例」的被测对象：拿 TLC 反例回放到它身上，必须复现出违规。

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

    // 破坏变体：把「最后 MAX_LEN 条」写成「全部条数」
    rebuildView() {
      viewCount = lines.length;
      return { count: lines.length, viewCount };
    },

    snapshot() {
      return { count: lines.length, viewCount };
    },
  };
}

export const actions = {
  AppendLine: (store) => store.appendLine("line"),
  Rebuild: (store) => store.rebuildView(),
};

export const compared = ["count", "viewCount"];
