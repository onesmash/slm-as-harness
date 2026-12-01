#!/bin/bash
# S2 桥接示例的自清 runner：**真跑 TLC 取反例**，再把它逐步回放到真实代码上。
#
# 为什么必须真跑 TLC：手写一条轨迹再「回放」它，复现的是你以为的 bug，
# 不是 TLC 报的那个 bug——那正是 S2 最常见的假通过。这里反例由 TLC 现场产出。
#
# 退出码三态：0 = 四种结果全符预期；1 = 任一不符；2 = 未判定（缺 java / 缺 jar / 缺 node）
# 用法：bash examples/replay-bridge/run.sh   （NODE_BIN / JAVA / TLA2TOOLS 可覆盖）
#
# 四个断言（缺一不可，少任何一个都在放过假通过）：
#   ① 破坏变体实现 + TLC 反例 → PASS（违规被复现）
#   ② 正确实现 + 同一条反例     → FAIL（复现不出 → 先疑模型，而不是宣布代码没错）
#   ③ 动作表少一条 + 同一条反例 → FAIL（映射不上 = 抽象过头）
#   ④ compared 漏一个变量 + 同一条反例 → FAIL（逐步比对全绿，只有「违规复现」能抓）
#   ⑤ 只有状态没有动作的反例     → UNDECIDED（证据不足，不许算通过）
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
NODE_DIR="${NODE_BIN:-/usr/local/bin}"
PATH="$NODE_DIR:$PATH"
JAVA_BIN="${JAVA:-/usr/bin/java}"
TLA_JAR="${TLA2TOOLS:-$HOME/tools/tla/tla2tools.jar}"

command -v node >/dev/null 2>&1 || { echo "未判定：找不到 node（设 NODE_BIN=<目录>）" >&2; exit 2; }
command -v "$JAVA_BIN" >/dev/null 2>&1 || { echo "未判定：找不到 java（设 JAVA=<路径>）" >&2; exit 2; }
[ -f "$TLA_JAR" ] || { echo "未判定：找不到 tla2tools.jar（设 TLA2TOOLS=<路径>）" >&2; exit 2; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/vdi-replay.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT INT TERM

# 模型拷进临时目录：TLC 的产物（states/、TTrace）落在当前工作目录，
# 技能树必须保持只读，跑完树哈希不变。
cp "$HERE"/ViewWindow*.tla "$HERE"/ViewWindowBug.cfg "$WORK/"
cd "$WORK" || exit 2

# —— 取反例（真跑 TLC）——
# -dumpTrace json <file> 是 TLC 自带的导出：结构化、含动作名与行号，比解析 .tla 稳。
"$JAVA_BIN" -cp "$TLA_JAR" tlc2.TLC -workers 1 -dumpTrace json trace.json \
  -config ViewWindowBug.cfg ViewWindowBug.tla > tlc.out 2>&1
rc_tlc=$?
if [ ! -s trace.json ]; then
  echo "未判定：TLC 没有产出反例（rc=${rc_tlc}）——先看 tlc.out" >&2
  sed -n '1,5p' tlc.out >&2
  exit 2
fi
echo "TLC 取反例：rc=${rc_tlc}，反例已导出 trace.json"

# —— 造第四种反例：只有状态、没有动作 ——
# 用 Node 从真反例里剥掉 action 字段，保留 state。这不是手写轨迹，
# 仍然是 TLC 那条路径，只是把「动作」这一层证据拿掉——模拟工具只给了状态的情形。
node -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync("trace.json", "utf8"));
delete d.counterexample.action;
fs.writeFileSync("trace-states-only.json", JSON.stringify(d));
' || { echo "未判定：造不出 states-only 反例" >&2; exit 2; }

fail=0
expect() { # $1=名称 $2=预期 rc $3..=命令
  local name="$1" want="$2"; shift 2
  "$@" > "$name.out" 2>&1
  local got=$?
  if [ "$got" = "$want" ]; then
    echo "  ok   $name: rc=${got}（预期 ${want}）"
  else
    echo "  FAIL $name: rc=${got}（预期 ${want}）" >&2
    sed -n '1,6p' "$name.out" >&2
    fail=1
  fi
}

expect bug-pass    0 node "$HERE/replay.mjs" trace.json                 "$HERE/ledger-bug.mjs"
expect green-fail  1 node "$HERE/replay.mjs" trace.json                 "$HERE/ledger.mjs"
expect unmapped    1 node "$HERE/replay.mjs" trace.json                 "$HERE/ledger-unmapped.mjs"
expect missing-var 1 node "$HERE/replay.mjs" trace.json                 "$HERE/ledger-missing-var.mjs"
expect states-only 2 node "$HERE/replay.mjs" trace-states-only.json     "$HERE/ledger-bug.mjs"

if [ "$fail" = "0" ]; then
  echo "PASS replay-bridge：TLC 反例逐步映射到真实调用（复现 / 复现不出 / 映射缺失 / 证据不足 四种判定各归其位）"
  exit 0
fi
echo "FAIL replay-bridge：有判定与预期不符" >&2
exit 1
