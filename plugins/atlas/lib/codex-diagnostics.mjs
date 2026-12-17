import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { DEFAULT_CODEX_COMMAND } from "./codex-hook.mjs";

const source = fileURLToPath(new URL("../", import.meta.url));

// Compare regular files, not just plugin manifest versions. Never follow a
// symlink inside the plugin or print file contents in diagnostic output.
export function compareCodexCache(cache, expected = source) {
  const changed = [];
  function visit(relative) {
    const left = path.join(expected, relative);
    const right = path.join(cache, relative);
    const a = fs.lstatSync(left, { throwIfNoEntry: false });
    const b = fs.lstatSync(right, { throwIfNoEntry: false });
    if (a?.isDirectory() && b?.isDirectory()) {
      const names = new Set([...fs.readdirSync(left), ...fs.readdirSync(right)]);
      for (const name of names) visit(path.join(relative, name));
    } else if (!a?.isFile() || !b?.isFile() || a.size !== b.size || !fs.readFileSync(left).equals(fs.readFileSync(right))) {
      changed.push(relative || ".");
    }
  }
  try {
    if (fs.realpathSync(cache) === fs.realpathSync(expected)) return { status: "same-path" };
    visit("");
    return { status: changed.length ? "drift" : "match", changed: changed.sort() };
  } catch (error) {
    return { status: error.code === "ENOENT" ? "missing" : "unreadable" };
  }
}

// Query a fresh process, never attach to or mutate a running host. Only emit
// Atlas metadata; unrelated hook commands and server messages can be private.
async function listHooks(root, bin) {
  const child = spawn(bin, ["app-server", "--stdio", "-c", "analytics.enabled=false", "-c", "check_for_update_on_startup=false"],
    { stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout });
  // A spawn timeout can keep Node alive even after an ENOENT spawn error.
  const deadline = setTimeout(() => {
    lines.close();
    child.kill("SIGKILL");
  }, 10000);
  child.once("close", () => clearTimeout(deadline));
  child.on("error", () => lines.close());
  child.stdin.on("error", () => lines.close());
  const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  try {
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "atlas_doctor", version: "1" },
      capabilities: { experimentalApi: true } } });
    let initialized = false;
    for await (const line of lines) {
      const msg = JSON.parse(line);
      if (msg.method) continue; // Ignore notifications and server requests.
      if (msg.error || !msg.result) break;
      if (msg.id === 1 && !initialized) {
        initialized = true;
        send({ method: "initialized" });
        send({ id: 2, method: "hooks/list", params: { cwds: [root] } });
      }
      if (msg.id === 2 && initialized) return msg.result.data?.find((item) => fs.realpathSync(item.cwd) === fs.realpathSync(root));
    }
  } finally {
    lines.close();
    child.stdout.destroy();
    child.stdin.end();
    child.kill();
    deadline.unref();
  }
}

export async function inspectCodexHooks(root, bin = process.env.ATLAS_CODEX_BIN || "codex") {
  const report = { root, probe: "fresh-app-server", ready: false, hooks: [], issues: [] };
  let entry;
  try { entry = await listHooks(root, bin); } catch { /* No reliable metadata. */ }
  if (!Array.isArray(entry?.hooks) || entry.hooks.some((h) => typeof h?.eventName !== "string" || typeof h.enabled !== "boolean")) {
    report.issues.push("无法读取 Codex hooks/list；请检查 Codex 可执行文件和协议版本。");
    return report;
  }
  if (entry.errors?.length) report.issues.push(`Codex 报告 ${entry.errors.length} 项钩子配置错误。`);
  for (const h of entry.hooks) {
    if (h.eventName !== "userPromptSubmit") continue;
    const plugin = h.pluginId === "atlas@atlas";
    if (!plugin && h.command !== DEFAULT_CODEX_COMMAND && h.command !== "atlas hook") continue;
    const hook = { source: h.source, enabled: h.enabled, trust: h.trustStatus, plugin };
    report.hooks.push(hook);
    if (plugin) {
      const file = h.sourcePath;
      hook.cache = typeof file === "string" && path.isAbsolute(file) && file.endsWith(path.sep + path.join("hooks", "hooks.json"))
        ? compareCodexCache(path.dirname(path.dirname(file))) : { status: "unknown" };
      if (hook.cache.status !== "match") report.issues.push(`Codex 插件缓存：${hook.cache.status}；请用全局 CLI 核对插件来源与内容。`);
    }
    if (!h.enabled) report.issues.push(`Atlas hook (${h.source}) 已禁用。`);
    if (!["trusted", "managed"].includes(h.trustStatus)) {
      report.issues.push(`Atlas hook (${h.source}) 信任状态 ${h.trustStatus}；请在 Codex 中检查后手动确认。`);
    }
    if (h.command === "atlas hook") report.issues.push("旧注册缺少 --platform codex。");
  }
  if (!report.hooks.length) report.issues.push("未发现 Atlas UserPromptSubmit 注册。");
  if (report.hooks.filter((h) => h.enabled).length > 1) report.issues.push("存在多条启用的 Atlas 注册，可能重复注入。");
  report.ready = !report.issues.length;
  return report;
}
