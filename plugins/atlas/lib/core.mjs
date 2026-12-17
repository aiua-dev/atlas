import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseDecisions, decisionReference, formatDecisionReference,
  validateDecisionIntent, matchesDecisionIntent, decisionConflictIssues } from "./decisions.mjs";

import { adjacentPair, learnAssociations, queryAssociations, namedOwner, graphNeighbors } from "./associations.mjs";
import { learningFeedback, manageLearning, matchLearning, trackMiss } from "./learning.mjs";
import { assessLocalCoverage, localNotice } from "./coverage.mjs";
import { candidatesFor, invert, readIndex, seedIndex, writeIndex } from "./postings.mjs";
import { queryIntent, supplement } from "./intent.mjs";

const CONFIG_RELATIVE_PATH = path.join(".atlas", "config.json");
// 索引结构变更时必须递增，否则旧缓存会按 size/mtime 复用出缺少新字段的文档对象。
const INDEX_VERSION = 9;
const DEFAULT_LIMITS = {
  maxResults: 6,
  maxRelated: 2,
  maxContextChars: 6000,
  maxBodyTerms: 12000
};

// 单条结果返回的最大行跨度。超过此值的章节从起始处截断，避免一次交出整份长章节。
const HEADING_SPAN_LIMIT = 60;

const DEFAULT_CONFIG = {
  version: 1,
  entrypoints: ["AGENTS.md", "CONTEXT.md", "README.md", "docs/README.md"],
  sources: [
    { glob: "docs/**/*.md", role: "canonical-doc", authority: 90 },
    { glob: "docs/**/*.yaml", role: "api-contract", authority: 95 },
    { glob: "docs/**/*.yml", role: "api-contract", authority: 95 },
    { glob: ".trellis/spec/**/*.md", role: "implementation-constraint", authority: 55 },
    { glob: ".trellis/tasks/*/prd.md", role: "task-intent", authority: 35 },
    { glob: ".trellis/tasks/*/design.md", role: "task-intent", authority: 35 },
    { glob: ".trellis/tasks/*/implement.md", role: "task-evidence", authority: 25 }
  ],
  exclude: [
    ".git/**",
    "node_modules/**",
    ".trellis/.runtime/**",
    ".trellis/tasks/archive/**"
  ],
  routes: [],
  limits: DEFAULT_LIMITS
};

function posixRelative(root, target) {
  return path.relative(root, target).split(path.sep).join("/");
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeJsonAtomic(file, value, indent = 2) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, indent)}\n`, "utf8");
  fs.renameSync(temp, file);
}

function normalizeText(value) {
  return String(value ?? "").normalize("NFKC").toLowerCase();
}

// 查询只需唯一词，索引保留实际词频。同一短词不能因同时是整体和拆词而重复计数。
function* tokens(value) {
  for (const [token] of normalizeText(value).matchAll(/[a-z0-9][a-z0-9_.:/-]*|\p{Script=Han}+/gu)) {
    if (/^\p{Script=Han}/u.test(token)) {
      if (token.length <= 16) yield token;
      for (let size = 2; size <= 3 && size < token.length; size++) {
        for (let i = 0; i <= token.length - size; i++) yield token.slice(i, i + size);
      }
    } else if (token.length >= 2) {
      yield token;
      for (const part of token.split(/[._:/-]+/)) {
        if (part !== token && part.length >= 2) yield part;
      }
    }
  }
}

function tokenize(value) {
  return [...new Set(tokens(value))];
}

function field(text, limit = Infinity) {
  const tf = Object.create(null);
  let size = 0, length = 0;
  for (const term of tokens(text)) {
    if (tf[term] === undefined) {
      if (size >= limit) continue;
      tf[term] = 0;
      size++;
    }
    tf[term]++;
    length++;
  }
  return { tf, length };
}

function globToRegExp(glob) {
  const source = String(glob).split(path.sep).join("/");
  let pattern = "^";
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (char === "*") {
      if (source[i + 1] === "*") {
        i += 1;
        if (source[i + 1] === "/") {
          i += 1;
          pattern += "(?:.*/)?";
        } else {
          pattern += ".*";
        }
      } else {
        pattern += "[^/]*";
      }
    } else if (char === "?") {
      pattern += "[^/]";
    } else {
      pattern += char.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
    }
  }
  return new RegExp(`${pattern}$`);
}

function staticGlobBase(glob) {
  const normalized = String(glob).split(path.sep).join("/");
  const wildcard = normalized.search(/[?*[]/);
  const prefix = wildcard < 0 ? normalized : normalized.slice(0, wildcard);
  const base = prefix.endsWith("/") ? prefix.slice(0, -1) : path.posix.dirname(prefix);
  return base === "." ? "" : base;
}

function mergeConfig(raw) {
  return {
    ...DEFAULT_CONFIG,
    ...raw,
    entrypoints: Array.isArray(raw.entrypoints) ? raw.entrypoints : DEFAULT_CONFIG.entrypoints,
    sources: Array.isArray(raw.sources) ? raw.sources : DEFAULT_CONFIG.sources,
    exclude: Array.isArray(raw.exclude) ? raw.exclude : DEFAULT_CONFIG.exclude,
    routes: Array.isArray(raw.routes) ? raw.routes : [],
    limits: { ...DEFAULT_LIMITS, ...(raw.limits ?? {}) }
  };
}

export function findProjectRoot(start = process.cwd()) {
  let current = path.resolve(start);
  if (fs.existsSync(current) && fs.statSync(current).isFile()) current = path.dirname(current);
  while (true) {
    if (fs.existsSync(path.join(current, CONFIG_RELATIVE_PATH))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function loadProject(projectRoot) {
  const root = path.resolve(projectRoot);
  const configPath = path.join(root, CONFIG_RELATIVE_PATH);
  if (!fs.existsSync(configPath)) {
    throw new Error(`未找到 Atlas 配置：${configPath}`);
  }
  const text = fs.readFileSync(configPath, "utf8");
  const raw = JSON.parse(text);
  if (raw.version !== 1) throw new Error(`不支持 Atlas 配置版本：${raw.version}`);
  // Feedback policy is evaluated per request, not an input to document revisions.
  const { feedback, ...routing } = raw;
  return { root, configPath, config: mergeConfig(raw), rawConfig: raw,
    configHash: sha256(JSON.stringify(routing)), legacyHash: sha256(text) };
}

export function cachePathFor(projectRoot) {
  const base = process.env.ATLAS_CACHE_DIR
    ? path.resolve(process.env.ATLAS_CACHE_DIR)
    : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "atlas");
  const key = sha256(fs.realpathSync(projectRoot)).slice(0, 20);
  return path.join(base, key, "index.json");
}

function sourceMatcher(config) {
  const sources = config.sources.map((source) => ({
    ...source,
    regex: globToRegExp(source.glob)
  }));
  return (relative) => {
    const source = sources.find((candidate) => candidate.regex.test(relative));
    if (source) return source;
    if (config.entrypoints.includes(relative)) {
      return { glob: relative, role: "knowledge-entrypoint", authority: 100 };
    }
    return null;
  };
}

function collectFiles(root, config, watch = new Map(), check = () => {}) {
  // Snapshot directories before enumeration, including absent roots and entrypoints.
  // A create/delete during enumeration then invalidates the next check, not the next build.
  function observe(absolute) {
    const key = posixRelative(root, absolute);
    const stat = fs.statSync(absolute, { throwIfNoEntry: false });
    watch.set(key, stat ? [stat.mtimeMs, stat.ctimeMs] : null);
    return stat;
  }
  const excluded = config.exclude.map(globToRegExp);
  const matchesSource = sourceMatcher(config);
  const files = new Map();
  const roots = new Set();

  for (const entry of config.entrypoints) {
    const absolute = path.join(root, entry);
    if (observe(absolute)?.isFile()) files.set(entry, matchesSource(entry));
  }
  for (const source of config.sources) {
    const base = staticGlobBase(source.glob);
    const absolute = path.join(root, base);
    const baseStat = observe(absolute);
    if (!baseStat) continue;
    if (baseStat.isFile()) {
      const relative = posixRelative(root, absolute);
      if (globToRegExp(source.glob).test(relative)) files.set(relative, source);
    } else {
      roots.add(absolute);
    }
  }

  function walk(directory) {
    check();
    observe(directory);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      check();
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(directory, entry.name);
      const relative = posixRelative(root, absolute);
      if (excluded.some((regex) => regex.test(relative) || regex.test(`${relative}/`))) continue;
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) {
        const source = matchesSource(relative);
        if (source) files.set(relative, source);
      }
    }
  }
  for (const directory of roots) walk(directory);
  return [...files.entries()].sort(([left], [right]) => left.localeCompare(right));
}

export function knowledgeSources(projectRoot) {
  const { root, config } = loadProject(projectRoot);
  return collectFiles(root, config).map(([file, source]) => ({ path: file, role: source.role }));
}

function slugifyHeading(value) {
  return normalizeText(value)
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{Letter}\p{Number}\p{Script=Han}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

/**
 * 判断一个词是否为「结构化标识符」。
 *
 * 下划线、点号、斜杠、驼峰这类形态在项目知识里指向具体的字段名、表名、
 * 接口路径与类型名。实测这类词的文档频率极低（`tabvisits`、
 * `registration_store_area`、`payment_status` 各自只出现在 1 个文档里），
 * 而自然语言碎片（`字段` 出现在 47% 的文档）几乎没有区分度。
 * 二者混在同一权重下打分，会让精确查询被高频碎片淹没。
 */
function isIdentifier(term) {
  if (term.length < 3) return false;
  if (/[_.:\/-]/.test(term) && /^[a-z0-9_.:\/-]+$/.test(term)) return true;
  if (/^[a-z]+[0-9]+$/.test(term)) return true;
  return false;
}

// [字段权重, 长度归一化系数 b]。短标题与维护者给出的别名比正文更集中。
const FIELDS = {
  name: [5, 0.2], title: [6, 0.25], summary: [3, 0.3], aliases: [5, 0.3],
  descriptions: [2, 0.5], headings: [2, 0.75], body: [0.4, 0.8], sections: [0.4, 0]
};

const SECTION_FIELDS = { heading: [4, 0.3], ancestors: [0.8, 0.4], body: [1, 0.75] };

function weightOf(idfTable, term) {
  // 未出现在语料中的词（新词、生僻标识符）给予高于平均的权重：
  // 它没被索引到是因为罕见，而不是因为不重要。
  const base = idfTable.idf.get(term) ?? 3;
  // 结构化标识符额外加成：它指向具体实体，命中即是强证据。
  return isIdentifier(term) ? base * 3 : base;
}
/**
 * 扫描 Markdown 标题，跳过围栏代码块内部的行。
 *
 * 代码块里的 `# 注释` 与 Markdown 标题同形。若不排除，一个 shell 注释会被
 * 当成 H1，其后数百行正文全部挂到它下面，标题层级随之失真，章节定位失效。
 * 同时支持 ```` ``` ```` 与 `~~~` 两种围栏，且按围栏字符与长度配对闭合。
 */
function scanMarkdown(lines, relative) {
  const headings = [];
  const links = [];
  const pairs = [], adjacent = [];
  let fence = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);

    if (fence) {
      // 只有同种字符且不短于开启围栏的行才能闭合。
      if (fenceMatch && fenceMatch[1][0] === fence.char && fenceMatch[1].length >= fence.length) {
        fence = null;
      }
      continue;
    }
    if (fenceMatch) {
      fence = { char: fenceMatch[1][0], length: fenceMatch[1].length };
      continue;
    }

    const match = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (match) headings.push({ level: match[1].length, title: match[2], line: index + 1 });
    if (line.includes("](")) collectLinks(line, relative, links, index + 1);
    const observation = adjacentPair(line, index + 1);
    if (observation) adjacent.push(observation);
    // 只认标题或定义行开头声明的「中文名（EnglishIdentifier）」；不从普通括注猜译。
    const pair = (match?.[2] ?? line).match(/^\s*(?:[-*]\s+)?(\p{Script=Han}{2,16})\s*[（(]`?([a-zA-Z][a-zA-Z0-9_-]{1,63})`?[）)]\s*(?:$|[：:])/u);
    if (pair) pairs.push([pair[1], normalizeText(pair[2])]);
  }
  return { headings: annotateHeadings(headings, lines.length), links, pairs, adjacent };
}

/**
 * 计算每个标题覆盖的行区间与所属章节路径。
 *
 * `endLine` 取下一个「级别不高于自己」的标题之前一行；没有后续标题时到文末。
 * `path` 记录从一级到当前的标题序列，用于把子章节挂到正确的父级下。
 */
function annotateHeadings(headings, totalLines) {
  const stack = [];
  for (let index = 0; index < headings.length; index += 1) {
    const current = headings[index];
    while (stack.length > 0 && stack[stack.length - 1].level >= current.level) stack.pop();
    current.path = stack.map((item) => item.title);
    stack.push(current);

    const next = headings.slice(index + 1).find((item) => item.level <= current.level);
    current.endLine = next ? next.line - 1 : totalLines;
    current.anchor = slugifyHeading(current.title);
  }
  return headings;
}

// 只接受本地行内链接。标签和紧邻的表格说明/冒号说明是目标的别名，
// 不把整段来源正文或自动推测的翻译传播给目标。
function collectLinks(line, relative, links, number) {
  const prose = line.replace(/(`+).*?\1/g, (span) => span.includes("](") ? " " : span);
  for (const match of prose.matchAll(/(?<![!\\])\[([^\[\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const [, label, href] = match;
    if (/^(?:[a-z]+:|#|\/)/i.test(href)) continue;
    const [pathname, anchor = ""] = href.split("#", 2);
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
      decodeURIComponent(anchor);
    } catch { continue; }
    // Resolve inside the logical tree: a path that exits and re-enters via
    // the owner's directory name must not change meaning under another root.
    if (path.isAbsolute(decoded)) continue;
    const target = path.posix.join(path.posix.dirname(relative), decoded.split(path.sep).join("/"));
    if (target === ".." || target.startsWith("../") || target === ".") continue;
    if (target === relative) continue;
    const tail = prose.slice(match.index + match[0].length);
    const description = tail.match(/^\s*(?:[：:]|\|)\s*([^|\[]{1,160})/u)?.[1] ?? "";
    links.push({ path: target, anchor, line: number, label: label.trim().slice(0, 120), description: description.trim() });
  }
}

// 反向边始终从本轮正向边重建：源改名、删除或改标签时，即使目标未改也要刷新。
function buildBacklinks(documents) {
  const owners = new Map();
  for (const doc of documents) {
    doc.backlinks = [];
    if (!isTaskArtifact(doc)) owners.set(doc.path, doc);
  }
  for (const source of owners.values()) {
    const seen = new Set();
    for (const { path: target, ...link } of source.links) {
      const owner = owners.get(target);
      if (!owner) continue;
      const key = JSON.stringify([target, link.anchor, link.label, link.description]);
      if (seen.has(key)) continue;
      seen.add(key);
      owner.backlinks.push({ source: source.path, ...link });
    }
  }
  for (const doc of owners.values()) {
    // 同一别名即使被大量目录重复引用，也只能贡献一份词频。
    const unique = (key) => [...new Set(doc.backlinks.map((link) => link[key]))].join("\n");
    doc.fields.aliases = field(unique("label"));
    doc.fields.descriptions = field(unique("description"));
  }
}

// 只保留项目中双向唯一的定义。歧义不展开，也不跨项目或沿多跳推导。
function glossary(documents) {
  const names = new Map();
  function add(key, value) {
    if (!names.has(key)) names.set(key, value);
    else if (names.get(key) !== value) names.set(key, null);
  }
  for (const doc of documents) {
    if (isTaskArtifact(doc)) continue;
    for (const [zh, symbol] of doc.pairs) {
      add(zh, symbol);
      add(symbol, zh);
    }
  }
  return [...names].filter(([name, other]) => other && names.get(other) === name);
}

// 章节只拥有本标题到下一标题之前的正文。祖先链提供语境，不重复收录子章节正文。
function sectionUnit(heading, parents, anchor, line, endLine, body) {
  const headingPath = [...parents, heading];
  const fields = { heading: field(heading), ancestors: field(parents.join("\n")), body: field(body, 4000) };
  return { heading, headingPath, anchor, line, endLine, fields,
    keyTerms: tokenize(headingPath.join("\n")) };
}

function sectionsFromHeadings(headings, lines, decisions) {
  const sections = [];
  for (const [i, h] of headings.entries()) {
    if (h.level < 2 || decisions.some((d) => h.line >= d.line && h.line <= d.endLine)) continue;
    const next = headings[i + 1]?.line ?? Infinity;
    const end = Math.min(h.endLine, next - 1);
    // 长章节按实际读取预算切窗，避免命中在末尾却只返回开头 60 行。
    for (let line = h.line; line <= end; line += HEADING_SPAN_LIMIT) {
      const last = Math.min(end, line + HEADING_SPAN_LIMIT - 1);
      const start = Math.max(h.line, line - 1);
      const body = lines.slice(start, last).map((text, j) => {
        const number = start + j + 1;
        return decisions.some((d) => number >= d.line && number <= d.endLine) ? "" : text;
      }).join("\n");
      if (!body.trim()) continue;
      const unit = sectionUnit(h.title, h.path, h.anchor, line, last, body);
      unit.headingLine = h.line;
      sections.push(unit);
    }
  }
  return sections;
}

function parseDocument(relative, source, text, stat, maxBodyTerms) {
  const isMarkdown = /\.md$/i.test(relative);
  const lines = text.split(/\r?\n/);
  const { headings, links, pairs, adjacent } = isMarkdown
    ? scanMarkdown(lines, relative) : { headings: [], links: [], pairs: [], adjacent: [] };
  // 约定式 Markdown 摘要：主标题后的第一段引用，仅取第一行。
  const lead = headings[0]?.level === 1
    ? lines.slice(headings[0].line, headings[0].line + 3).find((line) => line.trim()) : null;
  const summary = lead?.match(/^>\s+(.+)/)?.[1].slice(0, 240) ?? "";
  const title = headings.find((heading) => heading.level === 1)?.title || path.basename(relative);

  const knowledge = isMarkdown ? parseDecisions(text) : { decisions: [], issues: [] };
  knowledge.issues.push(...decisionConflictIssues(knowledge.decisions));
  const searchable = isMarkdown && !isTaskArtifact(source);
  const sections = searchable ? sectionsFromHeadings(headings, lines, knowledge.decisions) : [];
  for (const item of searchable ? knowledge.decisions : []) {
    const unit = sectionUnit(item.title, [title], `atlas-decision:${item.id}`, item.line, item.endLine,
      [item.claim, item.reason, item.evidence, item.revisit].filter(Boolean).join("\n"));
    unit.fields.heading = field(`${item.title}\n${item.id}\n${item.topic ?? ""}`);
    unit.keyTerms = tokenize(`${title}\n${item.title}\n${item.id}\n${item.topic ?? ""}`);
    sections.push(unit);
  }
  const body = field(text, maxBodyTerms);
  const headingField = field(headings.filter((h) => h.level > 1).map((h) => h.title).join("\n"));
  // 章节有独立预算。保留超出全文上限的词和章节专有标签，但不重复计算嵌套章节的词频。
  const extra = Object.create(null);
  for (const section of sections) {
    for (const term of [...section.keyTerms, ...Object.keys(section.fields.body.tf)]) {
      if (!body.tf[term] && !headingField.tf[term]) extra[term] = 1;
    }
  }
  return {
    path: relative,
    role: source.role || "reference",
    authority: Number(source.authority ?? 50),
    sourceGlob: source.glob,
    title,
    headings,
    sections,
    ...(knowledge.decisions.length ? { decisions: knowledge.decisions.map(decisionReference) } : {}),
    ...(knowledge.issues.length ? { knowledgeIssues: knowledge.issues } : {}),
    links, pairs, adjacent,
    fields: {
      name: field(`${relative}\n${path.parse(relative).name}`),
      title: field(title), summary: field(summary),
      headings: headingField, body,
      sections: { tf: extra, length: Object.keys(extra).length }
    },
    size: stat.size,
    mtimeMs: stat.mtimeMs
  };
}

function compatibleIndex(index, project, version = INDEX_VERSION) {
  return index.indexVersion === version && index.realRoot === fs.realpathSync(project.root) &&
    (index.configHash === project.configHash || index.configHash === project.legacyHash);
}

// Kettu can link the shared .atlas directory and knowledge trees into a new
// workspace. Config equality alone is not proof: every watched directory,
// missing entrypoint and document must still refer to the same live source.
function seedLinkedWorkspace(project, cachePath, check) {
  const dir = path.dirname(project.configPath);
  let fd;
  try {
    if (!fs.lstatSync(dir).isSymbolicLink()) return;
    const shared = fs.realpathSync(dir);
    if (path.basename(shared) !== ".atlas") return;
    const owner = path.dirname(shared);
    const donor = cachePathFor(owner);
    if (donor === cachePath) return;
    fd = fs.openSync(donor, "r");
    const index = readIndex(fd);
    if (!index?.pagesHash || !index.watch?.length || !compatibleIndex(index, { ...project, root: owner })) return;
    const watched = new Map(index.watch);
    const required = [...project.config.entrypoints, ...project.config.sources.map(s => staticGlobBase(s.glob))];
    if (!required.every(file => watched.has(posixRelative(owner, path.join(owner, file))))) return;
    function sharedSource(file, stamp, size) {
      check();
      if (path.isAbsolute(file) || file.split(/[\\/]/).includes("..")) return false;
      const from = path.join(owner, file), to = path.join(project.root, file);
      const stat = fs.statSync(to, { throwIfNoEntry: false });
      if (!stamp) return !stat && !fs.existsSync(from);
      return stat && stat.mtimeMs === stamp[0] && stat.ctimeMs === stamp[1] &&
        (size === undefined || stat.size === size) && fs.realpathSync.native(to) === fs.realpathSync.native(from);
    }
    if (!index.watch.every(([file, stamp]) => sharedSource(file, stamp)) ||
        !index.documents.every((doc) => sharedSource(doc.path, [doc.mtimeMs, doc.ctimeMs], doc.size))) return;
    seedIndex(fd, cachePath, project.root, check);
  } catch { /* Optional fast path: keep normal missing-index behavior. */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function buildIndex(projectRoot) {
  const project = loadProject(projectRoot);
  const { configHash } = project;
  const cachePath = cachePathFor(project.root);
  return withCacheFile(cachePath, (parsed) => {
    // v7/v8 supply revision identities only; reparse before retaining a vote.
    const previous = parsed && [INDEX_VERSION, 8, 7].some((v) => compatibleIndex(parsed, project, v))
      ? parsed : null;
    return rebuildIndex(project, configHash, cachePath, previous);
  });
}

function rebuildIndex(project, configHash, cachePath, previous, check = () => {}) {
  const watch = new Map();
  const previousByPath = new Map((previous?.documents ?? []).map((document) => [document.path, document]));
  const documents = [];
  let readCount = 0;
  let reusedCount = 0;
  for (const [relative, source] of collectFiles(project.root, project.config, watch, check)) {
    check();
    const absolute = path.join(project.root, relative);
    const stat = fs.statSync(absolute);
    const old = previousByPath.get(relative);
    if (
      previous?.indexVersion === INDEX_VERSION && (previous.pagesHash || !old?.links?.length) &&
      old?.revision && old.size === stat.size &&
      old.mtimeMs === stat.mtimeMs && old.ctimeMs === stat.ctimeMs &&
      old.role === (source.role || "reference") && old.authority === Number(source.authority ?? 50)
    ) {
      try {
        documents.push({ ...old, sections: [...old.sections] }); // Detach all reused pages before closing the old file.
        reusedCount += 1;
        continue;
      } catch (error) {
        if (error.code !== "ATLAS_PAGE") throw error; // Reparse damaged pages only.
      }
    }
    const text = fs.readFileSync(absolute, "utf8");
    const doc = parseDocument(relative, source, text, stat, project.config.limits.maxBodyTerms);
    doc.ctimeMs = stat.ctimeMs;
    doc.contentHash = sha256(text);
    // Preserve verification across a touch, but never resurrect an old vote on A → B → A.
    doc.revision = old?.revision && old.contentHash === doc.contentHash ? old.revision : crypto.randomUUID();
    documents.push(doc);
    readCount += 1;
  }
  check();
  buildBacklinks(documents);
  const index = {
    watch: [...watch],
    indexVersion: INDEX_VERSION,
    root: project.root,
    realRoot: fs.realpathSync(project.root),
    configHash,
    scannedAt: new Date().toISOString(),
    scannedAtMs: Date.now(),
    stats: { documents: documents.length, readCount, reusedCount },
    glossary: glossary(documents),
    associations: learnAssociations(documents.filter((doc) => !isTaskArtifact(doc))),
    ...invert(documents, isTaskArtifact),
    documents
  };
  check();
  writeIndex(cachePath, index);
  return { index, cachePath, config: project.config };
}

// A writer can replace index.json during a query. The manifest and all its
// lazy pages must use the same open file, including across async embedding calls.
function withCacheFile(file, use) {
  let fd, index;
  try {
    fd = fs.openSync(file, "r");
    index = readIndex(fd);
  } catch { /* Treat an unreadable manifest like a missing cache. */ }
  if (fd === undefined) return use(null);
  const close = () => fs.closeSync(fd);
  let value;
  try { value = use(index); }
  catch (error) { close(); throw error; }
  if (value instanceof Promise) return value.finally(close);
  close();
  return value;
}

function refreshBudget(hook) {
  const deadline = hook ? performance.now() + 400 : Infinity;
  return () => {
    if (performance.now() > deadline) throw new Error("增量更新超时");
  };
}

// A missing watch list is restored once by a writable lookup.
// A hook has a cooperative budget: never publish a partial snapshot on timeout.
function refreshIfChanged(project, cachePath, previous, check) {
  const changed = (relative, stamp, size) => {
    check();
    const stat = fs.statSync(path.join(project.root, relative), { throwIfNoEntry: false });
    if (!stat || !stamp) return Boolean(stat) !== Boolean(stamp);
    return stat.mtimeMs !== stamp[0] || stat.ctimeMs !== stamp[1] || (size !== undefined && stat.size !== size);
  };
  if (!previous.watch || previous.watch.some(([file, stamp]) => changed(file, stamp)) ||
      previous.documents.some((doc) => changed(doc.path, [doc.mtimeMs, doc.ctimeMs], doc.size))) {
    return rebuildIndex(project, project.configHash, cachePath, previous, check);
  }
  return { index: previous, cachePath, config: project.config };
}

function withIndex(projectRoot, { forceRefresh, cacheOnly, hook }, use) {
  if (forceRefresh) return use(buildIndex(projectRoot));
  const project = loadProject(projectRoot);
  const cachePath = cachePathFor(project.root);
  const missing = { index: { indexVersion: INDEX_VERSION, root: project.root, configHash: null,
    scannedAt: null, scannedAtMs: null, stats: { documents: 0, readCount: 0, reusedCount: 0 }, documents: [] },
    cachePath, config: project.config };
  const stale = { stale: true, config: project.config };
  const check = refreshBudget(hook);
  if (!cacheOnly && !fs.existsSync(cachePath)) seedLinkedWorkspace(project, cachePath, check);
  return withCacheFile(cachePath, (index) => {
    if (!index || !compatibleIndex(index, project)) return use(cacheOnly || hook ? missing : buildIndex(project.root));
    index.root = project.root;
    let current;
    try {
      current = cacheOnly ? { index, cachePath, config: project.config } : refreshIfChanged(project, cachePath, index, check);
    } catch (error) {
      if (!hook) throw error;
      return use(stale);
    }
    const recover = (error) => {
      if (error.code !== "ATLAS_PAGE") throw error;
      return use(hook ? stale : cacheOnly ? missing : buildIndex(project.root));
    };
    try {
      const result = use(current);
      return result instanceof Promise ? result.catch(recover) : result;
    } catch (error) { return recover(error); }
  });
}

// Global section statistics can change even when both referring files remain.
function intentRevision(index) {
  return sha256(JSON.stringify([index.configHash, index.documents.filter((doc) => !isTaskArtifact(doc))
    .map((doc) => [doc.path, doc.revision])]));
}

function learningOwners(index) {
  return new Map(index.documents.filter((doc) => !isTaskArtifact(doc) && doc.revision && !doc.knowledgeIssues?.length)
    .map((doc) => [doc.path, doc]));
}

export function learn(projectRoot, options) {
  return withIndex(projectRoot, { cacheOnly: true }, ({ index, cachePath }) => {
    if (!index.configHash) throw new Error("学习需要当前项目的有效索引，请先运行 atlas index .");
    const sessionKey = options.report ? resolveHookSessionKey(options.payload, options.env) : null;
    return manageLearning(cachePath, index, learningOwners(index), options, sessionKey);
  });
}

function routeMatches(route, prompt) {
  const groups = route.when?.allOfAny;
  if (!Array.isArray(groups) || groups.length === 0) return false;
  const normalized = normalizeText(prompt);
  return groups.every((group) => Array.isArray(group) && group.some((term) => normalized.includes(normalizeText(term))));
}

function resolveHeading(document, requested) {
  if (requested?.startsWith("atlas-decision:")) {
    const id = requested.slice("atlas-decision:".length);
    const decision = document.decisions?.find((item) => item.id === id);
    if (decision) return { heading: decision.title, line: decision.line, endLine: decision.endLine, decisionId: id };
  }
  if (!requested) {
    const first = document.headings.find((heading) => heading.level === 1);
    return {
      heading: first?.title ?? "",
      line: first?.line ?? 1,
      endLine: Math.min(40, first?.endLine ?? 40)
    };
  }
  const decoded = decodeURIComponent(requested);
  const normalized = slugifyHeading(decoded);
  const heading = document.headings.find((candidate) =>
    candidate.anchor === normalized || normalizeText(candidate.title) === normalizeText(decoded)
  );
  if (heading) {
    // 单次返回的行区间不宜过长：一个 229 行的章节若整段交出，既挤占预算
    // 又淹没了真正相关的那几行。超出上限时从章节起始处截断，由调用方按需再读。
    const span = heading.endLine - heading.line + 1;
    return {
      heading: heading.title,
      line: heading.line,
      endLine: span > HEADING_SPAN_LIMIT ? heading.line + HEADING_SPAN_LIMIT - 1 : heading.endLine
    };
  }
  return { heading: decoded, line: 1, endLine: Math.min(40, document.headings[0]?.endLine ?? 40) };
}

function resultFromDocument(document, reason, score, anchor = "", match = null) {
  return {
    path: document.path,
    ...(document.contentHash ? { revision: document.contentHash } : {}),
    role: document.role,
    authority: document.authority,
    score,
    reason,
    ...(document.decisions?.length ? { decisions: document.decisions } : {}),
    ...(document.knowledgeIssues?.length ? { knowledgeIssues: document.knowledgeIssues } : {}),
    ...(document.decisions?.length || document.knowledgeIssues?.length ? { knowledgeAnchor: anchor } : {}),
    ...(match ? { match } : {}),
    ...resolveHeading(document, anchor)
  };
}

/**
 * 档位到排序系数的映射。
 *
 * 用乘法而非加法把权威折算进排序：权威仍然影响名次，但由内容相关性主导，
 * 不再像「tier 作第一排序键」那样让低档文档无论多相关都无法晋升。
 */
function tierWeight(tier) {
  return 1 + tier * 0.10;
}

/**
 * 任务工件不参与语义检索的候选竞争。
 *
 * 任务目录下的 prd.md / design.md / implement.md 是过程材料，其标题与需求
 * 描述往往直接来自用户的同一句话，词面得分天然高出知识文档一个数量级
 * （实测 96.14 对 8.89）。任何系数压制都只是缩小差距，不改变它挤掉真源的结果。
 *
 * 真正的解法是在候选阶段排除：这些材料本就应由显式路由按配置顺序提供，
 * 或由 Trellis 的状态机制注入，而不该靠词面相似度被「搜到」。
 */
function isTaskArtifact(document) {
  return ["task-intent", "task-evidence", "task-design"].includes(document.role);
}

function semanticTier(document) {
  if (["canonical-doc", "api-contract", "runbook", "adr"].includes(document.role)) return 5;
  if (document.role === "knowledge-entrypoint") return 4;
  if (document.role === "implementation-constraint") return 3;
  // 任务工件已在候选阶段排除，此处保留档位定义以维持显式路由的可读性。
  if (["task-intent", "task-evidence", "task-design"].includes(document.role)) return 1;
  return 2;
}

// Intent is chosen by the agent from the full task, never inferred from a short reply.
// Select decision units before limiting results so old content cannot win via its file.
function rankDecisions(index, prompt, intent, { includeUnmatched = false } = {}) {
  const terms = tokenize(prompt);
  const idf = index.idf ?? { idf: new Map(), total: index.documents.length };
  const ranked = [];
  for (const document of index.documents) {
    if (isTaskArtifact(document) || document.knowledgeIssues?.length) continue;
    for (const decision of document.decisions ?? []) {
      if (!matchesDecisionIntent(decision, intent)) continue;
      const section = document.sections.find((item) => item.anchor === `atlas-decision:${decision.id}`);
      if (!section) continue;
      const keys = new Set(section.keyTerms);
      const body = section.fields.body.tf;
      let keyHits = 0, bodyHits = 0, score = 0;
      for (const term of terms) {
        if (keys.has(term)) { keyHits += 1; score += weightOf(idf, term) * 4.5; }
        else if (Object.hasOwn(body, term)) { bodyHits += 1; score += weightOf(idf, term) * 1.4; }
      }
      if (!includeUnmatched && keyHits + bodyHits === 0) continue;
      ranked.push(resultFromDocument(document, `决策意图 ${intent}`, score,
        section.anchor, { type: "decision", keyHits, bodyHits }));
    }
  }
  return ranked.sort((a, b) => b.score - a.score || b.authority - a.authority ||
    a.path.localeCompare(b.path) || a.line - b.line);
}

// 问句中的套话不应因在项目文档中罕见而取得高 IDF，也不要跨它们生成 n-gram。
function queryTerms(prompt, index) {
  const cleaned = normalizeText(prompt).replace(/在哪里|在哪儿|在哪|哪个|哪些|有什么|为什么|什么|怎样|怎么|如何|是否|请问|一个/gu, " ");
  const idf = index.idf ?? { idf: new Map(), total: index.documents.length };
  // 索引归一化后无法区分普通单词与驼峰符号，先从原始查询识别完整标识符。
  const symbols = new Set();
  for (const [word] of String(prompt ?? "").matchAll(/[a-zA-Z][a-zA-Z0-9]*/g)) {
    if (/[a-z][A-Z]/.test(word)) symbols.add(word.toLowerCase());
  }
  const terms = tokenize(cleaned).map((term) => {
    const weight = weightOf(idf, term);
    // 降低跨助词片段的权重，但保留“目的”“的确”等词作为召回证据。
    const camel = symbols.has(term);
    const factor = camel ? 3 : term.includes("的") ? 0.1 : 1;
    return { term, weight: weight * factor, symbol: camel || isIdentifier(term) };
  });
  const literal = new Set(terms.map(({ term }) => term));
  for (const [name, alias] of index.glossary ?? []) {
    const present = literal.has(name) || (/^\p{Script=Han}/u.test(name) && cleaned.includes(name));
    if (!present || literal.has(alias)) continue;
    terms.push({ term: alias, weight: weightOf(idf, alias) * 0.6, via: name });
  }
  for (const hint of queryAssociations(cleaned, literal, index)) {
    const { term, via } = hint;
    if (!idf.idf.has(term) || terms.some((item) => item.term === term)) continue;
    // 两端都常见时（如“服务”和 service），只保留微弱的召回信号。
    const specificity = Math.max(idf.idf.get(term), idf.idf.get(via) ?? 0);
    const factor = hint.spelling ? 0.45 : 0.3 * Math.min(1, specificity ** 2 / 2);
    terms.push({ term, via, hint, weight: idf.idf.get(term) * factor });
  }
  // 保留查询侧的符号、助词和扩展权重，章节 IDF 则按独立语料重算。
  const sectionTerms = terms.filter(({ term }) => index.sectionIdf?.idf.has(term)).map((item) => ({
    ...item, weight: item.weight * index.sectionIdf.idf.get(item.term) / (idf.idf.get(item.term) ?? 3)
  }));
  return { terms, sectionTerms, cleaned };
}

// BM25F：先合并各字段的归一化词频，再对每个词做一次饱和，避免重复堆词。
function scoreFields(unit, terms, averages, weights) {
  const k1 = 2;
  const fields = Object.entries(weights).map(([key, [weight, b]]) => {
    const { tf, length } = unit.fields[key];
    return { key, tf, scale: weight / (1 - b + b * length / (averages[key] || 1)) };
  });
  let score = 0, keyHits = 0, bodyHits = 0, localHits = 0;
  const matched = [];
  for (const entry of terms) {
    const { term, weight, symbol } = entry;
    let tf = 0, keyHit = false, local = false;
    for (const field of fields) {
      if (!Object.hasOwn(field.tf, term)) continue;
      if (field.key !== "ancestors") local = true;
      const body = field.key === "body" || field.key === "sections";
      tf += field.tf[term] * field.scale * (body && symbol ? 4 : 1);
      if (!body) keyHit = true;
    }
    if (!tf) continue;
    score += weight * (k1 + 1) * tf / (k1 + tf);
    // 共现和拼写候选不能为自动 hook 凑够独立命中数。
    if (!entry.hint) {
      if (keyHit) keyHits++;
      else bodyHits++;
    }
    matched.push(entry);
    if (local) localHits++;
  }
  return localHits ? { score, keyHits, bodyHits, matched } : null;
}

function rankDocument(document, sections, terms, sectionTerms, index) {
  const doc = scoreFields(document, terms, index.idf.averages, FIELDS);
  if (!doc) return null; // 文档字段包含章节词表的并集，不依赖文档排名截断。
  let best = null;
  for (const id of sections) {
    const unit = document.sections[id];
    const hit = scoreFields(unit, sectionTerms, index.sectionIdf.averages, SECTION_FIELDS);
    if (hit && (!best || hit.score > best.score)) best = { ...hit, unit };
  }
  // 每个文件只让最佳章节参与一次，避免相似小节堆叠。两套 IDF 尺度不同，限制加成。
  const boost = best && document.role !== "knowledge-entrypoint"
    ? Math.min(doc.score, best.score * (doc.keyHits ? 0.25 : 0.125)) : 0;
  const documentScore = doc.score * (1 + document.authority / 500);
  const score = documentScore + boost * (1 + document.authority / 500);
  return { ...doc, document, score, documentScore, best, tier: semanticTier(document) };
}

// 只有入选文档才需要比较反向链接锚点与直接命中的章节。
function locateMatch({ document, matched, best: ranked }) {
  let best = 0, backlink = null;
  for (const link of document.backlinks) {
    const aliases = new Set(tokenize(`${link.label}\n${link.description}`));
    const strength = matched.reduce((sum, { term, weight }) => sum + (aliases.has(term) ? weight : 0), 0);
    if (strength > best || (strength > 0 && strength === best && link.anchor && !backlink?.anchor)) {
      best = strength;
      backlink = link;
    }
  }
  const target = backlink?.anchor && slugifyHeading(decodeURIComponent(backlink.anchor));
  const linked = target && document.headings.find((item) => item.anchor === target);
  // 单个泛词指向的反向锚点不应覆盖更强的本文章节命中。
  const section = linked && (!ranked || best * 3 >= ranked.score) ? linked : ranked?.unit;
  return { section, backlink };
}

export function queryContext(options, snapshot) {
  const { projectRoot, prompt, expandExclusive = false, decisionIntent = "all" } = options;
  validateDecisionIntent(decisionIntent);
  if (!snapshot) return withIndex(projectRoot, { forceRefresh: options.forceRefresh, cacheOnly: options.cacheOnly },
    (current) => queryContext(options, current));
  const { index, cachePath, config } = snapshot;
  const byPath = new Map(index.documents.map((document) => [document.path, document]));
  const results = [];
  const seen = new Set();
  const matchedRoutes = config.routes.filter((route) => routeMatches(route, prompt));
  const exclusiveRoute = matchedRoutes.some((route) => route.exclusive === true);

  for (const route of matchedRoutes) {
    for (let indexInRoute = 0; indexInRoute < (route.read ?? []).length; indexInRoute += 1) {
      const reference = route.read[indexInRoute];
      const raw = typeof reference === "string" ? reference : reference.path;
      const hashIndex = raw.indexOf("#");
      const relative = hashIndex < 0 ? raw : raw.slice(0, hashIndex);
      const anchor = hashIndex < 0 ? "" : raw.slice(hashIndex + 1);
      let document = byPath.get(relative);
      if (!document && fs.existsSync(path.join(index.root, relative))) {
        const source = sourceMatcher(config)(relative) || { role: "reference", authority: 50 };
        document = {
          path: relative,
          role: source.role || "reference",
          authority: Number(source.authority ?? 50),
          title: path.basename(relative),
          headings: [],
          links: [],
          keyTerms: [],
          bodyTerms: []
        };
      }
      if (!document || seen.has(relative)) continue;
      seen.add(relative);
      results.push(resultFromDocument(
        document,
        `显式路由 ${route.id}`,
        1000 - indexInRoute,
        anchor,
        { type: "explicit", route: route.id, anchor }
      ));
    }
  }

  if ((!exclusiveRoute || expandExclusive) && decisionIntent !== "all") {
    for (const result of rankDecisions(index, prompt, decisionIntent)) {
      if (results.length >= config.limits.maxResults) break;
      if (seen.has(result.path)) continue;
      results.push(result);
      seen.add(result.path);
    }
  }
  let localCoverage;
  if ((!exclusiveRoute || expandExclusive) && decisionIntent === "all") {
    const { terms, sectionTerms, cleaned } = queryTerms(prompt, index);
    const candidates = [];
    for (const [document, sections] of candidatesFor(index, terms)) {
      if (seen.has(document.path) || isTaskArtifact(document)) continue;
      const best = rankDocument(document, sections, terms, sectionTerms, index);
      if (best) candidates.push(best);
    }

    // 资料角色加权而非硬排序，允许更相关的实施约束胜过概览。
    const rankScore = (candidate) => candidate.score * tierWeight(candidate.tier);
    const ranked = candidates.sort((left, right) =>
      rankScore(right) - rankScore(left) ||
      right.score - left.score ||
      right.document.authority - left.document.authority
    );

    const slots = Math.max(0, config.limits.maxResults - results.length);
    const symbols = terms.filter((item) => item.symbol && index.idf?.idf.has(item.term));
    const exact = symbols.length > 0;
    const named = slots && config.limits.maxRelated > 0 && namedOwner(normalizeText(prompt), ranked);
    if (named && symbols.every(({ term }) => Object.hasOwn(named.owner.document.fields.name.tf, term))) {
      // 明确查找文件时比较文件级证据，避免仅因 YAML 等没有章节而输给引用它的指南。
      for (const item of ranked) item.score = item.documentScore;
      if (ranked.some((item) => rankScore(item) > rankScore(named.owner))) {
        named.owner.score *= named.compound ? 2 : 1.25;
        named.owner.citations = named.sources;
      }
      ranked.sort((a, b) => rankScore(b) - rankScore(a));
    }
    const selected = ranked.slice(0, slots);
    const owners = slots && config.limits.maxRelated > 0
      ? new Map(index.documents.filter((doc) => !isTaskArtifact(doc)).map((doc) => [doc.path, doc])) : null;
    if (owners && (!exact || selected.length < slots)) {
      const seeds = [...results.map((item) => owners.get(item.path)).filter(Boolean),
        ...selected.filter((item) => item.keyHits + item.bodyHits).map((item) => item.document)].slice(0, 3);
      const lexical = new Map(ranked.map((item) => [item.document.path, item]));
      const related = [];
      for (const item of selected) seen.add(item.document.path);
      for (const { document, evidence } of graphNeighbors(seeds, owners, terms, tokenize)) {
        if (related.length >= config.limits.maxRelated) break;
        if (seen.has(document.path)) continue;
        if (selected.length + related.length === slots) {
          // 满额时保留前三个词面结果；仅强关系能替换尾部弱命中，精确符号查询只补空位。
          if (exact || selected.length <= 3 || rankScore(selected.at(-1)) >= rankScore(ranked[0]) * 0.85) break;
          if (evidence.length < 2 && !evidence.some((link) => link.reciprocal || link.hit)) continue;
          selected.pop();
        }
        const candidate = lexical.get(document.path);
        related.push({ ...candidate, document, graph: evidence, score: candidate?.score ?? 0 });
      }
      selected.push(...related);
    }
    // 只补已核实的那一个真源，不把经验扩散成全项目同义词或图谱起点。
    const feedback = slots && !exact && index.configHash ? learningFeedback(cachePath, learningOwners(index), prompt) : null;
    const hint = feedback && matchLearning(feedback.hints, prompt);
    if (hint && !results.some((item) => item.path === hint.owner.path)) {
      const existing = selected.findIndex((item) => item.document.path === hint.owner.path);
      const active = hint.status === "active";
      if (existing < 0 && (selected.length < slots || (active && slots > 1))) {
        if (selected.length === slots) selected.pop();
        selected.push({ document: byPath.get(hint.owner.path), learning: hint, score: 0 });
      } else if (active && existing >= 0) {
        selected[existing].learning = hint;
      }
      if (active && !named) {
        const position = selected.findIndex((item) => item.learning);
        if (position > 0) {
          const [item] = selected.splice(position, 1);
          // 已有主标题或标识符直接命中时，不为历史经验让出首位。
          selected.splice(selected[0].keyHits ? 1 : 0, 0, item);
        }
      }
    }
    if (!matchedRoutes.length) {
      localCoverage = index.configHash ? assessLocalCoverage(cleaned, terms, selected, rankScore)
        : { verdict: "missing", reason: "当前缓存缺失或不兼容" };
      // Report frequency may prompt verification, never change scores or support.
      if (feedback?.repeatedGap) localCoverage.repeatedGap = feedback.repeatedGap;
      // Only displace a weak tail, never a near-tie with the leading lexical hit.
      if (owners && slots > 1 && !named && !hint && ranked.length &&
          (selected.at(-1)?.graph || rankScore(selected.at(-1)) < rankScore(ranked[0]) * 0.85) &&
          !terms.some((item) => item.symbol && !index.idf.idf.has(item.term))) {
        supplement(queryIntent(normalizeText(prompt), terms), index, owners, ranked, selected, slots, symbols);
      }
    }
    for (const candidate of selected) {
      if (candidate.learning) {
        const { document, learning } = candidate;
        const { alias, term, owner, status, support } = learning;
        const decision = document.decisions?.find((d) => owner.line >= d.line && owner.line <= d.endLine);
        const heading = document.headings.findLast((h) => h.line <= owner.line && h.endLine >= owner.line);
        const anchor = decision ? `atlas-decision:${decision.id}` : heading?.anchor ?? "";
        const result = resultFromDocument(document,
          `${status === "active" ? "已交叉核对" : "待交叉核对"}的回退线索 ${alias}≈${term}（${support} 份证据）`,
          candidate.score, anchor, { type: "learning", learning, keyHits: candidate.keyHits ?? 0, bodyHits: candidate.bodyHits ?? 0 });
        if (!decision) result.line = result.endLine = owner.line;
        results.push(result);
        continue;
      }
      if (candidate.graph && !candidate.matched) {
        const edge = candidate.graph[0];
        const result = resultFromDocument(candidate.document, `一跳关联 ${edge.seed}（${edge.direction === "out" ? "引用" : "被引用"}）`,
          candidate.score, edge.direction === "out" ? edge.anchor : "", { type: "graph", graph: candidate.graph });
        if (edge.direction === "in") {
          result.line = edge.line;
          result.endLine = edge.line;
        }
        results.push(result);
        continue;
      }
      // A joint title match identifies a file, not the section with the most incidental hits.
      const { section, backlink } = candidate.intent ? {} : locateMatch(candidate);
      const hints = candidate.matched.filter((item) => item.hint).map((item) => item.hint);
      const definitions = candidate.matched.filter((item) => item.via && !item.hint).map(({ via, term }) => [via, term]);
      const hits = candidate.matched.filter((item) => !item.hint).slice(0, 5)
        .map(({ term, via }) => via ? `${via}→${term}` : term);
      for (const hint of hints) hits.push(`${hint.spelling ? "疑似拼写" : "共现候选"} ${hint.via}≈${hint.term}`);
      if (candidate.intent) hits.push(`联合线索（两处引用，待核实）：${candidate.intent.evidence.map(({ word, term }) =>
        word === term ? term : `${word}关联${term}`).join("、")}`);
      if (candidate.citations) hits.push(`文件名与 ${candidate.citations.length} 份引用吻合`);
      if (candidate.graph) hits.push(`一跳关联 ${candidate.graph.map((edge) => edge.seed).join("、")}`);
      const result = resultFromDocument(
        candidate.document,
        `命中 ${hits.join("、")}` + (backlink ? `；反向链接 ${backlink.source}` : ""),
        candidate.score,
        section?.anchor ?? "",
        {
          type: candidate.graph ? "graph" : "lexical",
          ...(candidate.graph ? { graph: candidate.graph } : {}),
          ...(candidate.intent ? { intent: { ...candidate.intent, revision: intentRevision(index) } } : {}),
          ...(candidate.citations ? { citations: candidate.citations } : {}),
          ...(hints.length ? { hints } : {}),
          ...(definitions.length ? { definitions } : {}),
          ...(backlink ? { backlink: backlink.source, backlinkRevision: byPath.get(backlink.source)?.contentHash } : {}),
          keyHits: candidate.keyHits,
          bodyHits: candidate.bodyHits,
          ...(candidate.best ? { sectionBM25F: { score: candidate.best.score, line: candidate.best.unit.line,
            headingLine: candidate.best.unit.headingLine ?? candidate.best.unit.line,
            headingPath: candidate.best.unit.headingPath, selected: section === candidate.best.unit } } : {}),
          section: section?.heading ?? section?.title ?? null
        }
      );
      // 不同父级下可能有同名小节，按锚点查首项会丢掉本次选中的真实行号。
      if (section && !result.decisionId) {
        result.heading = section.heading ?? section.title;
        result.line = section.line;
        result.endLine = Math.min(section.endLine, section.line + HEADING_SPAN_LIMIT - 1);
      }
      results.push(result);
    }
  }

  return {
    root: index.root,
    cachePath,
    scannedAt: index.scannedAt,
    stats: index.stats,
    mode: exclusiveRoute && !expandExclusive ? "explicit" : "lexical",
    ...(localCoverage ? { localCoverage } : {}),
    matchedRoutes: matchedRoutes.map((route) => route.id),
    trellis: fs.existsSync(path.join(index.root, ".trellis")),
    maxContextChars: config.limits.maxContextChars,
    ...(decisionIntent !== "all" ? { decisionIntent } : {}),
    results
  };
}

function lookupSessionValue(data, keys) {
  if (!data || typeof data !== "object") return null;
  for (const key of keys) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  for (const key of ["input", "properties", "event", "hook_input", "hookInput"]) {
    const value = lookupSessionValue(data[key], keys);
    if (value) return value;
  }
  return null;
}

export function resolveHookSessionKey(payload = {}, env = process.env) {
  const payloadValue = lookupSessionValue(payload, [
    "session_id", "sessionId", "sessionID",
    "conversation_id", "conversationId", "conversationID",
    "thread_id", "threadId", "threadID",
    "transcript_path", "transcriptPath", "transcript"
  ]);
  const codex = env.CODEX_SESSION_ID || env.CODEX_THREAD_ID || env.CODEX_TRANSCRIPT_PATH;
  // A manual CLI command has no declared host. Don't guess between two
  // different inherited identities; explicit hook payloads still win.
  const claude = env.CLAUDE_CODE_SESSION_ID;
  const environmentValue = codex && claude && codex !== claude ? null : codex || claude;
  const value = payloadValue || environmentValue;
  return value ? sha256(String(value)).slice(0, 24) : null;
}

function sessionRoutePath(projectRoot, sessionKey) {
  return path.join(path.dirname(cachePathFor(projectRoot)), "sessions", `${sessionKey}.json`);
}

function routeSignature(context) {
  return sha256(JSON.stringify({
    ...(context.decisionIntent ? { decisionIntent: context.decisionIntent } : {}),
    matchedRoutes: context.matchedRoutes,
    results: context.results.map((result) => ({
      path: result.path,
      heading: result.heading,
      line: result.line,
      endLine: result.endLine
    }))
  }));
}

function sanitizeRouteResult(result) {
  return {
    path: result.path,
    ...(result.revision ? { revision: result.revision } : {}),
    role: result.role ?? "reference",
    authority: Number(result.authority ?? 50),
    score: Number(result.score ?? 0),
    reason: result.reason ?? "会话活动路由",
    heading: result.heading ?? "",
    line: Number(result.line ?? 1),
    endLine: Number(result.endLine ?? 40),
    ...(result.decisionId ? { decisionId: result.decisionId } : {}),
    ...(result.decisions ? { decisions: result.decisions } : {}),
    ...(result.knowledgeIssues ? { knowledgeIssues: result.knowledgeIssues } : {}),
    ...(result.knowledgeAnchor !== undefined ? { knowledgeAnchor: result.knowledgeAnchor } : {}),
    ...(result.match ? { match: result.match } : {})
  };
}

function routeNodeKey(result) {
  const unit = result.match?.sectionBM25F;
  if (!result.decisionId && unit?.selected) return JSON.stringify([result.path, unit.headingPath, result.line]);
  return `${result.path}#${result.decisionId ? `atlas-decision:${result.decisionId}` : result.heading || `${result.line}-${result.endLine}`}`;
}

// Refresh the existing intent, never reinterpret a control reply as a new search.
function refreshNodes({ index, cachePath, config }, nodes, decisionIntent = "all") {
  const byPath = new Map(index.documents.map((document) => [document.path, document]));
  const hints = nodes.some((node) => node.match?.learning) ? learningFeedback(cachePath, learningOwners(index)).hints : [];
  const corpus = nodes.some((node) => node.match?.intent) ? intentRevision(index) : null;
  const refreshedNodes = nodes.map((node) => {
    const document = byPath.get(node.path);
    // Evidence can disappear even when the target itself hasn't changed.
    const match = node.match;
    if (match?.intent && match.intent.revision !== corpus) return null;
    if (match?.backlink && !document?.backlinks.some((link) => link.source === match.backlink &&
      (!match.backlinkRevision || byPath.get(link.source)?.contentHash === match.backlinkRevision))) return null;
    if (match?.definitions?.some(([via, term]) => !index.glossary?.some(([a, b]) => a === via && b === term))) return null;
    if (match?.hints?.some((hint) => !queryAssociations(hint.via, new Set([hint.via]), index).some((item) =>
      item.term === hint.term && item.spelling === hint.spelling && item.support === hint.support &&
      JSON.stringify(item.evidence) === JSON.stringify(hint.evidence)))) return null;
    if (match?.citations?.some((source) => !document?.backlinks.some((link) => link.source === source))) return null;
    if (match?.graph?.some((edge) => {
      const source = edge.direction === "out" ? byPath.get(edge.seed) : document;
      const target = edge.direction === "out" ? node.path : edge.seed;
      return byPath.get(edge.seed)?.contentHash !== edge.seedRevision || !byPath.has(target) || !source?.links.some((link) =>
        link.path === target && link.line === edge.line && link.anchor === edge.anchor);
    })) return null;
    const hint = node.match?.learning;
    if (hint) {
      const current = hints.find((item) => item.id === hint.id);
      if (!current || current.status !== hint.status || current.support !== hint.support ||
          !hint.evidence.every((ref) => current.evidence.some((item) => item.revision === ref.revision))) return null;
      return node; // Both content revisions are unchanged; keep the verified line.
    }
    const explicit = node.match?.type === "explicit";
    if (explicit) {
      const route = config.routes.find((r) => r.id === node.match.route);
      const target = node.match.anchor ? `${node.path}#${node.match.anchor}` : node.path;
      if (!route?.read?.some((ref) => (typeof ref === "string" ? ref : ref.path) === target)) return null;
    }
    if (!document) {
      // Explicit references outside configured globs have no indexed revision.
      return explicit && !node.revision && fs.existsSync(path.join(index.root, node.path)) ? node : null;
    }
    if (!explicit && isTaskArtifact(document)) return null;
    if (match?.sectionBM25F?.selected && !node.decisionId) {
      if (node.revision === document.contentHash && node.role === document.role && node.authority === document.authority) return node;
      if (match.graph || match.backlink || match.hints) return null;
      // 相同父级下的重名小节或多窗口不凭旧行号复原。变更后不沿用旧分数。
      const key = JSON.stringify(match.sectionBM25F.headingPath);
      const units = document.sections.filter((unit) => unit.headingLine && JSON.stringify(unit.headingPath) === key);
      if (units.length !== 1 || document.headings.filter((h) =>
        JSON.stringify([...h.path, h.title]) === key).length !== 1) return null;
      const [unit] = units;
      const updated = resultFromDocument(document, "原章节已更新，需重新核实", 0, unit.anchor,
        { ...match, sectionBM25F: { ...match.sectionBM25F, score: null, line: unit.line, headingLine: unit.headingLine } });
      return sanitizeRouteResult({ ...updated, heading: unit.heading, line: unit.line, endLine: unit.endLine });
    }
    if (!node.decisionId && !node.decisions && !node.knowledgeIssues && !document.decisions && !document.knowledgeIssues) {
      if (node.revision === document.contentHash && node.role === document.role && node.authority === document.authority) return node;
      // An old reference line or an ambiguous/removed heading is not recoverable.
      if (match?.graph || match?.backlink || match?.hints) return null;
      if (explicit && !match.anchor) return sanitizeRouteResult(resultFromDocument(document, node.reason, node.score, "", match));
      const headings = document.headings.filter((h) => h.title === node.heading);
      if (headings.length !== 1) return null;
      const updated = resultFromDocument(document, explicit ? node.reason : "原章节已更新，需重新核实",
        node.score, headings[0].anchor, match);
      return updated.line === headings[0].line ? sanitizeRouteResult(updated) : null;
    }
    let anchor = node.knowledgeAnchor ?? (node.decisionId ? `atlas-decision:${node.decisionId}` : node.heading);
    if (decisionIntent !== "all" && node.match?.type !== "explicit") {
      let decision = document.decisions?.find((item) => item.id === node.decisionId);
      const visited = new Set();
      while (decisionIntent === "current" && decision?.status === "superseded" && !visited.has(decision.id)) {
        visited.add(decision.id);
        decision = document.decisions.find((item) => item.id === decision.supersededBy);
      }
      if (!decision || !matchesDecisionIntent(decision, decisionIntent) || document.knowledgeIssues?.length) return null;
      anchor = `atlas-decision:${decision.id}`;
    }
    const refreshed = resultFromDocument(document, node.reason, node.score, anchor, node.match);
    if (node.decisionId && !refreshed.decisionId) {
      refreshed.decisionId = node.decisionId;
      refreshed.knowledgeIssues = [...(refreshed.knowledgeIssues ?? []), { line: refreshed.line,
        message: `决策 ${node.decisionId} 已不在真源中；不得沿用旧状态。` }];
    }
    return sanitizeRouteResult(refreshed);
  }).filter(Boolean);
  return [...new Map(refreshedNodes.map((node) => [routeNodeKey(node), node])).values()];
}

function newSessionGraph(projectRoot) {
  return {
    version: 2,
    root: path.resolve(projectRoot),
    activeBranchId: null,
    updatedAt: new Date().toISOString(),
    branches: []
  };
}

function migrateSessionGraph(projectRoot, state) {
  if (state?.version === 2 && Array.isArray(state.branches)) return state;
  if (state?.route && Array.isArray(state.route.results)) {
    const branchId = `branch-${String(state.signature || sha256(JSON.stringify(state.route))).slice(0, 12)}`;
    return {
      version: 2,
      root: path.resolve(projectRoot),
      activeBranchId: branchId,
      updatedAt: state.updatedAt || new Date().toISOString(),
      branches: [{
        id: branchId,
        createdAt: state.updatedAt || new Date().toISOString(),
        updatedAt: state.updatedAt || new Date().toISOString(),
        matchedRoutes: Array.isArray(state.route.matchedRoutes) ? state.route.matchedRoutes : [],
        nodes: state.route.results.map(sanitizeRouteResult)
      }]
    };
  }
  return newSessionGraph(projectRoot);
}

function readSessionGraph(projectRoot, sessionKey) {
  if (!sessionKey) return null;
  const file = sessionRoutePath(projectRoot, sessionKey);
  if (!fs.existsSync(file)) return null;
  try {
    const state = readJson(file);
    if (state?.root !== path.resolve(projectRoot)) return null;
    return migrateSessionGraph(projectRoot, state);
  } catch {
    return null;
  }
}

function writeSessionGraph(projectRoot, sessionKey, graph) {
  if (!sessionKey) return;
  writeJsonAtomic(sessionRoutePath(projectRoot, sessionKey), graph);
}

function confidentInitialRoute(context) {
  if (context.matchedRoutes.length > 0) return true;
  const top = context.results[0]?.match;
  if (context.localCoverage) return context.localCoverage.verdict === "strong" || top?.learning?.status === "active";
  const keyHits = Number(top?.keyHits ?? 0);
  const bodyHits = Number(top?.bodyHits ?? 0);
  return keyHits >= 2 || (keyHits >= 1 && bodyHits >= 1);
}

function graphSummary(graph) {
  return {
    activeBranchId: graph?.activeBranchId ?? null,
    branchCount: graph?.branches?.length ?? 0,
    branches: (graph?.branches ?? []).map((branch) => ({
      id: branch.id,
      active: branch.id === graph.activeBranchId,
      matchedRoutes: branch.matchedRoutes,
      nodeCount: branch.nodes.length
    }))
  };
}

function contextWithState(context, routeState, results = context.results) {
  return {
    ...context,
    results,
    routeState
  };
}

function contextFromBranch(projectRoot, branch, graph, mode, results = branch.nodes) {
  const project = loadProject(projectRoot);
  return {
    root: project.root,
    cachePath: cachePathFor(project.root),
    scannedAt: null,
    stats: null,
    matchedRoutes: branch.matchedRoutes,
    trellis: fs.existsSync(path.join(project.root, ".trellis")),
    maxContextChars: project.config.limits.maxContextChars,
    ...(branch.decisionIntent ? { decisionIntent: branch.decisionIntent } : {}),
    results: results.slice(0, project.config.limits.maxResults),
    routeState: {
      mode,
      branchId: branch.id,
      branchCount: graph.branches.length,
      nodeCount: branch.nodes.length
    }
  };
}

function createBranch(context, now) {
  const signature = routeSignature(context);
  return {
    id: `branch-${signature.slice(0, 12)}`,
    createdAt: now,
    updatedAt: now,
    matchedRoutes: [...new Set(context.matchedRoutes)],
    ...(context.decisionIntent ? { decisionIntent: context.decisionIntent } : {}),
    nodes: context.results.map(sanitizeRouteResult)
  };
}

export function updateSessionRoute(options, current) {
  const { projectRoot, prompt, payload = {}, env = process.env, forceRefresh, expandExclusive = false,
    decisionIntent = "all" } = options;
  validateDecisionIntent(decisionIntent);
  if (!current) return withIndex(projectRoot, { forceRefresh }, (snapshot) => updateSessionRoute(options, snapshot));
  const sessionKey = resolveHookSessionKey(payload, env);
  const existingGraph = readSessionGraph(projectRoot, sessionKey);
  let context = queryContext({ projectRoot, prompt, decisionIntent }, current);
  if (expandExclusive && context.matchedRoutes.length > 0) {
    const reactivatesExisting = existingGraph?.branches.some((branch) =>
      branch.id !== existingGraph.activeBranchId &&
      (branch.decisionIntent ?? "all") === decisionIntent &&
      branch.matchedRoutes.some((routeId) => context.matchedRoutes.includes(routeId))
    );
    if (!reactivatesExisting) {
      context = queryContext({ projectRoot, prompt, decisionIntent, expandExclusive: true }, current);
    }
  }

  if (!confidentInitialRoute(context)) {
    // Discovery and session activation are separate decisions. Preserve the
    // original close pair even when a joint lead was inserted at position two.
    const verdict = context.localCoverage?.verdict;
    const suggestions = verdict === "ambiguous" ? { ...context, results: context.results.slice(0, 3) }
      : verdict === "partial" ? context : null;
    return {
      status: "no-match",
      context: null,
      ...(context.localCoverage ? { localCoverage: context.localCoverage } : {}),
      ...(suggestions ? { suggestions: contextWithState(suggestions, { mode: "suggestions" }) } : {}),
      graph: graphSummary(existingGraph)
    };
  }
  if (!sessionKey) {
    return {
      status: "unscoped",
      context: contextWithState(context, { mode: "unscoped", branchId: null, branchCount: 0 }),
      graph: graphSummary(null)
    };
  }

  const graph = existingGraph ?? newSessionGraph(projectRoot);
  const now = new Date().toISOString();
  const candidateNodes = context.results.map(sanitizeRouteResult);
  const activeBefore = graph.activeBranchId;

  let branch = null;
  if (context.matchedRoutes.length > 0) {
    branch = graph.branches.find((existing) =>
      (existing.decisionIntent ?? "all") === decisionIntent &&
      existing.matchedRoutes.some((routeId) => context.matchedRoutes.includes(routeId))
    ) ?? null;
  } else {
    const primaryPath = candidateNodes[0]?.path ?? null;
    const matching = primaryPath
      ? graph.branches.filter((existing) =>
        (existing.decisionIntent ?? "all") === decisionIntent &&
        existing.nodes.some((node) => node.path === primaryPath)
      )
      : [];
    branch = matching.find((existing) => existing.id === graph.activeBranchId) ?? matching[0] ?? null;
  }

  let status;
  let outputResults;
  if (!branch) {
    branch = createBranch(context, now);
    const collision = graph.branches.find((existing) => existing.id === branch.id);
    if (collision) branch.id = `${branch.id}-${graph.branches.length + 1}`;
    graph.branches.push(branch);
    status = graph.branches.length === 1 ? "created" : "branched";
    outputResults = branch.nodes;
  } else {
    const existingNodes = new Map(branch.nodes.map((node) => [routeNodeKey(node), node]));
    const existingKeys = new Set(branch.nodes.map(routeNodeKey));
    const added = candidateNodes.filter((node) => !existingKeys.has(routeNodeKey(node)));
    const changed = candidateNodes.filter((node) => {
      const old = existingNodes.get(routeNodeKey(node));
      return old && (old.revision !== node.revision ||
        JSON.stringify([node.decisions, node.knowledgeIssues]) !== JSON.stringify([old.decisions, old.knowledgeIssues]));
    });
    const merged = [];
    const seen = new Set();
    for (const node of [...candidateNodes, ...branch.nodes]) {
      const key = routeNodeKey(node);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(node);
    }
    branch.nodes = merged;
    branch.matchedRoutes = [...new Set([...context.matchedRoutes, ...branch.matchedRoutes])];
    branch.updatedAt = now;
    if (branch.id !== activeBefore) {
      status = added.length > 0 ? "reactivated-expanded" : "reactivated";
      outputResults = branch.nodes;
    } else if (added.length > 0) {
      status = "expanded";
      outputResults = [...added, ...changed];
    } else if (changed.length > 0) {
      status = "refreshed";
      outputResults = changed;
    } else {
      status = "unchanged";
      outputResults = [];
    }
  }

  const refreshed = refreshNodes(current, branch.nodes, branch.decisionIntent);
  const changed = refreshed.filter((node, index) => JSON.stringify(node) !== JSON.stringify(branch.nodes[index]));
  branch.nodes = refreshed;
  outputResults = outputResults.map((node) => refreshed.find((item) => routeNodeKey(item) === routeNodeKey(node))).filter(Boolean);
  if (status === "unchanged" && changed.length) { status = "refreshed"; outputResults = changed; }

  graph.activeBranchId = branch.id;
  graph.updatedAt = now;
  writeSessionGraph(projectRoot, sessionKey, graph);

  return {
    status,
    context: { ...contextFromBranch(projectRoot, branch, graph, status, outputResults), mode: context.mode,
      ...(context.localCoverage ? { localCoverage: context.localCoverage } : {}) },
    graph: graphSummary(graph)
  };
}

export function currentSessionFocus({ projectRoot, payload = {}, env = process.env }, snapshot) {
  const sessionKey = resolveHookSessionKey(payload, env);
  const graph = readSessionGraph(projectRoot, sessionKey);
  if (!graph) return null;
  const branch = graph.branches.find((candidate) => candidate.id === graph.activeBranchId);
  if (!branch) return null;
  const restore = (current) => restoreBranch(projectRoot, sessionKey, graph, branch, current);
  return snapshot ? restore(snapshot) : withIndex(projectRoot, { cacheOnly: true }, restore);
}

function restoreBranch(projectRoot, sessionKey, graph, branch, current) {
  if (!current.index.configHash && !branch.nodes.every((node) => node.match?.type === "explicit" && !node.revision)) return null;
  const refreshed = refreshNodes(current, branch.nodes, branch.decisionIntent);
  const knowledgeChanged = JSON.stringify(refreshed) !== JSON.stringify(branch.nodes);
  if (knowledgeChanged) {
    branch.nodes = refreshed;
    if (!refreshed.length) {
      graph.branches = graph.branches.filter((item) => item !== branch);
      graph.activeBranchId = null;
    }
    writeSessionGraph(projectRoot, sessionKey, graph);
  }
  if (!branch.nodes.length) return null;
  const context = contextFromBranch(projectRoot, branch, graph, "focus");
  return knowledgeChanged ? { ...context, knowledgeChanged: true } : context;
}

// Losing the last node must not turn an acknowledgement into a new search.
const controlReply = /^\s*(?:好[的啊]?|继续|先算了|算了|暂停|照刚才说的继续|ok(?:ay)?|continue|stop)[!！。.,，\s]*$/i;
// An explicit correction is a new routing signal, not a conversational acknowledgement.
// Keep this deliberately narrow: a new noun or the generic “另一个主题” alone must not
// discard a useful focus. The route may still return suggestions without replacing it.
const clarificationReply = /(?:^|[\s，,：:])(?:我(?:指|说)的是|我的意思是|更准确地说|准确地说|澄清一下|改成|改为|换成|换为|回到|不是这个|不是那个|不是该项)|(?:^|[\s，,：:])不是[^。！？!?\n]{1,80}?(?:而是|[，,：:]\s*是)|\b(?:I mean|I meant|what I meant was|to clarify|I was referring to|rather than|instead of|go back to|not this|not that)\b/i;

function isClarificationReply(prompt) {
  return typeof prompt === "string" && clarificationReply.test(prompt);
}

export function queryHookContext(options, current, allowTracking = true) {
  const { projectRoot, prompt, payload = {}, env = process.env } = options;
  if (!current) return withIndex(projectRoot, { hook: true }, (snapshot) => queryHookContext(options, snapshot, allowTracking));
  if (options.requireIndex && !current.stale && !current.index.configHash) return null;
  if (current.stale) return { results: [], stale: true, maxContextChars: current.config.limits.maxContextChars };
  const clarification = isClarificationReply(prompt);
  const focus = clarification ? null : currentSessionFocus({ projectRoot, payload, env }, current);
  if (focus || controlReply.test(prompt)) return focus;
  const route = updateSessionRoute({
    projectRoot,
    prompt,
    payload,
    env,
    expandExclusive: clarification
  }, current);
  if (route.context) return route.context;
  if (route.suggestions) return route.suggestions;
  const question = /[?？]|哪里|在哪|如何|怎么|是否|为什么|\b(?:where|how|why|what)\b/i.test(prompt);
  if (allowTracking && question && route.localCoverage?.verdict === "uncovered" && current.config.limits.maxResults > 0) {
    const gap = trackMiss(current, prompt, resolveHookSessionKey(payload, env), learningOwners);
    if (gap) route.localCoverage.repeatedGap = gap;
  }
  if (route.localCoverage?.repeatedGap || (route.localCoverage && question)) {
    return { results: [], localCoverage: route.localCoverage, maxContextChars: current.config.limits.maxContextChars };
  }
  return null;
}

export function formatContext(context, { hook = false } = {}) {
  const mode = context.routeState?.mode ?? "route";
  if (mode === "unchanged") {
    return `[Atlas route] unchanged; branch=${context.routeState.branchId}; ` +
      "当前知识节点已覆盖完整任务意图，无需重复读取。";
  }
  if (context.stale) return "[Atlas] 索引未核实，请运行 atlas index . 并检查知识来源；不要沿用旧节点。"
    .slice(0, context.maxContextChars);
  if (context.results.length === 0) return context.decisionIntent
    ? `[Atlas 决策] 未找到符合 ${context.decisionIntent} 的已分类决定；这不证明不存在。用默认 all 检索未分类文档，并核对代码与当前证据。`
    : localNotice(context.localCoverage).slice(0, context.maxContextChars || DEFAULT_LIMITS.maxContextChars);
  const stateSuffix = context.routeState?.branchId
    ? `; branch=${context.routeState.branchId}; branches=${context.routeState.branchCount}`
    : "";
  const header = mode === "focus"
    ? `[Atlas focus] project=${context.root}; branch=${context.routeState.branchId}; branches=${context.routeState.branchCount}`
    : `[Atlas route${mode === "route" || mode === "created" || mode === "unscoped" ? "" : `:${mode}`}] project=${context.root}${stateSuffix}`;
  const retrieval = context.mode === "hybrid"
    ? "混合检索：显式读取链优先，语义相似度补充候选。"
    : context.mode === "explicit" ? "按显式读取链返回，未请求嵌入。" : "本地检索：显式路由与词面匹配，未使用语义向量。";
  const instruction = mode === "suggestions"
    ? "以下路径只供核对，未建立活动分支，已有焦点不变。先对照对象与条件，不要重复路由或加载技能；候选不是答案。"
    : context.knowledgeChanged || mode === "refreshed"
    ? "Atlas 已核对知识来源、章节与决策状态，任务意图保持不变；请重新读取以下真源，不沿用旧行号。提议、拒绝和被取代的内容均不是现行方案。"
    : mode === "focus"
    ? `${hook ? "Atlas hook 已恢复" : "已恢复"}上次确认的分支，并非本轮新匹配。若用户刚澄清临时候选，以澄清为准。同一意图不要因当前一句话重新检索、重复读取或加载技能；准备执行分支外的新操作时才用完整意图运行 atlas route。`
    : mode === "expanded"
      ? "当前分支已扩展；只读取以下新增节点，旧节点保持有效。不要为同一意图再次运行 context/route/focus，也不要探测插件缓存或 Atlas skill 的版本路径。"
      : `${hook ? "Atlas hook 已在模型开始工作前完成路由。" : "Atlas 路由已完成。"}${retrieval}先按顺序读取；若它们与你的意图明显不符，直接做一次聚焦搜索（rg/find 一次即可），不要从候选里硬凑。不要为同一意图再次运行 context/route/focus，也不要探测插件缓存或 Atlas skill 的版本路径；易漂移事实仍以当前配置或运行态复核：`;
  const lines = [header];
  const notice = context.mode !== "hybrid" && localNotice(context.localCoverage);
  if (notice) lines.push(notice);
  if (context.decisionIntent) lines.push(
    `[Atlas 决策意图] ${context.decisionIntent}：自动候选仅包含${context.decisionIntent === "current" ? " accepted" : " rejected/superseded"} 决策。` +
    "显式读取链仍按配置保留，可能包含其他状态；未分类文档请另用 all 检索。"
  );
  // 覆盖度提示紧跟在 header 之后、指令之前。
  // 这样即使总预算极小导致尾部截断，最先丢掉的也是冗长的指令与候选，
  // 而「知识库是否覆盖该提问」这一决策信息始终保留。
  if (context.coverage && context.coverage.verdict !== "covered") {
    const pct = (value) => `${(value * 100).toFixed(1)}%`;
    if (context.coverage.verdict === "weak") {
      lines.push(
        `[Atlas 覆盖度] 弱：最佳候选相似度 ${pct(context.coverage.topScore)}，阈值 ${pct(context.coverage.threshold)}。` +
        "候选可能只与提问部分相关，请核对后再采信；若明显不符，改用一次聚焦搜索或直接向用户确认。"
      );
    } else {
      lines.push(
        `[Atlas 覆盖度] 未覆盖：最佳候选相似度 ${pct(context.coverage.topScore)}，低于阈值 ${pct(context.coverage.threshold)}。` +
        "知识库很可能没有这个主题的当前事实，以下候选大概率不相关。" +
        "不要把它们当作答案依据；应说明未找到，并转向代码、运行态或向用户确认。"
      );
    }
  }
  if (context.results.some((item) => item.match?.hints || item.match?.graph || item.match?.learning || item.match?.intent)) {
    lines.push("[Atlas 线索] 回退经验、共现、近似拼写和引用不证明同义或调用关系。按用户原话核对对象、动作和口径；有偏差时用原话和项目用语做一次聚焦搜索，仍影响结论再确认。");
  }
  lines.push(instruction);
  // 逐条加入候选并把总长度控制在预算内。覆盖度提示与指令位于 lines 前部，
  // 因此截断只会丢掉末尾的候选，而不会丢掉「是否覆盖」这一决策信息。
  const budget = context.maxContextChars || DEFAULT_LIMITS.maxContextChars;
  let used = lines.join("\n").length;
  for (let index = 0; index < context.results.length; index += 1) {
    const result = context.results[index];
    const section = result.heading ? `#${result.heading}` : "";
    const selected = result.decisions?.find((item) => item.id === result.decisionId);
    const knowledge = result.knowledgeIssues?.length
      ? "; 决策校验失败，先核对真源，勿作为现行依据"
      : selected ? `; ${formatDecisionReference(selected)}`
        : result.decisions?.length ? "; 含决策，须按各条状态区分现行与历史" : "";
    const entry =
      `${index + 1}. ${path.join(context.root, result.path)}${section} ` +
      `(lines ${result.line}-${result.endLine}; ${result.role}; ${result.reason}${knowledge})`;
    if (used + entry.length + 1 > budget) break;
    lines.push(entry);
    used += entry.length + 1;
    const relatedDecisions = (result.decisions ?? []).filter((item) => item.id !== selected?.id);
    // A large decision log must not consume the entire budget ahead of other owners.
    // Put a selected decision's successor first; JSON retains every reference.
    if (selected?.supersededBy) relatedDecisions.sort((a, b) =>
      Number(b.id === selected.supersededBy) - Number(a.id === selected.supersededBy));
    for (const decision of relatedDecisions.slice(0, 3)) {
      const reference = `   决策 ${formatDecisionReference(decision)}`;
      if (used + reference.length + 1 > budget) break;
      lines.push(reference);
      used += reference.length + 1;
    }
  }
  if (context.trellis) {
    lines.push("Trellis 适配：.trellis 仅提供任务意图、实施约束和历史证据，不覆盖 docs/代码/配置中的当前真源。");
  }
  if (!context.decisionIntent && mode !== "focus" && !context.matchedRoutes?.length && context.mode !== "explicit") {
    const tip = "仅在授权且实际回退后，用 atlas learn --report miss --alias 短称 报告未命中（口径不符改用 mismatch，无会话时加 --event ID）。核实后再学习；勿记敏感信息或整句提问。";
    if (lines.join("\n").length + tip.length + 1 <= budget) lines.push(tip);
  }
  return lines.join("\n").slice(0, context.maxContextChars || DEFAULT_LIMITS.maxContextChars);
}

export function initProject(target, { trellis = false } = {}) {
  const root = path.resolve(target);
  fs.mkdirSync(path.join(root, ".atlas"), { recursive: true });
  const configPath = path.join(root, CONFIG_RELATIVE_PATH);
  if (fs.existsSync(configPath)) throw new Error(`Atlas 配置已存在：${configPath}`);
  const config = structuredClone(DEFAULT_CONFIG);
  if (!trellis) {
    config.sources = config.sources.filter((source) => !source.glob.startsWith(".trellis/"));
  }
  writeJsonAtomic(configPath, config);
  const ignorePath = path.join(root, ".atlas", ".gitignore");
  const previousIgnore = fs.existsSync(ignorePath) ? fs.readFileSync(ignorePath, "utf8") : "";
  const missingIgnores = ["runtime/", "*.tmp", ".env.local"].filter((entry) =>
    !previousIgnore.split(/\r?\n/).includes(entry));
  if (missingIgnores.length) fs.writeFileSync(ignorePath,
    `${previousIgnore}${previousIgnore && !previousIgnore.endsWith("\n") ? "\n" : ""}${missingIgnores.join("\n")}\n`, "utf8");
  return configPath;
}

export function diagnose(projectRoot) {
  const project = loadProject(projectRoot);
  const cachePath = cachePathFor(project.root);
  const cache = withCacheFile(cachePath, (stored) => stored && compatibleIndex(stored, project)
    ? { scannedAt: stored.scannedAt, documents: stored.documents.map(({ path, knowledgeIssues }) => ({ path, knowledgeIssues })) }
    : null);
  const projectHook = path.join(project.root, ".codex", "hooks.json");
  const trellis = fs.existsSync(path.join(project.root, ".trellis"));
  return {
    root: project.root,
    configPath: project.configPath,
    configValid: true,
    sources: project.config.sources.length,
    routes: project.config.routes.length,
    cachePath,
    cachePresent: Boolean(cache),
    indexedDocuments: cache?.documents?.length ?? 0,
    lastScan: cache?.scannedAt ?? null,
    knowledgeIssues: (cache?.documents ?? []).flatMap((document) =>
      (document.knowledgeIssues ?? []).map((issue) => ({ path: document.path, ...issue }))),
    trellis,
    trellisSpecSources: project.config.sources.filter((source) => source.glob.startsWith(".trellis/spec/")).length,
    archiveExcluded: project.config.exclude.some((glob) => glob.startsWith(".trellis/tasks/archive")),
    projectHook: fs.existsSync(projectHook) ? projectHook : null,
    hookContract: "Atlas 与其他 UserPromptSubmit hooks 独立运行，不依赖执行顺序。"
  };
}

export function defaultConfig() {
  return structuredClone(DEFAULT_CONFIG);
}

/**
 * 带嵌入语义的混合检索。
 *
 * 设计约束：
 * - 不改变同步的 queryContext，避免破坏现有调用方与离线可用性。
 * - 嵌入不可用（未配凭据、网络失败、服务报错）时整体退化为词法结果，
 *   并在返回值里标注实际使用的模式，而不是静默地给出一个未经语义排序的结果。
 * - 显式路由的优先级最高：它由人配置，不参与语义重排。
 *
 * 显式读取链保持顺序和章节；非排他路由的剩余名额使用排名融合。
 */
export async function queryContextWithEmbedding({
  projectRoot,
  prompt,
  forceRefresh = false,
  env = process.env,
  decisionIntent = "all",
  // 保留既有默认权重；早期权重扫描的评分口径有误，不能作为普适结论。
  // 重新调参需固定语料与向量，使用 eval/README.md 的修正口径。
  semanticWeight = 1.0,
  routedWeight = 1.0,
  lexicalWeight = 0
} = {}) {
  // 词法路径不走 cacheOnly：它是降级时的唯一来源，缓存缺失时必须能自建索引，
  // 否则降级会返回空结果而不是可用的词法结果。
  return withIndex(projectRoot, { forceRefresh }, (current) => {
    const lexical = queryContext({ projectRoot, prompt, decisionIntent }, current);
    return enrichContextWithEmbedding(lexical, current.index, current.config, {
      projectRoot, prompt, env, semanticWeight, routedWeight, lexicalWeight
    });
  });
}

// CLI 与首轮 hook 共用排序规则；调用方决定能否扫描知识来源。
async function enrichContextWithEmbedding(lexical, index, config, {
  projectRoot, prompt, env, semanticWeight = 1, routedWeight = 1, lexicalWeight = 0
}) {
  if (config.routes.some((route) => route.exclusive && lexical.matchedRoutes.includes(route.id))) {
    return { ...lexical, mode: "explicit" };
  }
  if (index.documents.length === 0) {
    return { ...lexical, mode: "lexical", embedding: { enabled: false, reason: "索引为空" } };
  }

  const routed = lexical.results.filter((item) => item.match?.type === "explicit");
  const routedRank = new Map(routed.map((item, position) => [item.path, position + 1]));
  const routedPaths = new Set(routed.map((item) => item.path));
  const decisionChoices = new Map();
  if (lexical.decisionIntent) {
    const rankedDecisions = rankDecisions(index, prompt, lexical.decisionIntent, { includeUnmatched: true });
    const counts = new Map();
    for (const result of rankedDecisions) counts.set(result.path, (counts.get(result.path) ?? 0) + 1);
    for (const result of rankedDecisions) {
      // Embeddings describe the whole file. With no lexical evidence they cannot
      // select one of several eligible decisions inside it; do not guess a block.
      if (result.score === 0 && counts.get(result.path) > 1) continue;
      if (!decisionChoices.has(result.path)) decisionChoices.set(result.path, result);
    }
    if (decisionChoices.size === 0) return { ...lexical, mode: "lexical",
      embedding: { enabled: false, reason: "没有可定位的已分类决定；可用 topic/id 缩小查询，或用 all 检索未分类正文" } };
  }

  const { ensureEmbeddingIndex, semanticRank } = await import("./embed.mjs");
  const prepared = await ensureEmbeddingIndex(index, { projectRoot, env });
  if (!prepared.ok) {
    return {
      ...lexical,
      mode: "lexical",
      embedding: { enabled: false, reason: prepared.reason, source: prepared.config?.source ?? "none" }
    };
  }

  const ranked = await semanticRank(index, prepared.vectors, prompt, prepared.config);
  if (!ranked.ok) {
    return {
      ...lexical,
      mode: "lexical",
      embedding: { enabled: false, reason: ranked.reason, source: prepared.config.source }
    };
  }

  // 候选数量遵守项目预算；完整显式读取链由配置维护者控制。
  const limit = config.limits.maxResults;

  // 词法名次表：用于融合，未命中的文档给一个大于列表长度的名次。
  const lexicalRank = new Map();
  lexical.results.forEach((item, position) => {
    if (!lexicalRank.has(item.path)) lexicalRank.set(item.path, position + 1);
  });
  // 语义排名必须在排除任务工件之后重新编号。
  // 任务工件（prd.md/design.md）会把查询词原样复读，语义相似度虚高，
  // 若先编号再过滤，真实候选的名次会被它们无谓地推后（实测推后 10 位以上）。
  const semanticAllowed = ranked.scored
    .filter((item) => !isTaskArtifact(item.document) &&
      (!lexical.decisionIntent || decisionChoices.has(item.document.path)))
    .map((item) => item.document.path);
  const semanticRankMap = new Map(semanticAllowed.map((p, i) => [p, i + 1]));
  const candidates = new Set([
    ...routedPaths,
    ...lexicalRank.keys(),
    ...semanticAllowed.slice(0, 40)
  ]);
  const fused = [];
  const rrfK = 60;
  // 显式节点已固定在前；权重仅影响后续补充候选。
  for (const candidatePath of candidates) {
    const route = routedRank.get(candidatePath);
    const lex = lexicalRank.get(candidatePath);
    const sem = semanticRankMap.get(candidatePath);
    const score =
      (route ? routedWeight / (rrfK + route) : 0) +
      (lex ? lexicalWeight / (rrfK + lex) : 0) +
      (sem ? semanticWeight / (rrfK + sem) : 0);
    fused.push({ path: candidatePath, score, route, lex, sem });
  }
  fused.sort((left, right) =>
    (left.route ?? Infinity) - (right.route ?? Infinity) || right.score - left.score
  );

  const byPath = new Map(index.documents.map((item) => [item.path, item]));
  // 人工读取链是流程约束，不因相似度、缓存缺项或候选数预算丢掉。
  const results = [...routed];
  for (const item of fused) {
    if (results.length >= limit) break;
    if (results.some((existing) => existing.path === item.path)) continue;
    const document = byPath.get(item.path);
    if (!document) continue;
    const lexicalEntry = lexical.results.find((entry) => entry.path === item.path);
    const reason = lexicalEntry?.reason ?? "语义匹配";
    const result = lexicalEntry ?? decisionChoices.get(item.path) ?? resultFromDocument(document, reason, item.score);
    results.push({
      ...result,
      score: item.score,
      match: {
        ...result.match,
        type: "hybrid",
        lexicalRank: item.lex ?? null,
        semanticRank: item.sem ?? null
      }
    });
  }

  // 覆盖度判定：基于语义首名相似度判断知识库是否真的涵盖该提问。
  const { assessCoverage, resolveCoverageConfig } = await import("./coverage.mjs");
  const coverageConfig = resolveCoverageConfig({ env });
  const coverage = assessCoverage(ranked.scored.filter((item) => !isTaskArtifact(item.document) &&
    (!lexical.decisionIntent || decisionChoices.has(item.document.path))), coverageConfig);

  return {
    ...lexical,
    results,
    mode: "hybrid",
    coverage,
    embedding: {
      enabled: true,
      source: prepared.config.source,
      model: prepared.config.model,
      cached: Boolean(prepared.cached)
    }
  };
}

/**
 * 带语义与覆盖度的钩子入口。
 *
 * 活动分支直接恢复，不对控制回复请求嵌入。首轮增强后的实际节点写入
 * 同一个会话图；只有显式 route 操作才能扩展或切换已有分支。
 */
export async function queryHookContextWithEmbedding(options) {
  return withIndex(options.projectRoot, { hook: true }, (current) => hybridHook(options, current));
}

async function hybridHook({ projectRoot, prompt, payload = {}, env = process.env }, current) {
  // A local miss in a hybrid request is not necessarily a failed retrieval.
  const clarification = isClarificationReply(prompt);
  const local = queryHookContext({ projectRoot, prompt, payload, env }, current, false);
  if (local?.stale || controlReply.test(prompt) || (!clarification && ["focus", "unchanged"].includes(local?.routeState?.mode))) return local;
  const base = local?.results.length ? local : null;
  const established = base && base.routeState?.mode !== "suggestions";
  // Suggestions are intentionally non-persistent. Do not let semantic ranking
  // turn an explicit but partial/ambiguous correction into a new focus.
  if (clarification && (!base || base.routeState?.mode === "suggestions")) return local;

  const sessionKey = resolveHookSessionKey(payload, env);
  const initialGraph = readSessionGraph(projectRoot, sessionKey);
  const { index, config, cachePath } = current;
  const context = await enrichContextWithEmbedding(base ?? {
    root: index.root, cachePath, scannedAt: index.scannedAt, stats: index.stats,
    matchedRoutes: [], results: [],
    trellis: fs.existsSync(path.join(index.root, ".trellis")),
    maxContextChars: config.limits.maxContextChars
  }, index, config, { projectRoot, prompt, env });
  if (!base && context.mode !== "hybrid") return local;
  if (context.mode !== "hybrid" || context.results.length === 0) return context;

  // An explicit clarification must be grounded locally before embeddings may
  // switch a session. Semantic-only hits remain temporary and cannot replace
  // the existing focus; ordinary no-match behavior still allows semantic first
  // retrieval when there is no clarification.
  if (clarification && (!base || context.coverage.verdict !== "covered")) return local;
  // 未覆盖的语义候选仍可作为提示，但不能建立一个以后只恢复、不再检索的分支。
  if (!established && context.coverage.verdict !== "covered") return context;
  if (!sessionKey) return context;
  const latestGraph = readSessionGraph(projectRoot, sessionKey);
  // 网络等待期间若另一个 route 已扩展或切换分支，以更新后的意图为准。
  if (JSON.stringify(latestGraph) !== JSON.stringify(initialGraph)) {
    return currentSessionFocus({ projectRoot, payload, env }) ?? context;
  }
  const graph = latestGraph ?? newSessionGraph(projectRoot);
  let branch = graph.branches.find((item) => item.id === graph.activeBranchId);
  if (branch && established) branch.nodes = context.results.map(sanitizeRouteResult);
  else {
    branch = createBranch(context, new Date().toISOString());
    graph.branches.push(branch);
    graph.activeBranchId = branch.id;
  }
  writeSessionGraph(projectRoot, sessionKey, graph);
  return contextWithState(context, {
    mode: established ? base.routeState?.mode ?? "created" : "created", branchId: branch.id,
    branchCount: graph.branches.length, nodeCount: branch.nodes.length
  });
}
