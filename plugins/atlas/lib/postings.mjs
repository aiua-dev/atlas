import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

// The hash only selects a page; look up the exact token inside that page.
const BUCKETS = 1024;
function bucket(word) {
  let hash = 2166136261;
  for (let i = 0; i < word.length; i++) hash = Math.imul(hash ^ word.charCodeAt(i), 16777619);
  return (hash ^ (hash >>> 16)) & (BUCKETS - 1);
}

// Each term has two sorted lists: document ids and (document id, local section id)
// pairs. Count a unit once across all fields. TF stays in the source's own page.
export function invert(documents, excluded) {
  const pages = Array.from({ length: BUCKETS }, () => new Map());
  const stats = [0, 1].map(() => ({ total: 0, averages: {}, populated: {} }));
  function add(unit, id, section) {
    const table = stats[section === undefined ? 0 : 1];
    table.total++;
    const seen = new Set();
    for (const [key, { tf, length }] of Object.entries(unit.fields)) {
      if (!length) continue;
      table.averages[key] = (table.averages[key] ?? 0) + length;
      table.populated[key] = (table.populated[key] ?? 0) + 1;
      for (const term of Object.keys(tf)) seen.add(term);
    }
    for (const term of seen) {
      const page = pages[bucket(term)];
      let row = page.get(term);
      if (!row) page.set(term, row = [[], []]);
      if (section === undefined) row[0].push(id);
      else row[1].push(id, section);
    }
  }
  documents.forEach((doc, id) => {
    if (excluded(doc)) return;
    add(doc, id);
    doc.sections.forEach((unit, section) => add(unit, id, section));
  });
  for (const table of stats) {
    for (const key of Object.keys(table.averages)) table.averages[key] /= table.populated[key];
    delete table.populated;
    table.total ||= 1;
  }
  return attach({ idf: stats[0], sectionIdf: stats[1] }, (id) => pages[id]);
}

function attach(index, page) {
  const lookup = (term) => page(bucket(term)).get(term);
  for (const [kind, table] of [index.idf, index.sectionIdf].entries()) {
    const frequency = (term) => (lookup(term)?.[kind].length ?? 0) / (kind + 1);
    const weights = [];
    table.idf = {
      has: (term) => frequency(term) > 0,
      get(term) {
        const df = frequency(term);
        if (df) return weights[df] ??= Math.log1p((table.total - df + 0.5) / (df + 0.5));
      }
    };
  }
  index.page = page;
  index.lookup = lookup;
  return index;
}

export function candidatesFor(index, terms) {
  const hits = new Map();
  for (const { term } of terms) {
    const row = index.lookup?.(term);
    if (!row) continue;
    const [docs, sections] = row;
    for (const id of docs) if (!hits.has(id)) hits.set(id, new Set());
    for (let i = 0; i < sections.length; i += 2) {
      const id = sections[i];
      if (!hits.has(id)) hits.set(id, new Set());
      hits.get(id).add(sections[i + 1]);
    }
  }
  // Preserve the old scan order for ties, independent of query word order.
  return [...hits.keys()].sort((a, b) => a - b).map((id) =>
    [index.documents[id], [...hits.get(id)].sort((a, b) => a - b)]);
}

// One atomic JSON file. Skip the pages array to read the small manifest at the
// end. Offsets are UTF-8 bytes relative to the array, not JS string positions.
const prefix = '{"pageBytes":"';
const separator = '","pages":[';
const width = 12;
const start = prefix.length + width + separator.length;

function checksum(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

// Extra integrity fields are optional for local v9 reads, mandatory when
// exporting a snapshot to another root. No per-query full-file hash.
function encodeManifest(data) {
  const { manifestHash, ...payload } = data;
  return JSON.stringify({ ...payload, manifestHash: checksum(JSON.stringify(payload)) });
}

function writePages(fd, index) {
  const digest = createHash("sha256");
  let buffer = "", size = 0;
  function flush() {
    if (buffer) {
      digest.update(buffer);
      fs.writeFileSync(fd, buffer);
    }
    buffer = "";
  }
  function append(value) {
    const text = JSON.stringify(value);
    if (size) { buffer += ","; size++; }
    const length = Buffer.byteLength(text);
    const range = [size, length, checksum(text)];
    buffer += text;
    size += length;
    if (buffer.length >= 512 * 1024) flush();
    return range;
  }
  const buckets = Array.from({ length: BUCKETS }, (_, i) => {
    const page = index.page(i);
    return page.size ? append([...page]) : null;
  });
  const documents = index.documents.map(({ fields, headings, sections, ...meta }) => {
    // Keep short documents in one read. For long ones the document page only
    // holds section ranges; a sparse hit need not parse all sibling windows.
    const split = sections.length > 1 && sections.reduce((n, s) => n + s.fields.body.length, 0) > 1200;
    const detail = append(split ? { fields, headings, units: sections.map(append) } : { fields, headings, sections });
    return { ...meta, detail };
  });
  flush();
  const { idf, sectionIdf } = index;
  const stats = ({ total, averages }) => ({ total, averages });
  const header = encodeManifest({ ...index, idf: stats(idf), sectionIdf: stats(sectionIdf), documents, buckets,
    pagesHash: digest.digest("hex") });
  fs.writeFileSync(fd, `],${header.slice(1)}`);
  return size;
}

export function writeIndex(file, index) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, `${prefix}${"0".repeat(width)}${separator}`);
      const length = String(writePages(fd, index)).padStart(width, "0");
      if (length.length !== width || fs.writeSync(fd, length, prefix.length) !== width) throw new Error("索引头写入失败");
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

function read(fd, position, length) {
  const buf = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length;) {
    const n = fs.readSync(fd, buf, offset, length - offset, position + offset);
    if (!n) throw new Error("Atlas 索引不完整");
    offset += n;
  }
  return buf.toString("utf8");
}

// Publish a private worktree snapshot from this open file, never by reopening
// the path (a refresh may already have replaced it). Only the root changes;
// page ranges are relative to the array and remain valid. Don't replace a
// concurrent writer's index, and never link the owner's file into the tree.
export function seedIndex(fd, file, root, check) {
  const prelude = read(fd, 0, start);
  const tail = start + Number(prelude.slice(prefix.length, prefix.length + width)) + 2;
  const { manifestHash, ...manifest } = JSON.parse("{" + read(fd, tail, fs.fstatSync(fd).size - tail));
  if (!manifest.pagesHash || manifestHash !== checksum(JSON.stringify(manifest))) return;
  const digest = createHash("sha256");
  manifest.root = root;
  manifest.realRoot = fs.realpathSync(root);
  manifest.stats = { documents: manifest.documents.length, readCount: 0, reusedCount: manifest.documents.length };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  const out = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(out, prelude);
    const buffer = Buffer.allocUnsafe(Math.min(tail, 512 * 1024));
    for (let offset = start; offset < tail - 2;) {
      check();
      const length = fs.readSync(fd, buffer, 0, Math.min(buffer.length, tail - 2 - offset), offset);
      if (!length) throw new Error("Atlas 索引不完整");
      const chunk = buffer.subarray(0, length);
      digest.update(chunk);
      fs.writeFileSync(out, chunk);
      offset += length;
    }
    if (digest.digest("hex") !== manifest.pagesHash) return;
    fs.writeFileSync(out, `],${encodeManifest(manifest).slice(1)}`);
    check();
    fs.linkSync(temp, file);
  } finally {
    fs.closeSync(out);
    fs.rmSync(temp, { force: true });
  }
}

export function readIndex(fd) {
  const size = fs.fstatSync(fd).size;
  const prelude = read(fd, 0, Math.min(start, size));
  if (!prelude.startsWith(prefix)) {
    const legacy = JSON.parse(read(fd, 0, size));
    return [7, 8].includes(legacy?.indexVersion) ? legacy : null;
  }
  const length = Number(prelude.slice(prefix.length, prefix.length + width));
  const tail = start + length + 2;
  if (!Number.isSafeInteger(length) || length < 0 || tail >= size) throw new Error("Atlas 索引头无效");
  const index = JSON.parse("{" + read(fd, tail, size - tail));
  if (index.buckets?.length !== BUCKETS || !index.idf?.averages || !index.sectionIdf?.averages ||
      index.documents?.length !== index.stats?.documents) throw new Error("Atlas 索引不完整");
  function load(range, kind) {
    try {
      const [offset, bytes] = range;
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(bytes) || offset < 0 || bytes <= 0 ||
          offset + bytes > length) throw new Error("Invalid index range");
      const text = read(fd, start + offset, bytes);
      if (checksum(text) !== range[2]) throw new Error("Index checksum mismatch");
      const value = JSON.parse(text);
      if (kind === "bucket") return new Map(value);
      if (!value.fields) throw new Error("Invalid fields");
      if (kind === "section") return value;
      if (value.units) {
        const sections = new Array(value.units.length);
        value.units.forEach((unit, id) => {
          let section;
          Object.defineProperty(sections, id, { enumerable: true, get: () => section ??= load(unit, "section") });
        });
        value.sections = sections;
      }
      if (!value.headings || !value.sections) throw new Error("Invalid document");
      return value;
    } catch (cause) {
      throw Object.assign(new Error("Atlas 索引页无效", { cause }), { code: "ATLAS_PAGE" });
    }
  }
  for (const doc of index.documents) {
    const range = doc.detail;
    delete doc.detail;
    let detail;
    for (const key of ["fields", "headings", "sections"]) {
      Object.defineProperty(doc, key, { enumerable: true, get: () => (detail ??= load(range, "doc"))[key] });
    }
  }
  const pages = new Map();
  return attach(index, (id) => {
    if (!pages.has(id)) pages.set(id, index.buckets[id] ? load(index.buckets[id], "bucket") : new Map());
    return pages.get(id);
  });
}
