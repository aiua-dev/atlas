---
name: atlas
description: Use injected Atlas routes or find project knowledge before substantial work. Reconcile verified findings into canonical sources and manage Atlas/Trellis setup.
---

# Atlas

Treat project knowledge as a routed source-of-truth graph, not a folder to scan
and not a second task database. Atlas has two modes: **route before work** and
**reconcile after verification**.

## Route before work

Check the current input first. For the **same intent**, never repeat `context`,
`route` or `focus` after a routing result:

- `[Atlas route]`, `[Atlas route:…]` or `[Atlas focus]`: use the supplied paths
  and ranges. `unchanged` needs no reread. A new intent outside the restored
  focus is a separate route, not a reason to query every turn.
- `[Atlas route:suggestions]`: compare the candidate sources against the object
  and constraints. These are temporary leads, **not** a new focus or an answer.
- `[Atlas 本地检索]` or `[Atlas 覆盖度]`: heed the warning even without paths.
  Verify missing evidence with one focused check; do not repeat the same query.

You already have this skill. Do not run `atlas skill` to reload it. For syntax,
use `atlas <command> --help`. Only resolve `atlas skill --path` if you actually
need a relative reference and lack the source path. Never guess plugin cache paths.

1. **Only without a routing result**, run the installed router with the current
   request; it locates the nearest
   `.atlas/config.json`:

   ```bash
   atlas context --optional --prompt "<current request>"
   ```

2. `not-configured` means the project has not opted into routing. Continue with
   its instructions, knowledge entry point, and focused source reads. Do not
   describe this as a broken installation, an empty search, or version drift;
   avoid setup narration unless it affects the requested outcome. It does not
   initialize Atlas or Trellis. Malformed configuration and other actual errors
   still fail and require diagnosis; do not hide them with a generic fallback.
3. Make the returned files and line ranges the first repository-content read.
   Do not precede them with `git status`, directory walks, broad grep, or source
   scans. For long sections the selected `line` / `endLine` window can start
   after the heading. Use `match.sectionBM25F.headingPath` for context when
   `selected` is true; do not substitute an earlier same-named heading. Follow
   at most the returned one-hop relations unless evidence requires broader discovery.
4. Treat the route as a discovery hint, not authority. Re-verify facts that may
   have drifted against current code, schema, tests, configuration, or runtime.
5. Compare the user's intended action, object and constraints with the source.
   `match.hints` (co-occurrence or spelling), `match.graph` (citations) and
   `match.intent` (joint evidence) are hypotheses, not synonyms or proof of a
   call chain. A joint lead points to a file, not an answer section. Check its
   `evidence` against the text and use `sources` to verify the cited labels;
   do not count the lead as independent feedback. If the wording differs or
   nothing matches, try one focused search using the original wording and a
   plausible project term or observable behavior. If interpretations still lead
   to different actions or metrics, ask one focused question before acting.
   Do not learn a permanent alias from a prompt or your own paraphrase.
6. Only when project-local feedback is authorized, after checking a real `all`
   fallback, report a reusable short name with `atlas learn --report miss --alias
   NAME` (no usable source retrieved) or `--report mismatch` (the returned
   source concerns a different object or meaning). Choose one per incident.
   Without a session key add `--event ID`, a short opaque ID reused on retries.
   Do not duplicate automatic misses for `feedback.trackMissAliases` in local
   hooks. Do not report mere low confidence, missing indexes, control replies,
   explicit chains or decision views. Skip reporting and learning for read-only work,
   uncertain names or sensitive input. `atlas learn --gaps` lists recurring gaps;
   `localCoverage.repeatedGap` prompts verification, not automatic substitution.
7. When a fallback succeeds and the project meaning is unambiguous, use
   `atlas learn --alias NAME --term TERM --owner PATH:LINE` under the same authorization.
   Read that line first; TERM must occur there. For an independently verified
   second source add `--evidence OTHER_PATH:LINE` using the same owner line.
   Do not count duplicate prose, the previous hint, a search hit alone or a
   guessed paraphrase as confirmation. Never store secrets, personal identifiers
   or full prompts. Skip learning on uncertain meaning, read-only work, or an
   unconfigured project. Do not edit sources to make them match. `match.learning`
   is only a retrieval lead: verify it against the current task and source.

The `UserPromptSubmit` hook performs the same lookup when a project opts in.
It injects paths, roles, line ranges, and reasons—not document contents. Atlas
keeps a session-scoped active route graph outside the repository. The hook
restores the current branch instead of semantically searching each latest
sentence, so ordinary acknowledgements and refusals cannot replace useful
context. Explicit corrections are routed locally before any old focus is
restored; see the routing rule below.

Before executing a non-trivial operation that the active nodes do not cover,
derive one concise intent from the full conversation and run:

```bash
atlas route --root . --prompt "<complete current execution intent>"
```

Do not call `route` for conversational control replies. Explicit corrections such
as “I mean ...”, “not A but B”, “instead of ...”, or “go back to ...” are different:
the hook routes the correction locally before restoring an old focus. A strong
match may switch or expand a branch; partial, ambiguous, and missing results stay
temporary and leave the old focus unchanged. A new noun alone is not enough to
switch topics. The command returns only newly added nodes when expanding the
current branch, creates a preserved branch for a disjoint domain, and reactivates
an existing branch when returning to it. Use `atlas focus --root .` only when the
active branch needs to be inspected explicitly. `atlas context` remains the
stateless lookup.

When the complete task specifically asks for a current decision or historical
trade-offs, use `context` or `route` with `--intent current` or `--intent history`.
These modes select classified decisions only: accepted for current, rejected or
superseded for history. Use the default `all` for facts, procedures, proposals,
and unclassified prose. An empty decision result does not prove there is no
answer: search the ordinary sources with `all`. Explicit read chains always
retain their configured order and states; check each record before using it.

## Source precedence

Use the claim's maintained owner rather than a global directory preference:

1. current code, schema, tests, configuration, and verified runtime;
2. maintained canonical docs, API contracts, runbooks, and ADRs;
3. project instructions and knowledge entry points;
4. `.trellis/spec/` as implementation constraints;
5. active Trellis task artifacts as task intent or working evidence;
6. archived tasks and chat/memory as historical evidence.

Trellis owns resumable task state. Atlas owns knowledge discovery and
canonical-source routing. Neither hook depends on the other's execution order.

## Reconcile after verification

Before preserving anything durable, find the source that already owns the
claim. Do not create a parallel page because the current owner is inconvenient.

1. **Discover** — name the claim and stable identity key; inspect the routed
   sources and focused evidence.
2. **Verify** — prefer current evidence and state what remains unverified.
3. **Reconcile** — minimally update the one maintained owner, resolve conflicts,
   or report `no durable update`.
4. **Structure** — link toward the canonical owner; keep current facts,
   procedures, decisions, task state, and historical evidence in their jobs.
5. **Validate** — re-run the relevant route/search and check changed links.

For a decision with non-obvious trade-offs, preserve the actual alternatives,
costs, evidence, and conditions for reconsideration in its existing owner. Keep
that explanation in the same change as the implementation. Enforce mechanically
checkable promises with focused tests; a document's shape cannot prove its truth.
See [reconciliation patterns](references/operating-model.md#reconcile-before-writing).

Do not persist secrets, transient debugging output, guesses, or duplicated
current facts.

## Bootstrap on first use

A project may have neither Atlas nor Trellis set up. Execute setup for the
authorized scope instead of asking the user to run commands by hand. Knowledge
routing can use Atlas alone (`atlas init .`). Only bootstrap both when the user
requests Trellis integration or resumable task tracking.

```bash
atlas bootstrap . --platform codex      # 补齐两边、sync、建立索引
```

Plain `atlas record --claim` fills missing Atlas configuration, reuses existing
Trellis sources, and refreshes the index. It does not create Trellis. Queries and
hooks do not initialize projects; structured decisions require existing setup.
Automatic setup requires a project marker and refuses the home or filesystem
root. In an empty directory, confirm the intended project before explicit init.
Bootstrap text and JSON modes both sync and index; existing configuration is kept.
For Codex, `.trellis/` alone is insufficient. Bootstrap checks the core skills and
workflow hook, adds a missing platform through the official CLI, and verifies the
result. Existing project identity and tasks are kept. If the project and CLI
versions differ, select the matching official CLI for platform setup or review a
separate upgrade; do not silently mix template policies. Use `atlas doctor .
--platform codex` for local entry-point checks. Neither command approves hooks or
proves that the current Codex session has loaded the skills.
No command guarantees that an agent records every finding: carry out the verified
reconciliation step yourself, or report `no durable update`.

## Record a durable finding

When the user says to write something down — a design principle, a decision, an
operational fact — record it instead of leaving it in the conversation:

```bash
atlas record --claim "<the finding>" --title "<short heading>"
```

`record` suggests ownership by lexical overlap in `docs/` and appends a claim.
It does not verify facts, detect contradictions, or replace an outdated fact.
Read and verify the owner before using it; use `--owner` when ownership is known.
Update existing prose directly when correcting a fact instead of appending a
contradictory dated entry.
When nothing matches (typical in a new project) it creates a new document whose
**filename carries the topic** — that naming is what makes the file findable
later, so keep `--title` meaningful rather than generic.

Fingerprinting skips repetitions in the selected owner after normalizing
whitespace and punctuation; it does not detect paraphrases or duplicates in
other files.

For a reusable decision whose status matters, use optional structured records
in the **existing indexed owner**. Prepare temporary JSON with `id`, `title`,
`status`, `claim`, `reason`, and (for a settled decision) `evidence`. Include
`revisit` when there is a meaningful condition for reconsideration. Use the
user's actual choice and verified evidence; never infer acceptance from task
progress. See the [decision contract](references/operating-model.md#structured-decisions).

```bash
atlas record --decision-file /tmp/decision.json --owner <existing-owner.md> --dry-run --json
atlas record --decision-file /tmp/decision.json --owner <existing-owner.md> --json
```

These are agent operations, not a form the user needs to fill in. Read the owner
first. To revise an existing ID, pass its current `fingerprint` from `context
--json` as `--expect HASH`; reread after a conflict. A changed settled conclusion
gets a new ID, then the old record becomes `superseded` with `supersededBy` set to
that ID. Keep the old rationale. The command refreshes the index; confirm the
intended decision and reason are reachable afterward. It does not bootstrap
Trellis or migrate ordinary prose. Plain `--claim` cannot modify these blocks.

For mutually exclusive choices in the same owner and applicability scope, use
the same optional `topic` key (include environment/version when those differ).
Preview before writing and read `reviewCandidates`, including rejected choices.
Two accepted decisions in that topic produce `decision-conflict`, with the old
claim, rationale, evidence, and fingerprint. Verify the actual semantic conflict
against the user's intent and current evidence; similarity or a shared topic
alone cannot tell which choice is correct. For a verified reversal, use a new
accepted ID plus `--supersede OLD_ID --expect OLD_FINGERPRINT` to replace both
blocks atomically. If intent remains unresolved, ask one focused question.
Never invent a different topic to bypass a conflict. Ordinary prose and records
without a topic still require focused semantic review; absence of a warning is
not proof of consistency.

Routes retain decision status in lexical, hybrid, and restored session results.
`proposed`, `rejected`, and `superseded` are not current decisions; `accepted`
still needs checking against current evidence. No metadata means **unclassified**,
not implicitly accepted. Classification is separate from source role and task state.

## Index lifecycle

The index is generated cache outside the repository. `.atlas/config.json` is
the portable, reviewable routing policy.

```bash
atlas init . --trellis
atlas sync .                 # 修正知识层 + 装适配器 + 注册钩子（幂等）
atlas index .
atlas doctor .
atlas context --root . --prompt "test the consumer API"
```

`atlas sync` is the single entry for project setup: it fixes the English-only
rule Trellis templates write into `spec/*/index.md`, installs the no-task
silence adapter, registers the injection hook, and reports where spec content
mixes facts with constraints. It refreshes an existing Atlas index. Run it after
`trellis init` and after any `trellis update`. Preview changes with `--dry-run`,
which leaves files and cache untouched. It does not migrate spec facts or create
a second knowledge owner.

Hook registration appends rather than replaces: the Trellis hook stays, Atlas
adds a second one. They do different jobs — Trellis injects workflow state,
Atlas injects knowledge routes.

The hook checks metadata and incrementally refreshes a compatible index when
sources change. A new worktree linking the owner's `.atlas` and all indexed
sources can reuse a verified snapshot, never the owner's sessions or learning.
Otherwise the hook does not build a missing or incompatible index. Run `atlas
index .` after setup, upgrades, configuration changes or a failed refresh.
Default `context` and `route` can build the index. `focus` and `context --lexical`
use the last snapshot; add `--refresh` to `context` to incorporate edits.
When a restored section changes, reread its new range. Do not reuse lost nodes.

For Codex in Kettu, use the host's Codex executable and `CODEX_HOME`, not Claude
settings or a separate desktop app. `atlas doctor . --codex-hooks --json` checks
a fresh app-server, not the running session. Review registration, cache drift,
duplicates and trust separately. Only the user decides trust. With authorization,
`atlas install` refreshes the same local source in place. Verify a single route
and follow-up focus in the actual host after it reloads the plugin.

For Kettu with Claude user settings or Claude Code, `atlas install --claude
--global` registers a local-only user hook. It requires a compatible project index,
never executes project scripts, ignores embedding opt-in and yields to standard
project/local hooks reachable on PATH. Disabled or invalid settings suppress
fallback. If `atlas` is missing after a Node switch, check `~/.local/bin/atlas`
once; do not search every Node prefix or install tools without authorization.
`sync` reuses the user hook. Use `atlas install --claude .` in a trusted
project to enable task lookup or migrate legacy `atlas hook`. Do not run the
Codex installer for Claude. Check `atlas doctor . --json` → `claudeScopes`, then
verify one route and follow-up focus in a new session. Registration alone is not
runtime evidence. `atlas uninstall-claude --global` removes the user hook.

The project hook can prepend Atlas's Chinese action list for the current Trellis
state to the coverage verdict and knowledge route.

Explicit routes preserve the configured reading order and sections. Exclusive
routes bypass embeddings. `context` and prompt hooks default to local matching;
saved credentials alone do not enable network calls. With `ATLAS_EMBED_ENABLED=1`
and credentials, semantic retrieval can fill remaining slots. Do not enable it
on the user's behalf. `route` stays local. The returned list is a reading
order, not an answer. Follow-up hooks restore the delivered branch without
querying embeddings for the latest sentence.

**Read the coverage verdict before trusting the candidates.** Local evidence
(`localCoverage`) and optional semantic similarity (`coverage`) are different.
Partial, weak, ambiguous or missing hits are not a negative answer. Use one
focused search or check current code to verify the missing object or condition.
If the index itself is missing, refresh it first. Ask only if ambiguity still
changes the action. Neither a strong match nor a missing warning proves coverage.

## Audit and detailed patterns

Use `scripts/atlas_audit.py` for an evidence-only Markdown inventory when links
or discoverability changed. Read
[references/operating-model.md](references/operating-model.md) for source roles,
Trellis coexistence, route design, and reconciliation examples.
