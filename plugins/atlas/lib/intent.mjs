// Query-local leads, not a persistent glossary or a decision-status classifier.
const noise = /文件|文档|路径|契约|约束|实现|规范|接口|步骤|如何|哪里|什么|哪些|哪个|怎么|数据|这个|问题|需要|是否|查询|[的了是在与和从到]/u;
const generic = new Set("where what how which from file path document for the and with is are do does to in of spec contract guide runbook reference overview api app index readme admin service data".split(" "));
const conjunction = /[与和及、]|\band\b/u;
const han = /^\p{Script=Han}/u;
const words = (text) => new Set(text.match(/[a-z][a-z0-9]+/g));
const normalize = (text) => text.normalize("NFKC").toLowerCase();

export function queryIntent(text, terms) {
  if (text.length > 512) return;
  const constraint = /契约|实施约束|实现约束|规范|\b(?:spec|contract)\b/.test(text);
  const chain = /调用链|链路|流程|来源|从哪|从.*到|怎么|如何|\b(?:flow|how|trace)\b/.test(text);
  const location = /在哪|哪里|何处|文件|文档|路径|\b(?:where|path|file)\b/.test(text);
  const coordinated = conjunction.test(text);
  if (!(constraint || chain || location || coordinated)) return;
  const kind = constraint ? "constraint" : chain ? "flow" : location ? "location" : "joint";
  const parts = new Map();
  const standalone = new Map();
  for (const match of text.matchAll(/[a-z0-9][a-z0-9_.:/-]*/g)) {
    if (!standalone.has(match[0])) standalone.set(match[0], match.index);
  }
  for (const { term, via, hint } of terms) {
    if (hint?.spelling) continue;
    const word = via ?? term;
    if (generic.has(word) || noise.test(word) || word.length < 2 || word.length > 48) continue;
    const start = han.test(word) ? text.indexOf(word) : standalone.get(word);
    if (start === undefined || start < 0) continue;
    if (!parts.has(word)) {
      if (parts.size >= 24) continue;
      parts.set(word, { word, start, end: start + word.length });
    }
    if (via) parts.get(word).alias = term;
  }
  if (parts.size < 2) return;
  const ordered = [...parts.values()].sort((a, b) => a.start - b.start);
  return { kind, parts: ordered, coordinated, text };
}

// Excess section overlap above independent occurrence. Do not infer translations
// from publication frequency, a single long file or already defined terms.
function correlations(index, owners) {
  const cache = new Map();
  const exhausted = () => cache.size >= 64;
  const reserved = new Set(index.associations.flatMap(({ name, term }) => [name, term]));
  for (const doc of owners.values()) for (const [a, b] of doc.pairs) { reserved.add(a); reserved.add(b); }
  function units(word) {
    if (!cache.has(word)) {
      // Bound extra posting reads even with 64 unrelated, long English titles.
      if (exhausted()) return;
      const rows = index.lookup(word)?.[1] ?? [];
      const set = new Map();
      if (rows.length <= 2048) {
        for (let i = 0; i < rows.length; i += 2) set.set(`${rows[i]}:${rows[i + 1]}`, rows[i]);
      }
      cache.set(word, set);
    }
    return cache.get(word);
  }
  function overlap(word, label) {
    if (reserved.has(word) || reserved.has(label) || generic.has(label) || label.length < 3) return;
    const a = units(word);
    if (!a || a.size < 3) return;
    const b = units(label);
    if (!b || b.size < 3) return;
    const shared = new Set();
    let n = 0;
    for (const [key, id] of a) {
      if (!b.has(key)) continue;
      const doc = index.documents[id];
      if (doc.knowledgeIssues) continue;
      n++;
      shared.add(doc.contentHash);
    }
    if (shared.size < 3) return;
    const norm = Math.sqrt(a.size * b.size);
    const strength = n / norm - norm / index.sectionIdf.total;
    if (strength >= 0.11) return { strength, support: shared.size };
  }
  return { overlap, exhausted };
}

function alignment(plan, document, overlap) {
  const title = normalize(document.title);
  const labels = words(title);
  if (labels.size > 16) return [];
  const pairs = [];
  for (const part of plan.parts) {
    const { word, alias } = part;
    if (han.test(word) ? title.includes(word) : labels.has(word)) {
      pairs.push({ part, term: word, weight: 3 });
    } else if (alias) {
      // A plural project alias can support a singular title only when the
      // original plural is also present in this source.
      if (labels.has(alias)) pairs.push({ part, term: alias, weight: 2 });
      else if (alias.length > 4 && /[^s]s$/.test(alias) && labels.has(alias.slice(0, -1)) &&
          Object.hasOwn(document.fields.body.tf, alias)) pairs.push({ part, term: alias.slice(0, -1), weight: 2 });
    } else if (han.test(word) && word.length === 2 && document.role === "implementation-constraint") {
      for (const term of labels) {
        const match = overlap(word, term);
        if (match) pairs.push({ part, term, weight: 1 + match.strength, support: match.support });
      }
    }
  }
  // Overlapping n-grams and repeated title terms cannot vote twice.
  const matches = [];
  for (const pair of pairs.sort((a, b) => b.weight - a.weight || b.part.word.length - a.part.word.length)) {
    if (matches.some((m) => m.term === pair.term || (m.part.start < pair.part.end && pair.part.start < m.part.end))) continue;
    matches.push(pair);
  }
  return matches.sort((a, b) => a.part.start - b.part.start);
}

function corroboration(document, matches, owners) {
  const sources = new Map();
  for (const { source, label, line } of document.backlinks) {
    const ref = owners.get(source);
    if (!ref || ref.knowledgeIssues || sources.has(ref.contentHash)) continue;
    const text = normalize(label), tokens = words(text);
    if (matches.every(({ term }) => han.test(term) ? text.includes(term) : tokens.has(term))) {
      sources.set(ref.contentHash, { source, line });
      if (sources.size === 2) return [...sources.values()];
    }
  }
}

function evidenceFor(plan, item, overlap, owners) {
  const { document } = item;
  const constraint = document.role === "implementation-constraint" || document.role === "api-contract";
  if (plan.kind === "constraint" && !constraint) return;
  const matches = alignment(plan, document, overlap);
  const scope = matches[0]?.part;
  if (!scope || scope.start !== plan.parts[0].start) return;
  const sources = corroboration(document, matches, owners);
  if (!sources) return;
  const direct = (word) => item.matched.some((hit) => hit.term === word && !hit.via);
  const inferred = matches.filter((m) => m.support);
  if (inferred.length && !matches.some((m) => direct(m.part.word))) return;
  // For “X 的 A 与 B”, B may be a detail in the same passage as X. A plain
  // “X 与 B” needs both subjects in the title, not an incidental mention of B.
  const passage = item.best?.unit.fields.body.tf;
  if (matches.length === 1 && plan.coordinated && constraint && passage && Object.hasOwn(passage, scope.word)) {
    const extra = plan.parts.find((p) => p.alias && p.start >= scope.end && Object.hasOwn(passage, p.word) &&
      /^\s*的\s*\p{Script=Han}{2,8}[与和及、]\s*$/u.test(plan.text.slice(scope.end, p.start)) &&
      Object.hasOwn(document.fields.body.tf, p.alias));
    if (extra) matches.push({ part: extra, term: extra.alias, weight: 1, body: true });
  }
  if (matches.length < 2) return;
  const gap = plan.text.slice(scope.end, matches[1].part.start);
  if (!matches[1].body && gap.replace(/[\s的、与和及]|\band\b/gu, "")) return;
  if (inferred.length === matches.length && !inferred.every((m) => Object.hasOwn(document.fields.descriptions.tf, m.term))) return;
  if (inferred.length && inferred.length < matches.length && !matches[1].body &&
      plan.kind !== "constraint" && matches.filter((m) => !m.support).length < 2) return;
  const evidence = matches.slice(0, 4).map(({ part, term, support, body }) => ({ word: part.word, term,
    basis: body ? "body" : support ? "overlap" : part.word === term ? "literal" : "alias", ...(support ? { support } : {}) }));
  return { item, evidence, sources, score: matches.slice(0, 4).reduce((sum, m) => sum + m.weight, 0) };
}

// Insert at most one lead after coverage, graph expansion and verified feedback.
// Never seed another hop or let a guessed association establish a branch.
export function supplement(plan, index, owners, ranked, selected, slots, symbols) {
  if (!plan || !selected.length || slots < 2 || selected.some((s) => s.learning || s.citations)) return;
  const { overlap, exhausted } = correlations(index, owners);
  const choices = [];
  for (const item of ranked.slice(0, 64)) {
    const { document } = item;
    if (document.knowledgeIssues || document.decisions || document.role === "knowledge-entrypoint" || document.backlinks.length < 2) continue;
    if (symbols.some(({ term }) => !item.matched.some((hit) => hit.term === term && !hit.via))) continue;
    const choice = evidenceFor(plan, item, overlap, owners);
    if (exhausted()) return; // A partial comparison cannot establish a unique winner.
    if (choice) choices.push(choice);
  }
  const [best, second] = choices.sort((a, b) => b.score - a.score);
  if (!best || second?.score === best.score || selected.some((s) => s.document === best.item.document)) return;
  const intent = { kind: plan.kind, evidence: best.evidence, sources: best.sources };
  if (selected.length === slots) selected.pop();
  selected.splice(1, 0, { ...best.item, intent });
}
