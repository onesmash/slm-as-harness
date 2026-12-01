#!/usr/bin/env node
// S2 桥接的最小可用骨架：把 TLC 的反例**逐步**回放到真实代码上。
//
// 用法：node replay.mjs <trace.json> <ledger-module.mjs>
//
// 退出码是有语义的，别当成普通 0/1：
//   0 = 反例每一步都重放到真实调用，且违规在真实代码上复现 -> PASS
//   1 = 有步骤映射不上 / 状态对不上 / 违规没复现            -> FAIL
//   2 = 输入不足以判定（缺反例、反例里没动作、缺导出）      -> UNDECIDED，**不等于通过**
//
// 三种 FAIL 要分清楚，它们的下一步完全不同：
//   · 「映射不上」：模型里有一步，代码里没有对应调用。**抽象过头** —— 先疑模型。
//   · 「状态对不上」：有对应调用，但跑完的值与模型算的不一样。模型与代码不是同一件事。
//   · 「违规没复现」：每一步都对得上，但真实代码没违规。**抽象不足，或性质写的不是代码语义**。
//
// 三种都按 S2 的规矩处理：**先疑模型**，不是先疑代码。

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { basename } from "node:path";

const PASS = 0;
const FAIL = 1;
const UNDECIDED = 2;

function die(code, verdict, reason, extra = {}) {
  process.stdout.write(JSON.stringify({ verdict, reason, ...extra }, null, 2) + "\n");
  process.exit(code);
}

// —— 反例清洗 ——
// TLC 的 `-dumpTrace json <file>` 产物形如：
//   { counterexample: { action: [[[1,st],{name,location},[2,st]], ...], state: [...] }, vars: [...] }
// 也可能拿到「只有状态、没有动作」的轨迹。两种都要能识别，缺动作报 UNDECIDED 而不是假通过。
function readCounterexample(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    return { undecided: `读不到反例文件：${e.message}` };
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (e) {
    return { undecided: `反例文件不是合法 JSON：${e.message}` };
  }
  const ce = doc?.counterexample ?? doc;
  const actions = Array.isArray(ce?.action) ? ce.action : [];
  const states = Array.isArray(ce?.state) ? ce.state : [];
  if (states.length === 0) return { undecided: "反例里没有状态：TLC 没给出可达路径" };
  if (actions.length === 0) {
    return { undecided: "反例里只有状态、没有动作：无法逐步映射回真实调用" };
  }
  return { actions, states };
}

// 规范形：{ name, from, to, line }
function normalizeStep(a) {
  if (!Array.isArray(a) || a.length < 3) return null;
  const from = Array.isArray(a[0]) ? a[0][1] : undefined;
  const to = Array.isArray(a[2]) ? a[2][1] : undefined;
  const act = a[1];
  const name = typeof act === "string" ? act : act?.name;
  if (!name) return null;
  return { name, from, to, line: act?.location?.beginLine ?? null };
}

async function main() {
  const [tracePath, modulePath] = process.argv.slice(2);
  if (!tracePath || !modulePath) {
    die(UNDECIDED, "UNDECIDED", "用法：node replay.mjs <trace.json> <ledger-module.mjs>");
  }

  const ce = readCounterexample(tracePath);
  if (ce.undecided) die(UNDECIDED, "UNDECIDED", ce.undecided);

  // 每一条动作都必须解析得出动作名。
  // **不许 filter 掉解析不出的步**：4 步轨迹里丢 1 步，剩下 3 步从头对上模型，
  // 逐步比对全绿、违规照样复现，最后判 PASS —— 这是一条完全静默的假通过，
  // 而且正是 S2 判据「把反例里的每一步都指出来，一步不缺」要防的那件事。
  const steps = [];
  const unparsed = [];
  ce.actions.forEach((a, i) => {
    const step = normalizeStep(a);
    if (step) steps.push(step);
    else unparsed.push(i + 1);
  });
  // 这一步同时覆盖「只有某几步坏」和「全部步都坏」两种情形：
  // · ce.actions 为空 → readCounterexample 早就返回 undecided（走不到这里）
  // · 全部步都坏 → unparsed 覆盖了每一个下标，同样在这里 die
  // 所以不需要再单独判 steps.length === 0（那会是不可达分支）。
  if (unparsed.length > 0) {
    die(FAIL, "FAIL", `反例第 ${unparsed.join("、")} 步解析不出动作名——不许跳过：跳过之后剩下的步会从头对上模型，全绿也是假的`, {
      totalActions: ce.actions.length,
      unparsedSteps: unparsed,
      parsedSteps: steps.length,
    });
  }

  let impl;
  try {
    impl = await import(pathToFileURL(modulePath).href);
  } catch (e) {
    die(UNDECIDED, "UNDECIDED", `加载不了真实实现 ${basename(modulePath)}：${e.message}`);
  }

  // 三个导出缺一不可：映射表、共有变量、规则本身。
  // 缺哪个都报 UNDECIDED 而不是猜默认值——猜出来的默认会让回放「看起来通过」。
  for (const need of ["createStore", "actions", "compared", "wanted"]) {
    if (impl[need] === undefined) {
      die(UNDECIDED, "UNDECIDED", `真实实现没有导出 ${need}：无法回放（不许猜默认值）`);
    }
  }

  // `compared` 由被测对象自己声明，回放器只能强制它**非空**，不能强制它**正确**。
  // 空的 compared 等于把逐步比对整道判据关掉，却仍然判 PASS —— 那是被测方单方面降低标准。
  if (!Array.isArray(impl.compared)) {
    die(UNDECIDED, "UNDECIDED", `实现导出的 compared 不是数组（读到 ${typeof impl.compared}）：无法确定要逐字段比对哪些变量，不许猜`);
  }
  if (impl.compared.length === 0) {
    die(UNDECIDED, "UNDECIDED", "实现导出的 compared 是空数组：逐步比对会整道跳过，等于没有核对（不许当成通过）");
  }

  const store = impl.createStore();
  const trace = [];

  // —— 逐步回放 ——
  // 每一步两件事：① 动作名映射成一次真实调用（缺 = 抽象过头）② 调用后的值必须与模型一致
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const call = impl.actions[step.name];
    if (typeof call !== "function") {
      die(FAIL, "FAIL", `第 ${i + 1} 步的动作「${step.name}」在真实代码里没有对应调用——先疑模型（抽象过头），不是先疑代码`, {
        step: i + 1,
        action: step.name,
        implemented: Object.keys(impl.actions),
        trace,
      });
    }
    const got = call(store);
    const wanted = {};
    for (const v of impl.compared) if (step.to && v in step.to) wanted[v] = step.to[v];
    const mismatched = Object.keys(wanted).filter((k) => got[k] !== wanted[k]);
    trace.push({
      step: i + 1,
      action: step.name,
      modelLine: step.line,
      expected: wanted,
      actual: { count: got.count, viewCount: got.viewCount },
      ok: mismatched.length === 0,
    });
    if (mismatched.length > 0) {
      die(FAIL, "FAIL", `第 ${i + 1} 步「${step.name}」重放后与模型不符（字段 ${mismatched.join(", ")}）——模型与代码不是同一件事，先疑模型`, {
        step: i + 1,
        mismatched,
        trace,
      });
    }
  }

  // —— 违规复现 ——
  // 反例的最后一步就是违规发生的那一刻；真实代码跑到同样深度必须也违规。
  // 规则从实现里取（impl.wanted），回放器自己不写一套判据——否则就是「用回放器验证回放器」。
  const finalModel = steps[steps.length - 1].to;
  const finalReal = store.snapshot();
  const violated = (s) => s.viewCount !== impl.wanted(s.count);

  if (!violated(finalModel)) {
    die(FAIL, "FAIL", "反例的最后一步在模型侧也没违规——拿错反例了（它不像这条性质的违规路径）", { final: finalModel });
  }
  if (!violated(finalReal)) {
    die(FAIL, "FAIL", "每一步都映射成功，但真实代码没跑出违规——模型与代码不是同一件事（抽象不足，或性质写的不是代码语义），先疑模型", {
      final: finalReal,
      wanted: impl.wanted(finalReal.count),
    });
  }

  process.stdout.write(
    JSON.stringify({
      verdict: "PASS",
      reason: "反例每一步都重放到真实调用，且违规在真实代码上复现",
      steps: trace.length,
      trace,
      violated: { state: finalReal, wanted: impl.wanted(finalReal.count) },
    }, null, 2) + "\n",
  );
  process.exit(PASS);
}

await main();
