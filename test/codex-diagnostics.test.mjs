import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { compareCodexCache } from "../plugins/atlas/lib/codex-diagnostics.mjs";
import { resolveHookSessionKey } from "../plugins/atlas/lib/core.mjs";

const repo = path.resolve(import.meta.dirname, "..");
const source = path.join(repo, "plugins/atlas");
function project(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atlas codex-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plugin = path.join(root, "plugin copy");
  fs.cpSync(source, plugin, { recursive: true });
  const bin = path.join(root, "codex");
  const env = { PATH: process.env.PATH, HOME: root, CODEX_HOME: root, ATLAS_CODEX_BIN: bin,
    ATLAS_CACHE_DIR: path.join(root, "cache"), ATLAS_EMBED_ENABLED: "0" };
  const fake = (body) => fs.writeFileSync(bin, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
  const run = (args, input) => spawnSync(process.execPath, [path.join(source, "bin/atlas.mjs"), ...args],
    { cwd: root, env, input, encoding: "utf8", timeout: 5000 });
  return { root, plugin, env, fake, run };
}

test("fresh app-server hook metadata distinguishes enabled, trust, duplicates and same-version drift without disclosing commands", (t) => {
  const { root, plugin, env, fake, run } = project(t);
  fake(`
const assert = require('node:assert/strict');
assert.equal(process.argv[2], 'app-server');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params} = JSON.parse(line);
  if (method === 'initialized') return;
  if (method === 'initialize') return console.log(JSON.stringify({id,result:{}}));
  assert.equal(method,'hooks/list');
  assert.deepEqual(params.cwds,[process.cwd()]);
  const hooks = JSON.parse(process.env.TEST_HOOKS);
  console.log(JSON.stringify({id,result:{data:[{cwd:process.cwd(),hooks,errors:[]}]}}));
});`);
  const hook = { eventName: "userPromptSubmit", enabled: true, trustStatus: "trusted", source: "plugin",
    pluginId: "atlas@atlas", sourcePath: path.join(plugin, "hooks/hooks.json"), command: "private-command" };
  function probe(...hooks) {
    env.TEST_HOOKS = JSON.stringify([...hooks, { ...hook, pluginId: "other" }]);
    const res = run(["doctor", "--codex-hooks", "--json"]);
    assert.doesNotMatch(res.stdout + res.stderr, /private-command/);
    const report = JSON.parse(res.stdout);
    assert.equal(res.status, report.ready ? 0 : 1);
    return report;
  }
  const adapter = { ...hook, pluginId: null, source: "project", command: "python3 -X utf8 .atlas/hooks/trellis-active-only.py" };
  assert.equal(probe(hook, adapter).ready, true);
  assert.equal(probe({ ...hook, trustStatus: "untrusted" }).ready, false);
  assert.equal(probe({ ...hook, sourcePath: "relative/hooks/hooks.json" }).ready, false);
  assert.equal(probe({ ...adapter, command: "atlas hook" }).ready, false);
  assert.equal(probe({ ...hook, trustStatus: "managed" }).ready, true);
  assert.equal(probe({ ...hook, trustStatus: "modified" }).ready, false);
  assert.equal(probe({ ...hook, enabled: false }).ready, false);
  assert.equal(probe().ready, false);
  assert.equal(probe(hook, { ...hook, source: "project", pluginId: null, command: "atlas hook --platform codex" }).ready, false);
  fs.appendFileSync(path.join(plugin, "lib/trellis.mjs"), "\n// local change");
  const drift = probe(hook);
  assert.equal(drift.ready, false);
  assert.deepEqual(drift.hooks[0].cache, { status: "drift", changed: ["lib/trellis.mjs"] });
  assert.equal(compareCodexCache(source).status, "same-path");
  assert.equal(compareCodexCache(path.join(root, "absent")).status, "missing");
  assert.equal(fs.existsSync(env.ATLAS_CACHE_DIR), false);
  fs.symlinkSync(source, path.join(plugin, "other"));
  assert.deepEqual(compareCodexCache(plugin).changed, ["lib/trellis.mjs", "other"]);
  fake(`console.log('private-invalid-message');`);
  for (const bin of [env.ATLAS_CODEX_BIN, path.join(root, "missing-codex")]) {
    env.ATLAS_CODEX_BIN = bin;
    const failed = run(["doctor", "--codex-hooks", "--json"]);
    assert.equal(failed.status, 1);
    assert.doesNotMatch(failed.stdout + failed.stderr, /private-invalid-message/);
    assert.equal(JSON.parse(failed.stdout).ready, false);
  }
});

test("same local marketplace refreshes without remove and rejects a stale cache even when add succeeds", (t) => {
  const { root, plugin, env, fake, run } = project(t);
  env.CACHE = plugin;
  env.PACKAGE = repo;
  fake(`
const args=process.argv.slice(2).join(' ');
require('node:fs').appendFileSync('calls', args+'\\n');
if (args.startsWith('plugin marketplace list') && process.env.FAIL==='list') process.exit(2);
if (args==='plugin marketplace list --json') console.log(JSON.stringify({marketplaces:[{name:'atlas',root:process.env.PACKAGE}]}));
if (args==='plugin add --help' && process.env.FAIL!=='unsupported') console.log('  --json');
if (args==='plugin add atlas@atlas --json' && process.env.FAIL==='add') process.exit(2);
if (args==='plugin add atlas@atlas --json') console.log(JSON.stringify({pluginId:'atlas@atlas',installedPath:process.env.CACHE}));`);
  const first = run(["install", "--json"]);
  assert.equal(first.status, 0, first.stderr);
  fs.appendFileSync(path.join(plugin, "bin/atlas.mjs"), "\n// stale");
  const next = run(["install", "--json"]);
  assert.equal(next.status, 1);
  assert.match(next.stderr, /缓存未通过校验/);
  for (const failure of ["unsupported", "add", "list"]) {
    env.FAIL = failure;
    assert.equal(run(["install", "--json"]).status, 1);
  }
  delete env.FAIL;
  env.PACKAGE = root;
  const migration = run(["install", "--json"]);
  assert.equal(migration.status, 1);
  assert.match(migration.stderr, /未卸载插件/);
  assert.doesNotMatch(fs.readFileSync(path.join(root, "calls"), "utf8"), /remove|marketplace add/);
});

test("mixed host environments cannot silently attach a CLI or a declared hook to the wrong session", (t) => {
  const { root, env, run } = project(t);
  fs.cpSync(path.join(import.meta.dirname, "fixtures/project"), root, { recursive: true });
  assert.equal(run(["index"]).status, 0);
  env.CODEX_THREAD_ID = "codex-fixture";
  env.CLAUDE_CODE_SESSION_ID = "claude-fixture";
  assert.equal(resolveHookSessionKey({}, env), null);
  assert.equal(resolveHookSessionKey({ session_id: "other" }, env), resolveHookSessionKey({}, { CODEX_THREAD_ID: "other" }));
  const submit = (platform, prompt) => run(["hook", "--platform", platform], JSON.stringify({cwd:root,prompt})).stdout;
  assert.match(submit("codex", "帮我测试 consumer 接口"), /Atlas route/);
  assert.match(submit("codex", "继续"), /Atlas focus/);
  assert.doesNotMatch(submit("claude", "继续"), /Atlas focus/);
  delete env.CODEX_THREAD_ID;
  assert.match(submit("claude", "帮我测试 consumer 接口"), /Atlas route/);
  assert.doesNotMatch(submit("codex", "继续"), /Atlas focus/);
  env.CODEX_THREAD_ID = "codex-fixture";
  assert.equal(JSON.parse(run(["focus", "--json"]).stdout), null);
  delete env.CLAUDE_CODE_SESSION_ID;
  assert.match(run(["focus", "--json"]).stdout, /consumer-auth-orders/);
});
