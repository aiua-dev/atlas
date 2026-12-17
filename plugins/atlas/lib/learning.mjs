import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { resolveOwnerPath } from "./owner-path.mjs";

// A local retrieval hint, never a claim. Keep only short terms, line references
// and revision IDs, not prompts, snippets, identities or task/session history.
const digest = (text) => crypto.createHash("sha256").update(text).digest("hex");
const normalize = (text) => String(text ?? "").normalize("NFKC").trim().toLowerCase();
const validTerm = (value) => typeof value === "string" && /^(?:\p{Script=Han}{2,16}|[a-z][a-z0-9_-]{2,47})$/u.test(value);
const fileFor = (cachePath) => path.join(path.dirname(cachePath), "learning.json");

// Reports describe retrieval problems, never independent votes. Keep only
// bounded counts and recent per-project, per-alias retry keys for deduplication.
const count = (n) => Number.isSafeInteger(n) && n >= 0;
function validGap(gap) {
  return gap && validTerm(gap.alias) && count(gap.miss) && count(gap.mismatch) &&
    count(gap.miss + gap.mismatch) && count(gap.resolved) && gap.resolved <= gap.miss + gap.mismatch &&
    Array.isArray(gap.recent) && gap.recent.length <= 16 && gap.recent.every((key) => /^[0-9a-f]{32}$/.test(key));
}

function readState(file) {
  if (!fs.existsSync(file)) return { rows: [], gaps: [] };
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  if (state?.version === 1 && state.gaps === undefined) state.gaps = [];
  if (![1, 2].includes(state?.version) || !Array.isArray(state.gaps) || state.gaps.length > 500 ||
      !state.gaps.every(validGap) || new Set(state.gaps.map((g) => g.alias)).size !== state.gaps.length ||
      !Array.isArray(state.rows) || state.rows.length > 500 ||
      !state.rows.every((row) => row && validTerm(row.alias) && validTerm(row.term) &&
        [row.owner, row.evidence].every((ref) => ref && typeof ref.path === "string" &&
          Number.isSafeInteger(ref.line) && ref.line > 0 && typeof ref.revision === "string"))) {
    throw new Error("Atlas 学习记录格式无效，未覆盖原文件");
  }
  return state;
}

function summarize(gaps, entries) {
  return gaps.map(({ alias, miss, mismatch, resolved }) => {
    const groups = entries.filter((entry) => entry.alias === alias);
    const status = groups.find((entry) => entry.status !== "stale")?.status ?? groups[0]?.status ?? "unverified";
    const total = miss + mismatch;
    // A new failure after verification reopens the issue. Expired or conflicting
    // evidence makes the historical resolution insufficient for the current index.
    const pending = status === "active" ? total - resolved : total;
    return { alias, miss, mismatch, total, resolved, pending, status, repeated: pending >= 2 };
  }).sort((a, b) => b.pending - a.pending || b.total - a.total || a.alias.localeCompare(b.alias));
}

function reportGap(gaps, alias, report, event, index) {
  let gap = gaps.find((item) => item.alias === alias);
  if (!gap) {
    if (gaps.length >= 500) throw new Error("回退统计已达 500 个短称，请先检查并撤销无效称呼");
    gap = { alias, miss: 0, mismatch: 0, resolved: 0, recent: [] };
    gaps.push(gap);
  }
  const key = digest(JSON.stringify([index.realRoot, alias, event])).slice(0, 32);
  if (gap.recent.includes(key)) return false;
  gap.recent = [...gap.recent, key].slice(-16);
  gap[report]++;
  if (!validGap(gap)) throw new Error("回退统计超出范围");
  return true;
}

function reference(value, index, docs, term) {
  const match = /^(.+):([1-9]\d*)$/.exec(value ?? "");
  if (!match) throw new Error("需要项目相对路径和行号 PATH:LINE");
  const [, file, number] = match;
  const line = Number(number);
  const doc = docs.get(file);
  if (!doc || resolveOwnerPath(index.root, file) !== file || doc.knowledgeIssues?.length ||
      doc.decisions?.some((d) => line >= d.line && line <= d.endLine && d.status !== "accepted")) {
    throw new Error("只接受已索引的非任务真源，不使用无效或未采纳的决策作为证据");
  }
  const text = fs.readFileSync(path.join(index.root, file), "utf8");
  if (!doc.revision || digest(text) !== doc.contentHash) throw new Error("证据已变化，请先运行 atlas index . 并重新核实");
  const content = normalize(text.split(/\r?\n/)[line - 1]);
  const present = /^\p{Script=Han}/u.test(term) ? content.includes(term)
    : content.match(/[a-z0-9_-]+/g)?.includes(term);
  if (!present) throw new Error(`指定行未找到项目术语：${file}:${line}`);
  return { path: file, line, revision: doc.revision };
}

function classify(rows, docs) {
  const groups = new Map();
  const mappings = new Map();
  const declared = new Set([...docs.values()].flatMap((d) => d.pairs.flat()));
  for (const row of rows) {
    const current = [row.owner, row.evidence].every((ref) => docs.get(ref.path)?.revision === ref.revision);
    const id = digest(JSON.stringify([row.alias, row.term, row.owner]));
    const key = `${id}:${current}`;
    if (!groups.has(key)) groups.set(key, { id, alias: row.alias, term: row.term, owner: row.owner,
      evidence: [], status: current ? "candidate" : "stale" });
    const group = groups.get(key);
    group.evidence.push(row.evidence);
    if (!current) continue;
    if (!mappings.has(row.alias)) mappings.set(row.alias, new Set());
    mappings.get(row.alias).add(id);
  }
  for (const group of groups.values()) {
    if (group.status === "stale") continue;
    const hashes = new Set(group.evidence.map((ref) => docs.get(ref.path).contentHash));
    group.support = hashes.size;
    if (declared.has(group.alias)) group.status = "declared";
    else if (mappings.get(group.alias).size > 1) group.status = "ambiguous";
    else if (group.support >= 2) group.status = "active";
  }
  return [...groups.values()];
}

export function learningFeedback(cachePath, docs, prompt) {
  try {
    const { rows, gaps } = readState(fileFor(cachePath));
    const entries = rows.length ? classify(rows, docs) : [];
    const hints = entries.filter((g) => ["active", "candidate"].includes(g.status));
    const gap = prompt && uniqueAlias(gaps, prompt);
    const summary = gap && summarize([gap], entries)[0];
    return { hints, repeatedGap: summary?.repeated ? summary : undefined };
  } catch {
    // Corrupt optional feedback must never block normal retrieval or hooks.
    return { hints: [] };
  }
}

export function manageLearning(cachePath, index, docs, { alias, term, owner, evidence, list, forget,
  report, event, gaps: showGaps, dryRun = false }, sessionKey) {
  const file = fileFor(cachePath);
  if ([list, forget, showGaps, report !== undefined].filter(Boolean).length > 1 ||
      ((list || showGaps) && alias !== undefined) ||
      ((list || showGaps || forget || report !== undefined) && [term, owner, evidence].some((v) => v !== undefined)) ||
      (report !== undefined && !["miss", "mismatch"].includes(report)) ||
      (event !== undefined && (!report || !/^[a-zA-Z0-9_-]{1,64}$/.test(event)))) {
    throw new Error("learn 参数冲突或无效：--report miss|mismatch 只接受 --alias 和可选的 --event ID");
  }
  if (list || showGaps) {
    const { rows, gaps } = readState(file);
    const entries = classify(rows, docs);
    return showGaps ? { gaps: summarize(gaps, entries) } : { entries };
  }
  alias = normalize(alias);
  term = normalize(term);
  if (!validTerm(alias) || (!forget && !report && (!validTerm(term) || term === alias))) {
    throw new Error("需要不同的短称呼 --alias 和项目术语 --term（中文 2–16 字或英文标识符 3–48 字符）");
  }
  // A second writer must retry rather than silently overwriting a verification.
  const lock = `${file}.lock`;
  if (!dryRun) fs.mkdirSync(lock);
  try {
    let { rows, gaps } = readState(file);
    const before = rows.length + gaps.length;
    let changed = false;
    if (forget) {
      rows = rows.filter((row) => row.alias !== alias);
      gaps = gaps.filter((item) => item.alias !== alias);
    } else if (report) {
      const key = event ? `event:${event}` : sessionKey && `session:${sessionKey}`;
      if (!key) throw new Error("没有会话标识，请用 --event ID 指定本次回退的非敏感去重标识");
      changed = reportGap(gaps, alias, report, key, index);
    } else {
      const target = reference(owner, index, docs, term);
      const proofs = [target];
      if (evidence !== undefined) proofs.push(reference(evidence, index, docs, term));
      for (const proof of proofs) {
        const duplicate = rows.some((row) => row.alias === alias && row.term === term &&
          row.owner.path === target.path && row.owner.line === target.line && row.owner.revision === target.revision &&
          row.evidence.path === proof.path && row.evidence.revision === proof.revision);
        if (!duplicate) rows.push({ alias, term, owner: target, evidence: proof });
      }
      if (rows.length > 500) throw new Error("学习记录已达 500 条，请先检查并撤销无效称呼");
    }
    changed ||= rows.length + gaps.length !== before;
    const entries = classify(rows, docs).filter((g) => g.alias === alias);
    const gap = gaps.find((item) => item.alias === alias);
    if (!report && gap && gap.resolved !== gap.miss + gap.mismatch) {
      const active = entries.find((entry) => entry.status === "active");
      // An old index may still show a second vote whose file has since changed.
      // Do not close a new report on the strength of an unchecked prior vote.
      if (active) {
        for (const ref of active.evidence) reference(`${ref.path}:${ref.line}`, index, docs, active.term);
        gap.resolved = gap.miss + gap.mismatch;
        changed = true;
      }
    }
    if (changed && !dryRun) {
      const temp = path.join(lock, "new.json");
      fs.writeFileSync(temp, JSON.stringify({ version: 2, rows, gaps }) + "\n", { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, file);
    }
    return { dryRun, changed, written: changed && !dryRun, entries,
      ...(gap ? { gap: summarize([gap], entries)[0] } : {}) };
  } finally {
    if (!dryRun) fs.rmSync(lock, { recursive: true, force: true });
  }
}

// Avoid matching 流水 inside 流水线 or a component of a structured identifier.
function uniqueAlias(hints, prompt) {
  if (!hints.length) return;
  const text = normalize(prompt);
  const names = new Set(text.match(/[a-z0-9_./:-]+|\p{Script=Han}+/gu));
  for (const part of text.split(/[^\p{Script=Han}]+|的|查询|查看|请问|怎么|如何|在哪里|在哪|是什么|多少|为什么|吗/gu)) names.add(part);
  const matches = hints.filter((hint) => names.has(hint.alias));
  return matches.length === 1 ? matches[0] : undefined;
}

// Only an explicit project allowlist supplies text for automatic counts. Never
// extract an unknown name from a prompt, or infer a mismatch from a weak score.
export function trackMiss({ config, index, cachePath }, prompt, sessionKey, owners) {
  const names = config.feedback?.trackMissAliases;
  if (!sessionKey || !Array.isArray(names) || !names.length || names.length > 500) return;
  const allowed = [...new Set(names.filter((name) => typeof name === "string").map(normalize).filter(validTerm))];
  const match = uniqueAlias(allowed.map((alias) => ({ alias })), prompt);
  if (!match) return;
  try {
    const { gap } = manageLearning(cachePath, index, owners(index), { report: "miss", alias: match.alias }, sessionKey);
    return gap.repeated ? gap : undefined;
  } catch {
    // Optional metrics cannot interrupt a prompt, even on a read-only cache.
  }
}

export function matchLearning(hints, prompt) {
  const match = uniqueAlias(hints, prompt);
  if (!match) return;
  const { id, alias, term, owner, status, support, evidence } = match;
  return { id, alias, term, owner, status, support, evidence: evidence.slice(0, 2) };
}
