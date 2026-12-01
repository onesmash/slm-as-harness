# S2 桥接：把 TLC 的反例逐步映射到真实代码

S2 是全流程唯一「把模型接到实现」的一站，也是最容易被做假的一站。这个示例给一个能跑的最小骨架。

**它回答的问题**：TLC 报了一条违规，那条路径在真实代码上真的会发生吗？

## 跑

```sh
bash examples/replay-bridge/run.sh
```

退出码三态：`0` = 四个判定全符预期｜`1` = 任一不符｜`2` = 未判定（缺 node / java / tla2tools）。

## 四个判定，缺一个就是在放假通过

| # | 被测对象 | 预期 | 说明 |
|---|---|---|---|
| ① | `ledger-bug.mjs`（带 bug 的实现） | **`rc=0` PASS** | 反例的每一步都重放到真实调用，违规真的复现 |
| ② | `ledger.mjs`（正确实现） | **`rc=1` FAIL** | 复现不出 → **先疑模型**，不是宣布「代码没错」 |
| ③ | `ledger-unmapped.mjs`（动作表少一条） | **`rc=1` FAIL** | 映射不上 = 抽象过头 |
| ④ | `ledger-missing-var.mjs`（`compared` 漏一个变量） | **`rc=1` FAIL** | 逐步比对全绿，**只有「违规复现」能抓** |
| ⑤ | 反例某步解析不出动作名 | **`rc=1` FAIL** | 丢步之后剩下的步会从头对上模型，**全绿也是假的** |
| ⑥ | 被测对象把 `compared` 写成 `[]` | **`rc=2` UNDECIDED** | 逐步比对整道关掉，等于没有核对 |
| ⑦ | 只有状态、没有动作的反例 | **`rc=2` UNDECIDED** | 证据不足，**不许算通过** |

第 ⑤⑥ 条是独立评审（GLM-5.3，2026-12-01）抓出来的，两条都是**静默通过**：
- ⑤ 原来用 `.filter(Boolean)` 过滤解析不出的步，4 步轨迹丢 1 步、跑 3 步仍判 PASS
- ⑥ 原来只检查 `compared !== undefined`，写成 `[]` 就整道比对跳过，仍判 PASS

两条都改成了硬失败。第 ⑥ 条要说清一个边界：**`compared` 是被测对象自己的声明，回放器只能强制它非空，不能强制它正确。** 它能防住「被单方面关掉」，防不住「被写错」。

第 ② 条最容易被跳过：拿到一条正确实现复现不出违规，直觉是「那结论就是代码没问题」。**S2 的规矩正相反**——复现不出，先怀疑模型那一侧（抽象过头 / 抽象不足 / 性质写的不是代码语义）。

### 第 ④ 条为什么必须存在

「违规复现」这道判据**差点被删掉**。造它的时候发现：用 `ledger.mjs`（正确实现）去测，它**在第 4 步就被逐字段比对拦住了**，根本走不到这道检查。也就是说——把这道检查整个删掉，`run.sh` 仍然全绿。

**一道从没失败过的检查，什么也没验证过。**

它唯一能抓、别的东西抓不到的东西是：`compared` 列表**漏字段**。逐步比对遍历的正是 `compared`，漏掉的字段永远不会被比；而「违规复现」不看 `compared`，它用实现自己的 `wanted()` 对 `snapshot()` 独立重算一次。

`ledger-missing-var.mjs` 就是为这一条造的：**业务逻辑完全正确**，唯一毛病是 `compared` 只写了 `count`、漏了 `viewCount`。于是逐步四步全绿，只有这道判据会报出「真实代码没跑出违规」。

删掉这道判据，这种回放会被判成 PASS——**拿一条正确实现去「验证」一个带 bug 的模型，还宣布通过了**。

## 反例从哪来

**现场跑 TLC 取，不是手写一条轨迹。**

```sh
java -cp "$TLA2TOOLS" tlc2.TLC -workers 1 -dumpTrace json trace.json \
  -config ViewWindowBug.cfg ViewWindowBug.tla
```

`-dumpTrace json <file>` 是 TLC 自带的导出，产物是结构化的：

```json
{"counterexample":{"action":[[[1,{"count":0,...}],{"name":"AppendLine","location":{"beginLine":21}}, [2,{...}]], ...]}}
```

每一步都带**动作名**和**模型里的行号**——这正是「逐步映射」需要的东西。

手写一条轨迹再「回放」它，复现的是你以为的 bug，不是 TLC 报的那个 bug。那正是 `stations.md` S2 节点名的常见假通过。

## 三个导出：真实实现自己声明怎么被回放

回放器不写死映射，由被测实现导出：

| 导出 | 作用 | 缺了会怎样 |
|---|---|---|
| `actions` | `{ TLA+动作名: (store) => 真实调用 }` | 缺一条 → 那一步报 FAIL（不是跳过） |
| `compared` | 模型与实现**共有**的变量名 | 缺 → UNDECIDED，不许猜默认值 |
| `wanted` | 规则本身（`viewCount === wanted(count)`） | 缺 → UNDECIDED |

`wanted` 从实现里取是刻意的：**判据不能用回放器自己写的一套**，否则就是「用回放器验证回放器」。

### `compared` 为什么要人写，不自动推断

模型里常有一类**纯控制状态**——本例的 `pc`（`idle`/`appended`/`ready`），表达「算法走到哪一步」。真实代码里没有这个字段，这是合法抽象，不该被判成「模型与代码不是同一件事」。

反过来，漏写一个实现字段会**漏抓 bug**。所以这份清单必须显式写出来给人看，不能靠自动推断——自动推断在这个方向上错得很安静。

## 文件

| 文件 | 角色 |
|---|---|
| `ViewWindow.tla` / `ViewWindowBug.tla` | 模型与破坏变体（与 `examples/view-window/` 同源） |
| `ledger.mjs` | 正确实现 |
| `ledger-bug.mjs` | 破坏变体：`rebuildView` 写 `lines.length` 而不是 `wanted(...)` |
| `ledger-unmapped.mjs` | 同 bug，但 `actions` 表少 `Rebuild` 一行 |
| `ledger-missing-var.mjs` | 逻辑正确，但 `compared` 漏了 `viewCount`（专测「违规复现」那道判据） |
| `replay.mjs` | 回放器（三态退出码） |
| `run.sh` | runner：真跑 TLC 取反例 → 四个判定 |

模型与实现的对应关系是同构的，改一边要改另一边：

```
ViewWindow.tla     /\ viewCount' = Wanted(count)     ←→  ledger.mjs      viewCount = wanted(lines.length)
ViewWindowBug.tla  /\ viewCount' = count             ←→  ledger-bug.mjs  viewCount = lines.length
```

## 边界

- **这不是范本，是最小骨架**。它抽象掉了内容身份（哪几条），只留「视图该显示几条」这一维；真实系统的 S2 通常要面对多字段、并发交错、外部时钟。
- **回放是确定性的单线程**。真并发交错要靠 `fast-check commands` 的 shrink / `replayPath`（本机未装，见 `references/toolchain.md`）。
- **runner 会真起 TLC**，约 3–6 秒；模型拷进临时目录跑，技能树保持只读。
