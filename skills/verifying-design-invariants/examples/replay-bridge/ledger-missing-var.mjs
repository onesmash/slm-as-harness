// 证明「违规复现」那道判据并非冗余的被测对象。
//
// 那道判据唯一的真实用途：抓 `compared` 列表**漏字段**。
//
// 为什么别的东西抓不到它：
//   「逐步比对」遍历的正是 compared 列表。漏掉的字段永远不会被比对，于是四步全绿。
//   「违规复现」不看 compared，它用实现自己的 wanted() 对 snapshot() 独立重算一次 ——
//   漏的字段只有在这里才暴露。
//
// 这个对象的构造：**业务逻辑是正确的**（rebuildView 用 wanted），
// 唯一毛病是 compared 只写了 count、漏了 viewCount。
//   · 逐步比对：只看 count，四步与模型完全一致 → 全绿
//   · 违规复现：真实 viewCount = 1，模型末状态 viewCount = 2
//     → 模型的违规在真实代码上**没有复现** → 必须报 FAIL
//
// 这正是 S2 最容易犯的错：模型有 3 个变量，人只比了 2 个，
// 而坏掉的那个恰好是没比的那个。把这道判据删掉，这种回放会被判成 PASS ——
// 拿一条正确实现去「验证」一个带 bug 的模型，还宣布通过了。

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

    // 正确的实现：取最后 MAX_LEN 条
    rebuildView() {
      viewCount = wanted(lines.length);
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

// 故意漏掉 viewCount —— 这就是被测对象身上那个要命的疏漏
export const compared = ["count"];

