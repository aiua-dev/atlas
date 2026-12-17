import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const DIRECT_COMMAND = "atlas hook --platform claude";
const GUARDED_COMMAND = `if command -v atlas >/dev/null 2>&1 && command -v node >/dev/null 2>&1; then ${DIRECT_COMMAND}; fi`;
export const DEFAULT_COMMAND = process.platform === "win32" ? DIRECT_COMMAND : GUARDED_COMMAND;
const LEGACY_COMMAND = "atlas hook";
const managedCommands = new Set([LEGACY_COMMAND, DIRECT_COMMAND, GUARDED_COMMAND]);
const cli = fileURLToPath(new URL("../bin/atlas.mjs", import.meta.url));
const globalArgs = [cli, "hook", "--platform", "claude", "--global"];

function settingsFile(root, scope) {
  if (scope === "global") {
    return path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "settings.json");
  }
  return path.resolve(root, ".claude", scope === "local" ? "settings.local.json" : "settings.json");
}

function readSettings(file) {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, "utf8").trim();
  let value;
  try { value = raw ? JSON.parse(raw) : {}; }
  catch { throw new Error(`settings.json 不是合法 JSON：${file}`); }
  const object = (v) => v && typeof v === "object" && !Array.isArray(v);
  if (!object(value) || ("hooks" in value && !object(value.hooks)) ||
      (value.hooks && "UserPromptSubmit" in value.hooks && (!Array.isArray(value.hooks.UserPromptSubmit) ||
        value.hooks.UserPromptSubmit.some((entry) => !Array.isArray(entry?.hooks))))) {
    throw new Error(`Claude 钩子配置结构异常：${file}`);
  }
  return value;
}

// Only recognize Atlas's own exec form, including a previous npm/Node prefix.
function globalHook(hook) {
  return hook?.type === "command" && typeof hook.command === "string" && path.isAbsolute(hook.command) &&
    /^node(?:\.exe)?$/i.test(path.basename(hook.command)) && Array.isArray(hook.args) &&
    hook.args.length === globalArgs.length && typeof hook.args[0] === "string" && path.isAbsolute(hook.args[0]) &&
    hook.args[0].endsWith(path.join("plugins", "atlas", "bin", "atlas.mjs")) &&
    globalArgs.slice(1).every((arg, index) => hook.args[index + 1] === arg);
}

function shellHook(hook, command) {
  return hook?.type === "command" && hook.args === undefined && hook.command === command;
}

export function claudeHookStatus(root, { command = DEFAULT_COMMAND, scope = "project" } = {}) {
  const file = settingsFile(root, scope);
  try {
    const settings = readSettings(file);
    const hooks = (settings.hooks?.UserPromptSubmit ?? []).flatMap((entry) => entry.hooks);
    const matches = hooks.filter((hook) => scope === "global" ? globalHook(hook) : shellHook(hook, command));
    const legacyRegistered = hooks.some((h) => managedCommands.has(h?.command) && shellHook(h, h.command) &&
      (scope === "global" || h.command !== command));
    return { file, registered: matches.length > 0, legacyRegistered, duplicate: matches.length > 1,
      disabled: settings.disableAllHooks === true,
      ...(scope === "global" && { outdated: matches.some((h) => h.command !== process.execPath || h.args[0] !== cli) }) };
  } catch (error) {
    return { registered: false, file, error: error.message };
  }
}

export function claudeScopes(root) {
  return { project: claudeHookStatus(root), local: claudeHookStatus(root, { scope: "local" }),
    global: claudeHookStatus(root, { scope: "global" }) };
}

// Check the shell's search path without executing a project-controlled binary.
// A dangling NVM link, a directory, or a non-executable file cannot handle stdin.
function executable(name, cwd) {
  const extensions = process.platform === "win32" ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    for (const ext of extensions) {
      const file = path.resolve(cwd, dir, name + ext);
      try {
        fs.accessSync(file, fs.constants.X_OK);
        if (fs.statSync(file).isFile()) return file;
      } catch { /* Try the next PATH entry. */ }
    }
  }
}

// Yield only to a reachable standard registration. A fallback stays in the
// offline user hook; never execute project commands or bypass disabled hooks.
export function skipClaudeHook(root, cwd) {
  let registered = false;
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    for (const scope of ["project", "local"]) {
      const status = claudeHookStatus(dir, { scope });
      if (status.disabled || status.error) return true;
      registered ||= status.registered || status.legacyRegistered;
    }
    if (dir === root || dir === path.dirname(dir)) break;
  }
  if (!registered) return false;
  return Boolean(executable("atlas", cwd) && executable("node", cwd));
}

function save(file, settings) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`拒绝替换非普通配置文件：${file}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    if (stat) fs.chmodSync(temp, stat.mode & 0o777);
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function changeHook(root, { command = DEFAULT_COMMAND, timeout = 15, global = false }, remove) {
  const file = settingsFile(root, global ? "global" : "project");
  const settings = readSettings(file);
  const entries = settings.hooks?.UserPromptSubmit ?? [];
  const desired = global ? { type: "command", command: process.execPath, args: globalArgs, timeout }
    : { type: "command", command, timeout };
  const current = (h) => global ? globalHook(h) : shellHook(h, command);
  const managed = (h) => current(h) || ((global || command === DEFAULT_COMMAND) &&
    managedCommands.has(h?.command) && shellHook(h, h.command));
  const hooks = entries.flatMap((entry) => entry.hooks);
  const keep = !remove && (hooks.find(current) ?? hooks.find(managed));
  const next = entries.flatMap((entry) => {
    const retained = entry.hooks.flatMap((hook) => {
      if (!managed(hook)) return [hook];
      if (hook !== keep) return [];
      return [{ ...hook, command: desired.command, ...(global && { args: globalArgs }) }];
    });
    return retained.length || !entry.hooks.length ? [{ ...entry, hooks: retained }] : [];
  });
  if (!remove && !keep) next.push({ hooks: [desired] });
  const changed = JSON.stringify(entries) !== JSON.stringify(next);
  if (changed) {
    settings.hooks ??= {};
    if (next.length) settings.hooks.UserPromptSubmit = next;
    else delete settings.hooks.UserPromptSubmit;
    if (!Object.keys(settings.hooks).length) delete settings.hooks;
    save(file, settings);
  }
  return { file, changed, ...(!remove && { command: desired.command, ...(global && { args: globalArgs }) }) };
}

export function installClaudeHook(root, options = {}) {
  return changeHook(root, options, false);
}

export function uninstallClaudeHook(root, options = {}) {
  return changeHook(root, options, true);
}
