import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildIndex, cachePathFor, currentSessionFocus, formatContext, queryContext,
  queryHookContext, queryHookContextWithEmbedding, updateSessionRoute } from "../plugins/atlas/lib/core.mjs";

function project(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-refresh-"));
  const root = path.join(dir, "project");
  const previous = process.env.ATLAS_CACHE_DIR;
  process.env.ATLAS_CACHE_DIR = path.join(dir, "cache");
  t.after(() => {
    if (previous === undefined) delete process.env.ATLAS_CACHE_DIR;
    else process.env.ATLAS_CACHE_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  function write(name, content) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  }
  const configure = (options) => write(".atlas/config.json", JSON.stringify({ version: 1,
    entrypoints: ["README.md"], sources: [{ glob: "docs/**/*.md" }], ...options }));
  configure(extra);
  const options = { projectRoot: root, payload: { session_id: "fresh" }, env: {} };
  const hook = (prompt = "继续") => queryHookContext({ ...options, prompt });
  const query = (prompt, cacheOnly = false) => queryContext({ projectRoot: root, prompt, cacheOnly });
  return { root, write, configure, hook, query, options, cache: cachePathFor(root) };
}

test("共享目录的工作树首次 hook 仅复制索引，CLI 可恢复本树焦点，不继承主树状态", (t) => {
  const { root, write, hook, options, cache } = project(t);
  write("docs/指南.md", "# retryAfterMs\n\n## Limits\nretryAfterMs\n");
  buildIndex(root);
  hook("retryAfterMs");
  const donor = fs.readFileSync(cache);
  fs.writeFileSync(path.join(path.dirname(cache), "learning.json"), "not a portable state");
  const tree = path.join(root, "..", "长路径 worktree");
  fs.mkdirSync(tree);
  for (const dir of [".atlas", "docs"]) fs.symlinkSync(path.join(root, dir), path.join(tree, dir), "dir");
  const file = cachePathFor(tree);
  const local = { ...options, projectRoot: tree, requireIndex: true };
  assert.equal(queryContext({ ...local, prompt: "retryAfterMs", cacheOnly: true }).localCoverage.verdict, "missing");
  assert.equal(fs.existsSync(file), false);
  const first = queryHookContext({ ...local, prompt: "retryAfterMs" });
  assert.equal(first.root, tree);
  assert.equal(first.results[0].path, "docs/指南.md");
  assert.notEqual(first.routeState.mode, "focus");
  assert.equal(currentSessionFocus(local).root, tree);
  const snapshot = JSON.parse(fs.readFileSync(file));
  assert.equal(snapshot.realRoot, fs.realpathSync(tree));
  assert.equal(snapshot.stats.readCount, 0);
  assert.equal(snapshot.stats.reusedCount, 1);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!fs.existsSync(path.join(path.dirname(file), "learning.json")));
  fs.unlinkSync(path.join(tree, "docs"));
  fs.mkdirSync(path.join(tree, "docs"));
  fs.writeFileSync(path.join(tree, "docs/new.md"), "# separateMarker\n");
  assert.equal(queryHookContext({ ...local, prompt: "继续" }), null);
  assert.equal(queryContext({ ...local, prompt: "separateMarker" }).results[0].path, "docs/new.md");
  assert.deepEqual(fs.readFileSync(cache), donor);
});

test("工作树缺少同源证据、主库过期或分支另有资料时不借用缓存", (t) => {
  const { root, write, options } = project(t, { entrypoints: ["README.md"], sources: [{ glob: "docs/**/*.md" }, { glob: "extra/**/*.md" }] });
  write("docs/API.md", "# retryAfterMs\n");
  const tree = path.join(root, "..", "worktree");
  fs.mkdirSync(tree);
  for (const dir of [".atlas", "docs"]) fs.symlinkSync(path.join(root, dir), path.join(tree, dir), "dir");
  const local = { ...options, projectRoot: tree, prompt: "retryAfterMs", requireIndex: true };
  const missing = () => {
    assert.equal(queryHookContext(local), null);
    assert.equal(fs.existsSync(cachePathFor(tree)), false);
  };
  missing();
  buildIndex(root);
  fs.writeFileSync(path.join(tree, "README.md"), "# localOnly");
  missing();
  fs.unlinkSync(path.join(tree, "README.md"));
  fs.mkdirSync(path.join(tree, "extra"));
  missing();
  fs.rmdirSync(path.join(tree, "extra"));
  write("docs/API.md", "# newMarker\n");
  missing();
  assert.equal(queryContext({ ...local, prompt: "newMarker" }).results[0].path, "docs/API.md");
});

test("工作树拒绝旧版无校验、清单损坏和坏页，修复后首轮可重试；越根折返不能形成反链", (t) => {
  const { root, write, options, cache } = project(t);
  write("docs/a.md", "# retryAfterMs\n[ledgerLookup](../../project/docs/b.md)\n");
  write("docs/b.md", "# Sheet\n");
  const tree = path.join(root, "..", "worktree");
  fs.mkdirSync(tree);
  for (const dir of [".atlas", "docs"]) fs.symlinkSync(path.join(root, dir), path.join(tree, dir), "dir");
  const local = { ...options, projectRoot: tree, prompt: "retryAfterMs", requireIndex: true };
  const { index } = buildIndex(root);
  assert.deepEqual(index.documents[1].backlinks, []);
  const good = fs.readFileSync(cache, "utf8");
  for (const bad of [good.replace('"pagesHash":', '"priorHash":'), good.replace('"README.md",null', '"READMF.md",null'),
    good.replace('retryafterms', 'retryaftermt')]) {
    assert.notEqual(bad, good);
    fs.writeFileSync(cache, bad);
    assert.equal(queryHookContext(local), null);
    assert.equal(fs.existsSync(cachePathFor(tree)), false);
  }
  fs.writeFileSync(cache, good);
  assert.equal(queryHookContext(local).results[0].path, "docs/a.md");
});

test("缺索引不由 hook 首建；新增知识根、入口、改名和删除被自动发现", (t) => {
  const { root, write, hook, query, cache } = project(t);
  assert.equal(hook("where is retryAfterMs?").localCoverage.verdict, "missing");
  assert.equal(fs.existsSync(cache), false);
  assert.equal(query("retryAfterMs").localCoverage.verdict, "uncovered");
  const file = write("docs/sub/API.md", "# retryAfterMs\n");
  write("README.md", "# platformPolicy\n");
  assert.deepEqual(query("retryAfterMs", true).results, []);
  assert.equal(hook("retryAfterMs").results[0].path, "docs/sub/API.md");
  assert.equal(query("platformPolicy", true).results[0].path, "README.md");
  fs.renameSync(file, path.join(root, "docs/moved.md"));
  fs.unlinkSync(path.join(root, "README.md"));
  const moved = query("retryAfterMs");
  assert.equal(moved.results[0].path, "docs/moved.md");
  assert.equal(moved.stats.documents, 1);
  assert.deepEqual(query("platformPolicy", true).results, []);
});

test("热查询不枚举目录或读正文；变动只重读一份，focus 只看缓存，hook 重定位后只提示一次", (t) => {
  const { root, write, hook, options } = project(t);
  const text = "# API\n\n## Limits\nretryAfterMs\n";
  const file = write("docs/a.md", text);
  write("docs/b.md", "# Storage\n");
  buildIndex(root);
  const reads = [];
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (name, ...args) => {
    if (String(name).endsWith(".md")) reads.push(name);
    return read(name, ...args);
  });
  const walk = t.mock.method(fs, "readdirSync");
  assert.equal(hook("retryAfterMs").results[0].line, 3);
  assert.equal(hook().results[0].line, 3);
  assert.equal(walk.mock.callCount(), 0);
  assert.deepEqual(reads, []);
  write("docs/a.md", `\n\n${text}`);
  assert.equal(currentSessionFocus(options).results[0].line, 3);
  const focus = hook();
  assert.equal(focus.results[0].line, 5);
  assert.equal(focus.knowledgeChanged, true);
  assert.equal(hook().knowledgeChanged, undefined);
  assert.deepEqual(reads, [file]);
  write("docs/a.md", `${text}\n## Limits\n`);
  assert.equal(hook(), null, "重复标题不可猜测原位置");
  assert.equal(currentSessionFocus(options), null);
});

test("稀有词只读相关文档和长文命中窗口，词页复用；显式链不读词页", (t) => {
  const { root, cache, write, query } = project(t, { routes: [{ id: "fixed", exclusive: true,
    when: { allOfAny: [["指定"]] }, read: ["docs/other.md"] }] });
  write("docs/指南.md", `# 文档 🧭\n## 甲\n${"filler ".repeat(1300)}\n## 乙\nneedleMarker needleMarker\n`);
  write("docs/other.md", "# Other\n## Unrelated\nunusedMarker\n");
  const built = buildIndex(root);
  const data = fs.readFileSync(cache);
  const manifest = JSON.parse(data);
  const doc = manifest.documents.find((d) => d.path === "docs/指南.md");
  const other = manifest.documents.find((d) => d !== doc);
  const base = data.indexOf('"pages":[') + '"pages":['.length;
  const at = ([offset, length]) => JSON.parse(data.subarray(base + offset, base + offset + length));
  const units = at(doc.detail).units;
  const reads = [];
  const read = fs.readSync;
  t.mock.method(fs, "readSync", (fd, buf, offset, length, position) => {
    if (position >= base && position < base + Number(manifest.pageBytes)) reads.push(position - base);
    return read(fd, buf, offset, length, position);
  });
  const result = query("needleMarker", true);
  assert.deepEqual(result.results, queryContext({ projectRoot: root, prompt: "needleMarker" }, built).results);
  assert.equal(result.results[0].line, 4);
  assert.equal(reads.length, 3, "一次词页、一次文档、一次章节");
  assert.ok(reads.includes(doc.detail[0]) && reads.includes(units[1][0]));
  assert.ok(!reads.includes(units[0][0]) && !reads.includes(other.detail[0]));
  reads.length = 0;
  assert.equal(query("指定", true).results[0].path, other.path);
  assert.deepEqual(reads, [other.detail[0]]);
  reads.length = 0;
  assert.deepEqual(query("absentMarker", true).results, []);
  assert.ok(reads.length <= 1);
});

test("页损坏时只读与 hook 不写入；普通查询只重读损坏的来源并修复倒排表", (t) => {
  const { root, cache, write, query, hook } = project(t);
  write("docs/a.md", "# Alpha\n## One\nneedleMarker\n");
  write("docs/b.md", "# Beta\n");
  buildIndex(root);
  const original = query("needleMarker", true).results;
  for (const kind of ["term", "document"]) {
    const data = fs.readFileSync(cache);
    const manifest = JSON.parse(data);
    const base = data.indexOf('"pages":[') + '"pages":['.length;
    const range = kind === "document" ? manifest.documents.find((d) => d.path === "docs/a.md").detail :
      manifest.buckets.find((r) => r && data.subarray(base + r[0], base + r[0] + r[1]).includes('"needlemarker"'));
    const pos = data.indexOf('"needlemarker"', base + range[0]);
    assert.ok(pos >= base + range[0] && pos < base + range[0] + range[1]);
    data[pos + 1] = 120; // Valid JSON, different token. Must not silently count as a miss.
    fs.writeFileSync(cache, data);
    assert.equal(query("needleMarker", true).localCoverage.verdict, "missing");
    assert.equal(hook("needleMarker").stale, true);
    assert.deepEqual(fs.readFileSync(cache), data);
    const repaired = query("needleMarker");
    assert.equal(repaired.stats.readCount, kind === "document" ? 1 : 0);
    assert.deepEqual(repaired.results, original);
    assert.deepEqual(query("needleMarker", true).results, original);
  }
});

test("索引原子替换不混读新旧页面；失败写入不破坏上一快照", (t) => {
  const { root, write, cache, query } = project(t);
  write("docs/a.md", "# oldMarker\n");
  buildIndex(root);
  const before = fs.readFileSync(cache);
  write("docs/a.md", "# newMarker\n## Added\nother\n");
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error("simulated write failure"); });
  assert.throws(() => buildIndex(root), /simulated write failure/);
  rename.mock.restore();
  assert.deepEqual(fs.readFileSync(cache), before);
  assert.deepEqual(fs.readdirSync(path.dirname(cache)), ["index.json"]);
  const read = fs.readSync;
  let switched = false;
  t.mock.method(fs, "readSync", (fd, buf, offset, length, position) => {
    const n = read(fd, buf, offset, length, position);
    if (!switched && position === 0 && buf.subarray(offset, offset + n).includes('"pageBytes"')) {
      switched = true;
      buildIndex(root);
    }
    return n;
  });
  assert.equal(query("oldMarker", true).results[0].heading, "oldMarker");
  assert.ok(switched);
  assert.equal(query("newMarker", true).results[0].heading, "newMarker");
  assert.deepEqual(query("oldMarker", true).results, []);
});

test("同名小节按父级区分，扩展分支保留两处，改源后重定位或撤销而不复用旧分数", (t) => {
  const { root, write, hook, options } = project(t);
  const content = "# API\n## Orders\n### Fields\norderMarker\n## Refunds\n### Fields\nrefundMarker\n";
  write("docs/spec.md", content);
  buildIndex(root);
  assert.equal(hook("orderMarker").results[0].line, 3);
  const next = updateSessionRoute({ ...options, prompt: "refundMarker" });
  assert.equal(next.status, "expanded");
  assert.deepEqual(hook().results.map((r) => r.line), [6, 3]);
  write("docs/spec.md", `\n\n${content}`);
  const relocated = hook();
  assert.deepEqual(relocated.results.map((r) => r.line), [8, 5]);
  for (const r of relocated.results) {
    assert.equal(r.match.sectionBM25F.line, r.line);
    assert.equal(r.match.sectionBM25F.score, null);
  }
  write("docs/spec.md", content.replace("Refunds", "Returns"));
  assert.deepEqual(hook().results.map((r) => r.line), [3]);
});

test("兼容快照按需补充目录信息；刷新超时不写半份索引也不恢复旧节点", (t) => {
  const { root, write, hook, query, cache } = project(t, { limits: { maxContextChars: 30 } });
  write("docs/a.md", "# originalMarker");
  buildIndex(root);
  const old = JSON.parse(fs.readFileSync(cache));
  delete old.watch;
  fs.writeFileSync(cache, JSON.stringify(old));
  query("originalMarker", true);
  assert.equal(JSON.parse(fs.readFileSync(cache)).watch, undefined);
  hook("originalMarker");
  const before = fs.readFileSync(cache, "utf8");
  assert.ok(JSON.parse(before).watch.length);
  write("docs/a.md", "# newMarker\n");
  const walk = fs.readdirSync;
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(fs, "readdirSync", (...args) => { now += 500; return walk(...args); });
  const stale = hook();
  assert.equal(stale.stale, true);
  assert.deepEqual(stale.results, []);
  assert.ok(formatContext(stale).length <= 30);
  assert.equal(fs.readFileSync(cache, "utf8"), before);
  assert.equal(query("newMarker").results[0].heading, "newMarker");
});

test("显式链忽略本地判据，配置改变后不复用旧锚点，错误配置不能伪装成超时", (t) => {
  const route = (name) => ({ routes: [{ id: "fixed", exclusive: true,
    when: { allOfAny: [["指定"]] }, read: [`docs/a.md#${name}`] }] });
  const { root, write, hook, configure, query } = project(t, route("Alpha"));
  write("docs/a.md", "# API\n## Alpha\n## Beta\n");
  buildIndex(root);
  const first = hook("指定");
  assert.equal(first.results[0].heading, "Alpha");
  assert.equal(first.localCoverage, undefined);
  configure(route("Beta"));
  assert.equal(hook(), null);
  assert.equal(query("指定").results[0].heading, "Beta");
  assert.equal(hook(), null);
  assert.equal(hook("指定").results[0].heading, "Beta");
  write(".atlas/config.json", "{}");
  assert.throws(() => hook(), /配置版本/);
});

test("去掉引用即撤销图节点；最后的真源删除后控制回复不触发语义查询", async (t) => {
  const { root, write, hook, options } = project(t);
  const file = write("docs/source.md", "# paymentStream\n[See details](other.md#details)\n");
  write("docs/other.md", "# Elsewhere\n## Details\n");
  buildIndex(root);
  assert.ok(hook("paymentStream").results.some((r) => r.match.graph));
  write("docs/source.md", "# paymentStream\n");
  assert.deepEqual(hook().results.map((r) => r.path), ["docs/source.md"]);
  fs.unlinkSync(file);
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
  const result = await queryHookContextWithEmbedding({ ...options, prompt: "继续",
    env: { ATLAS_HOME: root, ATLAS_EMBED_API_KEY: "fake", ATLAS_EMBED_ENABLED: "1" } });
  assert.equal(result, null);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(currentSessionFocus(options), null);
});

test("删除反向别名后撤销未改变的目标；没有章节定位的普通文件变更后失效", (t) => {
  const { root, write, hook } = project(t, { sources: [{ glob: "docs/**/*.md" }, { glob: "docs/**/*.yaml" }] });
  write("docs/guide.md", "# Guide\n[ledgerLookup](owner.md#balance)\n");
  write("docs/owner.md", "# Owner\n## Balance\n");
  write("docs/schema.yaml", "schemaOnly: value\n");
  buildIndex(root);
  const first = hook("ledgerLookup");
  assert.ok(first.results.some((r) => r.match.backlink === "docs/guide.md"));
  write("docs/guide.md", "# Guide\n[Other](owner.md#balance)\n");
  assert.deepEqual(hook().results.map((r) => r.path), ["docs/guide.md"]);
  write("docs/guide.md", "# Renamed\n");
  assert.equal(hook(), null);
  assert.equal(hook("schemaOnly").results[0].path, "docs/schema.yaml");
  write("docs/schema.yaml", "replacement: new value\n");
  assert.equal(hook(), null);
});

test("泛词、缺失符号、部分匹配和多解不锁定会话；手动查询保留候选和解释", (t) => {
  const { write, query, hook, options } = project(t);
  write("docs/a.md", "# 支持协议\n## 配置订单接口\nretryAfterMs\n");
  write("docs/b.md", "# 结算规则\n");
  write("docs/c.md", "# 结算规则\n");
  for (const [prompt, verdict] of [["是否支持量子纠缠协议？", "weak"], ["如何配置太空电梯订单接口？", "weak"],
    ["如何配置订单接口 unknownField？", "weak"], ["订单接口延迟？", "partial"],
    ["结算规则？", "ambiguous"], ["where is zyxwvu?", "uncovered"]]) {
    const context = query(prompt);
    assert.equal(context.localCoverage.verdict, verdict, prompt);
    assert.equal(context.results.length > 0, verdict !== "uncovered");
    const notice = hook(prompt);
    if (verdict === "partial" || verdict === "ambiguous") {
      assert.deepEqual(notice.results, context.results);
      assert.equal(notice.routeState.mode, "suggestions");
      assert.match(formatContext(notice), /未建立活动分支/);
    } else assert.deepEqual(notice.results, []);
    assert.match(formatContext(notice), /不证明答案/);
    assert.equal(currentSessionFocus(options), null);
  }
  assert.equal(hook(), null);
  const strong = hook("retryAfterMs");
  assert.equal(strong.localCoverage.verdict, "strong");
  for (const name of ["d", "e", "f"]) write(`docs/${name}.md`, "# 结算规则\n");
  const ambiguous = updateSessionRoute({ ...options, prompt: "结算规则？" });
  assert.equal(ambiguous.status, "no-match");
  assert.equal(ambiguous.context, null);
  assert.equal(ambiguous.suggestions.results.length, 3);
  assert.match(formatContext(ambiguous.suggestions), /多解[\s\S]*已有焦点不变/);
  assert.match(formatContext(ambiguous.suggestions), /无会话时加 --event ID/);
  const restored = hook("继续");
  assert.deepEqual(restored.results, strong.results);
  assert.match(formatContext(restored, { hook: true }), /并非本轮新匹配.*以澄清为准/);
  const clarified = hook("我指的是一个没有记录的结算主题");
  assert.notEqual(clarified?.routeState?.mode, "focus");
  assert.deepEqual(currentSessionFocus(options).results, strong.results);
  assert.equal(queryContext({ ...options, prompt: "结算规则", decisionIntent: "current" }).localCoverage, undefined);
});
