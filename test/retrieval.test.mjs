import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { buildIndex, diagnose, formatContext, queryContext, updateSessionRoute } from "../plugins/atlas/lib/core.mjs";

function withCache(callback) {
  const old = process.env.ATLAS_CACHE_DIR;
  process.env.ATLAS_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-retrieval-"));
  try {
    return callback();
  } finally {
    if (old === undefined) delete process.env.ATLAS_CACHE_DIR;
    else process.env.ATLAS_CACHE_DIR = old;
  }
}

function makeProject(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-proj-"));
  fs.mkdirSync(path.join(root, ".atlas"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".atlas", "config.json"),
    JSON.stringify(
      {
        version: 1,
        entrypoints: [],
        sources: [
          { glob: "docs/**/*.md", role: "canonical-doc", authority: 90 },
          { glob: ".trellis/spec/**/*.md", role: "implementation-constraint", authority: 55 },
          { glob: ".trellis/tasks/*/prd.md", role: "task-intent", authority: 35 }
        ],
        exclude: [],
        routes: [],
        limits: { maxResults: 6, maxRelated: 2, maxContextChars: 6000, maxBodyTerms: 12000 }
      },
      null,
      2
    ),
    "utf8"
  );
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return root;
}

test("围栏代码块内的井号注释不被当作标题", () => {
  const root = makeProject({
    "docs/guide.md": [
      "# 构建指南",
      "",
      "## 环境准备",
      "",
      "```bash",
      "# fails: 无效的目标发行版: 17",
      "mvn compile",
      "```",
      "",
      "## 后续步骤",
      "",
      "- 确认 JDK 版本。",
      ""
    ].join("\n")
  });
  const { index } = buildIndex(root);
  const document = index.documents.find((item) => item.path === "docs/guide.md");
  const titles = document.headings.map((heading) => heading.title);
  assert.equal(titles.includes("fails: 无效的目标发行版: 17"), false);
  assert.deepEqual(titles, ["构建指南", "环境准备", "后续步骤"]);
});

test("波浪号围栏同样被识别", () => {
  const root = makeProject({
    "docs/guide.md": "# 标题\n\n~~~\n# 不是标题\n~~~\n\n## 真标题\n\n- 内容行。\n"
  });
  const { index } = buildIndex(root);
  const document = index.documents.find((item) => item.path === "docs/guide.md");
  assert.deepEqual(document.headings.map((heading) => heading.title), ["标题", "真标题"]);
});

test("章节索引携带完整祖先标题链", () => {
  const root = makeProject({
    "docs/spec.md": [
      "# 质量指南",
      "",
      "## 必需模式",
      "",
      "### Scenario: 看板日快照接口",
      "",
      "#### 3. 契约",
      "",
      "- 快照版本为 v4，读取走日快照表。",
      "- 不得在读取路径上实时聚合。",
      ""
    ].join("\n")
  });
  const { index, } = buildIndex(root);
  const document = index.documents.find((item) => item.path === "docs/spec.md");
  const section = document.sections.find((item) => item.heading === "3. 契约");
  assert.ok(section, "应切出「3. 契约」章节");
  // 子章节标题在同级反复重名，必须靠祖先链获得区分度。
  assert.deepEqual(section.headingPath, ["质量指南", "必需模式", "Scenario: 看板日快照接口", "3. 契约"]);
  assert.ok(section.keyTerms.includes("看板"));
  assert.ok(section.keyTerms.includes("快照"));
});

test("章节命中时能定位到具体行区间", () => {
  const root = makeProject({
    "docs/spec.md": [
      "# 指南",
      "",
      "## 甲章节",
      "",
      "- 与查询无关的内容行一。",
      "- 与查询无关的内容行二。",
      "",
      "## 乙章节",
      "",
      "- 独特标识符 zebra_marker 在此定义。",
      "- 补充说明行。",
      ""
    ].join("\n")
  });
  const context = queryContext({ projectRoot: root, prompt: "zebra_marker 在哪里定义", forceRefresh: true });
  const hit = context.results.find((result) => result.path === "docs/spec.md");
  assert.ok(hit);
  assert.equal(hit.heading, "乙章节");
  assert.ok(hit.line > 1, "行号应指向章节而非文件开头");
});

test("超长章节命中尾部时，返回的窗口必须包含目标行而非开头 60 行", () => withCache(() => {
  const lines = ["# Manual", "## Details", ...Array(125).fill("padding"), "uniqueTailMarker"];
  const root = makeProject({ "docs/spec.md": lines.join("\n") });
  const hit = queryContext({ projectRoot: root, prompt: "uniqueTailMarker" }).results[0];
  assert.equal(hit.heading, "Details");
  assert.equal(hit.match.sectionBM25F.headingLine, 2);
  assert.ok(hit.line <= lines.length && hit.endLine === lines.length);
  assert.ok(hit.endLine - hit.line < 60);
}));

test("超长章节的结果行区间被截断", () => {
  const body = Array.from({ length: 200 }, (_, i) => `- 内容行 ${i}，用于撑起章节跨度。`).join("\n");
  const root = makeProject({
    "docs/spec.md": `# 指南\n\n## 长章节\n\n${body}\n`
  });
  const context = queryContext({ projectRoot: root, prompt: "内容行 撑起章节跨度", forceRefresh: true });
  const hit = context.results.find((result) => result.path === "docs/spec.md");
  assert.ok(hit);
  assert.ok(hit.endLine - hit.line + 1 <= 60, `跨度应受限，实际 ${hit.endLine - hit.line + 1}`);
});

test("任务工件不进入语义检索候选", () => {
  const root = makeProject({
    "docs/reference/orders.md": "# 订单接口\n\n订单同步的接口约定与字段说明。\n",
    ".trellis/tasks/current/prd.md": "# 订单接口同步\n\n订单接口同步订单接口同步订单接口同步。\n"
  });
  const context = queryContext({
    projectRoot: root,
    prompt: "订单接口同步订单接口同步订单接口同步",
    forceRefresh: true
  });
  const paths = context.results.map((result) => result.path);
  assert.equal(paths.includes(".trellis/tasks/current/prd.md"), false, "任务工件不应被语义检索召回");
  assert.ok(paths.includes("docs/reference/orders.md"));
});

test("结构化标识符的文档频率极低时仍能胜出", () => {
  const root = makeProject({
    "docs/reference/a.md": "# 甲文档\n\n字段 数据 接口 返回 使用 当前 业务 用户 展示 记录 类型 查询。\n",
    "docs/reference/b.md": "# 乙文档\n\n- 唯一标识符 unique_field_name 在此定义。\n"
  });
  const context = queryContext({ projectRoot: root, prompt: "字段 数据 接口 unique_field_name", forceRefresh: true });
  assert.equal(context.results[0].path, "docs/reference/b.md", "标识符命中应压过高频词堆叠");
});

test("索引缓存往返后 IDF 表仍可用", () => {
  const root = makeProject({
    "docs/reference/a.md": "# 甲\n\n甲文档的独有内容 alpha_token 在此。\n",
    "docs/reference/b.md": "# 乙\n\n乙文档的独有内容 beta_token 在此。\n"
  });
  withCache(() => {
    buildIndex(root);
    // 第二次查询走缓存读取路径，IDF 必须被还原为可用结构而非普通对象。
    const context = queryContext({ projectRoot: root, prompt: "beta_token 在哪里", cacheOnly: true });
    assert.equal(context.results[0].path, "docs/reference/b.md");
  });
});

test("刷新与缓存从倒排表推导相同 IDF 和分数，不依赖独立词权重副本或项目正文", () => withCache(() => {
  const root = makeProject({
    "docs/a.md": "# Alpha\n\ncommon common_marker special_token\n",
    "docs/b.md": "# Beta\n\ncommon common_marker\n",
    "docs/c.md": "# Gamma\n\ncommon common_marker\n"
  });
  const options = { projectRoot: root, prompt: "common common_marker special_token" };
  const fresh = queryContext({ ...options, forceRefresh: true });
  const cached = queryContext({ ...options, cacheOnly: true });
  assert.deepEqual(cached.results, fresh.results, "缓存不能改变词权重或章节定位");

  const stored = JSON.parse(fs.readFileSync(fresh.cachePath, "utf8"));
  const rows = new Map(stored.pages.filter(Array.isArray).flat());
  assert.deepEqual(rows.get("common")[0], [0, 1, 2]);
  assert.equal(rows.get("special_token")[0].length, 1);
  assert.equal(stored.idf.total, 3);
  fs.rmSync(path.join(root, "docs"), { recursive: true });
  const migrated = queryContext({ ...options, cacheOnly: true });
  assert.deepEqual(migrated.results, fresh.results);
}));


test("同名主题优先于长目录中的零散小标题，问句套话不能压过主题", () => withCache(() => {
  const root = makeProject({
    "docs/catalog.md": "# 文档目录\n\n## 缓存\n\n## 迁移\n\n## 如何执行，在哪里查看？\n" +
      Array.from({ length: 100 }, (_, i) => `\n## 其他项目 topic_${i}\n`).join(""),
    "docs/move.md": "# 缓存迁移\n\n## 执行\n\n先备份再切换。\n"
  });
  const result = queryContext({ projectRoot: root, prompt: "请问缓存迁移如何执行？", forceRefresh: true });
  assert.equal(result.results[0].path, "docs/move.md");
  assert.equal(result.results[0].heading, "执行");
  assert.deepEqual(queryContext({ projectRoot: root, prompt: "请问在哪里？" }).results, []);
}));

test("精确驼峰标识符胜过只匹配问题泛词的标题", () => withCache(() => {
  const root = makeProject({
    "docs/other.md": "# 字段\n\n通用约定。\n",
    "docs/api.md": "# 消息\n\n## 事件\n\n`retryAfterMs` 是等待时间。\n",
    "docs/third.md": "# 其他\n"
  });
  const result = queryContext({ projectRoot: root, prompt: "retryAfterMs 字段有哪些？", forceRefresh: true });
  assert.equal(result.results[0].path, "docs/api.md");
  assert.equal(result.results[0].heading, "事件");
}));


test("中文链接名、表格说明和锚点反查英文真源，改标签或删来源不残留", () => withCache(() => {
  const source = "docs/map.md", target = "docs/ledger.md";
  const row = "| [余额审计](ledger.md#nightly-check) | 日终校验 |";
  const root = makeProject({
    [source]: `# 索引\n\n${row}\n${row}\n`,
    [target]: "# Ledger\n\n## Nightly Check\n\nRun once per day.\n"
  });
  const query = (prompt) => queryContext({ projectRoot: root, prompt, cacheOnly: true }).results;
  const { index } = buildIndex(root);
  const owner = index.documents.find((doc) => doc.path === target);
  assert.equal(owner.backlinks.length, 1);
  assert.equal(owner.fields.aliases.tf["审计"], 1);
  for (const prompt of ["余额审计", "日终校验"]) {
    const [first] = query(prompt);
    assert.equal(first.path, target);
    assert.equal(first.match.backlink, source);
    assert.equal(first.line, 3);
    assert.equal(first.heading, "Nightly Check");
  }
  fs.writeFileSync(path.join(root, source), "[结转检查](ledger.md)：关账步骤\n");
  assert.equal(buildIndex(root).index.stats.reusedCount, 1);
  assert.deepEqual(query("余额审计"), []);
  assert.equal(query("关账步骤")[0].path, target);
  fs.unlinkSync(path.join(root, source));
  assert.equal(buildIndex(root).index.stats.readCount, 0);
  assert.deepEqual(query("关账步骤"), []);
}));

test("不从任务、示例代码、图片、越界路径或无效编码生成反向边", () => withCache(() => {
  const root = makeProject({
    "docs/guide.md": ["# Route", "```md", "[样例](target.md)", "```", "`[示例](target.md)`",
      "![图片](target.md)", "[外部](https://example.invalid/target.md)", "[错误](%ZZ)",
      "[错误](target.md#%ZZ)", "[越界](../../target.md)", "[自链](guide.md)",
      "[临时](../.trellis/tasks/current/prd.md)"].join("\n"),
    "docs/target.md": "# Target\n",
    ".trellis/tasks/current/prd.md": "[临时术语](../../../docs/target.md)\n样本（ExampleOnly）：草稿"
  });
  const { index } = buildIndex(root);
  assert.ok(index.documents.every((doc) => !doc.backlinks.length));
  assert.deepEqual(index.glossary, []);
  assert.deepEqual(queryContext({ projectRoot: root, prompt: "route" }).results.map((r) => r.path), ["docs/guide.md"]);
}));

test("双语定义双向扩展，不从围栏学习，也不在有歧义时猜译", () => withCache(() => {
  const root = makeProject({
    "docs/terms.md": "# Dictionary\n\n- 异步结算（DeferredBilling）：术语。\n~~~\n异步结算（OtherName）\n~~~\n",
    "docs/en.md": "# DeferredBilling\n",
    "docs/zh.md": "# 异步结算\n"
  });
  const query = (prompt) => queryContext({ projectRoot: root, prompt, cacheOnly: true }).results;
  buildIndex(root);
  assert.match(query("哪天异步结算").find((r) => r.path === "docs/en.md").reason, /异步结算→deferredbilling/);
  assert.ok(query("DeferredBilling").some((r) => r.path === "docs/zh.md"));
  fs.writeFileSync(path.join(root, "docs/second.md"), "# 异步结算 (OtherName)\n");
  assert.deepEqual(buildIndex(root).index.glossary, []);
  assert.ok(!query("异步结算").some((r) => r.path === "docs/en.md"));
  assert.ok(!query("DeferredBilling").some((r) => r.path === "docs/zh.md"));
}));

test("BM25F 词频饱和、等频长文降权、摘要命中，缓存往返不变", () => withCache(() => {
  const root = makeProject({
    "docs/one.md": "# Guide\n\nquartz\n",
    "docs/two.md": "# Guide\n\nquartz quartz\n",
    "docs/long.md": "# Guide\n\nquartz " + "filler ".repeat(400),
    "docs/summary.md": "# Guide\n\n> quartz\n"
  });
  const request = { projectRoot: root, prompt: "quartz" };
  const result = queryContext({ ...request, forceRefresh: true });
  const scores = Object.fromEntries(result.results.map(({ path, score }) => [path, score]));
  assert.ok(scores["docs/summary.md"] > scores["docs/two.md"]);
  assert.ok(scores["docs/two.md"] > scores["docs/one.md"]);
  assert.ok(scores["docs/two.md"] < scores["docs/one.md"] * 2);
  assert.ok(scores["docs/one.md"] > scores["docs/long.md"]);
  assert.deepEqual(queryContext({ ...request, cacheOnly: true }).results, result.results);
}));

test("正文达到预算后仍能定位末尾章节；旧索引只读查询不扫描，普通查询可升级", () => withCache(() => {
  const root = makeProject({ "docs/guide.md": "# Guide\n\nfirst second third\n\n## Tail\n\nlastUniqueSymbol\n" });
  const config = path.join(root, ".atlas/config.json");
  const data = JSON.parse(fs.readFileSync(config, "utf8"));
  data.limits.maxBodyTerms = 2;
  fs.writeFileSync(config, JSON.stringify(data));
  const { cachePath, index } = buildIndex(root);
  assert.equal(index.documents[0].fields.body.tf.lastuniquesymbol, undefined);
  const request = { projectRoot: root, prompt: "lastUniqueSymbol" };
  assert.equal(queryContext(request).results[0].line, 5);
  fs.writeFileSync(cachePath, JSON.stringify({ ...index, indexVersion: 8 }));
  assert.equal(diagnose(root).cachePresent, false);
  assert.deepEqual(queryContext({ ...request, cacheOnly: true }).results, []);
  assert.equal(JSON.parse(fs.readFileSync(cachePath)).indexVersion, 8);
  const upgraded = queryContext(request);
  assert.equal(upgraded.results[0].line, 5);
  assert.equal(upgraded.stats.readCount, 1);
  assert.equal(JSON.parse(fs.readFileSync(cachePath)).indexVersion, 9);
}));


test("倒排并集按原索引顺序打破平分，排除任务并区分同桶的不同词", () => withCache(() => {
  const root = makeProject({
    "docs/a.md": "# Manual\n## First\nquartz\n## Other\nnebula",
    "docs/b.md": "# Manual\n## First\nnebula\n## Other\nquartz",
    ".trellis/tasks/now/prd.md": "# taskMarker\nquartz nebula"
  });
  const built = buildIndex(root);
  const { index } = built;
  assert.equal(index.lookup("taskmarker"), undefined);
  assert.equal(index.lookup("quartz")[0].length, 2);
  for (const prompt of ["nebula quartz", "quartz nebula"]) {
    const request = { projectRoot: root, prompt, cacheOnly: true };
    const cached = queryContext(request).results;
    assert.deepEqual(cached, queryContext(request, built).results);
    assert.deepEqual(cached.map((r) => [r.path, r.line]), [["docs/a.md", 2], ["docs/b.md", 2]]);
  }
  const words = Array.from({ length: 1025 }, (_, i) => `token${i}`);
  fs.writeFileSync(path.join(root, "docs/c.md"), `# constructor\n## Keys\n${words.join(" ")}`);
  const next = buildIndex(root);
  const stored = JSON.parse(fs.readFileSync(next.cachePath));
  const collisions = stored.pages.filter(Array.isArray).map((page) => page.filter(([word]) => word.startsWith("token")))
    .find((page) => page.length > 1);
  const [[a], [b]] = collisions;
  fs.writeFileSync(path.join(root, "docs/c.md"), `# constructor\n## Keys\n${a}`);
  const search = (prompt) => queryContext({ projectRoot: root, prompt }).results;
  assert.equal(search(a)[0].path, "docs/c.md");
  assert.deepEqual(search(b), []);
  assert.equal(search("constructor")[0].path, "docs/c.md");
}));

test("章节 BM25F 在结果截断前提升同节命中；文档词频相同也能区分，文件只占一席", () => withCache(() => {
  const root = makeProject({
    "docs/aa.md": "# Manual\n## First\nquartz filler\n## Last\nnebula filler",
    "docs/zz.md": "# Manual\n## First\nfiller filler\n## Last\nnebula quartz"
  });
  const config = path.join(root, ".atlas/config.json");
  const raw = JSON.parse(fs.readFileSync(config));
  raw.limits.maxResults = 1;
  fs.writeFileSync(config, JSON.stringify(raw));
  const { index, cachePath } = buildIndex(root);
  assert.deepEqual(index.documents[0].fields.body.tf, index.documents[1].fields.body.tf);
  const request = { projectRoot: root, prompt: "quartz nebula", cacheOnly: true };
  const first = queryContext(request).results;
  assert.equal(first.length, 1);
  assert.equal(first[0].path, "docs/zz.md");
  assert.equal(first[0].line, 4);
  assert.equal(first[0].endLine, 5);
  assert.deepEqual(first[0].match.sectionBM25F.headingPath, ["Manual", "Last"]);
  assert.equal(first[0].match.sectionBM25F.selected, true);
  const stored = JSON.parse(fs.readFileSync(cachePath));
  assert.equal(stored.sectionIdf.total, 4);
  const rows = new Map(stored.pages.filter(Array.isArray).flat());
  assert.deepEqual(rows.get("quartz")[1], [0, 0, 1, 1]);
  assert.deepEqual(queryContext(request).results, first);
  assert.equal(buildIndex(root).index.stats.readCount, 0);
  assert.deepEqual(queryContext(request).results, first);
}));

test("章节 IDF 按节去重；父子正文不重叠，空壳、任务和仅祖先匹配不冒充章节", () => withCache(() => {
  const root = makeProject({
    "docs/spec.md": "# Manual\n## Parent\nintro\n### Details\nquartz quartz\n## Empty\n## Other\n### Details\nnebula",
    ".trellis/tasks/now/prd.md": "# Task\n## Details\nquartz nebula"
  });
  const { index } = buildIndex(root);
  const sections = index.documents.find((doc) => doc.path === "docs/spec.md").sections;
  assert.deepEqual(sections.map((s) => [s.line, s.endLine]), [[2, 3], [4, 5], [8, 9]]);
  assert.equal(sections[0].fields.body.tf.quartz, undefined);
  assert.equal(sections[1].fields.body.tf.quartz, 2);
  assert.equal(index.sectionIdf.total, 3);
  assert.equal(index.sectionIdf.idf.get("quartz"), Math.log1p(2.5 / 1.5));
  assert.equal(index.sectionIdf.idf.get("details"), Math.log1p(1.5 / 2.5));
  assert.equal(index.sectionIdf.averages.body, 4 / 3);
  const find = (prompt) => queryContext({ projectRoot: root, prompt }).results[0];
  assert.equal(find("Manual").match.sectionBM25F, undefined);
  assert.equal(find("Other Details").line, 8);
  const result = find("quartz");
  assert.equal(result.line, 4);
  assert.equal(result.match.sectionBM25F.score, Math.log1p(2.5 / 1.5) * 3 * 2 / (2 * 1.375 + 2));
  fs.writeFileSync(path.join(root, "docs/extra.md"), "# More\n## Another\nquartz");
  const next = buildIndex(root).index;
  assert.equal(next.stats.readCount, 1);
  assert.equal(next.sectionIdf.total, 4);
  assert.equal(next.sectionIdf.idf.get("quartz"), Math.log(2));
}));

test("章节按长度归一并饱和，短小节胜过冗长同频正文，祖先和本节标题参与同一次饱和", () => withCache(() => {
  const root = makeProject({ "docs/guide.md": `# Manual\n## Long\nquartz ${"filler ".repeat(200)}\n## Short\nquartz\n## Twice\nquartz quartz` });
  const request = { projectRoot: root, prompt: "quartz" };
  const hit = queryContext(request).results[0];
  assert.equal(hit.heading, "Twice");
  fs.writeFileSync(path.join(root, "docs/guide.md"), "# quartz\n## quartz\nquartz quartz");
  const result = queryContext(request).results[0];
  const tf = 4 + 0.8 + 2;
  const expected = Math.log1p(0.5 / 1.5) * 3 * tf / (2 + tf);
  assert.ok(Math.abs(result.match.sectionBM25F.score - expected) < 1e-10);
}));

test("相同锚点保留实际命中的章节行号", () => withCache(() => {
  const root = makeProject({
    "docs/api.md": "# API\n\n## Details\n\nfirstEntry\n\n## Details\n\nsecondEntry\n"
  });
  const [result] = queryContext({ projectRoot: root, prompt: "secondEntry", forceRefresh: true }).results;
  assert.equal(result.heading, "Details");
  assert.equal(result.line, 7);
}));

test("共现来自不同文件，保留证据、双向召回；增量删除、单篇重复和任务草稿不算票", () => withCache(() => {
  const row = "| 关账 | `closeLedger` |";
  const root = makeProject({
    "docs/a.md": `# Ledger\n\n${row}\n${row}`,
    "docs/b.md": "# Rules\n\n`closeLedger`：关账",
    "docs/owner.md": "# closeLedger",
    "docs/local.md": "# 关账",
    "docs/sample.md": `~~~md\n${row}\n~~~`,
    ".trellis/tasks/now/prd.md": row
  });
  const query = (prompt) => queryContext({ projectRoot: root, prompt, cacheOnly: true });
  const { index } = buildIndex(root);
  const pair = { name: "关账", term: "closeledger", support: 2,
    evidence: [{ path: "docs/a.md", line: 3 }, { path: "docs/b.md", line: 3 }] };
  assert.deepEqual(index.associations, [pair]);
  const context = query("关账");
  const result = context.results.find((r) => r.path === "docs/owner.md");
  assert.deepEqual(result.match.hints[0].evidence, pair.evidence);
  assert.equal(result.match.keyHits, 0);
  assert.match(formatContext(context, { hook: true }), /共现候选 关账≈closeledger/);
  assert.match(formatContext(context), /不证明同义/);
  assert.ok(query("closeLedger").results.some((r) => r.path === "docs/local.md"));
  assert.ok(!query("closeLedger_event").results.some((r) => r.path === "docs/local.md"));
  fs.unlinkSync(path.join(root, "docs/b.md"));
  const updated = buildIndex(root).index;
  assert.equal(updated.stats.readCount, 0);
  assert.deepEqual(updated.associations, []);
  assert.ok(!query("关账").results.some((r) => r.path === "docs/owner.md"));
}));

test("标题与链接可印证文件名；并列解释和冲突的正式定义都阻止猜译", () => withCache(() => {
  const root = makeProject({ "docs/ledger.md": "# 账簿", "docs/map.md": "[账簿](ledger.md)" });
  const pairs = () => buildIndex(root).index.associations;
  assert.equal(pairs()[0].term, "ledger");
  fs.writeFileSync(path.join(root, "docs/map.md"), "[账簿](ledger.md)\n[账簿](book.md)");
  fs.writeFileSync(path.join(root, "docs/book.md"), "# 账簿");
  assert.deepEqual(pairs(), []);
  fs.unlinkSync(path.join(root, "docs/book.md"));
  fs.writeFileSync(path.join(root, "docs/terms.md"), "账簿（OtherName）\n账簿（Conflict）");
  assert.deepEqual(pairs(), []);
}));

test("只提示唯一的近似术语，不改写已知标识符、不连跳、不把猜测作为 hook 置信依据", () => withCache(() => {
  const root = makeProject({
    "docs/dictionary.md": "# Terms\n\n异步结算（DeferredBilling）",
    "docs/en.md": "# DeferredBilling", "docs/zh.md": "# 异步结算",
    "docs/known.md": "# DeferredBillings"
  });
  buildIndex(root);
  const query = (prompt) => queryContext({ projectRoot: root, prompt, cacheOnly: true });
  const result = query("DeferredBiling");
  assert.match(result.results.find((r) => r.path === "docs/en.md").reason, /疑似拼写/);
  assert.ok(!result.results.some((r) => r.path === "docs/zh.md"));
  assert.equal(updateSessionRoute({ projectRoot: root, prompt: "DeferredBiling" }).status, "no-match");
  assert.ok(query("异步结蒜").results.some((r) => r.match.hints?.[0].term === "异步结算"));
  assert.ok(!query("异步结算吗").results.some((r) => r.match.hints?.some((hint) => hint.spelling)));
  assert.ok(!query("DeferredBillings").results.some((r) => r.match.hints));
  fs.writeFileSync(path.join(root, "docs/second.md"), "挂账操作（DeferredFiling）");
  buildIndex(root);
  assert.deepEqual(query("DeferredBiling").results, []);
}));

test("单一英文文件名与完整中文标签共现，不把标签拆成相互冲突的译名", () => withCache(() => {
  const root = makeProject({
    "docs/clearing.md": "# 异步结算",
    "docs/map.md": "[异步结算](clearing.md)",
    "docs/extra.md": "# Clearing"
  });
  const { index } = buildIndex(root);
  assert.deepEqual(index.associations.map((a) => a.name), ["异步结算"]);
  const query = (prompt) => queryContext({ projectRoot: root, prompt }).results;
  assert.ok(query("异步结算").some((r) => r.path === "docs/extra.md" && r.match.hints));
  assert.ok(!query("异步").some((r) => r.path === "docs/extra.md"));
}));

test("定位文件时用直接引用印证完整名称；普通业务问题、同名和精确符号不猜", () => withCache(() => {
  const root = makeProject({
    "docs/broad.md": "# Quartz ledger 账目文件\n\n[入口](quartz-ledger.md)\ncheckAmount",
    "docs/quartz-ledger.md": "# Records"
  });
  const query = (prompt) => queryContext({ projectRoot: root, prompt }).results;
  const evidence = (prompt) => query(prompt).find((r) => r.path === "docs/quartz-ledger.md").match.citations;
  assert.deepEqual(evidence("quartz ledger 账目文件在哪"), ["docs/broad.md"]);
  assert.equal(evidence("quartz ledger 账目如何入账"), undefined);
  assert.equal(evidence("quartz ledger 账目文件 checkAmount"), undefined);
  assert.equal(evidence("quartz_ledger_event 账目文件"), undefined);
  fs.mkdirSync(path.join(root, "docs/sub"));
  fs.writeFileSync(path.join(root, "docs/sub/quartz-ledger.md"), "# Records");
  buildIndex(root);
  assert.equal(evidence("quartz ledger 账目文件在哪"), undefined);
}));

test("单词文件名需要不同直接来源印证，重复引用不重复计票", () => withCache(() => {
  const root = makeProject({
    "docs/ref.md": "# Ledger 账目文件\n\n[入口](ledger.md) [再次引用](ledger.md)",
    "docs/ledger.md": "# Owner"
  });
  const query = () => queryContext({ projectRoot: root, prompt: "ledger 账目文件在哪" }).results
    .find((r) => r.path === "docs/ledger.md").match.citations;
  assert.equal(query(), undefined);
  fs.writeFileSync(path.join(root, "docs/second.md"), "# Ledger 账目文件\n\n[另一个入口](ledger.md)");
  buildIndex(root);
  assert.deepEqual(new Set(query()), new Set(["docs/ref.md", "docs/second.md"]));
}));

test("图谱从直接命中追溯双向引用、锚点与来源行，不递归、不从任务传播", () => withCache(() => {
  const root = makeProject({
    "docs/seed.md": "# Quartz\n\n[details](out.md#target)\n[details](out.md#target)",
    "docs/out.md": "# Spec\n\n## Target\n\n[other](far.md)",
    "docs/in.md": "# Guide\n\n[ref](seed.md)", "docs/far.md": "# Far",
    ".trellis/tasks/now/prd.md": "[ref](../../../docs/seed.md)"
  });
  const query = (decisionIntent) => queryContext({ projectRoot: root, prompt: "quartz", decisionIntent });
  const { results } = query();
  assert.deepEqual(results.map((r) => r.path), ["docs/seed.md", "docs/out.md", "docs/in.md"]);
  assert.equal(results[1].heading, "Target");
  assert.equal(results[1].match.graph.length, 1);
  assert.equal(results[2].match.graph[0].direction, "in");
  assert.equal(results[2].line, 3);
  for (const intent of ["current", "history"]) assert.deepEqual(query(intent).results, []);
  fs.writeFileSync(path.join(root, "docs/in.md"), "# Guide\n");
  buildIndex(root);
  assert.equal(query().results.length, 2);
}));

test("图谱满额时可补多来源共同指向的文档，保留首位、精确符号和显式链，遵守预算", () => withCache(() => {
  const root = makeProject({
    "docs/a.md": "# Quartz nebula\n[ref](hub.md)",
    "docs/b.md": "# Quartz\n[ref](hub.md)",
    "docs/c.md": "# Nebula", "docs/d.md": "# D\nquartz", "docs/hub.md": "# Hub"
  });
  const file = path.join(root, ".atlas/config.json");
  const cfg = JSON.parse(fs.readFileSync(file));
  cfg.limits.maxResults = 4;
  cfg.routes = [{ id: "manual", exclusive: true, when: { allOfAny: [["manual"]] }, read: ["docs/a.md"] }];
  function run(maxRelated, prompt = "quartz nebula") {
    cfg.limits.maxRelated = maxRelated;
    fs.writeFileSync(file, JSON.stringify(cfg));
    return queryContext({ projectRoot: root, prompt }).results;
  }
  const baseline = run(0);
  const results = run(1);
  assert.deepEqual(results.slice(0, 3), baseline.slice(0, 3));
  assert.equal(results.length, 4);
  assert.equal(results[3].path, "docs/hub.md");
  assert.equal(results[3].match.graph.length, 2);
  assert.deepEqual(run(2, "manual").map((r) => r.path), ["docs/a.md"]);
  fs.appendFileSync(path.join(root, "docs/a.md"), "\nlookupLedger");
  buildIndex(root);
  assert.deepEqual(run(2, "quartz nebula lookupLedger"), run(0, "quartz nebula lookupLedger"));
}));
