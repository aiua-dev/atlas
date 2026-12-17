# Atlas

[简体中文](README.md) | English

Atlas is a project knowledge router for Codex. Before work starts, it gives the
model only the documents, sections, and read order needed for the current task.
After verification, it reconciles durable findings into their existing source
of truth.

> The npm package has moved to `@aiua/atlas`; the former `@a1ua/atlas` scope is
> no longer used.

It is designed to answer three practical questions instead of injecting more
documentation into every prompt:

- **What should Codex read?** Select the smallest relevant set from docs,
  contracts, runbooks, ADRs, and Trellis artifacts.
- **In what order?** Prefer current sources of truth, then constraints, active
  task intent, and historical evidence.
- **Where should findings go?** Update the maintained owner instead of copying
  facts into Trellis, Memory, or a new parallel directory.

## Quick start

Atlas requires Node.js 20+. The Codex installer requires `codex plugin add --json`; hook diagnostics require `app-server` with `hooks/list` (tested with Codex CLI 0.177.4).

```bash
npm install --global @aiua/atlas
atlas install                         # Codex in Kettu or another Codex host
# or: atlas install --claude --global  # Claude Code / Kettu with Claude user settings
```

On macOS/Linux with NVM, use `npm install --global --prefix "$HOME/.local" @aiua/atlas` instead of the npm command above and keep the same prefix for upgrades. From source, `./install.sh --cli-only` installs an offline tarball under that prefix (override with absolute `ATLAS_PREFIX`). Put `~/.local/bin` before older Atlas binaries in the host PATH and keep Node 20+ available. Verify `command -v atlas` and `atlas skill --path`.

**Codex in Kettu.** Use the same Codex executable and `CODEX_HOME` as Kettu's
`app-server`. Claude settings and restarting standalone Codex Desktop do not
reload that process. npm updates the CLI; `atlas install` registers the plugin,
refreshing the same local source in place and comparing files even for an unchanged version.
If a different marketplace root still exists, the installer stops instead of uninstalling it. Verify and migrate the local Atlas source separately; do not edit hook trust records.

1. Run `atlas doctor . --codex-hooks --json` from the global CLI. It checks a fresh `app-server` without a model session or Atlas project configuration. Exit 1 means review is needed; `ready: true` describes only this probe.
2. For `cache.status: drift`, check the plugin source against the CLI. `enabled: true` is not trust. For `modified` or `untrusted`, the user must review the command and source in Codex hook management under the same configuration before deciding whether to trust it.
3. Reload the plugin in the actual host. Creating a task does not guarantee a reload. In an indexed project, check for exactly one `[Atlas route]` on an explicit match in a new Kettu Codex session and `[Atlas focus]` on follow-up.

**Claude in Kettu or Claude Code.** The Claude user hook uses absolute Node and CLI paths with `args` in
`~/.claude/settings.json` (or `CLAUDE_CONFIG_DIR`). Reinstall after moving either
executable. `atlas uninstall-claude --global` removes only the user registration.
Use `atlas skill` for the installed instructions; a separate `atlas-cli` skill can
forward to it without replacing another provider's `atlas` skill.

Run `atlas index .` in each configured project. The global hook skips unconfigured
or unindexed projects, stays offline even with embedding opt-in, and never runs
project Trellis scripts. For task lookup in a trusted project, run `atlas install
--claude .` (also migrates `atlas hook`). The global hook yields to reachable
standard project or local commands, including legacy ones. If PATH cannot resolve
them it supplies offline routing only. Reinstall the project hook on macOS/Linux
to skip a missing `atlas` or `node` quietly while still surfacing real errors.
Disabled or malformed settings suppress fallback. Check custom wrappers
manually. `sync` reuses an existing global registration instead of adding another.
`atlas doctor . --json` reports `claudeScopes` on disk, not runtime activation.
Kettu must load user settings and support exec-form hooks. In a new Claude session,
check for one `[Atlas route]` on an explicit match and `[Atlas focus]` on follow-up.

**Project setup.** Initialize a project after installing the appropriate integration:

```bash
cd PROJECT_ROOT
atlas init .                       # Standalone knowledge routing
atlas doctor .
```

For a project that explicitly needs Trellis task tracking, install the Trellis CLI
and run `atlas bootstrap . --platform codex` instead. It fills missing setup,
syncs the integration, and builds the index in both text and JSON modes. Existing
configuration is preserved. `atlas sync .` also refreshes an existing Atlas index;
`--dry-run` changes neither files nor cache.

An existing `.trellis/` does not establish Codex readiness. `bootstrap --platform
codex` checks the core project skills and workflow hook, delegates missing setup
to `trellis init --codex -y`, then checks the result. It does not reset the developer
or task. If the project and CLI versions differ, select the matching official CLI
before adding the platform, or review a full upgrade separately. This avoids
silently mixing execution policies across template versions. `atlas doctor .
--platform codex` checks these local entry points; it does not prove runtime skill
loading or hook trust.

Commit the generated `.atlas/config.json`. The index and session route graph
remain in the user's cache and do not enter the repository. Generated
`.atlas/.gitignore` excludes `.env.local` credentials.

The skill asks the agent to reconcile verified, reusable findings after work, or
report `no durable update`. This is an agent workflow, not background chat capture
or a guarantee that every turn writes a record. Plain `record --claim` initializes
only Atlas when needed and refreshes the index after writing; it does not create
Trellis. Queries and hooks do not initialize projects. Structured decisions require
an existing indexed owner. Automatic setup rejects home, filesystem root, and
directories without project markers.

Trellis owns task state and working evidence; its spec files hold implementation
constraints. Facts, decisions, and rejected alternatives stay in their maintained
owners. `sync` reports mixed spec content but does not migrate it or resolve semantic
conflicts. The agent still needs to check ownership and avoid duplicate truths.

## How it works

Optional decision records live inside existing maintained sources. They preserve
proposed, accepted, rejected, and superseded status, rationale, evidence, and
conditions for reconsideration. The agent maintains the structure from the user's
natural-language intent; ordinary documents need no migration. Unmarked prose is
unclassified, not implicitly accepted. Routes expose status and exact read ranges.

`atlas record --decision-file <JSON> --owner <existing.md>` supports previews,
stable IDs, stale-edit protection, and automatic reindexing. Ordinary fact changes
still edit their owning prose; legacy `record --claim` only appends. See the
[decision contract](plugins/atlas/skills/atlas/references/operating-model.md#structured-decisions).
Run `atlas index .` after upgrading to build the v9 inverted index. Migration
reparses v7/v8 files, preserving verified revisions when the project, configuration
and content hashes match. Existing sessions refresh changed decision references
without changing task intent.

Agents can select `context/route --intent current` for accepted decisions or
`--intent history` for rejected/superseded rationale. Default `all` still retrieves
ordinary facts and unclassified documents. A shared optional `topic` prevents
silently adding competing accepted decisions. After reviewing the reported
conflict, use a new decision JSON with `record --supersede OLD_ID --expect HASH`
to replace the old and new blocks together. Topic assignment and semantic
conflict judgment remain the agent's responsibility.

```text
User request
  → UserPromptSubmit hook queries the existing index
  → returns a small set of paths, sections, line ranges, and reasons
  → Codex reads those sources first and performs the task
  → focused discovery happens only when evidence is missing or conflicting
  → verified findings update an existing owner, or report no durable update
```

Run `atlas index .` on setup, after upgrades or routing configuration changes,
or if the hook cannot verify the index. Default `atlas context` and `atlas route`
can also build missing or incompatible indexes. With a compatible cache, both
commands and the prompt hook check file and directory metadata. Unchanged sources
need no directory walk or body reads. Changes trigger enumeration of configured
roots, reparsing only changed files and recomputing cross-document data. Trellis
archives, runtime state, `node_modules`, and Git data are excluded by default.

A workspace linking the owner's `.atlas` may initialize its missing cache from a
compatible snapshot on a hook, default `context` or `route`. All watched paths
and documents must still match the same live sources. Older v9 snapshots work locally;
run `atlas index .` once in the owner to add integrity checks for reuse. Sessions, learning and
vectors stay separate. For divergent trees or stale sources run `atlas index .`.
The hook never builds from scratch. Its shared cooperative 400 ms reuse/refresh budget is
not a wall-clock limit on the hook. On refresh failure or detected timeout, it
withholds stale nodes. A unique heading can relocate a changed section; deleted
sources, ambiguous locations and invalidated references are not restored as before.
`atlas focus` and `atlas context --lexical` use the last index, which may be stale.
Use `--lexical --refresh` to refresh explicitly offline.

For ordinary `all` queries without explicit routes, `localCoverage` describes
direct lexical evidence in the first candidate, not the probability of an answer.
`strong` or verified `active` feedback can start a branch. Other `partial` hits
and `ambiguous` matches (up to three) are temporary leads in `route` and the
initial local hook. They do not change focus. `route --json` keeps `status: "no-match"`
and `context: null`; read `suggestions.results` for the leads. For `weak`,
`uncovered` (no candidates) or `missing` (no compatible index), a local hook
only warns on apparent questions.
Stateless `context` keeps available candidates for inspection. Optional semantic
`coverage` is separate; neither verdict proves that knowledge exists or is absent.

Explicit routes preserve their declared order and sections. An `exclusive`
route neither adds candidates nor requests embeddings. `atlas context` and initial
prompt hooks search locally by default, even with saved credentials.
BM25F combines length-normalized field frequencies before saturation. In addition
to paths, titles, headings, introductory quotes and body text, a linked document
can match its incoming Markdown labels and adjacent descriptions. `match.backlink`
identifies the referring source. Duplicate labels are deduplicated. Explicit,
unambiguous definitions like `异步结算（DeferredBilling）：...` expand either term
one hop within the project. Changes take effect on the next index refresh.

Ordinary `all` searches union document and section postings for literal and
expanded terms before BM25F scoring. Cached lookups read the manifest, term pages,
candidate files and relevant pages of large sections on demand. Common terms may
still match every file. Refresh rebuilds global statistics and postings. See the
[offline measurements](eval/README.md#v9文档与章节倒排索引).

In ordinary `all` searches, non-task Markdown sections under H2–H6 with their
own body text get independent BM25F scores for the heading, ancestor titles and
local body. Ancestors alone cannot select a section. Long sections use 60-line
windows; only the best contributes before file selection, never a sum of repeated
sections. Entry points use this for location only. Corroborated file-name lookups
compare file-level scores. `match.sectionBM25F` reports score, heading path,
heading and window start lines, and whether this window was selected. Follow
`line` / `endLine` for the final range, including link and decision overrides.

In `all` mode, titles and link labels paired with file stems, or adjacent labels
and identifiers, can suggest a term when two distinct non-task sources agree and
both directions have a unique winner. Declared terms, including conflicts, take
precedence. `match.hints` distinguishes weak associations from unique one-edit
spelling suggestions for unknown long words. Neither replaces the query, chains
into another expansion, nor counts toward the hook's minimum hit count. Prompts
and AI paraphrases never train the index.

Atlas follows outgoing and incoming links one hop from up to three direct or
explicit hits. `match.graph` records direction and line numbers. With a full
list only strong links can displace weak matches below the first three lexical
results, and not for a known exact symbol. File lookups can also boost a matching
full stem corroborated by direct hits (`match.citations`).

For location, contract, flow or joint-topic questions in ordinary `all` lookup,
Atlas can move one previously omitted lexical candidate into second place. It
checks the user's terms against the title, project vocabulary and link labels
from two distinct sources. A unique winner may replace a trailing graph result
or weak match, without changing the local first result, BM25F scores or
`localCoverage`. `match.intent` lists evidence and both reference lines. Read
from the file entry, not an assumed answer section. Weak results remain available
through `atlas context` without starting a branch. This uses the existing v9
index and does not write a glossary entry or learned alias. Set `maxRelated: 0`
to disable the joint lead, graph expansion and file-name boost, not label fields.
Citations do not prove a call chain. If the user's wording differs, verify the
object and action against maintained sources before treating terms as equivalent.

`atlas route` remains local. With credentials, use `ATLAS_EMBED_ENABLED=1 atlas context --prompt "..."`
for a single query or set the flag in `.env.local` to opt in for hooks as well.
The provider receives the query and, when vectors must be built, file paths and
headings. Missing credentials or service failures fall back to local results.
`ATLAS_EMBED_ENABLED=0` or `atlas context --lexical` forces offline lookup.
Similarity and coverage hints do not establish factual correctness. See the
[retrieval evaluation](eval/README.md) for measurements and limitations.

For long conversations, Atlas keeps a lightweight active route graph per Codex
session:

- Continuing in the same domain restores the active branch instead of searching
  the latest sentence.
- Expanding an intent adds only new nodes.
- Switching domains preserves the old branch and creates another.
- Returning to an earlier domain reactivates its branch.

Control replies such as “continue” or “do not create a task” therefore do not
erase useful project context. Explicit corrections such as “I mean ...”, “not A but B”,
“instead of ...”, “not this”, or “go back to ...” are not control replies: the hook routes their
content locally before restoring an old focus. A strong match may switch or expand a
branch; partial, ambiguous, and missing matches remain temporary and leave the old
focus intact. A new noun alone does not switch topics. Use `atlas route` with the
complete intent to cross domains.
This also applies with embeddings enabled: the initial delivered nodes are stored in
the active branch, and follow-up hooks for the same intent restore them without
requesting new embeddings.

### Learn from verified fallback searches

Atlas does not monitor searches or learn aliases from raw prompts. With permission,
report a real fallback once: `miss` for no usable source or `mismatch` when the
returned material concerns a different object or meaning. A low score alone is not a failure.

```bash
atlas learn --report miss --alias 流水 --event case-1
atlas learn --report mismatch --alias 流水 --event case-2
atlas learn --gaps
```

Use a non-sensitive event ID and reuse it on retries. Omit it when a session key
is available to count once per alias per session. Deduplication covers the last
16 keys per alias. `--gaps` sorts by pending reports. Two pending reports can
trigger a `localCoverage.repeatedGap` reminder, never a vote or ranking change.

Automatic counts are off by default. To opt in, add `"feedback": {"trackMissAliases":
["流水", "到账"]}` to `.atlas/config.json` (run `atlas index .` before changing an
older v7 setup). Only a scoped local hook question with a valid index, no restored
focus, no candidates and exactly one matching allowlisted name counts. No automatic
mismatches, hybrid calls, explicit chains, `context` or `route` queries count.
Do not report the same event again under another ID. Removing the setting stops
tracking but retains existing reports.

After verification, a person or authorized agent can record a short name. Substitute
the real paths and line numbers. Never submit secrets, personal data or complete questions.

```bash
atlas learn --alias 流水 --term paymentGross --owner docs/metrics.md:5 --dry-run
atlas learn --alias 流水 --term paymentGross --owner docs/metrics.md:5
atlas learn --alias 流水 --term paymentGross --owner docs/metrics.md:5 --evidence docs/report.md:2
atlas learn --list
atlas learn --forget --alias 流水
```

Each referenced line must contain the term and match the indexed file revision.
This checks text, not semantic equivalence. One file only fills an empty slot.
Two different file contents for the same owner line allow promotion and initial
hook routing. Verify independence yourself. Repeats, duplicate files and multiple
lines from the same source do not stack. Ambiguities and formal definitions
suppress automatic feedback. `match.learning` in ordinary `all` results is a lead,
not a new fact. Exact symbol hits and explicit read chains are protected.

Changed or missing evidence expires on refresh. Reverting an indexed change
does not revive old votes.
An active verification sets `resolved` to the cumulative report count. New reports
reopen the issue. If the mapping loses active status, all reports require review
again. `resolved` is a historical watermark, not an answer accuracy metric.
`learning.json` next to the local project index keeps up to 500 evidence entries
and 500 reported aliases across sessions and incremental rebuilds. Clearing the cache or changing project
configuration can invalidate learning. `--forget` revokes all entries for an alias;
preview with `--dry-run`. Feedback is not shared between projects or sent to a model.

## Configure a fixed read chain

When a request always needs the same sources, add an explicit route to
`.atlas/config.json`:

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

Inspect the result:

```bash
atlas context --root . --prompt "test the consumer API"
```

## Commands

| Command | Purpose |
|---|---|
| `atlas <command> --help` / `atlas help <command>` | Show scoped usage (also `-h`) without running the command or writing configuration |
| `atlas skill` / `atlas skill --path` | Read the CLI's bundled skill / resolve its actual path without project configuration or Codex cache assumptions |
| `atlas install` | Register and install the bundled Codex plugin from the npm package |
| `atlas init . --trellis` | Create `.atlas/config.json` with Trellis source adapters |
| `atlas index .` | Incrementally build the project knowledge index |
| `atlas context --root . --prompt "..."` | Preview a stateless route for one request |
| `atlas context --optional --prompt "..."` | Route during daily work; return `not-configured` for a project that has not opted in |
| `atlas route --root . --prompt "..."` | Expand, switch, or reactivate the current session branch |
| `atlas focus --root .` | Show the active branch for the current session |
| `atlas doctor .` | Check configuration, index, Trellis integration, and hook status |

## Boundary with Trellis

Atlas complements Trellis and does not treat `.trellis` as the default source of
truth.

| Layer | Owns | Does not own |
|---|---|---|
| Current code, configuration, schema, and runtime | Verifiable current facts | Cross-session task state |
| Maintained docs, contracts, runbooks, and ADRs | Durable knowledge and procedures | Temporary execution state |
| `.trellis/spec/` | Implementation constraints and project conventions | Every current business fact |
| Active Trellis tasks | Intent, plans, evidence, and resumability | The only home for durable findings |
| Trellis archives, chat, and Memory | Historical evidence | Current truth without verification |

Trellis answers “where is this task now?” Atlas answers “what knowledge should
this task read, and where do verified findings belong?” Their
`UserPromptSubmit` hooks run independently and do not depend on execution order.

Hook task lookup uses the incoming session identity. Registrations explicitly run
`atlas hook --platform codex` or `atlas hook --platform claude`; Atlas does not
guess the host from the project directories or a shared `session_id` field. The
project's Trellis resolver normalizes that identity before `task.py current
--source` reads the task. Older resolver signatures run without inherited
environment identity. Hooks reject `session-fallback` results rather than borrowing
another window's task. Missing identity or an incompatible resolver produces a
visible lookup failure rather than a false `no_task`, while knowledge routing
continues. After upgrading, `atlas sync .` migrates legacy `atlas hook` project
registrations in place and preserves unrelated settings. Updating the cached
Codex plugin still requires installation and a reload in its actual host.

## Other installation options

Install directly from the GitHub marketplace:

```bash
codex plugin marketplace add aiua-dev/atlas
codex plugin add atlas@atlas
```

Install the CLI and plugin from source:

```bash
git clone https://github.com/aiua-dev/atlas.git
cd atlas
./install.sh
```

The npm package already contains the CLI, skill, and hook, so cloning the GitHub
repository is not required.

## Upgrade and troubleshooting

Upgrade Atlas:

```bash
npm install --global @aiua/atlas@latest
atlas install                         # Codex in Kettu or another Codex host
# or: atlas install --claude --global  # Claude user registration
```

If a new task has no Atlas route:

1. For Codex, run `atlas doctor PROJECT_ROOT --codex-hooks`, review trust and check for duplicate project and plugin registrations. The Trellis adapter is separate. Reload the host; only restart standalone Codex Desktop if that is your host.
2. Run `atlas doctor PROJECT_ROOT`.
3. Run `atlas index PROJECT_ROOT` after changing docs or route config.
4. Inspect matching with `atlas context --root PROJECT_ROOT --prompt "REQUEST"`.

A working CLI does not prove that the plugin hook runs successfully. Codex caches
only `plugins/atlas/`, so runtime version metadata and skill paths must resolve
inside that directory, without relying on the npm package's outer `package.json`.
Version 0.6.3 fixes the plugin startup failure caused by that outer path dependency.
`hook exited with code 1` is a generic failure; inspect stderr for the cause.
`test/plugin-cache.test.mjs` copies only the plugin and executes its registered
hook command, checking silent success without configuration, context injection
with configuration, and visible errors for malformed input.

If routing, focus or a retrieval notice already covers this intent, check the
evidence directly instead of querying again or reloading the skill. For syntax,
use scoped help such as `atlas record --help`. Only if full guidance is needed
and not yet loaded, run `atlas skill` once (available since 0.6.2). Use
`atlas skill --path` for just the file path.
The entry point follows the installed CLI without reconstructing Codex's
marketplace/plugin/version cache path. A failed read of a guessed path does not
establish a broken installation or version drift.

For daily work, `context --optional` returns success when the project has no
configuration, with JSON `{ "root": "...", "status": "not-configured", "results": [] }`.
This means routing has not been set up, rather than a search returning no matches.
It does not initialize the project, even with `--refresh`. Configured projects
retain existing retrieval behavior. Invalid configuration, bad paths, missing
prompts, and invalid decision intents still fail. Omit `--optional` to keep the
original strict checks.

After an explicit route matches, Atlas tells Codex to make the routed files the
first repository-content read, preventing an initial directory walk, broad
search, source scan, or plugin version-path probe.

## Development

```bash
npm test
npm run check
python3 /Users/USER/.codex/skills/.system/plugin-creator/scripts/validate_plugin.py plugins/atlas
python3 /Users/USER/.codex/skills/.system/skill-creator/scripts/quick_validate.py plugins/atlas/skills/atlas
npm pack --dry-run
```

Repository layout:

```text
.agents/plugins/marketplace.json   Codex marketplace
plugins/atlas/                     Self-contained Codex plugin
  .codex-plugin/plugin.json
  hooks/hooks.json
  bin/atlas.mjs
  lib/core.mjs
  skills/atlas/
package.json                       @aiua/atlas npm package
install.sh                         One-command source installer
test/                              node:test tests and fixtures
```

Do not store secrets, tokens, or temporary credentials in `.atlas/config.json`,
the generated index, or route output.

## License

[MIT](LICENSE)
