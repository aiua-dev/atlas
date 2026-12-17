import { resolveEmbeddingConfig } from "./embed-config.mjs";
import { formatActionsBlock } from "./actions.mjs";
import { formatContext, queryHookContext, queryHookContextWithEmbedding } from "./core.mjs";
import { readTrellisState, readWorkflowSteps } from "./trellis.mjs";

// 合成一次注入:先给"这一回合要做什么"(Atlas 按 Trellis 状态生成的中文动作清单),
// 再给"要读什么"(知识路由)。
//
// 为什么由 Atlas 合成而不是照抄 Trellis 的 breadcrumb:见 README「与 Trellis 的分工」。
// 动作清单是 Atlas 自己的中文表述,与 Trellis 的英文步骤名解耦 —— 只有步骤编号是约定,
// 所以 Trellis 改文案不会让这里失配,而增删必需步骤会被 test/invariant.test.mjs 立刻报出来。
//
// 与日常 context 一样，只有显式启用嵌入才请求服务；hook 可增量刷新兼容索引，不首次建库。
export async function composeInjection({ root, prompt, payload, platform, run, env = process.env, global = false }) {
  // A nested host may inherit the other agent's session. The declared hook
  // platform owns the fallback; never attach to a different host's graph.
  if (platform === "codex") {
    env = { ...env, CLAUDE_CODE_SESSION_ID: undefined };
  } else if (platform === "claude") {
    env = { ...env, CODEX_SESSION_ID: undefined, CODEX_THREAD_ID: undefined, CODEX_TRANSCRIPT_PATH: undefined };
  }
  // A user-level registration is not consent to run Python from every checkout
  // or to let project .env files opt a prompt into network retrieval.
  const trellis = global ? {} : readTrellisState(root, { run, payload, platform, env });
  const actions = trellis.state
    ? formatActionsBlock(trellis.state, readWorkflowSteps(root, { run }))
    : (trellis.error ? `[Atlas task state] 读取失败；以 Trellis 当前任务为准：${trellis.error}` : "");

  let context;
  try {
    const options = { projectRoot: root, prompt, payload, env, requireIndex: global };
    context = !global && resolveEmbeddingConfig(options).optedIn
      ? await queryHookContextWithEmbedding(options)
      : queryHookContext(options);
  } catch (error) {
    if (global) throw error;
    // 语义路径的任何异常都不应让钩子失效——退回同步词法结果。
    context = queryHookContext({ projectRoot: root, prompt, payload, env }, undefined, false);
  }
  const routing = context ? formatContext(context, { hook: true }) : "";

  return [actions, routing].filter(Boolean).join("\n\n");
}
