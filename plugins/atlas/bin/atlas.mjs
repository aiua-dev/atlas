#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { installCodexPlugin, packageRootFrom } from "../lib/codex-install.mjs";
import {
  claudeScopes,
  skipClaudeHook,
  installClaudeHook,
  uninstallClaudeHook
} from "../lib/claude-install.mjs";
import { resolveEmbeddingConfig } from "../lib/embed-config.mjs";
import { localNotice } from "../lib/coverage.mjs";
import { composeInjection } from "../lib/inject.mjs";
import { readTrellisState } from "../lib/trellis.mjs";
import { bootstrapProject, ensureAtlas, hasAtlas, hasTrellis } from "../lib/bootstrap.mjs";
import {
  buildIndex,
  currentSessionFocus,
  diagnose,
  findProjectRoot,
  formatContext,
  initProject,
  knowledgeSources,
  learn,
  queryContext,
  queryContextWithEmbedding,
  updateSessionRoute
} from "../lib/core.mjs";
import { syncTrellis, formatSyncReport } from "../lib/sync.mjs";
import { recordClaim, formatRecordResult } from "../lib/record.mjs";
import { recordDecision, validateDecisionIntent } from "../lib/decisions.mjs";
import { inspectTrellisPlatform } from "../lib/trellis-platform.mjs";

const commands = `  atlas skill [--path]                       读取随 CLI 安装的技能；--path 只输出真实路径
  atlas install [--json]                     注册 Codex 插件(全局)
  atlas install-codex [--json]               同 atlas install，仅适用于 Codex
  atlas install --claude [ROOT] [--command C] 把钩子注册到项目的 Claude Code 配置
  atlas install --claude --global            注册用户级 Claude 钩子（离线）
  atlas uninstall-claude [ROOT | --global]   从项目或用户配置移除 Atlas 钩子
  atlas init [ROOT] [--trellis]
  atlas sync [ROOT] [--dry-run] [--json]     修正 Trellis 的知识层与注入层
  atlas bootstrap [ROOT] [--platform P] [--user NAME] [--json]
                                             补齐 Atlas 与 Trellis 的初始化
  atlas record [--root ROOT] --claim TEXT [--owner PATH] [--title T] [--date DATE] [--json]
                                             把一条项目事实落进维护中的真源；
                                             缺配置时自动初始化 Atlas（不创建 Trellis）
  atlas record [--root ROOT] --decision-file JSON --owner PATH [--expect HASH] [--dry-run] [--json]
                                             将决策归并到已索引真源；JSON 可用 - 从 stdin 读取
                          [--supersede ID]    同一 topic 下原子取代旧决定，--expect 为旧决定指纹
  atlas index [ROOT]
  atlas learn [--root ROOT] --alias NAME --term TERM --owner PATH:LINE [--evidence PATH:LINE] [--dry-run]
                                             核实后记录项目内检索线索，不改真源
  atlas learn [--root ROOT] --report miss|mismatch --alias NAME [--event ID] [--dry-run]
                                             报告未召回或口径不符；无会话时必须提供去重 ID
  atlas learn [--root ROOT] --list | --gaps | --forget --alias NAME [--dry-run]
  atlas context [--root ROOT] --prompt TEXT [--optional] [--json] [--refresh] [--lexical] [--intent all|current|history]
                                             --optional 将缺少项目配置作为正常状态返回
  atlas route [--root ROOT] --prompt TEXT [--json] [--refresh] [--intent all|current|history]
  atlas focus [--root ROOT] [--json]
  atlas doctor [ROOT] [--json] [--platform codex]
  atlas doctor [ROOT] --codex-hooks [--json] 核对 Codex 注册、信任和插件缓存，不发送会话请求
  atlas hook [--platform codex|claude]        从 stdin 读取 UserPromptSubmit JSON
  atlas hook --platform claude --global       用户级离线知识路由
  atlas version`;

function usage(exitCode = 0, name) {
  const entries = commands.split(/\n(?=  atlas )/).filter(line => !name || line.trimStart().split(/\s+/)[1] === name);
  if (!entries.length) throw new Error(`未知命令：${name}，请运行 atlas --help`);
  const stream = exitCode === 0 ? process.stdout : process.stderr;
  stream.write(`Atlas\n\nUsage:\n${entries.join("\n")}\n`);
  if (!name) stream.write("\n查看单个命令：atlas <command> --help 或 atlas help <command>。\n");
  if (["context", "route", "record"].includes(name)) stream.write(`如需将 --help 或 -h 作为正文，使用 ${name === "record" ? "--claim" : "--prompt"}=--help。\n`);
  if (name === "record") stream.write('示例：atlas record --claim "已核实的事实" --owner docs/reference.md\n普通 --claim 不支持 --dry-run。\n');
  if (name === "route") stream.write('示例：atlas route --prompt "当前完整意图"\n多解时只列临时线索，不改变焦点。\n');
  if (!name || name === "index") stream.write("首次接入或修改配置后运行 atlas index .；缓存位于项目目录之外。\n");
  process.exitCode = exitCode;
}

function option(name) {
  const index = process.argv.indexOf(name);
  if (index >= 0) return process.argv[index + 1];
  if (name === "--prompt" || name === "--claim") {
    return process.argv.slice(3).find(arg => arg.startsWith(`${name}=`))?.slice(name.length + 1);
  }
}

// Codex only caches plugins/atlas; runtime metadata must stay inside that boundary.
const packageVersion = JSON.parse(
  fs.readFileSync(new URL("../.codex-plugin/plugin.json", import.meta.url), "utf8")
).version;

// 布尔标志后面的东西仍然是位置参数；只有取值型标志（--root/--prompt/--command）会吃掉下一个。
const BOOLEAN_FLAGS = new Set(["--trellis", "--json", "--refresh", "--claude", "--dry-run", "--lexical", "--optional", "--path"]);

function positional(index = 0) {
  return process.argv.slice(3).filter((argument, offset, all) => {
    if (argument.startsWith("--")) return false;
    if (offset > 0 && all[offset - 1].startsWith("--") && !BOOLEAN_FLAGS.has(all[offset - 1])) return false;
    return true;
  })[index];
}

function resolveRoot(candidate) {
  if (candidate) return path.resolve(candidate);
  const found = findProjectRoot(process.cwd());
  if (!found) throw new Error(`从 ${process.cwd()} 向上未找到 .atlas/config.json`);
  return found;
}

async function readStdin() {
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

function refreshIndex(root, result) {
  try {
    const { index } = buildIndex(root);
    result.indexed = true;
    result.knowledgeIssues = index.documents.flatMap((document) =>
      (document.knowledgeIssues ?? []).map((issue) => ({ path: document.path, ...issue })));
    if (result.knowledgeIssues.length) process.exitCode = 1;
  } catch (error) {
    result.indexed = false;
    result.indexError = error.message;
    process.exitCode = 1;
  }
}

function indexMessage(result) {
  if (result.indexError) return `索引刷新失败：${result.indexError}`;
  if (result.knowledgeIssues?.length) return `索引已刷新，但有 ${result.knowledgeIssues.length} 条决策校验问题；请运行 atlas doctor。`;
  return result.indexed ? "索引已刷新。" : "";
}

async function main() {
  const command = process.argv[2];
  const help = ["-h", "--help", "help"];
  const versions = ["-v", "--version", "version"];
  const version = versions.includes(command);
  if (!command || help.includes(command)) {
    const topic = process.argv[3];
    return usage(0, help.includes(topic) ? undefined : versions.includes(topic) ? "version" : topic);
  }
  // Standalone help flags always win, including on commands that would write.
  if (process.argv.slice(3).some(arg => arg === "-h" || arg === "--help")) return usage(0, version ? "version" : command);
  if (version) {
    process.stdout.write(`${packageVersion}\n`);
    return;
  }

  if (command === "skill") {
    const skillPath = fs.realpathSync(new URL("../skills/atlas/SKILL.md", import.meta.url));
    process.stdout.write(process.argv.includes("--path")
      ? `${skillPath}\n`
      : `Atlas skill source: ${skillPath}\nRelative references resolve from this file's directory.\n\n${fs.readFileSync(skillPath, "utf8")}`);
    return;
  }

  if (["install", "install-codex", "uninstall-claude"].includes(command)) {
    const { values, positionals } = parseArgs({ args: process.argv.slice(3), allowPositionals: true, options: {
      claude: { type: "boolean" }, global: { type: "boolean" }, command: { type: "string" }, json: { type: "boolean" }
    } });
    const remove = command === "uninstall-claude";
    if ((command === "install-codex" && values.claude) || (remove && values.claude) ||
        (!remove && !values.claude && (values.global || values.command !== undefined || positionals.length)) ||
        (values.global && (positionals.length || values.command !== undefined)) || positionals.length > 1 ||
        positionals[0] === "" || values.command?.trim() === "") {
      throw new Error("请使用 atlas install --claude --global 或 atlas uninstall-claude --global；全局模式不接受 ROOT 或 --command。");
    }
    if (remove || values.claude) {
      const root = values.global ? undefined : resolveRoot(positionals[0]);
      const result = (remove ? uninstallClaudeHook : installClaudeHook)(root, values);
      if (values.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else if (remove) process.stdout.write(result.changed ? `已移除 Atlas 钩子：${result.file}\n` : `未找到已注册的 Atlas 钩子：${result.file}\n`);
      else process.stdout.write([
        result.changed ? `已注册 Claude Code 钩子：${result.file}` : `钩子已存在，未改动：${result.file}`,
        `command: ${[result.command, ...(result.args ?? [])].join(" ")}`,
        "请在新会话确认 UserPromptSubmit 实际注入；注册不等于宿主已加载。"
      ].join("\n") + "\n");
      return;
    }
    const result = installCodexPlugin({ packageRoot: packageRootFrom(import.meta.url) });
    if (process.argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const lines = [];
      if (result.stateUnreadable) {
        // 出现这种情况说明此前有失效注册，本次已尝试清理并重新注册。
        lines.push(
          "注意：Codex 插件状态此前无法读取（多半存在指向已消失目录的 marketplace）。",
          "本次已尝试清理并重新注册；若仍有异常，请检查 ~/.codex/config.toml 的 [marketplaces.*] 段。"
        );
      }
      process.stdout.write([
        ...lines,
        `Codex plugin installed: ${result.plugin}`,
        `marketplace source: ${result.packageRoot}`,
        `legacy standalone skill: ${result.legacyDisabled ? "disabled" : "not present"}`,
        "请在目标项目运行 atlas doctor . --codex-hooks，并由用户在 Codex 中核对来源和信任状态。",
        "让实际宿主的 Codex app-server 重载插件，再验证新会话注入。Kettu 使用自己的进程，重启独立 Codex Desktop 无效。"
      ].join("\n") + "\n");
    }
    return;
  }

  if (command === "bootstrap") {
    // 一步补齐 Atlas 与 Trellis，无论哪边缺失。
    // 供 AI 在用户明确接入 Trellis 或要求任务跟踪时调用，
    // 使两个初始化顺序都能走通。
    const root = path.resolve(positional() || option("--root") || process.cwd());
    const result = bootstrapProject(root, {
      initProject,
      runCommand: (cmd, args, cwd) => spawnSync(cmd, args, { cwd, encoding: "utf8" }),
      platform: option("--platform") ?? "codex",
      user: option("--user")
    });
    if (result.atlas) {
      if (result.trellis && !result.steps.some((step) => step.ok === false)) result.sync = syncTrellis(result.root);
      refreshIndex(result.root, result);
    }
    if (!result.atlas || !result.trellis || result.steps.some((step) => step.ok === false)) process.exitCode = 1;
    if (process.argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }
    const lines = [`Atlas bootstrap → ${result.root}`];
    for (const step of result.steps) {
      if (step.name === "trellis") {
        if (step.ok === false) lines.push(`Trellis：接入未完成（${step.stderr || step.reason}）`);
        else if (step.created) lines.push(`Trellis：已初始化（开发者 ${step.user}）`);
        else if (step.platformAdded) lines.push(`Trellis：已补接 ${option("--platform") ?? "codex"} 平台，保留已有身份与任务`);
        else if (step.present) lines.push("Trellis：已存在，Codex 核心入口齐全，保持不变");
        else lines.push(`Trellis：未初始化${step.stderr || step.reason ? `（${step.stderr || step.reason}）` : ""}`);
      } else {
        if (step.created) lines.push(`Atlas：已初始化（${step.configPath}）`);
        else if (step.present) lines.push("Atlas：已存在，保持不变");
        else if (step.skipped) lines.push(`Atlas：未初始化（${step.reason}）`);
        else if (step.error) lines.push(`Atlas：初始化失败（${step.error}）`);
      }
    }
    if (result.sync) lines.push("", formatSyncReport(result.sync));
    lines.push(indexMessage(result));
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  if (command === "record") {
    const decisionFile = option("--decision-file");
    if (decisionFile) {
      if (option("--claim")) throw new Error("--decision-file 与 --claim 不能同时使用。");
      const target = resolveRoot(option("--root") ?? positional());
      const owner = option("--owner");
      if (!owner) throw new Error("结构化决策需要 --owner 指定已核对的真源。");
      const relativeOwner = path.relative(target, path.resolve(target, owner)).split(path.sep).join("/");
      const source = knowledgeSources(target).find((item) => item.path === relativeOwner);
      if (!source || ["task-intent", "task-evidence", "task-design"].includes(source.role)) {
        throw new Error("决策 owner 必须是配置纳入索引的维护中文档，不能是任务工件。");
      }
      const input = JSON.parse(decisionFile === "-" ? await readStdin() : fs.readFileSync(decisionFile, "utf8"));
      const result = recordDecision(target, input, { owner, expect: option("--expect"),
        supersede: option("--supersede"), dryRun: process.argv.includes("--dry-run") });
      if (result.reason === "decision-conflict") process.exitCode = 1;
      if (!process.argv.includes("--dry-run") && result.reason !== "decision-conflict") {
        refreshIndex(target, result);
      }
      if (process.argv.includes("--json")) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else process.stdout.write([
        result.reason === "decision-conflict" ? `同一 topic 已有现行决定，未写入 ${result.owner}；核对理由和证据后才能取代。` :
        result.reason === "dry-run" ? `预览 ${result.action} → ${result.owner}，未写入` :
          result.recorded ? `已归并决策 ${result.id} → ${result.owner}` : `相同决策已存在：${result.id}`,
        `status: ${result.status}; fingerprint: ${result.fingerprint}`,
        result.preview,
        ...(result.reviewCandidates ?? []).map((item) =>
          `核对 ${item.id} (${item.status}; lines ${item.line}-${item.endLine}; fingerprint ${item.fingerprint})\n` +
          `  结论：${item.claim}\n  理由：${item.reason}\n  依据：${item.evidence ?? "未提供"}`),
        indexMessage(result)
      ].filter(Boolean).join("\n") + "\n");
      return;
    }
    const claim = option("--claim");
    if (!claim) throw new Error("record 需要 --claim TEXT");

    // 记录知识不隐式创建任务系统；在子目录运行时复用已有 Atlas 项目根。
    if (process.argv.includes("--dry-run")) throw new Error("普通 --claim 不支持 --dry-run；结构化决策才支持预览。");
    const target = path.resolve(option("--root") ?? positional() ?? findProjectRoot(process.cwd()) ?? process.cwd());
    const atlas = ensureAtlas(target, { initProject });
    if (!atlas.created && !atlas.present) throw new Error(atlas.error || atlas.reason);
    const boot = { root: target, atlas: true, trellis: hasTrellis(target), steps: [{ name: "atlas", ...atlas }] };
    if (atlas.created && boot.trellis) boot.sync = syncTrellis(target);
    const bootLines = atlas.created ? [`已初始化 Atlas：${atlas.configPath}`] : [];
    const result = recordClaim(target, claim, {
      owner: option("--owner"),
      date: option("--date"),
      title: option("--title")
    });
    refreshIndex(target, result);
    if (process.argv.includes("--json")) process.stdout.write(`${JSON.stringify({ bootstrap: boot, ...result }, null, 2)}\n`);
    else process.stdout.write(`${[...bootLines, formatRecordResult(result), indexMessage(result)].filter(Boolean).join("\n")}\n`);
    return;
  }

  if (command === "sync") {
    const root = path.resolve(positional() || option("--root") || process.cwd());
    const dryRun = process.argv.includes("--dry-run");
    const result = syncTrellis(root, { apply: !dryRun });
    if (!dryRun && hasAtlas(root)) refreshIndex(root, result);
    if (process.argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatSyncReport(result, { applied: !dryRun })}\n`);
      if (result.indexed !== undefined) process.stdout.write(`${indexMessage(result)}\n`);
      if (dryRun) process.stdout.write("\n(dry-run：未写入任何改动)\n");
    }
    return;
  }

  if (command === "init") {
    const root = path.resolve(positional() || process.cwd());
    const configPath = initProject(root, { trellis: process.argv.includes("--trellis") });
    const { index, cachePath } = buildIndex(root);
    process.stdout.write(`${configPath}\n已索引 ${index.stats.documents} 个知识文件；缓存：${cachePath}\n`);
    return;
  }

  if (command === "learn") {
    const string = { type: "string" }, flag = { type: "boolean" };
    const { values, tokens } = parseArgs({ args: process.argv.slice(3), tokens: true, options: {
      root: string, alias: string, term: string, owner: string, evidence: string,
      report: string, event: string, gaps: flag, list: flag, forget: flag, "dry-run": flag, json: flag
    } });
    if (tokens.length !== Object.keys(values).length || values.root === "") {
      throw new Error("learn 选项重复或项目路径为空");
    }
    const result = learn(resolveRoot(values.root), { ...values, dryRun: Boolean(values["dry-run"]) });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (command === "index") {
    const root = resolveRoot(positional());
    const { index, cachePath } = buildIndex(root);
    const knowledgeIssues = index.documents.flatMap((document) =>
      (document.knowledgeIssues ?? []).map((issue) => ({ path: document.path, ...issue })));
    process.stdout.write(JSON.stringify({ root, cachePath, ...index.stats, scannedAt: index.scannedAt, knowledgeIssues }, null, 2) + "\n");
    if (knowledgeIssues.length) process.exitCode = 1;
    return;
  }

  if (command === "context") {
    const prompt = option("--prompt") ?? "";
    if (!prompt) throw new Error("context 需要 --prompt TEXT");
    const decisionIntent = validateDecisionIntent(option("--intent") ?? "all");
    const optional = process.argv.includes("--optional");
    const candidate = option("--root") ?? (optional ? findProjectRoot() ?? process.cwd() : undefined);
    const root = resolveRoot(candidate);
    if (optional) {
      // 只把缺配置视为正常状态；路径错误、损坏配置等仍交给原有错误链路。
      if (!fs.statSync(root).isDirectory()) throw new Error(`项目路径不是目录：${root}`);
      try {
        fs.lstatSync(path.join(root, ".atlas/config.json"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        process.stdout.write(process.argv.includes("--json")
          ? `${JSON.stringify({ root, status: "not-configured", results: [] }, null, 2)}\n`
          : "[Atlas] 此项目尚未配置知识路由；继续读取项目说明与代码。\n");
        return;
      }
    }
    const refresh = process.argv.includes("--refresh");
    // --lexical 保留只读缓存语义；日常本地查询可在缺失时建立索引。
    const cacheOnly = process.argv.includes("--lexical") && !refresh;
    const options = { projectRoot: root, prompt, forceRefresh: refresh, decisionIntent };
    const useEmbedding = !process.argv.includes("--lexical") && resolveEmbeddingConfig(options).optedIn;
    const context = useEmbedding
      ? await queryContextWithEmbedding(options)
      : queryContext({ ...options, cacheOnly });
    process.stdout.write(
      process.argv.includes("--json") ? `${JSON.stringify(context, null, 2)}\n` : `${formatContext(context)}\n`
    );
    return;
  }

  if (command === "route") {
    const root = resolveRoot(option("--root"));
    const prompt = option("--prompt") ?? "";
    if (!prompt) throw new Error("route 需要 --prompt TEXT");
    const existingFocus = currentSessionFocus({ projectRoot: root });
    const result = updateSessionRoute({
      projectRoot: root,
      prompt,
      decisionIntent: option("--intent") ?? "all",
      forceRefresh: process.argv.includes("--refresh"),
      expandExclusive: Boolean(existingFocus)
    });
    if (process.argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.context || result.suggestions) {
      process.stdout.write(`${formatContext(result.context ?? result.suggestions)}\n`);
    } else {
      process.stdout.write(`[Atlas route] no-match；保持当前活动分支，不覆盖已有知识节点。${localNotice(result.localCoverage)}\n`);
    }
    return;
  }

  if (command === "focus") {
    const root = resolveRoot(option("--root"));
    const context = currentSessionFocus({ projectRoot: root });
    if (process.argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify(context, null, 2)}\n`);
    } else if (context) {
      process.stdout.write(`${formatContext(context)}\n`);
    }
    return;
  }

  if (command === "doctor" && process.argv.includes("--codex-hooks")) {
    const { positionals, values } = parseArgs({ args: process.argv.slice(3), allowPositionals: true,
      options: { "codex-hooks": { type: "boolean" }, json: { type: "boolean" } } });
    if (positionals.length > 1 || !values["codex-hooks"]) throw new Error("用法：atlas doctor [ROOT] --codex-hooks [--json]");
    const root = fs.realpathSync(positionals[0] ?? process.cwd());
    if (!fs.statSync(root).isDirectory()) throw new Error("ROOT 必须是目录");
    const { inspectCodexHooks } = await import("../lib/codex-diagnostics.mjs");
    const report = await inspectCodexHooks(root);
    if (values.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else process.stdout.write([
      `Codex hooks: ${report.ready ? "ok" : "需要检查"}（独立 app-server，非运行中的宿主会话）`,
      ...report.hooks.map((h) => `${h.source}: enabled=${h.enabled} trust=${h.trust}` +
        (h.cache ? ` cache=${h.cache.status}` : "")), ...report.issues
    ].join("\n") + "\n");
    if (!report.ready) process.exitCode = 1;
    return;
  }

  if (command === "doctor") {
    const root = resolveRoot(positional());
    const platform = option("--platform");
    if (platform && platform !== "codex") throw new Error("doctor --platform 目前只支持 codex。");
    const result = diagnose(root);
    if (platform) result.trellisPlatform = inspectTrellisPlatform(root, platform);
    const scopes = claudeScopes(root);
    const claude = scopes.project;
    const summary = (s) => [s.error || (s.registered ? "已注册" : s.legacyRegistered ? "旧注册" : "未注册"),
      s.disabled && "已禁用", s.outdated && "路径已变，请重装", s.duplicate && "重复注册"].filter(Boolean).join("，");
    const trellisState = readTrellisState(root);
    const trellisLine = !trellisState.present
      ? "未检测到 .trellis"
      : (trellisState.state ?? `读取失败：${trellisState.error ?? "未知原因"}`);
    if (process.argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify({ ...result, claudeHook: claude, claudeScopes: scopes, trellisState }, null, 2)}\n`);
    } else {
      process.stdout.write([
        `Atlas root: ${result.root}`,
        `config: ok (${result.sources} sources, ${result.routes} routes)`,
        `index: ${result.cachePresent ? `ok (${result.indexedDocuments} documents, ${result.lastScan})` : "missing; run atlas index"}`,
        ...result.knowledgeIssues.map((issue) => `决策校验：${issue.path}:${issue.line} ${issue.message}`),
        `Trellis: ${result.trellis ? `detected; spec adapters=${result.trellisSpecSources}; archiveExcluded=${result.archiveExcluded}` : "not detected"}`,
        `Trellis 状态: ${trellisLine}`,
        ...(result.trellisPlatform ? [
          `Trellis Codex 核心入口: ${result.trellisPlatform.ready ? "齐全（加载与信任需在 Codex 确认）" : "不完整"}`,
          ...result.trellisPlatform.missing.map((file) => `缺失：${file}`),
          ...result.trellisPlatform.issues
        ] : []),
        `Claude Code 钩子: ${summary(claude)}（项目）；本地 ${summary(scopes.local)}；全局 ${summary(scopes.global)}（宿主加载需另验）`,
        `project hook: ${result.projectHook ?? "none"}`,
        result.hookContract
      ].join("\n") + "\n");
    }
    if (result.knowledgeIssues.length || result.trellisPlatform?.ready === false) process.exitCode = 1;
    return;
  }

  if (command === "hook") {
    const raw = await readStdin();
    const payload = raw.trim() ? JSON.parse(raw) : {};
    const root = findProjectRoot(payload.cwd || process.cwd());
    if (!root || !payload.prompt) return;
    const platform = option("--platform");
    if (platform && !["codex", "claude"].includes(platform)) throw new Error("hook platform must be codex or claude");
    const global = process.argv.includes("--global");
    if (global && platform !== "claude") throw new Error("全局钩子需要 --platform claude");
    if (global && payload.hook_event_name && payload.hook_event_name !== "UserPromptSubmit") return;
    if (global && skipClaudeHook(root, payload.cwd || process.cwd())) return;
    const additionalContext = await composeInjection({ root, prompt: payload.prompt, payload, platform, global });
    if (!additionalContext) return;
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext
      }
    }) + "\n");
    return;
  }

  usage(1);
}

main().catch((error) => {
  process.stderr.write(`atlas: ${error.message}\n`);
  process.exitCode = 1;
});
