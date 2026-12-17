import path from "node:path";

// Only adjacent, short labels, not a Cartesian product over a paragraph. Fences
// have already been skipped by the Markdown scanner. Keep the original location.
export function adjacentPair(line, number) {
  if (!line.includes("`")) return;
  const text = line.normalize("NFKC").replace(/^\s*(?:#{1,6}|[-*]|\|)\s*/, "");
  if (!/^\s*(?:#|\|)/.test(line) && !/^[^:|]{2,66}\s*[:|]/.test(text) && !/^\p{Script=Han}{2,16}\s+`[\w-]+`$/u.test(text)) return;
  const forward = text.match(/^(\p{Script=Han}{2,16})[\s:|]+`([a-zA-Z][a-zA-Z0-9_-]{2,63})`/u);
  if (forward) return [forward[1], forward[2].toLowerCase(), number];
  const reverse = text.match(/^`([a-zA-Z][a-zA-Z0-9_-]{2,63})`[\s:|]+(\p{Script=Han}{2,16})(?=$|[\s:|,。])/u);
  if (reverse) return [reverse[2], reverse[1].toLowerCase(), number];
}

const generic = new Set("readme index guide reference docs contract runbook spec api intro plan new 文档 说明 契约 指南 参考 接口 方案 示例 目录 名称 字段 类型 参数 备注 地址 新增".split(" "));
const words = new Intl.Segmenter("zh", { granularity: "word" });

// File stems provide candidate identifiers; only titles/labels from *different*
// files can corroborate one. Count a source once even if it links 30 times.
export function learnAssociations(owners) {
  const declared = new Set(owners.flatMap((doc) => doc.pairs.flat()));
  const votes = new Map();
  function add(a, b, source, line) {
    if (declared.has(a) || declared.has(b) || generic.has(a) || generic.has(b)) return;
    if (!votes.has(a)) votes.set(a, new Map());
    const choices = votes.get(a);
    if (!choices.has(b)) choices.set(b, new Map());
    const sources = choices.get(b);
    if (!sources.has(source)) sources.set(source, { path: source, line });
  }
  for (const doc of owners) {
    for (const [zh, symbol, line] of doc.adjacent) add(zh, symbol, doc.path, line);
    const stem = path.parse(doc.path).name.toLowerCase();
    const symbols = stem.split(/[-_.]+/).filter((s) => /^[a-z][a-z0-9]{2,47}$/.test(s) && !generic.has(s));
    if (!symbols.length || symbols.length > 6) continue;
    const label = (text, source, line) => {
      // Shared English tokens align the two sides of a mixed label. Do not
      // pair a noun after that boundary with a prefix from before it.
      const literal = text.slice(0, 120).toLowerCase();
      for (const match of literal.matchAll(/\p{Script=Han}+/gu)) {
        const phrase = match[0];
        let start = 0, end = symbols.length;
        for (const token of literal.matchAll(/[a-z0-9]+/g)) {
          const pos = symbols.indexOf(token[0]);
          if (pos < 0) continue;
          if (token.index < match.index) start = Math.max(start, pos + 1);
          else end = Math.min(end, pos);
        }
        const candidates = symbols.slice(start, end);
        if (!candidates.length) continue;
        const names = phrase.length <= 16 ? [phrase] : [];
        // A single identifier aligned to a short label should not tie with
        // every fragment of that same label (e.g. 异步 / 结算 / 异步结算).
        if (phrase.length > 3 && (symbols.length > 1 || !names.length)) {
          for (const { segment } of words.segment(phrase)) {
            if (segment.length >= 2 && segment.length <= 16) names.push(segment);
          }
        }
        for (const name of names) for (const symbol of candidates) add(name, symbol, source, line);
      }
    };
    const title = doc.headings.find((h) => h.level === 1);
    if (title) label(title.title, doc.path, title.line);
    for (const link of doc.backlinks) label(link.label, link.source, link.line);
  }
  // Reciprocal best: a generic module name co-occurring with many actions
  // should not become a synonym for each of them. Reject ties in either direction.
  const reverse = new Map();
  for (const [name, choices] of votes) for (const [term, sources] of choices) {
    if (!reverse.has(term)) reverse.set(term, new Map());
    reverse.get(term).set(name, sources);
  }
  function best(choices) {
    const [winner, runner] = [...choices].sort((a, b) => b[1].size - a[1].size);
    if (winner[1].size >= 2 && winner[1].size !== runner?.[1].size) return winner[0];
  }
  const reverseBest = new Map([...reverse].map(([term, choices]) => [term, best(choices)]));
  const learned = [];
  for (const [name, choices] of votes) {
    const term = best(choices);
    if (!term || reverseBest.get(term) !== name) continue;
    const sources = choices.get(term);
    learned.push({ name, term, support: sources.size, evidence: [...sources.values()].slice(0, 2) });
  }
  return learned;
}

// One insertion, deletion or substitution. Only suggest a unique correction for
// an unknown whole word, never rewrite an existing symbol or a short fragment.
function near(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + Number(a.length >= b.length)) === b.slice(i + Number(b.length >= a.length));
}

export function queryAssociations(cleaned, literal, index) {
  const candidates = new Map();
  for (const { name, term, support, evidence } of index.associations ?? []) {
    candidates.set(name, { term, support, evidence });
    candidates.set(term, { term: name, support, evidence });
  }
  const hints = [];
  const standalone = new Set(cleaned.match(/[a-z0-9_.:/-]+/g));
  for (const [name, item] of candidates) {
    if (literal.has(item.term)) continue;
    // A component of a path or snake_case identifier is not a standalone term.
    const present = /^\p{Script=Han}/u.test(name) ? cleaned.includes(name)
      : standalone.has(name);
    if (present) {
      hints.push({ ...item, via: name });
    }
  }
  // Declared terms may also be spelling candidates, but have priority over
  // learned pairs. Check for ambiguity across the two vocabularies together.
  for (const [name, term] of index.glossary ?? []) candidates.set(name, { term });
  if (!candidates.size) return [];
  const checked = new Set();
  for (const [word] of cleaned.matchAll(/\p{Script=Han}+|[a-z0-9_./:-]+/gu)) {
    if (hints.length >= 3 || checked.size >= 16) break;
    if (!/^(?:\p{Script=Han}{4,16}|[a-z][a-z0-9_-]{5,63})$/u.test(word) ||
        candidates.has(word) || index.idf?.idf.has(word) || checked.has(word)) continue;
    checked.add(word);
    let suggestion;
    for (const name of candidates.keys()) {
      // A question particle attached to a known Chinese name isn't a typo.
      if (word.length === name.length + 1 && word.includes(name) && /^\p{Script=Han}/u.test(name)) {
        suggestion = null;
        break;
      }
      if (!near(word, name)) continue;
      if (suggestion) {
        suggestion = null;
        break;
      }
      suggestion = name;
    }
    if (suggestion && !literal.has(suggestion)) {
      hints.push({ term: suggestion, via: word, spelling: true, evidence: candidates.get(suggestion).evidence });
    }
  }
  return hints.slice(0, 3);
}

// Only a file-location request can promote a referenced owner above a broad
// overview. Require the entire stem in order, never a partial identifier.
export function namedOwner(prompt, ranked) {
  if (!/在哪|哪里|何处|文件|文档|路径|位置|\b(?:where|file|path|document)\b/i.test(prompt)) return;
  const phrase = ` ${prompt.replace(/\s+/g, " ").replace(/[^a-z0-9_.:/ -]+/g, " | ")} `;
  const seeds = new Set(ranked.slice(0, 3).filter((item) => item.keyHits + item.bodyHits)
    .map((item) => item.document.path));
  let owner;
  for (const candidate of ranked) {
    const { document } = candidate;
    const stem = path.parse(document.path).name.toLowerCase();
    if (!/^[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*$/.test(stem) || generic.has(stem)) continue;
    const name = stem.replace(/[-_.]/g, " ");
    if (name.length < 5 || !(phrase.includes(` ${name} `) || phrase.includes(` ${stem} `))) continue;
    if (owner) return; // Multiple plausible file names: leave the lexical order intact.
    owner = candidate;
  }
  if (!owner) return;
  const sources = new Set(owner.document.backlinks.map((link) => link.source).filter((file) => seeds.has(file)));
  const compound = /[-_.]/.test(path.parse(owner.document.path).name);
  if (sources.size >= (compound ? 1 : 2)) return { owner, sources: [...sources], compound };
}

// One hop from a frozen set of seeds. Each seed gets one vote per neighbor;
// reciprocal links and independent citations matter more than link order.
export function graphNeighbors(seeds, owners, terms, tokenize) {
  const neighbors = new Map();
  for (const [position, seed] of seeds.entries()) {
    const edges = new Map();
    const visit = (target, link, direction) => {
      if (!owners.has(target) || seeds.some((doc) => doc.path === target)) return;
      const tokens = new Set(tokenize(`${link.label}\n${link.description}`));
      const hit = terms.some(({ term, via }) => !via && tokens.has(term));
      const strength = (direction === "out" ? 1 : 0.65) + (hit ? 1 : 0) + (link.anchor ? 0.25 : 0);
      const old = edges.get(target);
      const reciprocal = old && (old.reciprocal || old.direction !== direction);
      if (old && old.strength >= strength) {
        old.reciprocal = reciprocal;
        return;
      }
      edges.set(target, { seed: seed.path, seedRevision: seed.contentHash, direction, line: link.line, anchor: link.anchor,
        strength, hit, reciprocal: Boolean(reciprocal) });
    };
    for (const link of seed.links) visit(link.path, link, "out");
    for (const link of seed.backlinks) visit(link.source, link, "in");
    for (const [target, edge] of edges) {
      const document = owners.get(target);
      if (!neighbors.has(target)) neighbors.set(target, { document, evidence: [], score: 0 });
      const item = neighbors.get(target);
      item.evidence.push(edge);
      const degree = edge.direction === "out" ? seed.links.length : seed.backlinks.length;
      item.score += (edge.strength + Number(edge.reciprocal)) / Math.sqrt((1 + position) * (1 + Math.log1p(degree)));
    }
  }
  return [...neighbors.values()].sort((a, b) => b.score - a.score || b.document.authority - a.document.authority ||
    a.document.path.localeCompare(b.document.path));
}
