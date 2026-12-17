// Local evidence is not a probability or an embedding score. Count overlapping
// Han n-grams once per character, and a structured identifier only as a whole.
const filler = new Set("where what is the how to does do this are a an in of for and can i please which file document".split(" "));

export function assessLocalCoverage(cleaned, terms, selected, rankScore) {
  const top = selected[0];
  if (!top) return { verdict: "uncovered", reason: "没有找到本地候选" };
  if (top.learning) return top.learning.status === "active"
    ? { verdict: "partial", reason: "有交叉核对过的回退经验，仍需确认本次口径" }
    : { verdict: "weak", reason: "只有待核实的回退经验" };
  const direct = new Set(top.matched.filter((item) => !item.via).map((item) => item.term));
  const symbols = new Set(terms.filter((item) => item.symbol && !item.via).map((item) => item.term));
  let total = 0, matched = 0, longestGap = 0, missingSymbol = false;
  const parts = cleaned.replace(/请帮我|帮我|这个|有没有|支持吗|可以吗|一下|的|吗|呢|了/gu, " ")
    .match(/[a-z0-9][a-z0-9_.:/-]*|\p{Script=Han}+/gu);
  for (const token of new Set(parts)) {
    if (token.length < 2 || filler.has(token)) continue;
    if (!/^\p{Script=Han}/u.test(token)) {
      total++;
      if (direct.has(token)) matched++;
      else if (symbols.has(token)) missingSymbol = true;
      continue;
    }
    total += token.length;
    if (direct.has(token)) { matched += token.length; continue; }
    const covered = new Set();
    for (let i = 0; i < token.length - 1; i++) {
      for (const n of [2, 3]) {
        if (i + n <= token.length && direct.has(token.slice(i, i + n))) {
          for (let j = i; j < i + n; j++) covered.add(j);
        }
      }
    }
    matched += covered.size;
    // Common words on both sides of a missing topic can inflate the ratio.
    let gap = 0;
    for (let i = 0; i < token.length; i++) {
      gap = covered.has(i) ? 0 : gap + 1;
      longestGap = Math.max(longestGap, gap);
    }
  }
  const ratio = total ? matched / total : 0;
  const result = (verdict, reason) => ({ verdict, reason, matched, total });
  const exact = top.matched.some((item) => item.symbol && !item.via);
  if (missingSymbol || longestGap >= 4) {
    return result("weak", missingSymbol ? "首项未命中完整标识符" : "首项缺少一段连续的查询词");
  }
  if (ratio < 0.5 || (!exact && !top.keyHits && direct.size < 2)) {
    return result("weak", "首项仅有零散命中或推测关联");
  }
  const next = selected[1];
  if (next?.matched && !next.graph && rankScore(next) >= rankScore(top) * 0.95 &&
      next.keyHits && top.keyHits && !top.citations) {
    return result("ambiguous", "多个来源的直接命中接近，需对照适用范围");
  }
  if (ratio >= 0.8 && (exact || top.keyHits >= 2 || (top.keyHits && top.bodyHits))) {
    return result("strong", "首项覆盖大部分原词，且有标题或标识符依据");
  }
  return result("partial", "仅有部分直接依据，需补查缺失条件");
}

export function localNotice(assessment) {
  if (!assessment) return "";
  const gap = assessment.repeatedGap;
  const review = gap ? `[Atlas 回退] “${gap.alias}”有 ${gap.pending} 次待复核反馈。请核对项目用语与真源，不以次数认定同义。` : "";
  if (assessment.verdict === "strong") return review;
  const labels = { partial: "部分命中", weak: "依据弱", ambiguous: "多解", uncovered: "未命中", missing: "缺少有效索引" };
  const next = assessment.verdict === "missing" ? "请先运行 atlas index .。" :
    "这不证明答案存在或不存在；请聚焦搜索或核对代码，仍有关键歧义再确认。";
  return `[Atlas 本地检索] ${labels[assessment.verdict]}：${assessment.reason}。${next}` + (review ? `\n${review}` : "");
}

/**
 * 无答案检测。
 *
 * 动机：实际使用中「知识库里根本没有这个信息」是常见情况。此前的行为是
 * 返回相似度最高的若干文档，不给任何提示——模型会把不相关的候选当作答案依据。
 * 说「没有」比给一堆错误候选有用得多。
 *
 * 判据基于首名相似度的绝对值。阈值来自实测：用 100 道有答案的题与 20 道
 * 库中确实不存在的题对比，两者的首名相似度分布有明显分离——
 * 有答案题的中位 0.605、最低 0.412；无答案题的中位 0.384、最高 0.533。
 *
 * 实测取舍（阈值 → 召回率 / 误报率）：
 *   0.42 → 99% / 20%      0.48 → 86% / 10%      0.55 → 64% / 0%
 * 默认取 0.48：宁可偶尔对不相关的问题给出候选（可被模型自行判断），
 * 也不要频繁地对有答案的问题说「没有」（那会直接导致漏检）。
 */

const DEFAULT_THRESHOLD = 0.48;
const LOW_CONFIDENCE_RATIO = 0.9;

function envNumber(env, names, fallback) {
  for (const name of names) {
    const raw = env?.[name];
    if (raw === undefined || raw === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  }
  return fallback;
}

/**
 * 解析阈值配置。允许按项目覆盖，便于语料差异大的项目自行校准。
 */
export function resolveCoverageConfig({ env = process.env } = {}) {
  const threshold = envNumber(env, ["ATLAS_COVERAGE_THRESHOLD"], DEFAULT_THRESHOLD);
  const disabled = /^(1|true|yes|on)$/i.test(env?.ATLAS_COVERAGE_DISABLED ?? "");
  return { threshold, disabled };
}

/**
 * 判定检索结果是否覆盖了提问。
 *
 * @param {Array<{score:number, document?:object}>} ranked 按相似度降序的候选
 * @param {object} options
 * @returns {{verdict:"covered"|"weak"|"uncovered", topScore:number, threshold:number, reason:string}}
 */
export function assessCoverage(ranked, { threshold = DEFAULT_THRESHOLD, disabled = false } = {}) {
  if (disabled) {
    return { verdict: "covered", topScore: ranked[0]?.score ?? 0, threshold, reason: "检测已关闭" };
  }
  if (!ranked || ranked.length === 0) {
    return { verdict: "uncovered", topScore: 0, threshold, reason: "没有可用的候选" };
  }

  const topScore = ranked[0].score;
  if (topScore >= threshold) {
    return { verdict: "covered", topScore, threshold, reason: "首名超过覆盖阈值" };
  }
  // 接近阈值时给出弱覆盖提示：候选可能相关但不是直接答案，提示模型自行复核。
  if (topScore >= threshold * LOW_CONFIDENCE_RATIO) {
    return {
      verdict: "weak",
      topScore,
      threshold,
      reason: "首名接近阈值，候选可能部分相关"
    };
  }
  return {
    verdict: "uncovered",
    topScore,
    threshold,
    reason: "首名低于覆盖阈值，知识库很可能没有该主题"
  };
}

/**
 * 生成给模型看的覆盖度提示。
 *
 * uncovered 时明确建议停止在本库中检索并转向其他途径；
 * weak 时提示核对而非直接采信。措辞避免绝对化，因为阈值判据是统计性的。
 */
export function formatCoverageNotice(assessment) {
  const pct = (value) => `${(value * 100).toFixed(1)}%`;
  if (assessment.verdict === "covered") return null;
  if (assessment.verdict === "weak") {
    return [
      `[Atlas 覆盖度] 弱：最佳候选相似度 ${pct(assessment.topScore)}，覆盖阈值为 ${pct(assessment.threshold)}。`,
      "候选可能只与提问部分相关，请核对内容后再采信；若明显不符，改用一次聚焦搜索或直接询问用户。"
    ].join("\n");
  }
  return [
    `[Atlas 覆盖度] 未覆盖：最佳候选相似度 ${pct(assessment.topScore)}，低于覆盖阈值 ${pct(assessment.threshold)}。`,
    "知识库很可能没有这个主题的当前事实，以下候选大概率不相关。",
    "不要把它们当成答案依据；应当说明未找到，并转向代码、运行态或向用户确认。"
  ].join("\n");
}

export { DEFAULT_THRESHOLD, LOW_CONFIDENCE_RATIO };
