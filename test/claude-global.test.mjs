import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_COMMAND } from "../plugins/atlas/lib/claude-install.mjs";

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atlas user 'test-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "project");
  const home = path.join(base, "user config");
  const cache = path.join(base, "cache");
  const file = path.join(home, "settings.json");
  const project = path.join(root, ".claude/settings.json");
  fs.mkdirSync(home);
  fs.cpSync(path.join(import.meta.dirname, "fixtures/project"), root, { recursive: true });
  fs.cpSync(path.join(import.meta.dirname, "../plugins"), path.join(base, "plugins"), { recursive: true });
  const cli = path.join(base, "plugins/atlas/bin/atlas.mjs");
  const guard = path.join(base, "guard.cjs");
  fs.writeFileSync(guard, "global.fetch = () => process.exit(42);");
  const env = { HOME: base, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: home, ATLAS_CACHE_DIR: cache,
    ATLAS_HOME: base, ATLAS_EMBED_ENABLED: "0", NODE_OPTIONS: `--require=\"${guard}\"` };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: "utf8" });
  const ok = (...args) => {
    const res = run(...args, "--json");
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  const install = () => ok("install", "--claude", "--global");
  const submit = (prompt, session_id = "fixture", cwd = root, searchPath = "") => {
    const hook = JSON.parse(fs.readFileSync(file)).hooks.UserPromptSubmit.flatMap(g => g.hooks).find(h => h.args?.includes("--global"));
    const res = spawnSync(hook.command, hook.args, { cwd, encoding: "utf8", env: { ...env, PATH: searchPath, ATLAS_EMBED_ENABLED: "1",
      ATLAS_EMBED_API_KEY: "fake", CLAUDE_CODE_SESSION_ID: "wrong-parent" },
      input: JSON.stringify({ cwd, prompt, session_id, hook_event_name: "UserPromptSubmit" }) });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, "");
    if (!res.stdout) return "";
    const { hookSpecificOutput: output } = JSON.parse(res.stdout);
    assert.equal(output.hookEventName, "UserPromptSubmit");
    return output.additionalContext;
  };
  return { base, root, cache, project, file, run, ok, install, submit, env };
}

const command = (command) => ({ type: "command", command });
const settings = (...hooks) => ({ hooks: { UserPromptSubmit: [{ hooks }] } });
const request = "帮我测试 consumer 接口";

test("global exec hook survives a restricted PATH and moves with the CLI; unrelated settings survive install and removal", (t) => {
  const { file, project, ok, install, submit } = fixture(t);
  const original = settings({ ...command("other"), async: true }, command("atlas hook --custom"), { type: "prompt", prompt: "keep" });
  original.model = "keep";
  original.hooks.Stop = [{ hooks: [command("stop")] }];
  fs.writeFileSync(file, JSON.stringify(original), { mode: 0o600 });
  assert.equal(install().changed, true);
  assert.equal(install().changed, false);
  assert.equal(fs.existsSync(project), false);
  assert.equal(ok("doctor").claudeScopes.global.registered, true);
  const edited = JSON.parse(fs.readFileSync(file));
  const entry = edited.hooks.UserPromptSubmit[1];
  entry.hooks[0].args[0] = path.resolve("old/plugins/atlas/bin/atlas.mjs");
  edited.hooks.UserPromptSubmit.push(entry, ...settings(command("atlas hook")).hooks.UserPromptSubmit);
  fs.writeFileSync(file, JSON.stringify(edited));
  assert.equal(ok("doctor").claudeScopes.global.outdated, true);
  assert.equal(install().changed, true);
  assert.equal(JSON.parse(fs.readFileSync(file)).hooks.UserPromptSubmit.length, 2);
  ok("index");
  assert.match(submit(request), /consumer-auth-orders/);
  assert.equal(ok("uninstall-claude", "--global").changed, true);
  assert.equal(ok("uninstall-claude", "--global").changed, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), original);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("global rejects scope confusion, invalid structure, and symlink replacement without touching originals", (t) => {
  const { base, file, project, run } = fixture(t);
  for (const args of [["install", "--global"], ["install-codex", "--claude", "--global"],
    ["install", "--claude", "--global", "."], ["install", "--claude", "--global", "--command", "custom"],
    ["uninstall-claude", "--global", "."], ["install", "--claude", "--globl"]]) assert.notEqual(run(...args).status, 0);
  assert.ok(!fs.existsSync(file) && !fs.existsSync(project));
  for (const raw of ["[", "null", "[]", '{"hooks":false}', '{"hooks":{"UserPromptSubmit":[{}]}}']) {
    fs.writeFileSync(file, raw);
    assert.notEqual(run("install", "--claude", "--global").status, 0);
    assert.equal(fs.readFileSync(file, "utf8"), raw);
  }
  const target = path.join(base, "target");
  fs.writeFileSync(target, "{}");
  fs.unlinkSync(file);
  fs.symlinkSync(target, file);
  assert.notEqual(run("install", "--claude", "--global").status, 0);
  assert.equal(fs.readlinkSync(file), target);
  assert.equal(fs.readFileSync(target, "utf8"), "{}");
});

test("global is offline, requires an indexed project, never executes its scripts and shares Claude focus with the CLI", (t) => {
  const { base, root, cache, ok, install, submit, env } = fixture(t);
  install();
  assert.equal(submit(request, "empty", base), "");
  assert.equal(submit(request), "");
  assert.equal(fs.existsSync(cache), false);
  const scripts = path.join(root, ".trellis/scripts");
  fs.mkdirSync(scripts, { recursive: true });
  fs.writeFileSync(path.join(scripts, "task.py"), "raise RuntimeError('not trusted')");
  ok("index");
  assert.match(submit(request), /^\[Atlas route\]/);
  assert.match(submit("继续"), /^\[Atlas focus\]/);
  assert.equal(submit("继续", "other"), "");
  env.CLAUDE_CODE_SESSION_ID = "fixture";
  assert.match(ok("focus").results[0].path, /consumer-auth-orders/);
  env.CLAUDE_CODE_SESSION_ID = "other";
  assert.equal(ok("focus"), null);
  assert.match(submit("implementation constraint", "lexical"), /Atlas/);
  assert.deepEqual(ok("learn", "--gaps"), { gaps: [] });
});

test("global yields before writes to project/local registrations including legacy; sync reuses the user hook", (t) => {
  const { root, project, ok, install, submit } = fixture(t);
  install();
  fs.mkdirSync(path.dirname(project), { recursive: true });
  ok("index");
  const sync = ok("sync");
  assert.equal(sync.hooks.find(h => h.platform === "claude").status, "present");
  assert.equal(fs.existsSync(project), false);
  const child = path.join(root, "docs");
  const local = path.join(root, ".claude/settings.local.json");
  const bin = path.join(root, "test bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "atlas"), "#!/bin/sh\n: > probe-should-not-run\n", { mode: 0o755 });
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  for (const f of [project, local]) {
    for (const cmd of ["atlas hook", "atlas hook --platform claude"]) {
      fs.writeFileSync(f, JSON.stringify(settings(command(cmd))));
      assert.equal(submit(request, "same", child, bin), "");
      assert.equal(fs.existsSync(path.join(child, "probe-should-not-run")), false);
    }
    fs.unlinkSync(f);
  }
  fs.writeFileSync(local, JSON.stringify(settings(command("atlas hook --platform codex"))));
  assert.match(submit(request, "same", child), /^\[Atlas route\]/);
  fs.writeFileSync(project, JSON.stringify(settings(command("atlas hook"), command("atlas hook"), command("other"))));
  ok("install", "--claude");
  assert.deepEqual(JSON.parse(fs.readFileSync(project)), settings(command(DEFAULT_COMMAND), command("other")));
});

test("unreachable project registrations fall back offline without overriding disabled hooks or invoking Trellis", (t) => {
  const { base, root, project, ok, install, submit } = fixture(t);
  install();
  ok("index");
  ok("install", "--claude");
  fs.mkdirSync(path.join(root, ".trellis/scripts"), { recursive: true });
  fs.writeFileSync(path.join(root, ".trellis/scripts/task.py"), "raise RuntimeError('must not run')");
  const child = path.join(root, "docs");
  const bin = path.join(base, "bin");
  fs.mkdirSync(bin);
  const atlas = path.join(bin, "atlas");
  const shell = JSON.parse(fs.readFileSync(project)).hooks.UserPromptSubmit[0].hooks[0].command;
  const projectRun = (input) => spawnSync(shell, { shell: true, env: { PATH: bin }, cwd: child, input, encoding: "utf8" });
  const unavailable = projectRun("{}");
  assert.equal(unavailable.status, 0);
  assert.equal(unavailable.stdout + unavailable.stderr, "");
  assert.match(submit(request, "fallback", child), /^\[Atlas route\]/);
  fs.symlinkSync(path.join(base, "removed-nvm-prefix"), atlas);
  assert.match(submit("继续", "fallback", child, bin), /^\[Atlas focus\]/);
  fs.unlinkSync(atlas);
  fs.symlinkSync(path.join(base, "plugins/atlas/bin/atlas.mjs"), atlas);
  assert.match(submit(request, "no-node", child, bin), /^\[Atlas route\]/);
  assert.equal(projectRun("{}").status, 0);
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  assert.equal(projectRun("malformed JSON").status, 1, "genuine failures must still surface");
  assert.equal(submit(request, "works", child, bin), "");
  const local = path.join(path.dirname(project), "settings.local.json");
  for (const raw of ['{"disableAllHooks":true}', '{']) {
    fs.writeFileSync(local, raw);
    assert.equal(submit(request, "disabled", child), "");
  }
});

test("only allowlisted global hook misses count; Claude CLI reports deduplicate against stdin identity", (t) => {
  const { root, env, ok, submit, install } = fixture(t);
  install();
  const file = path.join(root, ".atlas/config.json");
  const config = JSON.parse(fs.readFileSync(file));
  config.feedback = { trackMissAliases: ["星砂"] };
  fs.writeFileSync(file, JSON.stringify(config));
  ok("index");
  submit("星砂？");
  submit("星砂？");
  env.CLAUDE_CODE_SESSION_ID = "fixture";
  assert.equal(ok("learn", "--report", "miss", "--alias", "星砂").changed, false);
  assert.equal(ok("learn", "--gaps").gaps[0].miss, 1);
});
