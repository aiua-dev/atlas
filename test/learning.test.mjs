import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildIndex, cachePathFor, currentSessionFocus, formatContext, learn, queryContext,
  queryHookContext, queryHookContextWithEmbedding, updateSessionRoute } from "../plugins/atlas/lib/core.mjs";

const cli = fileURLToPath(new URL("../plugins/atlas/bin/atlas.mjs", import.meta.url));
const owner = "docs/metrics.md";
const content = "# 财务\n\n## 支付\n\npaymentGross：实收金额。\n";
const first = { alias: "流水", term: "paymentGross", owner: `${owner}:5` };
const second = { ...first, evidence: "docs/report.md:2" };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-learning-"));
  const root = path.join(dir, "project");
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const previous = process.env.ATLAS_CACHE_DIR;
  process.env.ATLAS_CACHE_DIR = path.join(dir, "cache");
  t.after(() => {
    if (previous === undefined) delete process.env.ATLAS_CACHE_DIR;
    else process.env.ATLAS_CACHE_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  write(".atlas/config.json", JSON.stringify({ version: 1, routes: [{ id: "fixed", exclusive: true,
    when: { allOfAny: [["固定"]] }, read: ["docs/report.md"] }] }));
  write(owner, content);
  write("docs/report.md", "# Report\npaymentGross is before refunds.\npaymentGross\n");
  write(".trellis/tasks/demo/prd.md", "paymentGross");
  buildIndex(root);
  const file = path.join(path.dirname(cachePathFor(root)), "learning.json");
  const query = (prompt = "昨天的流水", decisionIntent = "all") =>
    queryContext({ projectRoot: root, prompt, cacheOnly: true, decisionIntent });
  const options = { projectRoot: root, prompt: "昨天的流水", payload: { session_id: "isolated" } };
  return { root, write, file, query, options };
}

test("CLI 回退→核实→候选→不同证据晋升，跨进程和重建保留，不记录原始会话", (t) => {
  const { root, file, options, query } = fixture(t);
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8",
      env: { ...process.env, ATLAS_EMBED_ENABLED: "0" } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const args = ["learn", "--alias", first.alias, "--term", first.term, "--owner", first.owner];
  assert.deepEqual(query().results, []);
  assert.equal(run(...args, "--dry-run").written, false);
  assert.equal(fs.existsSync(file), false);
  assert.equal(run(...args).entries[0].status, "candidate");
  assert.equal(run(...args).changed, false);
  assert.equal(query().results[0].line, 5);
  assert.equal(queryHookContext(options), null);
  assert.equal(run(...args, "--evidence", second.evidence).entries[0].status, "active");
  assert.equal(run(...args, "--evidence", "docs/report.md:3").changed, false);
  assert.equal(run("index").readCount, 0);
  assert.equal(run("learn", "--list").entries[0].support, 2);
  const context = run("context", "--prompt", options.prompt, "--json", "--lexical");
  assert.deepEqual(context.results.map((r) => r.path), [owner]);
  assert.equal(context.results[0].match.learning.status, "active");
  assert.match(formatContext(context), /回退经验.*不证明同义/);
  assert.equal(queryHookContext(options).results[0].path, owner);
  assert.equal(currentSessionFocus(options).results[0].line, 5);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /昨天|实收金额|isolated|refunds/);
  assert.equal(run("learn", "--forget", "--alias", first.alias, "--dry-run").written, false);
  assert.equal(run("learn", "--forget", "--alias", first.alias).written, true);
  assert.equal(currentSessionFocus(options), null);
  assert.deepEqual(query().results, []);
  assert.equal(fs.readFileSync(path.join(root, owner), "utf8"), content);
});

test("CLI 回退统计按事件去重，部分证据不结案，解决后再报可重开，撤销同时清理统计", (t) => {
  const { root, file, query, options, write } = fixture(t);
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, "learn", ...args], { cwd: root, encoding: "utf8",
      env: { ...process.env, ATLAS_EMBED_ENABLED: "0", CLAUDE_CODE_SESSION_ID: undefined,
        CODEX_SESSION_ID: undefined, CODEX_THREAD_ID: "private-thread" } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const report = ["--report", "miss", "--alias", "流水"];
  assert.deepEqual(run("--gaps"), { gaps: [] });
  assert.equal(run(...report, "--dry-run").gap.pending, 1);
  assert.equal(fs.existsSync(file), false);
  assert.equal(run(...report).written, true);
  assert.equal(run(...report).changed, false);
  assert.equal(queryHookContext(options), null);
  assert.equal(run("--report", "mismatch", "--alias", "流水", "--event", "case-two").gap.repeated, true);
  assert.equal(run(...report, "--event", "case-two").changed, false, "同一事件改分类也不重复计数");
  assert.deepEqual(run("--gaps").gaps, [{ alias: "流水", miss: 1, mismatch: 1, total: 2,
    pending: 2, resolved: 0, status: "unverified", repeated: true }]);
  const notice = queryHookContext(options);
  assert.match(formatContext(notice), /流水.*2 次待复核/);
  assert.deepEqual(notice.results, []);
  assert.equal(currentSessionFocus(options), null);
  assert.deepEqual(query().results, []);
  assert.deepEqual(run("--list").entries, []);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /private-thread|case-two|昨天|isolated|paymentGross/);
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  const args = ["--alias", "流水", "--term", first.term, "--owner", first.owner];
  assert.equal(run(...args).gap.pending, 2);
  assert.equal(run(...args, "--evidence", second.evidence, "--dry-run").gap.resolved, 2);
  assert.equal(run("--gaps").gaps[0].status, "candidate");
  const active = run(...args, "--evidence", second.evidence);
  assert.equal(active.gap.pending, 0);
  assert.equal(active.gap.resolved, 2);
  assert.equal(query().localCoverage.repeatedGap, undefined);
  assert.equal(run(...report, "--event", "later").gap.pending, 1);
  assert.equal(run(...report, "--event", "again").gap.pending, 2);
  assert.equal(query().results[0].match.learning.support, 2, "报告不能成为证据票");
  const before = fs.readFileSync(file, "utf8");
  write("docs/report.md", "# Report\nchanged\n");
  assert.throws(() => learn(root, first), /证据已变化/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  buildIndex(root);
  const reopened = run("--gaps").gaps[0];
  assert.equal(reopened.status, "candidate");
  assert.equal(reopened.pending, 4);
  assert.equal(reopened.resolved, 2, "保留历史核实计数");
  assert.equal(run("--forget", "--alias", "流水").written, true);
  assert.deepEqual(run("--gaps").gaps, []);
  assert.deepEqual(query().results, []);
});

test("回退提示仅匹配唯一短称，不改候选，不跨项目、显式路由、符号或决策边界", (t) => {
  const { root, write, query, file } = fixture(t);
  write("docs/build.md", "# buildStep\n");
  buildIndex(root);
  const before = query("财务");
  for (const alias of ["流水", "财务"]) {
    for (const id of ["one", "two"]) learn(root, { alias, report: "mismatch", env: { CODEX_THREAD_ID: id } });
  }
  learn(root, { alias: "流水", report: "miss", event: "third" });
  const snapshot = fs.readFileSync(file, "utf8");
  assert.deepEqual(learn(root, { gaps: true }).gaps.map((gap) => gap.pending), [3, 2]);
  assert.equal(query().localCoverage.repeatedGap.pending, 3);
  assert.deepEqual(query("财务").results, before.results);
  assert.equal(query("财务").localCoverage.verdict, before.localCoverage.verdict);
  for (const prompt of ["固定 流水", "流水线", "流水 财务", "流水 buildStep"]) {
    assert.equal(query(prompt).localCoverage?.repeatedGap, undefined);
  }
  for (const intent of ["current", "history"]) assert.equal(query("流水", intent).localCoverage, undefined);
  const other = path.join(path.dirname(root), "other");
  fs.cpSync(root, other, { recursive: true });
  assert.equal(queryContext({ projectRoot: other, prompt: "流水" }).localCoverage.repeatedGap, undefined);
  assert.equal(fs.readFileSync(file, "utf8"), snapshot, "查询不写反馈");
});

test("项目显式允许的短称仅在本地 hook 首轮问句零候选时自动计数；重试去重，不采集提问", async (t) => {
  const { root, file, write, query } = fixture(t);
  const prompt = "请问昨天的流水在哪里？";
  const hook = (id, text = prompt) => queryHookContext({ projectRoot: root, prompt: text, env: {}, payload: { session_id: id } });
  assert.equal(hook("default").localCoverage.verdict, "uncovered");
  assert.equal(fs.existsSync(file), false);
  const config = JSON.parse(fs.readFileSync(path.join(root, ".atlas/config.json")));
  config.feedback = { trackMissAliases: ["流水", "到账", "流水", "财务"] };
  write(".atlas/config.json", JSON.stringify(config));
  const cache = cachePathFor(root);
  const snapshot = fs.readFileSync(cache, "utf8");
  fs.unlinkSync(cache);
  assert.equal(hook("missing").localCoverage.verdict, "missing");
  fs.writeFileSync(cache, snapshot);
  assert.equal(query(prompt).localCoverage.verdict, "uncovered", "反馈配置不影响已建索引");
  query(prompt);
  updateSessionRoute({ projectRoot: root, prompt, env: { CODEX_THREAD_ID: "route" } });
  hook(undefined);
  for (const text of ["继续", "流水", "流水线？", "财务？", "流水 到账？", "未知私有内容？", "固定 流水？"]) hook(text, text);
  hook("focused", "固定");
  hook("focused");
  await queryHookContextWithEmbedding({ projectRoot: root, prompt, env: { ATLAS_EMBED_ENABLED: "0" },
    payload: { session_id: "hybrid" } });
  assert.equal(fs.existsSync(file), false, "无授权或无有效事件时不写统计");
  assert.equal(hook("private-one").localCoverage.repeatedGap, undefined);
  assert.equal(hook("private-one").localCoverage.repeatedGap, undefined);
  assert.equal(hook("private-two").localCoverage.repeatedGap.pending, 2);
  assert.equal(learn(root, { report: "miss", alias: "流水", env: { CODEX_THREAD_ID: "private-two" } }).changed, false);
  const data = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(data, /昨天|请问|在哪里|private-one|private-two|财务|到账/);
  assert.equal(learn(root, { gaps: true }).gaps[0].miss, 2);
  fs.mkdirSync(`${file}.lock`);
  assert.equal(hook("blocked").localCoverage.verdict, "uncovered");
  assert.equal(fs.readFileSync(file, "utf8"), data);
  fs.rmdirSync(`${file}.lock`);
  assert.equal(learn(root, second).gap.pending, 0);
  assert.equal(hook("after").results[0].match.learning.status, "active");
  delete config.feedback;
  write(".atlas/config.json", JSON.stringify(config, null, 2));
  assert.equal(hook("disabled", "到账？").localCoverage.verdict, "uncovered");
  assert.equal(hook("retained").results[0].match.learning.status, "active");
  assert.deepEqual(learn(root, { gaps: true }).gaps.map((g) => g.miss), [2]);
});

for (const version of [7, 8]) test(`v${version} 升级到倒排索引必须重读文件，仅相同内容保留已核实修订`, (t) => {
  const { root, query, write } = fixture(t);
  learn(root, second);
  const cache = cachePathFor(root);
  const downgrade = () => {
    const old = buildIndex(root).index;
    old.indexVersion = version;
    if (version === 7) {
      delete old.sectionIdf;
      for (const doc of old.documents) for (const section of doc.sections) delete section.fields;
    }
    fs.writeFileSync(cache, JSON.stringify(old));
  };
  downgrade();
  assert.equal(query().localCoverage.verdict, "missing");
  const { index } = buildIndex(root);
  assert.equal(index.stats.readCount, index.stats.documents);
  assert.equal(query().results[0].match.learning.status, "active");
  downgrade();
  write("docs/report.md", "# Changed\n");
  buildIndex(root);
  assert.equal(query().results[0].match.learning.status, "candidate");
});

test("旧学习记录只在有效写入时迁移；坏统计、冲突参数与并发写不覆盖缓存", (t) => {
  const { root, file, query } = fixture(t);
  learn(root, first);
  const { rows } = JSON.parse(fs.readFileSync(file));
  const legacy = JSON.stringify({ version: 1, rows });
  fs.writeFileSync(file, legacy);
  assert.equal(query().results[0].match.learning.status, "candidate");
  const report = { alias: "流水", report: "miss", env: {} };
  assert.throws(() => learn(root, report), /--event/);
  for (const extra of [{ list: true }, { gaps: true }, { forget: true }, { term: "abc" },
    { evidence: second.evidence }, { report: "resolved" }, { event: "x y" }, { alias: "一段 用户提问" }]) {
    assert.throws(() => learn(root, { ...report, event: "one", ...extra }));
  }
  const lock = `${file}.lock`;
  fs.mkdirSync(lock);
  assert.throws(() => learn(root, { ...report, event: "one" }), /EEXIST/);
  assert.ok(fs.existsSync(lock));
  fs.rmdirSync(lock);
  assert.equal(fs.readFileSync(file, "utf8"), legacy);
  learn(root, { ...report, event: "one" });
  const next = JSON.parse(fs.readFileSync(file));
  assert.deepEqual(next.rows, rows);
  assert.equal(next.version, 2);
  next.gaps[0].resolved = 8;
  const damaged = JSON.stringify(next);
  fs.writeFileSync(file, damaged);
  assert.throws(() => learn(root, first), /格式无效/);
  assert.deepEqual(query().results, []);
  assert.ok(query("paymentGross").results.length);
  assert.equal(fs.readFileSync(file, "utf8"), damaged);
});

test("重复文件、冲突真源、显式定义、任务来源、越界路径与错误行号均不提升", (t) => {
  const { root, write, query } = fixture(t);
  write("docs/copy.md", content);
  buildIndex(root);
  for (const patch of [{ owner: "../outside.md:1" }, { owner: ".trellis/tasks/demo/prd.md:1" },
    { owner: `${owner}:3` }, { evidence: "docs/report.md:40" }, { term: "payment" }, { alias: "原始 prompt" }]) {
    assert.throws(() => learn(root, { ...first, ...patch }));
  }
  learn(root, first);
  assert.equal(learn(root, { ...first, evidence: "docs/copy.md:5" }).entries[0].support, 1);
  learn(root, second);
  assert.equal(query().results[0].match.learning.status, "active");
  const conflict = learn(root, { ...first, owner: "docs/report.md:2" });
  assert.ok(conflict.entries.every((e) => e.status === "ambiguous"));
  assert.deepEqual(query().results, []);
  write("docs/dictionary.md", "# 流水（OtherMeaning）");
  buildIndex(root);
  assert.ok(learn(root, { list: true }).entries.every((e) => e.status === "declared"));
  assert.ok(query().results.every((r) => !r.match.learning));
});

test("重新索引后证据变化先降级，真源回滚或删除重建不自动复活，旧分支也失效", (t) => {
  const { root, write, query, options } = fixture(t);
  learn(root, first);
  learn(root, second);
  assert.equal(updateSessionRoute(options).status, "created");
  write("docs/report.md", "# Other\nchanged\n");
  assert.throws(() => learn(root, second), /证据已变化/);
  assert.equal(queryHookContext({ ...options, prompt: "继续" }), null, "hook 自动刷新并撤销失效经验");
  assert.equal(currentSessionFocus(options), null);
  assert.equal(query().results[0].match.learning.status, "candidate");
  assert.equal(queryHookContext(options), null);
  write(owner, content.replace("实收", "净收"));
  buildIndex(root);
  assert.deepEqual(query().results, []);
  write(owner, content);
  buildIndex(root);
  assert.deepEqual(query().results, []);
  assert.ok(learn(root, { list: true }).entries.every((e) => e.status === "stale"));
  learn(root, first);
  fs.unlinkSync(path.join(root, owner));
  buildIndex(root);
  write(owner, content);
  buildIndex(root);
  assert.deepEqual(query().results, []);
});

test("经验不跨项目、越过排他路由和决策意图或覆盖精确符号，损坏时只读降级", (t) => {
  const { root, write, file, query } = fixture(t);
  write("docs/build.md", "# buildStep");
  buildIndex(root);
  learn(root, first);
  learn(root, second);
  assert.deepEqual(query("固定 流水").results.map((r) => r.path), ["docs/report.md"]);
  for (const intent of ["current", "history"]) assert.deepEqual(query("流水", intent).results, []);
  assert.deepEqual(query("流水线").results, []);
  assert.deepEqual(query("流水 buildStep").results.map((r) => r.path), ["docs/build.md"]);
  const other = path.join(path.dirname(root), "other");
  fs.cpSync(root, other, { recursive: true });
  assert.deepEqual(queryContext({ projectRoot: other, prompt: "流水" }).results, []);
  fs.writeFileSync(file, "broken");
  assert.deepEqual(query().results, []);
  assert.equal(query("buildStep").results[0].path, "docs/build.md");
  assert.throws(() => learn(root, first));
  assert.equal(fs.readFileSync(file, "utf8"), "broken");
});
