// check-mutation 的行为测试：用打桩的「检查器」跑真实流程，只看退出码与 JSON 输出。
// 跑：node --test scripts/check-mutation.test.mjs
//
// 为什么必须打桩而不是每次都真起 TLC：
//   真跑一次要几百毫秒到几秒，四条路径就是十几秒；而这里要锁的是**判定逻辑**
//   （该红没红 / 红错性质 / 声明不完整 / 零配置），不是 TLC 本身。
//   TLC 真跑那一条由 check-examples 与人工冒烟覆盖。
//
// 这组测试要守住的东西（每一条都对应一个真实会退化的地方）：
//   ① 声明「必须通过」但实际红了       → FAIL（该绿的红了）
//   ② 声明「必须红在 X」但红在 Y       → FAIL（红错了性质，等于门守错了东西）
//   ③ 声明不完整（缺 kind / 缺 breaks）→ FAIL，且**在跑之前**就拦住
//   ④ 零配置                          → UNDECIDED（零样本不算通过）
//   ⑤ 工具链缺失                      → UNDECIDED（未判定不许算通过）
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
const CHECKER = join(HERE, "check-mutation.mjs");

// 打桩检查器：读两个环境变量决定「这次跑出来是什么结果」。
// STUB_STATUS=ok|invariant|property|deadlock  STUB_NAME=<性质名>
function makeStub(dir) {
  const p = join(dir, "fake-checker.mjs");
  writeFileSync(p, `#!/usr/bin/env node
const status = process.env.STUB_STATUS || "ok";
const name = process.env.STUB_NAME || "SomeProp";
if (status === "ok") process.exit(0);
if (status === "deadlock") process.exit(11);
if (status === "invariant") { console.log("Error: Invariant " + name + " is violated."); process.exit(12); }
if (status === "property") { console.log("Error: Temporal property " + name + " was violated."); process.exit(13); }
process.exit(99);
`);
  chmodSync(p, 0o755);
  return p;
}

function makeProject(specs, { skipSpecFiles = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mut-test-"));
  mkdirSync(join(dir, "verification", "q"), { recursive: true });
  // 声明里引用的 spec/config 必须存在，否则会先被别的检查挡住
  if (!skipSpecFiles) {
    writeFileSync(join(dir, "verification", "q", "A.tla"), "---- MODULE A ----\n====\n");
    writeFileSync(join(dir, "verification", "q", "A.cfg"), "INIT Init\n");
  }
  if (specs !== null) {
    writeFileSync(join(dir, "verification", "expectations.json"), JSON.stringify({ specs }, null, 2));
  }
  return dir;
}

function run(dir, env = {}) {
  const r = spawnSync("node", [CHECKER, dir], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* 保留 null，由断言报出来 */ }
  return { code: r.status, json, out: r.stdout, err: r.stderr };
}

const OK_SPEC = { spec: "q/A.tla", config: "q/A.cfg", expect: "ok", kind: "current" };

test("声明必须通过、实际也通过 → exit 0", () => {
  const dir = makeProject([OK_SPEC]);
  const stub = makeStub(dir);
  const r = run(dir, { EVERYSTATE: stub, STUB_STATUS: "ok" });
  assert.equal(r.code, 0, `期望 exit 0，得到 ${r.code}；${r.out}${r.err}`);
  rmSync(dir, { recursive: true, force: true });
});

test("① 声明必须通过、实际红了 → exit 1（该绿的绿不了就说清楚）", () => {
  const dir = makeProject([OK_SPEC]);
  const stub = makeStub(dir);
  const r = run(dir, { EVERYSTATE: stub, STUB_STATUS: "invariant", STUB_NAME: "ViewInSync" });
  assert.equal(r.code, 1, `期望 exit 1，得到 ${r.code}；${r.out}`);
  assert.match(r.out, /声明必须通过/);
  rmSync(dir, { recursive: true, force: true });
});

test("② 声明要红在 X、实际红在 Y → exit 1（门守错了性质，比不守更危险）", () => {
  const dir = makeProject([
    { spec: "q/A.tla", config: "q/A.cfg", expect: { status: "invariant", name: "WantedProp" }, kind: "mutation", breaks: "去掉锁" },
  ]);
  const stub = makeStub(dir);
  const r = run(dir, { EVERYSTATE: stub, STUB_STATUS: "invariant", STUB_NAME: "OtherProp" });
  assert.equal(r.code, 1, `期望 exit 1，得到 ${r.code}；${r.out}`);
  assert.match(r.out, /红在了别的性质上/);
  rmSync(dir, { recursive: true, force: true });
});

test("② 反向：声明要红在 X、实际也红在 X → exit 0（不许误伤正确声明）", () => {
  const dir = makeProject([
    { spec: "q/A.tla", config: "q/A.cfg", expect: { status: "invariant", name: "WantedProp" }, kind: "mutation", breaks: "去掉锁" },
  ]);
  const stub = makeStub(dir);
  const r = run(dir, { EVERYSTATE: stub, STUB_STATUS: "invariant", STUB_NAME: "WantedProp" });
  assert.equal(r.code, 0, `期望 exit 0，得到 ${r.code}；${r.out}`);
  rmSync(dir, { recursive: true, force: true });
});

test("② 时序性质（rc=13）与不变量（rc=12）不许混判", () => {
  const dir = makeProject([
    { spec: "q/A.tla", config: "q/A.cfg", expect: { status: "invariant", name: "P" }, kind: "mutation", breaks: "x" },
  ]);
  const stub = makeStub(dir);
  const r = run(dir, { EVERYSTATE: stub, STUB_STATUS: "property", STUB_NAME: "P" });
  assert.equal(r.code, 1, `期望 exit 1（要 invariant 得到 property），得到 ${r.code}；${r.out}`);
  assert.match(r.out, /声明要 invariant，实际 property/);
  rmSync(dir, { recursive: true, force: true });
});

test("③ 声明不完整：缺 kind → exit 1 且不跑（没跑就没有半真半假的结果）", () => {
  const dir = makeProject([{ spec: "q/A.tla", config: "q/A.cfg", expect: "ok" }]);
  const stub = makeStub(dir);
  const r = run(dir, { EVERYSTATE: stub, STUB_STATUS: "ok" });
  assert.equal(r.code, 1, `期望 exit 1，得到 ${r.code}；${r.out}`);
  assert.match(r.out, /kind 只允许/);
  assert.equal(r.json?.results, undefined, "声明不完整时不该有 results——它根本没跑");
  rmSync(dir, { recursive: true, force: true });
});

test("③ 声明不完整：mutation 没写 breaks → exit 1（分不清故意破坏和本来就坏）", () => {
  const dir = makeProject([
    { spec: "q/A.tla", config: "q/A.cfg", expect: { status: "invariant", name: "P" }, kind: "mutation" },
  ]);
  const stub = makeStub(dir);
  const r = run(dir, { EVERYSTATE: stub, STUB_STATUS: "invariant", STUB_NAME: "P" });
  assert.equal(r.code, 1, `期望 exit 1，得到 ${r.code}；${r.out}`);
  assert.match(r.out, /breaks/);
  rmSync(dir, { recursive: true, force: true });
});

test("③ current 预期失败却没写 bug 字段 → exit 1", () => {
  const dir = makeProject([
    { spec: "q/A.tla", config: "q/A.cfg", expect: { status: "invariant", name: "P" }, kind: "current" },
  ]);
  const stub = makeStub(dir);
  const r = run(dir, { EVERYSTATE: stub, STUB_STATUS: "invariant", STUB_NAME: "P" });
  assert.equal(r.code, 1, `期望 exit 1，得到 ${r.code}；${r.out}`);
  assert.match(r.out, /bug 字段/);
  rmSync(dir, { recursive: true, force: true });
});

test("③ current 预期失败且写了 bug → 合法（红着但署名了，是已知缺陷）", () => {
  const dir = makeProject([
    { spec: "q/A.tla", config: "q/A.cfg", expect: { status: "invariant", name: "P" }, kind: "current", bug: { finding: 4, description: "租约过期仍提交" } },
  ]);
  const stub = makeStub(dir);
  const r = run(dir, { EVERYSTATE: stub, STUB_STATUS: "invariant", STUB_NAME: "P" });
  assert.equal(r.code, 0, `期望 exit 0，得到 ${r.code}；${r.out}`);
  rmSync(dir, { recursive: true, force: true });
});

test("④ 零配置 → exit 2 未判定（零样本不算通过）", () => {
  const dir = makeProject([]);
  const stub = makeStub(dir);
  const r = run(dir, { EVERYSTATE: stub });
  assert.equal(r.code, 2, `期望 exit 2，得到 ${r.code}；${r.out}`);
  assert.match(r.out, /零配置不算通过/);
  rmSync(dir, { recursive: true, force: true });
});

test("④ 没有声明文件 → exit 2 未判定", () => {
  const dir = makeProject(null);
  const stub = makeStub(dir);
  const r = run(dir, { EVERYSTATE: stub });
  assert.equal(r.code, 2, `期望 exit 2，得到 ${r.code}；${r.out}`);
  assert.match(r.out, /没有声明就没有判据|未校验/);
  rmSync(dir, { recursive: true, force: true });
});

test("⑤ 工具链缺失 → exit 2 未判定（不许当通过）", () => {
  const dir = makeProject([OK_SPEC]);
  const r = run(dir, { EVERYSTATE: "", TLA2TOOLS: "" });
  assert.equal(r.code, 2, `期望 exit 2，得到 ${r.code}；${r.out}`);
  assert.match(r.out, /未判定|UNDECIDED/);
  rmSync(dir, { recursive: true, force: true });
});
