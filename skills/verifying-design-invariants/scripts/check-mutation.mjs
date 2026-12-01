#!/usr/bin/env node
// mutation 配置核对器：把「每个破坏变体必须以指定性质失败」从人眼变成退出码。
//
// 抄自 LibrePhotos 的做法（verification/expectations.json + check-verification.mjs）：
// 每个 spec 的每种配置都写进一份声明文件，机器逐条跑、逐条对，
// **通过的不许沉默，失败的不许含糊**——配置写的是什么结果，就必须得到什么结果。
//
// 为什么需要它：技能里一直说「破坏变体必须见过它失败」，但「见过」是靠人记的。
// 人记不住几十个配置哪天被谁改宽了。声明文件一改宽，这里就对不上。
//
// 用法：node check-mutation.mjs [项目目录]     默认 = 本脚本所在目录的上一级
//       项目目录下要有 verification/expectations.json
//
// expectations.json 的格式（每一项都要写清预期结果，不许省略）：
//   {
//     "specs": [
//       { "spec": "queue/QueueLease.tla", "config": "queue/QueueLease.cfg",
//         "expect": "ok",                                    // 必须通过
//         "kind": "current" },                               // current / mutation / fix
//       { "spec": "queue/QueueLease.tla", "config": "queue/QueueLeaseStall.cfg",
//         "expect": { "status": "invariant", "name": "EndedCountExact" },
//         "kind": "mutation", "breaks": "去掉 renew 的租约检查" }
//     ]
//   }
//
// 退出码三态（与 check-register / check-paths / check-examples 一致）：
//   0 = 每个配置都得到了声明的结果
//   1 = 有配置与声明不符（该红的没红、该绿的红了、红在了别的性质上）
//   2 = 未判定（缺声明文件、缺工具链、零配置）——未校验**不是**通过

import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const PASS = 0;
const FAIL = 1;
const UNDECIDED = 2;

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = process.argv[2] || dirname(HERE);
const DECL = join(ROOT, "verification", "expectations.json");
const TIMEOUT_MS = Number(process.env.VDI_MUTATION_TIMEOUT_MS || 180000);

// 每个配置一个 kind，且 mutation 必须写清「破坏了什么」。
// 没有 kind 的配置无法判断它该绿还是该红——猜一个默认值就等于放过一次假通过。
const KINDS = new Set(["current", "mutation", "fix"]);

function die(code, verdict, reason, extra = {}) {
  process.stdout.write(JSON.stringify({ verdict, reason, ...extra }, null, 2) + "\n");
  process.exit(code);
}

function readDecl() {
  if (!existsSync(DECL)) {
    return { undecided: `没有声明文件 ${DECL.split("/").slice(-2).join("/")}——没有声明就没有判据，零配置不算通过` };
  }
  let doc;
  try {
    doc = JSON.parse(readFileSync(DECL, "utf8"));
  } catch (e) {
    return { undecided: `声明文件不是合法 JSON：${e.message}` };
  }
  const specs = doc?.specs;
  if (!Array.isArray(specs)) return { undecided: "声明文件缺 specs 数组" };
  if (specs.length === 0) return { undecided: "specs 是空的：零配置不算通过" };

  // 声明的完整性：缺 kind、缺 expect、mutation 没写 breaks，都要在跑之前拦下。
  // 这些不是风格问题——少了它们，这条声明本身就没法核对。
  const problems = [];
  specs.forEach((it, i) => {
    const at = `specs[${i}]${it?.spec ? ` (${it.spec})` : ""}`;
    if (!it?.spec) problems.push(`${at}: 缺 spec`);
    if (!it?.config) problems.push(`${at}: 缺 config`);
    if (!KINDS.has(it?.kind)) problems.push(`${at}: kind 只允许 current/mutation/fix，读到「${it?.kind}」`);
    if (it?.expect === undefined) problems.push(`${at}: 缺 expect（"ok" 或 {status,name}）`);
    if (it?.kind === "mutation" && !it?.breaks) problems.push(`${at}: mutation 必须用 breaks 写清破坏了什么——不写就分不清「故意破坏」和「本来就坏」`);
    if (it?.kind === "current" && it?.expect !== "ok" && typeof it?.expect === "object") {
      // current 配置红着是合法的（表示一个已知未修 bug），但必须写进 bug 字段说明它
      if (!it?.bug) problems.push(`${at}: current 配置预期失败时必须写 bug 字段（已知缺陷的出处），否则和「忘了修」分不开`);
    }
  });
  if (problems.length > 0) return { problems };
  return { specs };
}

// 把声明里的 expect 归一成 { status, name } 或 "ok"
function want(it) {
  return it.expect === "ok" ? { ok: true } : { ok: false, status: it.expect.status, name: it.expect.name };
}

function runOne(it) {
  // 工具链：优先 everystate（TLC 的 Rust 重实现，同命令行同退出码，不要 Java），
  // 其次裸 TLC。env 里显式给的可覆盖，找不到就报未判定而不是猜。
  const everystate = process.env.EVERYSTATE;
  const tlaJar = process.env.TLA2TOOLS;
  const java = process.env.JAVA || "java";
  const cfgPath = join(ROOT, "verification", it.config);
  const specPath = join(ROOT, "verification", it.spec);

  let cmd, args;
  if (everystate) {
    cmd = everystate;
    args = ["-json", "-config", cfgPath, specPath];
  } else if (tlaJar) {
    cmd = java;
    args = ["-cp", tlaJar, "tlc2.TLC", "-workers", "1", "-config", cfgPath, specPath];
  } else {
    return { undecided: "既没有 EVERYSTATE 也没有 TLA2TOOLS——未判定，不许算通过" };
  }

  const started = Date.now();
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: TIMEOUT_MS, cwd: ROOT });
  const ms = Date.now() - started;
  if (r.error && r.error.code === "ENOENT") return { undecided: `找不到 ${cmd}` };
  const rc = r.error && r.error.code === "ETIMEDOUT" ? "timeout" : r.status;
  const out = `${r.stdout || ""}\n${r.stderr || ""}`;

  // 退出码语义（everystate 与裸 TLC 一致）：0 通过 / 11 死锁 / 12 不变量 / 13 时序 / 150-151 解析错
  const statusOf = (code) => {
    if (code === 0) return "ok";
    if (code === 11) return "deadlock";
    if (code === 12) return "invariant";
    if (code === 13) return "property";
    if (code === 150 || code === 151) return "parse";
    return `rc=${code}`;
  };
  // 违规的性质名：TLC 输出形如「Invariant X is violated」/「Property Y was violated」
  const nameMatch = out.match(/(?:Invariant|Property|Temporal property)\s+([A-Za-z_][\w]*)\s+(?:is|was)\s+violated/);
  return { rc, status: statusOf(rc), name: nameMatch ? nameMatch[1] : null, ms, out };
}

function main() {
  const decl = readDecl();
  if (decl.undecided) die(UNDECIDED, "UNDECIDED", decl.undecided);
  if (decl.problems) die(FAIL, "FAIL", "声明文件本身不完整——没跑，因为跑了也核对不出一件确定的事", { problems: decl.problems });

  const results = [];
  let failed = 0;
  let undecided = 0;

  for (const it of decl.specs) {
    const w = want(it);
    const got = runOne(it);
    if (got.undecided) {
      undecided++;
      results.push({ spec: it.spec, config: it.config, kind: it.kind, state: "UNDECIDED", reason: got.undecided });
      continue;
    }
    let ok, why;
    if (w.ok) {
      ok = got.status === "ok";
      why = ok ? null : `声明必须通过，实际 ${got.status}${got.name ? `（${got.name}）` : ""}`;
    } else {
      // 两种为真：状态对且性质名对得上；或状态对但没解析出名字（记 WARN 级的"名字未核"）
      const statusOk = got.status === w.status;
      const nameOk = w.name === null || w.name === undefined || got.name === w.name;
      ok = statusOk && nameOk;
      why = ok
        ? null
        : !statusOk
          ? `声明要 ${w.status}，实际 ${got.status}`
          : `红在了别的性质上：声明要 ${w.name}，实际 ${got.name ?? "(没解析出名字)"}`;
    }
    if (!ok) failed++;
    results.push({
      spec: it.spec, config: it.config, kind: it.kind,
      state: ok ? "PASS" : "FAIL",
      expect: w, actual: { status: got.status, name: got.name }, reason: why, ms: got.ms,
    });
  }

  const counts = {
    pass: results.filter((r) => r.state === "PASS").length,
    fail: failed,
    undecided,
    total: results.length,
  };
  let verdict = "OK", code = PASS;
  if (failed > 0) { verdict = "FAIL"; code = FAIL; }
  else if (undecided > 0) { verdict = "UNDECIDED"; code = UNDECIDED; }

  process.stdout.write(JSON.stringify({
    root: ROOT,
    verdict,
    counts,
    results,
    note: undecided > 0 ? "有配置未判定：未判定不是通过，补工具链后重跑" : undefined,
  }, null, 2) + "\n");
  process.exit(code);
}

main();
