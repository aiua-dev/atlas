import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compareCodexCache } from "./codex-diagnostics.mjs";

const MARKETPLACE = "atlas";
const PLUGIN = `atlas@${MARKETPLACE}`;

export function packageRootFrom(importMetaUrl) {
  const source = fs.realpathSync(fileURLToPath(importMetaUrl));
  return path.resolve(path.dirname(source), "../../..");
}

function run(command, args, env) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`;
    throw new Error(`${command} ${args.join(" ")} 执行失败：${detail}`);
  }
  return result.stdout;
}

// Older Codex versions may lack JSON listings; stale roots may break plugin list.
function tryRun(command, args, env) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (result.error) return { ok: false, stdout: "", stderr: result.error.message };
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? "",
    stderr: (result.stderr ?? "").trim()
  };
}

function disableLegacySkill(codexHome) {
  const configPath = path.join(codexHome, "config.toml");
  const legacySkill = path.join(codexHome, "skills", "atlas", "SKILL.md");
  if (!fs.existsSync(configPath) || !fs.existsSync(legacySkill)) return false;

  const before = fs.readFileSync(configPath, "utf8");
  let config = before;
  const escapedPath = legacySkill.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const blockPattern = new RegExp(
    `(\\[\\[skills\\.config\\]\\]\\s*\\n(?:(?!\\n\\[).)*?path\\s*=\\s*["']${escapedPath}["'](?:(?!\\n\\[).)*?)(?=\\n\\[|$)`,
    "s"
  );
  const match = config.match(blockPattern);
  if (match) {
    const block = match[1];
    const replacement = /^enabled\s*=/m.test(block)
      ? block.replace(/^enabled\s*=.*$/m, "enabled = false")
      : `${block.trimEnd()}\nenabled = false\n`;
    config = config.replace(blockPattern, replacement);
  } else {
    config = `${config.trimEnd()}\n\n[[skills.config]]\npath = ${JSON.stringify(legacySkill)}\nenabled = false\n`;
  }
  if (config !== before) {
    if (fs.readFileSync(configPath, "utf8") !== before) throw new Error("Codex 配置已变化，未覆盖；请重新检查旧技能。");
    fs.writeFileSync(configPath, config, "utf8");
  }
  return true;
}

export function installCodexPlugin({
  packageRoot,
  codexBin = process.env.ATLAS_CODEX_BIN || "codex",
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  env = process.env
}) {
  const marketplaceManifest = path.join(packageRoot, ".agents", "plugins", "marketplace.json");
  const pluginManifest = path.join(packageRoot, "plugins", "atlas", ".codex-plugin", "plugin.json");
  if (!fs.existsSync(marketplaceManifest) || !fs.existsSync(pluginManifest)) {
    throw new Error(`npm 包内容不完整：${packageRoot}`);
  }

  const help = run(codexBin, ["plugin", "add", "--help"], env);
  if (!/(?:^|\s)--json(?:\s|$)/.test(help)) {
    throw new Error("需要支持 codex plugin add --json 的 Codex CLI，未改动注册。");
  }

  // Only migrate a known old root. An unreadable listing is not evidence
  // that removing a working plugin (and its trust state) is safe.
  const listing = tryRun(codexBin, ["plugin", "marketplace", "list", "--json"], env);
  let currentSource;
  if (listing.ok) {
    const { marketplaces } = JSON.parse(listing.stdout);
    const row = marketplaces.find((item) => item.name === MARKETPLACE);
    if (row) currentSource = row.root ?? "";
  } else {
    const table = run(codexBin, ["plugin", "marketplace", "list"], env);
    const row = table.split(/\r?\n/).map((line) => line.trim()).find((line) => /^atlas\s/.test(line));
    currentSource = row?.replace(/^atlas\s+/, "");
  }
  if (currentSource !== undefined && !path.isAbsolute(currentSource)) throw new Error("无法确认 Codex marketplace 来源，未改动注册。");
  const sameSource = currentSource && fs.existsSync(currentSource) &&
    fs.realpathSync(currentSource) === fs.realpathSync(packageRoot);
  let stateUnreadable = false;
  if (!sameSource) {
    if (currentSource) {
      if (fs.existsSync(currentSource)) {
        throw new Error(`Codex 已使用另一有效来源 ${currentSource}，未卸载插件。请从该来源更新或单独确认来源迁移。`);
      }
      const plugins = tryRun(codexBin, ["plugin", "list"], env);
      stateUnreadable = !plugins.ok;
      if (!plugins.ok || plugins.stdout.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[0] === PLUGIN)) {
        tryRun(codexBin, ["plugin", "remove", PLUGIN], env);
      }
      run(codexBin, ["plugin", "marketplace", "remove", MARKETPLACE], env);
    }
    run(codexBin, ["plugin", "marketplace", "add", packageRoot], env);
  }
  // Re-adding the same local source refreshes even a same-version cache.
  const installed = JSON.parse(run(codexBin, ["plugin", "add", PLUGIN, "--json"], env));
  if (installed.pluginId !== PLUGIN || !path.isAbsolute(installed.installedPath ?? "") ||
      compareCodexCache(installed.installedPath, path.join(packageRoot, "plugins/atlas")).status !== "match") {
    throw new Error("Codex 安装后缓存未通过校验，请运行 atlas doctor --codex-hooks --json");
  }
  const legacyDisabled = disableLegacySkill(codexHome);

  return {
    packageRoot,
    marketplace: MARKETPLACE,
    plugin: PLUGIN,
    legacyDisabled,
    stateUnreadable,
    restartRequired: true
  };
}
