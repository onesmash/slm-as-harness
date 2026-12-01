#!/usr/bin/env node
// 性质登记表的机器核对器：把「逐行核对」从人眼变成退出码。
//
// 用法：node check-register.mjs <property-register.md> [--root DIR] [--strict] [--allow-unverified-git]
//   --root                  解析表内证据路径的基准目录（默认登记表所在目录）
//   --strict                把「风格类」WARN 也当失败（默认只提示）
//   --allow-unverified-git  允许「守住 行的 sync commit 一条都没核到」——没有 git 的环境
//                           必须显式写出来才放行；默认是失败，不是默认通过
//
// 退出码：0 = 没有 ERROR、没有硬告警、且至少核到一条证据引用；
//         1 = 至少一个 ERROR 或硬告警（含表格中断、守住 行 git 零样本）；
//         2 = 文件读不到、没有表格，或表里没有任何可判定的证据引用（零样本 = 未校验）
//
// 它检查三件事：① 登记表能不能被机器读（单值状态、列数、等级词汇、一张表不中断）；
// ② 证据指得到东西（证据列里引用的文件在不在、代码文件名有没有目录前缀）；
// ③ 覆盖文件在 sync commit 之后动过没有（拿 git 核）。**它不执行任何命令**——
// 「退出码 0」是自述，不是它跑出来的。性质对不对只能靠破坏变体与反例，静态检查替代不了。
//
// 硬告警（默认就算失败）：引用的文件不存在、引用是 URL、代码文件名没有目录前缀、
// 守住 行的 sync commit 零样本未核。这几类都会让下一个人「按表去翻却扑空」。
//
// 第三件事（漂移门）：拿「覆盖的文件」与 sync commit 对 git 事实核一遍——
// 覆盖文件在 sync commit 之后被改过（已提交或未提交），这条「守住」描述的就是过去。
// 它只读 git，不执行验证命令；git 不可用时明说「未核」，不许静默当通过。

import { readFileSync, existsSync, statSync, readdirSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { execFileSync } from "node:child_process";

const OK = 0;
const BAD = 1;
const UNUSABLE = 2;

const STATES = new Set(["守住", "报红", "未判定"]);
// 未判定必须给出理由——「缺什么」或「谁没签」，不许空着
const UNDECIDED_REASON = /(缺|未|无|不适|not|UNDECIDED|待签|不建模)/i;
// 守住必须能指到一次真实的运行。
// 别用 \b0\b 这种宽判据：散文里的「0 条」「60 行」会让它假通过。
// commit 必须含至少一个 a-f 字母：纯数字（seed、计数）不是 commit
const COMMIT = /\b(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i;
// 带行号的代码文件名（要求带 :行号，避免把 cfg/json 之类目录内文件也算进来）
const BARE_CODE = /(?:^|[\s(（`])([\w-]+\.(?:mjs|js|ts|py|go|rs|java):\d+(?:-\d+)?)/g;
// 会随输入增长的量
const DRIFT = /(\d[\d,]*\s*(步|行|条|字节)|步数|行数|条数)/;
// 明示为观察值
const OBSERVED = /(观察值|观察|snapshot|快照|随日志增长|非不变量)/i;
// 证据引用：带目录前缀的路径，以及**不带前缀的文件名**。
// 旧版只认带斜杠的路径，于是「见 ghost.md 第 3 节」这种根本不存在的证据照样 exit 0——
// 而同一张表的「承诺变更证据」列写 README.md 又被误判成「指不到文件」。同一个抽取器管两处。
const KNOWN_EXT = "md|markdown|jsonl|json|mjs|cjs|js|ts|tsx|jsx|py|go|rs|java|kt|swift|rb|php|sql|vue|svelte|tla|cfg|sh|bash|log|txt|csv|ya?ml";
const SLASHED_REF = new RegExp(`((?:[\\w.-]+/)+[\\w.-]+\\.(?:${KNOWN_EXT}))\\b`, "gi");
// 前面紧跟 词字符、/ 或 . 的不算独立文件名（那是长路径的尾巴，已由 SLASHED_REF 收走）
const BARE_REF = new RegExp(`(?<![\\w/.-])([\\w][\\w.-]*\\.(?:${KNOWN_EXT}))\\b`, "gi");
const SKIP_DIRS = new Set([".git", "node_modules", "out", "outbug", "states"]);
// 有证据义务的列：只在这些列里核「文件在不在」，避免把散文里的 `npm` 之类当路径。
const EVIDENCE_COL = /(破坏变体|证据|S4|日志|命令)/;
// 「覆盖的文件/函数」里的源码路径：允许不带目录前缀（`store.ts:557` 也是有效指认），
// 行号后缀在匹配时自然被丢掉。
const COVERED_FILE = /([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.(?:mjs|cjs|js|ts|tsx|jsx|py|go|rs|java|kt|swift|rb|php|sql|vue|svelte))/g;
// 「承诺变更证据」为空时的合法写法
const EMPTY_CELL = /^(—+|-+|n\/a|不适用|无)$/i;

let REPO_ROOT = null; // main 里解析，checkRow 只读

function gitAt(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function tryGit(cwd, args) {
  try { return { ok: true, out: gitAt(cwd, args) }; } catch (e) { return { ok: false, err: e.message }; }
}

function coveredFiles(text) {
  const out = new Set();
  for (const m of text.matchAll(COVERED_FILE)) out.add(m[1]);
  return [...out];
}

// 一段文字里的引用，两种分开收：带目录前缀的路径 / 不带前缀的文件名。
// 为什么不合成一个：带前缀的路径整行都该存在（覆盖列写错也要报），
// 而不带前缀的文件名只该在「守住」行的证据列里硬判——未判定 行的命令可能还没落地。
function slashedRefs(text) {
  const out = new Set();
  for (const m of text.matchAll(SLASHED_REF)) out.add(m[1]);
  return [...out];
}

function bareRefs(text) {
  const out = new Set();
  for (const m of text.matchAll(BARE_REF)) out.add(m[1]);
  return [...out];
}

// 承诺变更证据列要认「commit 或文件」两种抬头，所以这里仍要合并
function evidenceRefs(text) {
  return [...new Set([...slashedRefs(text), ...bareRefs(text)])];
}

// 一行里「可判定的引用」：整行的带前缀路径 + 守住 行证据列里的文件名。
// 证据候选数就用它统计——统计的是「真核过的」，不是「写了的」。
function rowRefs(header, row) {
  const statusAt = column(header, "状态");
  const withoutStatus = row.cells.filter((_, i) => i !== statusAt).join(" ");
  const refs = slashedRefs(withoutStatus);
  const status = statusAt >= 0 ? (row.cells[statusAt] || "").trim() : "";
  if (/^守住/.test(status)) refs.push(...bareRefs(evidenceText(header, row)));
  return [...new Set(refs)];
}

// 「有证据义务的列」：表头里带 破坏变体/证据/S4/日志/命令 的列（承诺变更证据有它自己的核对，
// 这里跳过，免得同一处报两遍）。一列都认不出来时退回「除编号与状态外的所有列」——
// 宁可多查，不肯零样本通过。
function evidenceText(header, row) {
  const statusAt = column(header, "状态");
  const picked = [];
  header.forEach((name, i) => {
    if (i === 0 || i === statusAt) return;
    if (/承诺变更/.test(name)) return;
    if (EVIDENCE_COL.test(name)) picked.push(row.cells[i] || "");
  });
  if (picked.length > 0) return picked.join(" ");
  return row.cells.filter((_, i) => i !== 0 && i !== statusAt).join(" ");
}

// 按 basename 在仓库里找一遍：证据写 `README.md`（不带目录）也要能核到东西。
// 有上界，且跳过依赖目录——不许因为一个大仓库把核对器拖死。
const BASENAME_CACHE = new Map();
function findBasename(root, base) {
  if (BASENAME_CACHE.has(base)) return BASENAME_CACHE.get(base);
  const stack = [root];
  let seen = 0;
  let hit = false;
  while (stack.length > 0 && !hit && seen < 20000) {
    const dir = stack.pop();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (++seen > 20000) break;
      if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
      if (e.isDirectory()) { stack.push(join(dir, e.name)); continue; }
      if (e.name === base) { hit = true; break; }
    }
  }
  BASENAME_CACHE.set(base, hit);
  return hit;
}

function resolveRef(root, ref) {
  if (existsSync(resolve(root, ref))) return true;
  if (ref.includes("/")) return false;
  return findBasename(root, ref);
}

// 「覆盖同 P1」是合法写法：跟着引用走，别逼人把同一串文件抄两遍（抄两遍就会有一遍过期）。
// 深度上限防环：P1 同 P2、P2 同 P1 时必须停下来报零样本，而不是栈溢出。
// 「证据是空的」只能有一个判据、一份词表。
// 曾经两处门各写一套：一处认「（空）」另一处不认，改一处必漏另一处，
// 于是同一张表在两道门眼里可以是「空」也可以是「不空」。
const EMPTY_EVIDENCE = /^(无|n\/a|—|–|-|不适用|（空）|\(空\)|待补|tbd)$/i;
function isEmptyEvidence(text) {
  const t = (text ?? "").trim();
  return t === "" || EMPTY_EVIDENCE.test(t);
}

// 破坏变体里「红过」的证据必须是一个**带标签的**失败退出码。
// 不能用裸数字匹配：`sources/a.ts:1` 里的 1 是行号，`a.ts:12` 里的 12 也是行号。
// 只认 `exit N` / `rc=N` / `rc N` / `退出码 N` 这几种写法，N ∈ {1,12,13}。
// 顺手排掉 `exit 0`——那不是破坏变体，那是通过。
// `rc` 后面必须真的有一个分隔（`=` 或空白），不能「rc12」这种裸拼接就放行——
// 那等于给「带标签」这条宣称开了条门缝。`exit 1.5` 不匹配：退出码是整数。
const FAIL_EXIT = /(?:exit\s+|rc\s*=\s*|rc\s+|退出码\s*)(1|12|13)(?![\d.])/i;
function hasFailureExit(text) {
  return FAIL_EXIT.test(text);
}

const SAME_AS = /同\s*(P[0-9]+)/i;

function filesForRow(row, header, byId, depth = 0) {
  const i = column(header, "覆盖的文件/函数");
  const text = i >= 0 ? row.cells[i] : "";
  const own = coveredFiles(text);
  if (own.length > 0) return own;
  const m = text.match(SAME_AS);
  if (!m || depth >= 3) return [];
  const ref = byId.get(m[1]);
  if (!ref) return [];
  return filesForRow(ref, header, byId, depth + 1);
}

// 一行的漂移判定：sync commit 之后覆盖文件动过没有。
// checked=false 的行必须被「零样本」统计看见，否则整张表会在没有 git 的机器上静默通过。
function driftCheck(row, header, files) {
  const errors = [];
  const warns = [];
  const cell = (name) => {
    const i = column(header, name);
    return i >= 0 ? row.cells[i] : "";
  };
  const id = row.cells[0] || `(第 ${row.line} 行)`;
  const commitText = cell("commit") || cell("sync");
  if (/pending/i.test(commitText)) return { checked: false, errors, warns, reason: "pending" };
  const sha = (commitText.match(COMMIT) || [])[0];
  if (!sha) return { checked: false, errors, warns: [`${id}: git 门未核（sync commit 列没有可解析的 commit）`], reason: "no-commit" };
  if (files.length === 0) return { checked: false, errors, warns: [`${id}: git 门未核（覆盖列没有可解析的源码文件，零样本不算通过）`], reason: "no-files" };
  if (!REPO_ROOT) return { checked: false, errors, warns: [`${id}: git 门未核（不在 git 工作区里）`], reason: "no-repo" };

  const rev = tryGit(REPO_ROOT, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
  if (!rev.ok) return { checked: false, errors: [`${id}: sync commit 在仓库里不存在 -> ${sha}`], warns, reason: "bad-commit" };

  const diff = tryGit(REPO_ROOT, ["diff", "--name-only", `${sha}`, "HEAD", "--", ...files]);
  if (!diff.ok) {
    warns.push(`${id}: git 门核不动（git diff 失败：${diff.err.slice(0, 80)}）`);
    return { checked: false, errors, warns, reason: "diff-failed" };
  }
  const committed = diff.out.split("\n").map((s) => s.trim()).filter(Boolean);
  if (committed.length > 0) {
    errors.push(`${id}: 覆盖文件在 sync commit（${sha}）之后有改动 -> ${committed.slice(0, 4).join(", ")}${committed.length > 4 ? ` 等 ${committed.length} 个` : ""}；先按 S5 维护流程处理，再前移 sync commit`)
  }

  const dirty = tryGit(REPO_ROOT, ["status", "--porcelain", "--", ...files]);
  if (dirty.ok) {
    const lines = dirty.out.split("\n").map((s) => s.trim()).filter(Boolean);
    if (lines.length > 0) errors.push(`${id}: 覆盖文件有未提交改动（未提交也算漂移）-> ${lines.slice(0, 4).join(", ")}`);
  } else {
    warns.push(`${id}: git status 核不动，未提交改动未核`);
  }
  return { checked: true, errors, warns, reason: null };
}

// 「承诺变更证据」：性质有意改动时，必须指得到一次提交或一份可打开的文件。
function promiseEvidenceCheck(row, header, root) {
  const errors = [];
  const i = column(header, "承诺变更证据");
  if (i < 0) return errors;
  const raw = (row.cells[i] || "").trim();
  if (!raw || EMPTY_CELL.test(raw)) return errors;
  const id = row.cells[0] || `(第 ${row.line} 行)`;
  // 先认文件：根目录的 `README.md` 是合法证据，旧版按「必须有目录前缀」判，把它误报成指不到。
  const paths = evidenceRefs(raw);
  if (paths.length > 0) {
    if (!paths.some((p) => resolveRef(root, p))) errors.push(`${id}: 承诺变更证据指不到文件 -> ${paths[0]}`);
    return errors;
  }
  const sha = (raw.match(COMMIT) || [])[0];
  if (sha) {
    if (REPO_ROOT) {
      const rev = tryGit(REPO_ROOT, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
      if (!rev.ok) errors.push(`${id}: 承诺变更证据里的 commit 不存在 -> ${sha}`);
    }
    return errors;
  }
  errors.push(`${id}: 承诺变更证据既不是 commit 也指不到文件（读到「${raw.slice(0, 40)}」）`);
  return errors;
}

function clean(cell = "") {
  return cell.replace(/[`*]/g, "").replace(/\s+/g, " ").trim();
}

function splitRow(line) {
  // 去掉首尾竖线后按 | 切；表格里不出现转义竖线
  return line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map(clean);
}

function readTable(text) {
  const lines = text.split("\n");
  const headIndex = lines.findIndex((l) => l.trim().startsWith("|") && l.includes("编号"));
  if (headIndex < 0) return { error: "找不到表头：需要一行以 | 开头且含「编号」" };
  const header = splitRow(lines[headIndex]);
  const rows = [];
  const tail = [];
  let ended = false;
  for (let i = headIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim().startsWith("|")) {
      // 空行/散文：第一张表到此结束。但继续往下扫——表行若在空行之后又出现，
      // 说明表被截断（或有人加了第二张表），两种情况都不许静默放行。
      if (rows.length > 0) ended = true;
      continue;
    }
    if (ended) {
      tail.push({ line: i + 1 });
      continue;
    }
    if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) continue; // 分隔行
    rows.push({ line: i + 1, cells: splitRow(line) });
  }
  return { header, rows, tail };
}

function column(header, ...names) {
  for (const name of names) {
    const exact = header.findIndex((h) => h === name);
    if (exact >= 0) return exact;
  }
  for (const name of names) {
    const partial = header.findIndex((h) => h.includes(name));
    if (partial >= 0) return partial;
  }
  return -1;
}

function checkRow(header, row, root) {
  const errors = [];
  const warns = [];
  const hardWarns = [];
  const id = row.cells[0] || `(第 ${row.line} 行)`;
  if (row.cells.length !== header.length) {
    errors.push(`${id}: 列数 ${row.cells.length} != 表头 ${header.length}`);
    return { errors, warns, hardWarns };
  }

  const statusAt = column(header, "状态");
  const status = statusAt >= 0 ? row.cells[statusAt] : "";
  // 判据一律排除状态列：否则「未判定」三个字里的「未」会永远满足「写了理由」
  const withoutStatus = row.cells.filter((_, i) => i !== statusAt).join(" ");
  const rowText = row.cells.join(" ");
  if (!withoutStatus.trim()) errors.push(`${id}: 整行几乎没有内容`);
  // 占位行：除编号与状态外没填实质内容（等级不算内容）
  const filled = row.cells
    .filter((_, i) => i !== statusAt && i !== 0)
    .join("")
    .replace(/L[123]/gi, "")
    .trim();
  const isPlaceholder = filled === "";

  const m = status.match(/^(守住|报红|未判定)\s*[（(]([^）)]*)[）)]?$/);
  const bare = m ? m[1] : status;
  if (!STATES.has(bare)) errors.push(`${id}: 状态不是单值（读到「${status.slice(0, 60)}」）`);
  if (m && m[2] !== undefined && m[2].length > 30) {
    warns.push(`${id}: 状态括号里的范围太长，建议移到「范围」列`);
  }

  const cell = (name) => {
    const i = column(header, name);
    return i >= 0 ? row.cells[i] : "";
  };
  const has = (name) => column(header, name) >= 0;

  // 证据等级的词汇必须封闭：L1/L2/L3，或不建模（必须写清谁覆盖）。
  // 自由文本（例如「TLA+/TLC 建模」）会让等级轴整列失效——L3 那道门永远不触发。
  if (has("证据等级")) {
    const g = cell("证据等级").trim();
    if (g && /^不建模/.test(g)) {
      if (!/(由|用|归)[^。；]*?(覆盖|守|负责)/.test(g)) {
        (isPlaceholder ? warns : errors).push(`${id}: 不建模 但没写谁覆盖（写成「不建模：<理由>；由<谁>覆盖」）`);
      }
    } else if (g && !/^L[123]C?\b/.test(g)) {
      (isPlaceholder ? warns : errors).push(`${id}: 证据等级只允许 L1/L2/L3（可带 C 后缀表示 CONDITIONAL）或「不建模：…；由…覆盖」，读到「${g.slice(0, 40)}」`);
    }
    // —— CONDITIONAL：证明成立但依赖未消解的假设（抄自 FalkorDB 的 conditional 分类）——
    // FalkorDB 把 3,009 个函数里的 13 个标成 CONDITIONAL，逐行写明「只在某个未证明的假设下成立」。
    // 不给这一档，登记表就只能把这类性质压成「未判定」，读的人分不清
    // 「没做验证」和「验证了但有前提」——而后者是绝大多数真实证明的状态。
    if (/^L[123]C\b/i.test(g) && !/(假设|依赖|若|前提|assuming|given)/.test(g)) {
      (isPlaceholder ? warns : errors).push(`${id}: 等级标了 CONDITIONAL（L2C/L3C），但没写出未消解的假设——「有前提的证明」和「没做验证」必须能分开读`);
    }
  }

  // L3 的定义是「L2 + 真实日志」：任何状态写了 L3，都必须有 S4 的 PASS
  // 等级一律取**首 token**（`^L[123]`），不在整格里找 `L3` 字样：
  //   「L2（曾 L3）」这类历史注记、备注里提到未来等级，都不该被当成当前等级。
  const levelText = cell("证据等级").trim();
  const levelMatch = levelText.match(/^\s*(L[123](?:C)?)\b/i);
  const LEVEL = levelMatch ? levelMatch[1].toUpperCase() : null;
  const BASE_LEVEL = LEVEL ? LEVEL.replace(/C$/, "") : null;   // L2C → L2，其余门按基础等级判
  const IS_CONDITIONAL = Boolean(LEVEL && /C$/.test(LEVEL));
  if (BASE_LEVEL === "L3") {
    const why = !has("S4")
      ? "表头没有「S4 日志」列，无法支撑 L3（L3 = L2 + 真实日志）"
      : !/\bPASS\b/i.test(cell("S4"))
        ? "S4 列没有 PASS（L3 = L2 + 真实日志）"
        : null;
    if (why) (isPlaceholder ? warns : errors).push(`${id}: 证据等级写 L3，但 ${why}`);
  }

  // 「不建模」与「守住」是互斥的：不建模 = S0 判定这条性质不值得建模，
  // 那它就不可能有模型、破坏变体、回放与日志——也就谈不上守住。
  // 不先判这一条，它会掉进下面「破坏变体列为空」那道门，报出一个指错方向的理由：
  // 真实矛盾是「不建模的性质不该记守住」，不是「破坏变体没填」。
  if (/^不建模/.test(levelText) && bare === "守住") {
    (isPlaceholder ? warns : errors).push(`${id}: 状态写「守住」但证据等级写「不建模」——不建模的性质没有模型/破坏变体/回放，谈不上守住；两者互斥`);
  }

  // L1 的定义是「只有模型（S1）」——没有回放（S2），也没有守门测试（S3）。
  // 而「守住」的定义是「见过失败 + S3 绿 + 范围写清」。两者合起来是自相矛盾：
  // 真守住了，就不是 L1；还只是 L1，就没守住。这条矛盾此前零拦截，
  // 于是「把 L1 写成守住」是整套登记表里最省力的一条假绿路径。
  if (bare === "守住" && BASE_LEVEL === "L1") {
    const msg = `${id}: 状态写「守住」但证据等级写 L1（挡住假守住的三项证据：见过失败、S3 绿、反例回放）——"守住"至少是 L2；只有模型时状态应为「未判定」`;
    (isPlaceholder ? warns : errors).push(msg);
  }

  // —— vacuity 门（抄自 bide 的 vacuity check）——
  // bide 的做法：每个「通过」的配置再跑一次，把「效果永不发生」当不变量，
  // **TLC 必须报它违反**。否则说明模型里根本没有可达路径——那个通过是空的。
  //
  // 登记表这一侧能核的只有一件事：这一行到底有没有一个**真的红过的配置**。
  // 「破坏变体」列写了字不等于它红过；写了 exit 1/12/13 才是「红过」的证据。
  // 没有这个数的「守住」，零样本 —— 和 bide 那块 vacuity 的空转是同一回事。
  if (bare === "守住" && has("破坏变体")) {
    const dv = cell("破坏变体").trim();
    if (!isEmptyEvidence(dv) && !hasFailureExit(dv)) {
      // 写了破坏变体，但里面没有任何「失败」口径的退出码：
      // 要么是只写了文件/命令没写结果，要么写了 exit 0（那不是破坏变体，那是通过）。
      (isPlaceholder ? warns : errors).push(`${id}: 守住 的破坏变体里没有失败退出码（1/12/13）——只写「见 X」或写 exit 0 都证明不了它红过；没有红过的检查没有分辨力（vacuity）`);
    }
  }

  // 「报红」是唯一允许挂在低等级的状态：报红本身就可能只由模型给出（L1 也算发现）。
  // 但把「守住」写成 L1 之外，还有一种更难发现的写法——等级写 L2/L3 却完全没有 S2/S3 痕迹。
  // 这里不新增语义，只要求 L2+ 的表里「破坏变体」列真的填了东西（S1 出口判据第一条）。
  //
  // 与下面 `守住` 分支里那道门的分工：那道门管 `守住` 行，这道门只补**非守住**的 L2/L3
  // （例如状态写「未判定」但等级标 L2）。不做这个划分，同一行会报两条同因 ERROR。
  if (BASE_LEVEL && BASE_LEVEL !== "L1" && !/^不建模/.test(levelText) && bare !== "守住") {
    if (!has("破坏变体")) {
      // 整列缺失不是「没问题」，是「这道门根本没跑」——必须说出来，不能静默跳过。
      (isPlaceholder ? warns : errors).push(`${id}: 证据等级 ${BASE_LEVEL} 需要「破坏变体」列做判据，但表头没有这一列——这道门没跑，不是通过`);
    } else if (isEmptyEvidence(cell("破坏变体"))) {
      (isPlaceholder ? warns : errors).push(`${id}: 证据等级 ${BASE_LEVEL} 要求有破坏变体（S1 出口判据第一条），但「破坏变体」列是空的`);
    }
  }

  if (bare === "守住") {
    // ① 只回答一个问题：有没有记录下「跑绿过」。它故意宽松（`exit 0` 即可）；
    //    真正拦住假守住的是破坏变体、L3/S4、pending 与观察值四道。
    const exitCell = cell("退出码");
    const evidence = exitCell || withoutStatus;
    if (!/\b0\b|\bPASS\b/i.test(evidence)) {
      errors.push(`${id}: 守住 但证据里没有 0/PASS（exit 1 是报红、exit 2 是未判定，都不能算守住）`);
    }
    // ② 破坏变体：没有见过失败的性质不许记守住。
    // 整列缺失时不许静默跳过——「这道门没跑」和「这道门跑过且通过」不是一回事。
    // 「不建模」的行不归这道门管：它上面已经被互斥判定点过名，再报一条只是同因两报。
    if (/^不建模/.test(levelText)) {
      // 跳过：不建模 × 守住 的矛盾已在别处报过
    } else if (!has("破坏变体")) {
      errors.push(`${id}: 守住 但表头没有「破坏变体」列——这道门根本没跑，不能算通过`);
    } else if (isEmptyEvidence(cell("破坏变体"))) {
      errors.push(`${id}: 守住 但破坏变体列为空（没见过的失败不算验证）`);
    }
    // ③ sync commit：pending 表示代码变了没重跑，只能记未判定
    const commitCell = cell("commit") || cell("sync");
    if (/pending/i.test(commitCell)) {
      errors.push(`${id}: 守住 但 sync commit 是 pending（代码变了没重跑，只能记未判定）`);
    } else if (!COMMIT.test(commitCell)) {
      errors.push(`${id}: 守住 但 sync commit 列没有 commit`);
    }
    if (!m) warns.push(`${id}: 守住 没写适用范围（建议 守住（单写者）这类）`);
    // ⑤ 会漂的数字不能当承诺
    if (DRIFT.test(withoutStatus) && !OBSERVED.test(withoutStatus)) {
      warns.push(`${id}: 守住 里挂了会随输入增长的数字（步数/行数/条数），请标为观察值或去掉`);
    }
  }

  if (bare === "未判定" && !UNDECIDED_REASON.test(withoutStatus)) {
    if (isPlaceholder) warns.push(`${id}: 占位行还没填（性质/证据/理由都空）`);
    else errors.push(`${id}: 未判定 但没写理由（缺什么/谁没签）`);
  }

  if (/https?:\/\//.test(rowText)) {
    hardWarns.push(`${id}: 引用里有 URL，无法核对存在性（证据请写仓库相对路径）`);
  }

  // 带行号的代码文件名却没有目录前缀：证据没法核对。
  // 试点里有人把 ds-bot/src/host/ledger.js 改成 ledger.js 来消掉警告，证据质量反而下降。
  for (const bm of withoutStatus.matchAll(BARE_CODE)) {
    const base = bm[1];
    if (withoutStatus.includes(`/${base}`)) continue;
    hardWarns.push(`${id}: ${base} 没有目录前缀，无法核对存在性（写成 repo 相对路径）`);
  }

  // ① 带目录前缀的路径：整行（除状态列）任何位置都要核——覆盖列写的源码、证据列写的脚本，
  //    写出来就该存在。收紧「证据列」时曾把这一腿一起关掉：真实表上 32 条硬告警掉到 4 条。
  for (const ref of slashedRefs(withoutStatus)) {
    if (!resolveRef(root, ref)) hardWarns.push(`${id}: 引用的文件不存在 -> ${ref}`);
  }
  // ② 不带前缀的文件名：只在「守住」行的证据列核。未判定 行的证据命令常常还没落地
  //    （「将来跑 node x.mjs」），那不是漏；而 守住 行的每个文件名都必须翻得到，否则下一个人按表去翻就扑空。
  if (/^守住/.test(bare)) {
    for (const ref of bareRefs(evidenceText(header, row))) {
      if (!resolveRef(root, ref)) hardWarns.push(`${id}: 守住 引用的文件名翻不到（无目录前缀、仓库里也没有同名文件）-> ${ref}`);
    }
  }
  return { errors, warns, hardWarns };
}

// 参数解析：顺序无关。旧版用 argv.find(不以 -- 开头)，于是
// `--root DIR FILE` 会把 DIR 当成登记表读，exit 2 —— 同一个用法换个顺序就报错。
function parseArgs(argv) {
  const opts = { file: null, root: null, strict: false, allowUnverifiedGit: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") { opts.root = argv[++i] ?? null; continue; }
    if (a === "--strict") { opts.strict = true; continue; }
    if (a === "--allow-unverified-git") { opts.allowUnverifiedGit = true; continue; }
    if (a.startsWith("--")) continue; // 不认识的开关：忽略，别吞掉后面的位置参数
    if (opts.file === null) opts.file = a;
  }
  return opts;
}

function main(argv) {
  const opts = parseArgs(argv);
  const file = opts.file;
  if (!file) {
    console.error("用法：node check-register.mjs <property-register.md> [--root DIR] [--strict] [--allow-unverified-git]");
    return UNUSABLE;
  }
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    console.log(JSON.stringify({ error: `读不到 ${file}: ${e.message}` }, null, 2));
    return UNUSABLE;
  }
  const table = readTable(text);
  if (table.error) {
    console.log(JSON.stringify({ error: table.error }, null, 2));
    return UNUSABLE;
  }
  const root = opts.root ? resolve(opts.root) : dirname(resolve(file));
  const strict = opts.strict;

  // git 门：只在「登记表所在目录在某个工作区里」时可用；不可用必须说出来（零样本不等于通过）。
  const top = tryGit(root, ["rev-parse", "--show-toplevel"]);
  REPO_ROOT = top.ok ? top.out : null;

  const errors = [];
  const warns = [];
  const hardWarns = [];
  const seen = new Set();
  const skipped = [];
  const evidenceCandidates = new Set();
  const statusAt = column(table.header, "状态");
  const byId = new Map(table.rows.map((r) => [(r.cells[0] || "").trim(), r]));
  let gitChecked = 0;
  if (!REPO_ROOT) warns.push(`git 门未核：${root} 不在 git 工作区里（或没装 git），sync commit 是否过期无法判定`);
  for (const row of table.rows) {
    const id = (row.cells[0] || "").trim();
    if (id && seen.has(id)) errors.push(`${id}: 编号重复`);
    seen.add(id);
    const r = checkRow(table.header, row, root);
    errors.push(...r.errors);
    warns.push(...r.warns);
    hardWarns.push(...r.hardWarns);
    errors.push(...promiseEvidenceCheck(row, table.header, root));
    for (const ref of rowRefs(table.header, row)) evidenceCandidates.add(ref);
    const d = driftCheck(row, table.header, filesForRow(row, table.header, byId));
    errors.push(...d.errors);
    warns.push(...d.warns);
    // 一条「守住」没核到 sync commit = 零样本。旧版只记 WARN，于是非 git 目录里
    // 整张表都「守住」也能 exit 0，和 SKILL.md 写的「零样本不算通过」正好相反。
    const status = statusAt >= 0 ? (row.cells[statusAt] || "").trim() : "";
    if (/^守住/.test(status) && !d.checked && (d.reason === "no-repo" || d.reason === "no-files") && !opts.allowUnverifiedGit) {
      const why = d.reason === "no-repo" ? "不在 git 工作区里" : "覆盖列没有可解析的源码文件";
      hardWarns.push(`${id}: 守住 但 sync commit 零样本未核（${why}）——零样本不算通过；确无 git 时显式加 --allow-unverified-git`);
    }
    if (d.checked) gitChecked++;
    else skipped.push({ id: id || `第 ${row.line} 行`, reason: d.reason });
  }
  if (table.rows.length > 0 && gitChecked === 0 && REPO_ROOT) {
    warns.push(`git 门零样本：${table.rows.length} 行里一条都没核到（没有可解析的覆盖文件、sync commit 写不出，或全标了 pending）`);
  }
  if (table.rows.length === 0) errors.push("表格没有数据行");
  // 表格中间中断：读了一半不等于读了。上一次是 19 行被读成 9 行，仍然 verdict=OK。
  if (table.tail.length > 0) {
    const last = table.rows.length > 0 ? table.rows[table.rows.length - 1].line : "表头";
    errors.push(`表格在第 ${last} 行之后中断：第 ${table.tail[0].line} 行起还有 ${table.tail.length} 行以 | 开头。登记表只允许一张表；若是第二张表，请并进主表`);
  }

  const hasRange = column(table.header, "范围") >= 0;
  const hasExit = column(table.header, "退出码") >= 0;
  const hasLevel = column(table.header, "证据等级") >= 0;
  if (!hasRange) warns.push("表头缺「范围」列：守住 的适用范围无处可写");
  if (!hasExit) warns.push("表头缺「退出码」列：退出码只剩自由文本，机器读不了");
  if (!hasLevel) warns.push("表头缺「证据等级」列：读者分不清这条守住覆盖到 L1/L2/L3 哪一层");

  // 硬告警默认算失败：证据指不到东西时，「表能读」不是通过。
  const evidenceCandidatesCount = evidenceCandidates.size;
  if (table.rows.length > 0 && evidenceCandidatesCount === 0) {
    warns.push("证据腿零样本：表里没有任何可判定的证据引用（文件路径 / 文件名），这一腿未校验");
  }
  const failed = errors.length > 0 || hardWarns.length > 0 || (strict && warns.length > 0);
  // 输入集为空 = 未校验：表读得进来、也没有错，但一条证据都没核过，不许报 OK
  const unverified = !failed && table.rows.length > 0 && evidenceCandidatesCount === 0;
  const stat = statSync(file);
  console.log(JSON.stringify({
    file,
    mtime: stat.mtime.toISOString(),
    columns: table.header,
    rows: table.rows.length,
    verdict: failed ? "FAIL" : unverified ? "UNVERIFIED" : "OK",
    evidence_candidates: evidenceCandidatesCount,
    git_check: { repo: REPO_ROOT, checked: gitChecked, skipped },
    errors,
    hard_warnings: hardWarns,
    warnings: warns,
    reason: unverified
      ? "没有任何可判定的证据引用：本次校验的证据腿输入集为空，结论只能是未校验（零样本不是通过）"
      : undefined,
  }, null, 2));
  return failed ? BAD : unverified ? UNUSABLE : OK;
}

process.exit(main(process.argv.slice(2)));
