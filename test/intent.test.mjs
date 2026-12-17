import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildIndex, currentSessionFocus, formatContext, learn, queryContext, queryHookContext } from "../plugins/atlas/lib/core.mjs";

const owner = "spec/rules.md";
const prompt = "兰花的结算契约在哪里？";
const title = "Orchid Ledger";
const ref = (name) => `# ${name}\n[${title}](../${owner})：orchid ledger\n`;
const lead = (context) => context.results.find((item) => item.match?.intent);

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-intent-"));
  const previous = process.env.ATLAS_CACHE_DIR;
  process.env.ATLAS_CACHE_DIR = path.join(root, "cache");
  t.after(() => {
    if (previous === undefined) delete process.env.ATLAS_CACHE_DIR;
    else process.env.ATLAS_CACHE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  write(".atlas/config.json", JSON.stringify({ version: 1, limits: { maxResults: 3, maxRelated: 1 },
    sources: [{ glob: "docs/**/*.md", role: "canonical-doc", authority: 90 },
      { glob: "spec/**/*.md", role: "implementation-constraint", authority: 55 },
      { glob: "tasks/**/*.md", role: "task-intent", authority: 35 }] }));
  write("docs/main.md", "# 兰花的结算契约\n## 目录\n兰花的结算契约\n");
  for (let i = 0; i < 4; i++) write(`docs/d${i}.md`, `# 兰花结算契约\n## 场景${i}\n兰花结算契约\n`);
  write("docs/terms.md", "# Terms\n兰花（Orchid）\n结算（Ledger）\n");
  write(owner, `# ${title}\n## Unrelated\nLedger\n`);
  write("docs/a.md", ref("Alpha"));
  write("docs/b.md", ref("Beta"));
  write("tasks/draft.md", ref("Draft"));
  const options = { projectRoot: root, prompt, payload: { session_id: "joint" }, env: {} };
  const ask = (text = prompt) => queryContext({ ...options, prompt: text });
  return { root, write, options, ask };
}

test("联合线索只把已有词法候选补到第二位，保留首项、原分、覆盖度和文件级定位", (t) => {
  const { root, options } = project(t);
  const snap = buildIndex(root);
  const actual = queryContext(options, snap);
  const cached = queryContext({ ...options, cacheOnly: true });
  assert.deepEqual(cached.results, actual.results);
  snap.config.limits.maxRelated = 0;
  const base = queryContext(options, snap);
  assert.equal(lead(base), undefined);
  assert.ok(!base.results.some((item) => item.path === owner));
  assert.deepEqual(actual.localCoverage, base.localCoverage);
  assert.deepEqual(actual.results[0], base.results[0]);
  assert.equal(actual.results.length, 3);
  const item = actual.results[1];
  assert.equal(item.path, owner);
  assert.equal(item.line, 1);
  assert.equal(item.match.sectionBM25F.selected, false);
  assert.equal(item.match.intent.kind, "constraint");
  assert.deepEqual(item.match.intent.evidence, [{ word: "兰花", term: "orchid", basis: "alias" },
    { word: "结算", term: "ledger", basis: "alias" }]);
  assert.deepEqual(item.match.intent.sources, [{ source: "docs/a.md", line: 2 }, { source: "docs/b.md", line: 2 }]);
  assert.match(formatContext(cached), /联合线索.*待核实/);
  snap.config.limits.maxResults = 20;
  assert.equal(item.score, queryContext(options, snap).results.find((r) => r.path === owner).score);
  snap.config.limits.maxRelated = 1;
  assert.equal(queryContext(options, snap).results.filter((r) => r.path === owner).length, 1);
  snap.config.limits.maxResults = 1;
  assert.deepEqual(queryContext(options, snap).results, [base.results[0]]);
});

test("同源、复制品、任务链接、同分真源、近似同分的尾项均不触发替换", (t) => {
  const { write, ask } = project(t);
  assert.ok(lead(ask()));
  write("docs/b.md", ref("Alpha"));
  assert.equal(lead(ask()), undefined);
  write("docs/b.md", "# Other\n");
  write("docs/a.md", ref("Alpha") + ref("Alpha").replace("Ledger]", "Ledger Extra]"));
  assert.equal(lead(ask()), undefined);
  write("spec/other.md", `# ${title}\n`);
  for (const name of ["a", "b"]) write(`docs/${name}.md`, ref(name) + ref(name).replace(owner, "spec/other.md"));
  assert.equal(lead(ask()), undefined);
  write("spec/other.md", "# Different\n");
  assert.ok(lead(ask()));
  for (const name of ["one", "two"]) write(`docs/${name}.md`, "# 兰花的结算契约\n## 目录\n兰花的结算契约\n");
  assert.equal(lead(ask()), undefined);
});

test("主题、标识符、显式链、决策状态和回退经验不被联合线索绕过", (t) => {
  const { root, write, ask, options } = project(t);
  assert.ok(lead(ask()));
  for (const text of ["兰花的契约在哪？", "水仙兰花的结算契约在哪？", "兰花水仙结算契约在哪？",
    "兰花的结算契约 missingKey 在哪里？", "兰花的结算契约在哪？" + "x".repeat(512)]) assert.equal(lead(ask(text)), undefined, text);
  write("docs/ident.md", "# missingKey\n");
  assert.equal(lead(ask(`${prompt} missingKey`)), undefined);
  const snap = buildIndex(root);
  for (const decisionIntent of ["current", "history"]) assert.deepEqual(queryContext({ ...options, decisionIntent }, snap).results, []);
  snap.config.routes = [{ id: "fixed", when: { allOfAny: [["兰花"]] }, read: ["docs/d3.md"] }];
  const explicit = queryContext(options, snap);
  assert.equal(explicit.results[0].path, "docs/d3.md");
  assert.equal(lead(explicit), undefined);
  write("docs/fallback.md", "# receipt\n");
  write("docs/check.md", "# verify\nreceipt\n");
  buildIndex(root);
  const request = `${prompt} 流水`;
  assert.ok(lead(ask(request)));
  learn(root, { alias: "流水", term: "receipt", owner: "docs/fallback.md:1", evidence: "docs/check.md:2" });
  const learned = ask(request);
  assert.equal(lead(learned), undefined);
  assert.equal(learned.results[1].match.learning.status, "active");
});

test("跨语言重叠需要同节、三份不同内容和引用说明，不能覆盖显式术语", (t) => {
  const { root, write, ask } = project(t);
  write(owner, `# ${title}\n## Notes\n兰花\n`);
  write("docs/background.md", "# Background\n" + "## Storage\nOther notes\n".repeat(12));
  write("docs/terms.md", "# Terms\n");
  const sample = (i) => `# Sample ${i}\n## Flora\n兰花品类可见 orchid 记录\n## Finance\n结算周期参阅 ledger 清单\n`;
  for (const i of [1, 2, 3]) write(`docs/sample${i}.md`, sample(i));
  const hit = lead(ask());
  assert.deepEqual(hit?.match.intent.evidence, [
    { word: "兰花", term: "orchid", basis: "overlap", support: 4 }, // includes the target's heading + prose
    { word: "结算", term: "ledger", basis: "overlap", support: 3 }
  ]);
  assert.deepEqual(buildIndex(root).index.glossary, []);
  write("docs/sample3.md", sample(2));
  assert.equal(lead(ask()), undefined);
  write("docs/sample3.md", sample(3).replace("参阅 ledger", "参阅\n## Other\nledger"));
  assert.equal(lead(ask()), undefined);
  write("docs/sample3.md", sample(3));
  for (const name of ["a", "b"]) write(`docs/${name}.md`, ref(name).split("：")[0]);
  assert.equal(lead(ask()), undefined);
  write("docs/a.md", ref("Alpha"));
  assert.ok(lead(ask()));
  write("docs/terms.md", "# Terms\n结算（Payment）\n结算（Settlement）\n");
  assert.equal(lead(ask()), undefined);
});

test("大量不同英文标题不触发无界的共现读页，耗尽预算不拿部分比较作结论", (t) => {
  const { root, write, options } = project(t);
  write("docs/terms.md", "# Terms\n");
  const links = [];
  for (let i = 0; i < 8; i++) {
    const label = Array.from({ length: 12 }, (_, j) => `sample${i}x${j}`).join(" ");
    write(`spec/ref${i}.md`, `# ${label}\n## Other\n兰花\n`);
    links.push(`[${label}](../spec/ref${i}.md)`);
  }
  for (const name of ["a", "b"]) write(`docs/${name}.md`, `# ${name}\n${links.join("\n")}\n`);
  const snap = buildIndex(root);
  const lookup = t.mock.method(snap.index, "lookup");
  const result = queryContext(options, snap);
  const labels = lookup.mock.calls.filter(({ arguments: [term] }) => term.startsWith("sample"));
  assert.ok(labels.length > 50 && labels.length < 64);
  assert.equal(lead(result), undefined);
});

test("并列的两个主体不能拿偶然正文凑数；从属细项要求同一正文窗口", (t) => {
  const { write, ask } = project(t);
  write("docs/main.md", "# 兰花的库存与结算契约\n## 目录\n兰花的库存与结算契约\n");
  write(owner, "# Orchid\n## Notes\n兰花与结算 ledger\n");
  for (const name of ["a", "b"]) write(`docs/${name}.md`, ref(name).replace(title, "Orchid"));
  assert.equal(lead(ask("兰花与结算契约如何同步？")), undefined);
  const detail = "兰花的库存与结算契约在哪里？";
  assert.equal(lead(ask(detail))?.match.intent.evidence[1].basis, "body");
  write(owner, "# Orchid\n## Notes\n兰花\n## Other\n结算 ledger\n");
  assert.equal(lead(ask(detail)), undefined);
});

test("弱证据只能由主动查询查看，hook 不借联合线索建立分支", (t) => {
  const { ask, options } = project(t);
  const text = `${prompt}深海引力波观测？`;
  const result = ask(text);
  assert.ok(lead(result));
  assert.equal(result.localCoverage.verdict, "weak");
  assert.deepEqual(queryHookContext({ ...options, prompt: text }).results, []);
  assert.equal(currentSessionFocus(options), null);
});

test("会话恢复核对联合证据：同内容重建和任务变更保留，引用撤销后移除", (t) => {
  const { root, options, write } = project(t);
  buildIndex(root);
  const initial = queryHookContext(options);
  assert.equal(initial.localCoverage.verdict, "strong");
  assert.ok(lead(initial));
  write("tasks/draft.md", "# Draft\n");
  buildIndex(root);
  assert.deepEqual(lead(currentSessionFocus(options)), lead(initial));
  write("docs/b.md", "# Beta\n");
  buildIndex(root);
  const restored = currentSessionFocus(options);
  assert.equal(lead(restored), undefined);
  assert.equal(restored.results[0].path, initial.results[0].path);
});
