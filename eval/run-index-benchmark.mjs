#!/usr/bin/env node
// Offline, synthetic and isolated. Timings are observations, not CI thresholds.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildIndex, queryContext, queryHookContext } from "../plugins/atlas/lib/core.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-index-bench-"));
const root = path.join(dir, "project");
process.env.ATLAS_CACHE_DIR = path.join(dir, "cache");
process.env.ATLAS_EMBED_ENABLED = "0";
const prompts = ["field1570x2", "group17 timeout17", "service1678", "missingMarker", "API"];
const ms = (n) => Math.round(n * 100) / 100;
function metrics(times) {
  const sorted = [...times].sort((a, b) => a - b);
  return { count: times.length, medianMs: ms(sorted[Math.floor(sorted.length / 2)]),
    p95Ms: ms(sorted[Math.ceil(sorted.length * 0.95) - 1]) };
}

function measure(count, run, verify) {
  const times = [];
  for (let i = 0; i < count; i++) {
    const prompt = prompts[i % prompts.length];
    const start = performance.now();
    const result = run({ projectRoot: root, prompt });
    times.push(performance.now() - start);
    verify?.(result, prompt);
  }
  return { ...metrics(times), byPrompt: Object.fromEntries(prompts.map((prompt, j) =>
    [prompt, metrics(times.filter((_, i) => i % prompts.length === j))])) };
}

try {
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.mkdirSync(path.join(root, ".atlas"));
  fs.writeFileSync(path.join(root, ".atlas/config.json"), JSON.stringify({ version: 1,
    sources: [{ glob: "docs/**/*.md", role: "canonical-doc" }] }));
  for (let i = 0; i < 2000; i++) {
    const body = Array.from({ length: 10 }, (_, j) => `## module${j} group${i % 100}\n` +
      `field${i}x${j} timeout${i % 50} API status retry delay error value code\n`).join("");
    fs.writeFileSync(path.join(root, `docs/doc${i}.md`), `# service${i}\n${body}`);
  }
  const start = performance.now();
  const snapshot = buildIndex(root);
  const buildMs = ms(performance.now() - start);
  const { index, cachePath } = snapshot;
  const expected = new Map(prompts.map((prompt) => [prompt, queryContext({ projectRoot: root, prompt }, snapshot)]));
  assert.equal(expected.get("field1570x2").results[0].path, "docs/doc1570.md");
  assert.equal(expected.get("missingMarker").results.length, 0);
  const cache = measure(40, (options) => queryContext({ ...options, cacheOnly: true }), (result, prompt) => {
    assert.deepEqual(result.results, expected.get(prompt).results);
    assert.deepEqual(result.localCoverage, expected.get(prompt).localCoverage);
  });
  const hook = measure(20, (options) => queryHookContext({ ...options, env: {} }));
  console.log(JSON.stringify({ node: process.version, version: index.indexVersion, documents: index.stats.documents,
    sections: index.sectionIdf.total, bytes: fs.statSync(cachePath).size, buildMs, cache, hook }, null, 2));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
