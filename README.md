# Atlas

简体中文 | [English](README.en.md)

Atlas 是项目知识路由器，支持 Claude Code 与 Codex：在模型开始工作前，只把当前任务
需要的文档、章节和读取顺序交给它；验证完成后，再把稳定结论归并到已有真源。

> npm 包已迁移到 `@aiua/atlas`；原 `@a1ua/atlas` 作用域已停用。

它解决的不是“把更多文档塞进上下文”，而是三个更具体的问题：

- **读什么**：从 `docs/`、契约、Runbook、ADR 和 Trellis 工件中选择最小相关集。
- **按什么顺序读**：优先当前真源，再读取约束、任务意图和历史证据。
- **结论写到哪里**：更新已有维护者，而不是在 `.trellis`、Memory 或新目录中复制事实。

## 快速开始

需要 Node.js 20+；Codex 安装器需支持 `codex plugin add --json`，钩子诊断需支持 `app-server` 的 `hooks/list`（已验证 Codex CLI 0.177.4）。

```bash
npm install --global @aiua/atlas
atlas install                         # Kettu 中的 Codex / 其他 Codex 宿主
# 或 atlas install --claude --global  # Claude Code / 加载用户配置的 Claude Agent SDK
```

使用 NVM 的 macOS/Linux 环境，建议把上面的 npm 安装命令换成 `npm install --global --prefix "$HOME/.local" @aiua/atlas`，升级沿用同一前缀。源码版运行 `./install.sh --cli-only`，离线打包到这个固定前缀（可用 `ATLAS_PREFIX` 指定其他绝对路径）。确保宿主 PATH 中 `~/.local/bin` 在旧 Atlas 前面，且能运行 Node 20+。用 `command -v atlas` 和 `atlas skill --path` 核对；不需要修改 npm 全局配置。

### Kettu 中的 Codex

Kettu 启动自己的 Codex `app-server`。请使用与它相同的 Codex 可执行文件和 `CODEX_HOME`；
Claude 的设置和重启独立 Codex Desktop 都不会让这个进程加载插件。npm 安装只更新 CLI，
`atlas install` 才注册插件；相同本地来源会原位刷新并逐文件核对缓存，即使版本号不变。切换前缀时，如旧 marketplace 仍存在，安装器会停止而非自动卸载；先核对并迁移 `atlas` 的本地来源，勿修改钩子信任记录。

1. 在目标目录用全局 CLI 运行 `atlas doctor . --codex-hooks --json`。无需项目配置；它只向新启动的 `app-server` 查询钩子，不发起模型会话。退出码 1 表示有项目需要检查，`ready: true` 也只代表这次探针通过。
2. `cache.status: drift` 表示缓存内容与当前 CLI 不同，先核对来源。`enabled: true` 不等于受信任；`modified` 或 `untrusted` 时，由用户在同一配置的 Codex 钩子管理界面核对命令、来源并决定是否信任。
3. 让实际宿主重新加载 Codex 插件；新建任务不保证重载。项目已配置并建好索引后，在 Kettu 的新 Codex 会话问一个命中显式链的问题，确认只有一份 `[Atlas route]`，再发“继续”核对 `[Atlas focus]`。

### Kettu 中的 Claude / Claude Code 用户级接入

`atlas install --claude --global` 在 `~/.claude/settings.json`（或 `CLAUDE_CONFIG_DIR`）
追加 `UserPromptSubmit`，以 Node 和 CLI 的绝对路径及 `args` 直接启动，要求宿主支持该形式。
切换 Node 或 npm 安装位置后重新运行该命令。`atlas uninstall-claude --global` 只撤销用户级 Atlas 注册。
技能正文由 `atlas skill` 提供；已有同名技能时可用独立的 `atlas-cli` 技能转读它，不覆盖原维护源。

- 每个项目独立维护 `.atlas/config.json`，首次或索引不兼容时运行 `atlas index .`。用户级入口在未配置或缺少兼容索引时静默，只做离线路由，不执行项目 Trellis 脚本，不受嵌入开关影响。
- 需要 Atlas 同时读取 Trellis 状态时，在可信项目运行 `atlas install --claude .`，也可用它迁移旧的 `atlas hook`。项目或 `settings.local.json` 的标准新旧命令在 PATH 可执行时，全局入口让位。在 macOS/Linux 重新运行项目安装可迁移裸命令：PATH 缺少 `atlas` 或 `node` 时项目入口静默，全局只做离线知识兜底，不执行项目脚本；实际命令错误仍可见，禁用钩子或配置损坏时不兜底。自定义包装命令需自行排重。`sync` 会复用现有全局注册，不另建项目注册。
- `atlas doctor . --json` 的 `claudeScopes` 只检查磁盘。Kettu 须使用加载用户设置及 hooks 的 Claude 会话；另开会话问一个命中显式链的问题，核对模型输入只有一份 `[Atlas route]`，再发“继续”核对 `[Atlas focus]`。没有注入时先查宿主加载、信任和路径，再用 `atlas context --optional --prompt "问题"` 排查检索。

### 已有项目接入

```bash
cd PROJECT_ROOT
atlas bootstrap .          # 明确接入两者：补齐 Atlas/Trellis、sync、建立索引
atlas doctor .             # 核对状态
```

`bootstrap` 用于明确需要 Trellis 工作流的项目，需先安装 Trellis CLI。
它保留已有配置，幂等可重复执行。Atlas 也能独立使用；只要知识路由时运行
`atlas init .` 即可。已有 Trellis、想分步接入时：

```bash
atlas init . --trellis     # 只建 Atlas
atlas sync .               # 修正知识层 + 装适配器 + 注册钩子
```

已有 `.trellis/` 不代表已接入 Codex。`bootstrap --platform codex` 会检查项目内
`.agents/skills/trellis-*` 的核心技能及 `.codex/` 的工作流 hook；缺失时交给
`trellis init --codex -y` 补装，再复查结果，不重新设置开发者或任务。
若项目与 CLI 版本不同，会先报出版本差异，避免混入不同执行模式的模板。
需要补平台时使用与项目 `.trellis/.version` 一致的官方 CLI；完整升级应单独审阅。
用 `atlas doctor . --platform codex` 可检查这些本地入口。检查通过不代表 Codex
已经加载技能或信任 hook；仍需在 Codex 中确认。

`atlas sync` 一步完成四件事，幂等可重复执行：修正 Trellis 模板写入的英文强制规定、
安装无任务静默适配器、注册注入钩子（Claude 复用已有注册或写 `.claude/settings.json`，Codex 追加到
`.codex/hooks.json`）、输出 spec 的事实/约束体检报告。已有 Atlas 配置时也会刷新索引。
先看会改什么用 `--dry-run`，预览不会更新文件或索引。

钩子注册是**追加**而非替换：Trellis 的原始 hook 保留，Atlas 注册为第二条。
两者职责不同——Trellis 注入流程状态，Atlas 注入知识路由。

若同时使用 Codex 插件和项目注册，运行 `atlas doctor . --codex-hooks` 排查重复注入。
Trellis 适配器不算 Atlas 路由注册；诊断不会删除任何钩子。

### 全新项目

先在真实项目根目录建立 `README.md`、`package.json` 或版本控制等项目标记。
需要任务跟踪时，AI 可运行 `atlas bootstrap . --platform codex`；它会调用：

```bash
trellis init --codex -y -u <你的名字>
```

完整流程、以及「新项目没有内容可路由」这一实测结论见
[rules/new-project.md](plugins/atlas/rules/new-project.md)。

两种平台都提交项目生成的 `.atlas/config.json`。索引与会话路由图保存在用户缓存目录，
不进入项目仓库。`.atlas/.env.local`（嵌入服务凭据）已在生成的 `.atlas/.gitignore` 中排除。

### 会自动记住什么

启用技能后，AI 应在验证完成时把可复用、稳定、无重复的结论归并到维护中的真源，
没有值得保留的内容则报告 `no durable update`。这是 AI 执行的收尾步骤，hook 本身
只路由，不保存聊天，也不保证每回合都有记录。可以直接说「把这条结论记下来」。

普通 `record --claim` 在项目根补齐 Atlas，写完刷新索引，**不会创建 Trellis**。
查询和 hook 不初始化项目；结构化决策需要已有配置与真源。
只有明确接入 Trellis 或需要任务跟踪时才用 `bootstrap`，JSON 和文本模式效果相同。

Trellis 继续管理任务、阶段和工作证据；`.trellis/spec/` 放实施约束。
项目事实、现行决策和拒绝理由写入各自已有真源。`sync` 会报告混杂情况，不会自动搬走
旧 spec 内容或裁决语义冲突；AI 仍需核对归属，避免把同一事实维护成两份。

## 注入内容

项目级 Claude 钩子和 Codex 钩子可组合以下两部分；Claude 用户级钩子只提供知识路由：

1. **本回合流程动作** —— Atlas 按 Trellis 状态（`task.py current`）生成的中文动作清单，
   步骤编号对应 `.trellis/workflow.md`。它**不照抄** Trellis 的英文 breadcrumb：只有步骤
   编号是约定，所以 Trellis 改文案不会让 Atlas 失配，而增删必需步骤会被
   `test/invariant.test.mjs` 立刻报出来。没有 `.trellis` 的项目不产生这部分。
2. **知识路由** —— 按相关度排序的路径与章节。

任务读取以 hook 输入里的会话身份为准。Codex 注册命令是 `atlas hook --platform codex`，
Claude Code 是 `atlas hook --platform claude`；平台由注册入口声明，不从目录或相同的
`session_id` 字段猜测。Atlas 调用项目内 Trellis 的会话解析器，再以解析结果调用
`task.py current --source`。旧版解析器不支持关闭环境回退时，解析期间隔离继承的环境；
返回 `session-fallback` 时拒绝借用别的窗口的活动任务。身份或解析器不可用时报告
状态读取失败，不把失败说成“没有任务”；知识路由仍可继续。升级后运行 `atlas sync .`
会原位更新旧的 `atlas hook` 项目注册，保留其他 hooks 与配置。Codex 插件本身仍需按
上文的安装及宿主重载流程更新，项目同步不能替代插件重载。

显式路由按配置顺序返回文件与章节；`exclusive: true` 时不追加候选，也不请求嵌入。
`atlas context` 和首次路由的 hook **默认在本地检索**，已有 API Key 也不会自动联网。
普通查询用 BM25F 按路径、主标题、摘要、小节标题、正文、反向链接标签和说明分别统计词频与长度，
合并后再做饱和处理，避免靠重复堆词占据首位。Markdown 章节还会独立评分：即使两份文档
包含相同的查询词，多个词出现在同一小节时也能获得更高排名。每份文档只返回一个位置。
`--intent current/history` 仍按决策状态筛选，不通过别名扩大决策范围。
`atlas route` 继续使用本地索引，已建立的会话分支直接恢复。

如需语义补充，在[配置凭据](plugins/atlas/rules/new-project.md#关于凭据)后，
用 `ATLAS_EMBED_ENABLED=1 atlas context --prompt "..."` 单次启用；
要让项目钩子或 Codex 插件也启用，可在相应 `.env.local` 中显式设置该开关。服务会收到查询文本，
向量缓存缺失或失效时还会收到文件路径和标题。未配凭据或调用失败时使用本地结果。
`ATLAS_EMBED_ENABLED=0` 或 `atlas context --lexical` 可强制离线。
相似度与覆盖度提示都不证明事实正确，
候选偏离意图时应做一次聚焦搜索。实际评测与限制见 [eval/README.md](eval/README.md)。

## 工作方式

Atlas 现在可在已有真源中保存结构化决策：提议、采纳、拒绝、被取代，以及理由、
依据与重访条件。你仍用自然语言表达，由 AI 读取归属文件并调用记录命令；不必
维护另一套笔记目录。查询会给出决策状态和行范围，拒绝与历史决定不会被标作现行。
旧文档无需迁移；没有元数据也不代表已采纳。输入、预览和安全更新契约见
[决策记录](plugins/atlas/skills/atlas/references/operating-model.md#structured-decisions)。

结构化记录使用 `atlas record --decision-file <JSON> --owner <已有文件>`；支持
`--dry-run` 预览、稳定 ID 和旧内容指纹保护，写完自动刷新索引。普通事实仍修改
所属正文；旧的 `record --claim` 是追加工具，不会自动消除矛盾或合并同义内容。
升级后运行一次 `atlas index .` 建立 v9 文档与章节倒排索引。迁移时重新解析 v7/v8 文档；项目与配置兼容、
内容哈希未变的来源保留原修订与学习证据。已有会话从缓存刷新决策状态与行号，保持当前任务意图。

AI 可用 `context/route --intent current` 查已采纳决定，或 `--intent history` 查
拒绝与被取代的理由；默认 `all` 仍检索普通事实和未分类文档。相同 `topic` 下
不能直接新增第二个现行决定：工具先展示冲突供核对，再用
`record --supersede <旧ID> --expect <旧指纹>` 配合新决策 JSON，一次完成取代。
主题标识由 AI 按实际适用范围维护；工具不会自动裁决自然语言中的矛盾。

```text
用户请求
  → UserPromptSubmit hook 查询现有索引
  → 返回少量路径、章节、行号与读取原因
  → Codex 先读取这些真源，再执行任务
  → 只有缺失、冲突或失败时才聚焦扩展
  → 验证后更新既有真源，或报告 no durable update
```

**什么时候需要手动索引？** 首次接入、升级、修改路由配置或 hook 提示无法核实时，运行
`atlas index .`。日常编辑不必每次手动刷新：

- 默认 `atlas context` 和 `atlas route` 可建立缺失或不兼容的索引。它们和 prompt hook
  都会检查已有兼容索引的来源文件与目录元数据；没有变化时不遍历目录、不重读正文。
  检测到变化时重新枚举配置范围，只解析变动文件，重算引用、术语与词频统计。
- 新工作树没有本地索引时，若 `.atlas` 链接到主项目的 `.atlas`，且配置、所有受监视路径与来源文件核对一致，hook、默认 `context` 和 `route` 可以复制主项目的兼容索引。只复制通过清单和分页校验的索引，不共享会话、学习或向量缓存。早期 v9 仍可在原项目使用，升级后先在主项目运行一次 `atlas index .` 启用复用。分支有独立资料或主库过期时不借用；可运行 `atlas index .` 独立建库。
- hook 不从零建库。复用与增量刷新共用 400 ms 协作式预算，不是整个 hook 的耗时上限；
  刷新失败或检测到超时时不注入旧节点。`atlas focus` 和 `atlas context --lexical`
  只看已有索引，可能落后于磁盘；`--lexical --refresh` 可离线显式刷新。
- 默认排除 Trellis 归档、运行时目录、`node_modules` 和 Git 数据。

普通 `all` 查询未命中显式链时，`context --json` 的 `localCoverage` 说明首项的直接词面依据。
`strong` 和已核实的 `active` 经验可建立分支。`partial`（部分命中，无上述经验）和
`ambiguous`（多解，最多三条）在 `route` 和首次本地 hook 中只给临时线索，不切换焦点。
`route --json` 此时仍为 `status: "no-match"`、`context: null`，候选在 `suggestions.results`。
`weak`（依据弱）、`uncovered`（无候选）、`missing`（缺少兼容索引）在本地 hook 中只对明显问句提示。
`context` 仍保留可用候选。
这不是答案正确率，也不能证明知识不存在；可选语义检索的 `coverage` 另算。

长会话中，Atlas 为每个 Codex 会话维护轻量活动路由图：

- 同一领域继续工作时恢复当前分支，不拿最新一句话重新检索。来源更新后，普通章节按唯一标题
  重定位并提示复读；移除的来源、无法定位的旧章节、失效的引用或经验不再作为原节点恢复。
- 扩展同一意图时只加入新节点。
- 切换领域时保存旧分支并建立新分支。
- 回到旧领域时重新激活原分支。

因此“继续”“先不创建任务”等控制语句不会清空已经找到的知识上下文。
但“我指的是……”“不是 A，而是 B”“不是这个”“改成……”等明确澄清不属于控制语句：hook 会先按
澄清内容做一次本地路由，不直接恢复旧焦点。强命中可切换或扩展分支；部分命中、多解和未命中
只给临时结果，旧焦点保持不变。普通突然出现的新名词不会仅凭词面自动切换，跨领域执行仍由模型
使用完整意图调用 `atlas route`。启用嵌入后也遵守这一规则：首次交给模型的节点存入活动分支，
后续同一意图直接恢复，不再拿最新一句话请求嵌入。

### 章节如何参与检索

- 普通 `all` 词法检索先用原词和扩展词查倒排表，取命中文档与章节的并集，再按原有 BM25F 评分。
  缓存按需读取词页、候选文档与大文档的相关章节页。仍需读取项目元数据；全库高频词可能命中全部来源。
  重建时仍会重算全库统计与倒排表。[离线性能对照](eval/README.md#v9文档与章节倒排索引)记录了读量和耗时。
- 非任务 Markdown 的二至六级标题下，有直接正文的小节才参与评分。标题、祖先标题与本节正文
  分字段计算 BM25F，使用独立的章节词频统计。祖先提供上下文，但不能单独命中任意子节。
- 普通小节每 60 行分成一个读取窗口。最佳窗口在文档列表截断之前参与排名，不累加重复小节。
  知识入口只用章节定位；引用印证的文件名定位仍比较文件级证据，非 Markdown 文件不需要伪造章节。
- `context --json` 中的 `match.sectionBM25F` 给出章节分数、标题链、标题行、窗口起始行和是否选中。
  最终读取范围以结果的 `line` / `endLine` 为准；显式链、有效反链锚点与结构化决策有各自的定位规则。

### 利用项目术语和链接检索

- 目录中的 `[余额审计](ledger.md#nightly-check)：日终校验` 让中文问题能找到英文目标和章节。
  Atlas 把链接名和紧邻的冒号说明或后一列表格说明索引到目标上；`match.backlink` 标出来源。
  同一别名去重，改名或移除引用在下次增量刷新后生效。仅在已索引的非任务来源间建立反向链接。
- 主标题后的 `> 摘要` 作为独立字段。标题或定义行中的 `异步结算（DeferredBilling）：说明`
  可提供中英文术语对。只展开双向唯一的定义；显式定义有冲突时，不用共现结果替它裁决。
- **共现不是同义。** 索引对照中文主标题、链接标签与目标文件名，也统计表格等短标签旁的英文标识符。
  至少两个不同的非任务文件印证、双方都是彼此唯一的最高票，才作为低权重候选。`match.hints` 保留
  共现次数和示例位置。未知长词与唯一术语相差一次增删改时可提示拼写。保留原查询，不连续展开，
  也不从用户提问或 AI 改写中学习。提示本身不计入 hook 的独立命中数。
- **关联召回。** 普通 `all` 查询最多从前三个显式或直接命中节点沿引用或反向引用走一跳。
  `match.graph` 给出方向和链接行号。遵守 `maxRelated` 和 `maxResults`；列表满时仅用强关联替换
  第三名以后的弱词面结果，已知精确符号查询只补空位。定位文件时，完整文件名（不含扩展名）
  与直接命中文档中的引用相互印证，可提升已召回文件的排名，`match.citations` 列出来源。
- **联合线索。** 普通 `all` 查询问位置、契约、流程或并列主题时，Atlas 会对照原话、项目术语、
  标题和不同来源的链接标签。证据足够且没有并列赢家时，最多将一个原本排在列表外的词法候选补到第二位，
  替换末尾的图谱项或弱匹配，不改变本地首位、BM25F 分数或 `localCoverage`。`match.intent` 列出
  关联依据和两处引用行号。它只定位到文件入口，不证明翻译、调用关系或某一节含有答案。
  弱证据仍需主动用 `atlas context` 查看候选，不自动建立会话分支。

设 `maxRelated: 0` 可关闭单跳扩展、文件名引用提升和联合线索，仍保留反向链接字段。
联合线索复用 v9 索引，不需要再次迁移，也不会写入术语表或回退经验。

例如用户说“到账”，项目中却分别有“支付成功”和“结算完成”，AI 应核对用户关心的动作和时间点，
用原话与项目用语做一次聚焦搜索。两种解释会改变结果且证据不足时再询问，不把共现当成定义、引用当成调用链。

### 从检索回退中学习

Atlas 不监听 `rg` 或文件读取，默认不记录查询失败。先区分两个问题：**经常找不到什么**，以及
**核实后应该读哪里**。前者是回退统计，不能给后者投票。以下示例只用于已授权的本地反馈。

```bash
atlas learn --report miss --alias 流水 --event case-1      # 没有召回可用来源
atlas learn --report mismatch --alias 流水 --event case-2  # 另一次，读过候选但口径不符
atlas learn --gaps                                       # 按待复核次数降序查看
```

每次真实回退只报一种类型，不要把低分当作失败。能取得会话标识时可省略 `--event`，同一会话同一短称
默认只计一次；否则提供非敏感事件 ID，重试沿用原 ID。每个短称仅保留最近 16 个去重摘要。
待复核达到两次，普通本地查询唯一匹配该短称时提示 `localCoverage.repeatedGap`，不改变排序或证据票数。

**可选自动计数**：在 `.atlas/config.json` 中加入以下字段，明确哪些非敏感短称允许统计：

```json
{ "feedback": { "trackMissAliases": ["流水", "到账"] } }
```

只统计有会话标识、未恢复活动分支、索引有效、本地 hook 首轮问句**零候选**且唯一匹配名单短称的情况。
不自动判 `mismatch`，不采集名单外提问，不统计 `context`、`route`、混合检索或显式链。自动计数后不要
另换事件 ID 重报。移除该字段即停用，历史统计仍保留。升级旧版 v7 时先在原配置下运行一次 `atlas index .`。

若用户说“流水”，而项目明确用 `paymentGross` 表示这一口径，人或已获授权的 AI 在回退搜索后
核实了真源，才提交短称和已读行号。示例中的路径和行号要换成实际证据：

```bash
atlas learn --alias 流水 --term paymentGross --owner docs/metrics.md:5 --dry-run
atlas learn --alias 流水 --term paymentGross --owner docs/metrics.md:5
atlas learn --alias 流水 --term paymentGross --owner docs/metrics.md:5 --evidence docs/report.md:2
atlas learn --list
atlas learn --forget --alias 流水
```

- 每条指定行必须含项目术语，文件内容必须与当前索引一致。CLI 核对文字和版本，**不能判断两种叫法是否同义**。
  不传整句提问、隐私或凭据。不能确定“流水”指实收还是结算时，先澄清，不学习。
- 一份证据是 `candidate`，只补空位，不单独启动 hook。相同归属行有两份不同内容的文件印证后成为 `active`，
  可提升该来源并启动首次路由。重复文件、重复提交、同一文件多行不叠加；不同内容也不必然意味着证据独立。
  同名多解暂停使用，显式定义优先。`match.learning` 显示状态与行号，不把经验扩散给其他文档。
- 用于普通 `all` 检索，不更改显式读取链，不覆盖已命中的精确工程符号。刷新索引后，已改动或消失的
  来源不再提供证据，剩余证据不足时降级。已索引过的变更即使再回滚也需重新核实。
- 交叉核实成为 `active` 后，`resolved` 记录该次核实时的累计报告数，`pending` 归零。新报告重新待核；
  已核映射失效或发生冲突时，全部历史报告重新待核。`resolved` 是历史值，不是实际答对次数，不能与 `pending` 相加。
- `learning.json` 在本机项目索引旁，最多 500 条证据和 500 个统计短称。重启、切换会话、正常增量索引都保留；
  清缓存、改索引配置或换项目可能使经验不可用。`--forget` 同时撤销该称呼的经验和统计，可先加 `--dry-run`。
  不写项目文档，不跨项目同步，不自动向外部服务发送反馈。

## 配置固定读取链

当一种请求总是需要同一组资料时，在 `.atlas/config.json` 中添加显式路由：

```json
{
  "id": "consumer-api-test",
  "exclusive": true,
  "when": {
    "allOfAny": [
      ["接口测试", "测试接口", "测试", "request api"],
      ["consumer", "watchface", "token", "设备号"]
    ]
  },
  "read": [
    "docs/reference/consumer-auth-orders.md#iOS 测试会话",
    "docs/reference/deployment-topology.md",
    "docs/openapi.yaml"
  ]
}
```

检查匹配结果：

```bash
atlas context --root . --prompt "帮我测试 consumer 接口"
```

## 常用命令

| 命令 | 用途 |
|---|---|
| `atlas <命令> --help` / `atlas help <命令>` | 只看该命令的用法，支持 `-h`，不会执行命令或写入配置 |
| `atlas skill` / `atlas skill --path` | 读取随 CLI 安装的技能 / 获取真实路径，不依赖项目配置或 Codex 缓存目录结构 |
| `atlas install` | 注册随包提供的 Codex 插件（全局） |
| `atlas install --claude .` | 把钩子注册到项目的 Claude Code 配置（幂等） |
| `atlas uninstall-claude .` | 从项目配置移除 Atlas 钩子，只删自己那条 |
| `atlas init . --trellis` | 创建项目级 `.atlas/config.json`，并启用 Trellis 来源适配 |
| `atlas index .` | 增量构建项目知识索引 |
| `atlas learn --gaps` / `--list` | 分别查看[待复核问题与已核实的检索线索](#从检索回退中学习) |
| `atlas context --root . --prompt "..."` | 无状态查看一次请求会命中哪些资料 |
| `atlas context --optional --prompt "..."` | 日常路由入口；未配置项目返回 `not-configured`，继续读项目说明和代码 |
| `atlas route --root . --prompt "..."` | 在当前会话中扩展、切换或恢复路由分支 |
| `atlas focus --root .` | 查看当前会话的活动分支 |
| `atlas doctor .` | 检查配置、索引、Trellis 状态与适配、钩子注册 |

## 与 Trellis 的分工

Atlas 不替代 Trellis，也不把 `.trellis` 当作默认真源。

| 层 | 负责内容 | 不负责内容 |
|---|---|---|
| 当前代码、配置、Schema 和运行态 | 当前可验证事实 | 跨会话任务管理 |
| 维护中的文档、契约、Runbook 和 ADR | 长期知识与操作流程 | 临时执行状态 |
| `.trellis/spec/` | 实施约束和项目约定 | 全部当前业务事实 |
| Trellis 活动任务 | 任务意图、计划、证据和恢复状态 | 长期结论的唯一真源 |
| Trellis 归档、聊天和 Memory | 历史证据 | 未经复核的当前事实 |

Trellis 管理“这项工作做到哪里”；Atlas 管理“这项工作现在应该读取哪些知识，
验证后的结论属于哪里”。两个 `UserPromptSubmit` hooks 独立运行，不依赖执行顺序。

## 其他安装方式

直接从 GitHub marketplace 安装：

```bash
codex plugin marketplace add aiua-dev/atlas
codex plugin add atlas@atlas
```

从源码安装 CLI 和插件：

```bash
git clone https://github.com/aiua-dev/atlas.git
cd atlas
./install.sh
```

npm 包已经包含 CLI、Skill 和 hook，不需要先克隆 GitHub 仓库。

## 升级与排障

升级：

```bash
npm install --global @aiua/atlas@latest
atlas install                         # Kettu 中的 Codex / 其他 Codex 宿主
# 或 atlas install --claude --global  # Claude 用户级接入
```

若新任务没有出现 Atlas 路由：

1. Codex 按上文运行 `atlas doctor PROJECT_ROOT --codex-hooks`，核对信任并让实际宿主重载。只有使用独立 Codex Desktop 时才需退出并重开该应用。
2. 运行 `atlas doctor PROJECT_ROOT`。
3. 项目文档或路由配置刚修改时，运行 `atlas index PROJECT_ROOT`。
4. 用 `atlas context --root PROJECT_ROOT --prompt "REQUEST"` 检查匹配结果。

手动 CLI 正常不代表插件 hook 已正常运行。Codex 缓存只包含 `plugins/atlas/`，
自动 hook 的版本信息和技能路径必须从插件内部解析，不能依赖 npm 包外层的
`package.json`。0.6.3 修复了这一外层路径依赖导致的插件启动失败。
`hook exited with code 1` 是通用失败提示，应查看 stderr 判断原因。
`test/plugin-cache.test.mjs` 会仅复制插件目录，并执行注册的真实 hook 命令，验证
未配置项目静默成功、已配置项目正常注入以及错误输入仍可诊断。

同一意图已有路由、焦点或检索提示时，直接核对证据，不重复查 Atlas、加载技能或探测缓存。
只查语法用 `atlas record --help` 等单命令帮助；确需完整说明且尚未加载时，运行一次
`atlas skill`（从 0.6.2 起可用）。只要文件路径时用 `atlas skill --path`；入口跟随
当前 CLI 安装位置，不手拼 Codex 的 marketplace/插件/版本缓存路径。
读取猜测路径失败不能直接判定为安装损坏或版本漂移。

日常查询使用 `context --optional`：项目未配置时返回成功，JSON 为
`{ "root": "...", "status": "not-configured", "results": [] }`，这是尚未接入，
不是检索无命中。命令不会因此初始化项目，`--refresh` 也不会。已配置项目保持原有
检索行为；配置损坏、错误路径、缺少查询文本或非法决策意图仍报错。
省略 `--optional` 保留原有严格检查。

Atlas 命中显式路由后，会要求 Codex 把路由文件作为第一项仓库内容读取，避免先做
目录遍历、全项目搜索、源码扫描或插件版本路径探测。

## 开发与验证

```bash
npm test
npm run check
python3 /Users/USER/.codex/skills/.system/plugin-creator/scripts/validate_plugin.py plugins/atlas
python3 /Users/USER/.codex/skills/.system/skill-creator/scripts/quick_validate.py plugins/atlas/skills/atlas
npm pack --dry-run
```

仓库结构：

```text
.agents/plugins/marketplace.json   Codex marketplace
plugins/atlas/                     自包含 Codex 插件
  .codex-plugin/plugin.json
  hooks/hooks.json
  bin/atlas.mjs
  lib/core.mjs
  skills/atlas/
package.json                       @aiua/atlas npm 包
install.sh                         源码一键安装脚本
test/                              node:test 测试与样本
```

不要在 `.atlas/config.json`、生成索引或路由输出中保存密钥、Token 或临时凭据。

## License

[MIT](LICENSE)
