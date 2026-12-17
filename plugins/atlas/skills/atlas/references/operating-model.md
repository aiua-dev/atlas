# Atlas Operating Model

## Separate task state from durable knowledge

| Layer | Owns | Does not own |
|---|---|---|
| Atlas route config | Knowledge source roles, intent routes, precedence, discovery limits | Business facts or task progress |
| Maintained docs/code/config | Current facts, contracts, runbooks, decisions | Session state |
| Trellis spec | Implementation constraints and project conventions | All current business/operational truth |
| Trellis task | Active intent, plans, working evidence, resumable state | Canonical long-term conclusions |
| Trellis archive | Historical evidence | Current truth without fresh verification |
| Generated Atlas cache | Search terms, headings, links, file metadata | A tracked or human-maintained artifact |

Atlas and Trellis can both use `UserPromptSubmit`. Each hook must be independent:
do not assume order, shared files, or another hook's output. A trusted project
hook can include Trellis actions. The Claude user hook uses local retrieval only
and requires a compatible index. Before querying it checks `.claude/settings.json`
and `settings.local.json` from the submitted cwd up to the Atlas root. Either
`atlas hook --platform claude` or `atlas hook` takes precedence if the command
is reachable on PATH together with `node`. The managed Unix project command
checks both before running; only missing prerequisites are skipped. If unreachable the
user hook can still route offline, not run project scripts. Disabled or invalid
settings suppress this fallback. This is not a runtime success check; custom
wrappers and plugin commands are not inferred.
For knowledge routing, a submitted identity takes priority. Declared Codex hooks
only fall back to Codex session, thread or transcript variables; Claude hooks
only use `CLAUDE_CODE_SESSION_ID` as fallback. A manual CLI without an explicit
identity stays unscoped if the two hosts supply conflicting identities.

In Kettu, the Codex agent uses a separate app-server. A fresh `hooks/list`
probe checks registration and trust for the target cwd; comparing the plugin
files checks the cache, not activation. Only a real host event verifies delivery.

## Keep long sessions routed incrementally

Atlas stores a session-scoped active route graph in the generated cache, never
in project knowledge. The raw prompt and raw session identifier are not stored.
The session identity is hashed. Branches retain routing metadata including
paths, sections, roles, timestamps, content hashes and reasons for matches.
Match explanations may contain individual query terms; treat the cache as private.

- The prompt hook restores the active branch without requesting embeddings;
  it does not infer a new semantic intent from every latest sentence.
- The initial hybrid route persists the nodes actually delivered to the model.
  Semantic-only candidates establish a branch only when coverage is `covered`.
- The `route` command may use a deterministic explicit route to activate or add
  a branch.
- Before a new non-trivial execution boundary, the model summarizes the full
  conversational intent and calls `atlas route`.
- An overlapping route expands the current branch with delta nodes.
- A disjoint route creates another preserved branch.
- Routing back to an existing owner reactivates that branch.
- `atlas focus` reports the current branch without scanning the project.

This makes intent classification conservative: uncertainty keeps the current
focus instead of replacing it. The model decides when execution crosses a
boundary; Atlas deterministically merges and retrieves paths.

## Route without full reads

Prompt handling uses progressive disclosure:

1. locate the nearest `.atlas/config.json`;
2. read the generated index outside the project;
3. apply deterministic intent routes first;
4. rank local BM25F fields, including incoming link labels and descriptions;
   distinguish declared terms from `match.hints` (project co-occurrence or
   possible misspelling). Verify the user's intended object, action and scope;
   never write a guess back as an alias or equate citation with implementation;
5. in `all` mode, use direct citations to corroborate file names (`match.citations`)
   and expand at most one outgoing or incoming hop (`match.graph`). The document
   graph is distinct from the session's active branches. `maxRelated: 0` disables
   graph expansion, citation boosting and joint leads, not label indexing;
6. return bounded paths and ranges. A joint lead identifies a file, not an exact answer section.

After local coverage, a non-explicit `all` lookup can supplement the list from
its first 64 lexical candidates. `match.intent.kind` describes a location,
constraint, flow or joint question, not the `--intent` decision filter. Require
non-overlapping query spans starting with the first subject and two different
source contents with link labels corroborating the title terms. A subordinate
body detail needs both original terms in one body window. Cross-language
`overlap` uses section postings for implementation constraints only: at least
three distinct source contents must support the pair above chance. These units
include ancestor titles. Stop without a lead at the 64-term correlation budget.
`match.intent.evidence` distinguishes literal, alias, overlap and body support;
`sources` gives the two referring paths and lines, not proof of the body detail.

Skip named file lookups, matched feedback and missing identifiers. A joint
candidate must directly match any required symbols. Only a unique winner not
already listed can enter second place, displacing a trailing graph item or weak
hit. Do not rescore, expand from it, infer an alias or raise confidence. Discard
stored joint nodes if the routing configuration or non-task source revisions
change: the supporting corpus statistics may have changed too.

Default `context` and `route` can build missing or incompatible indexes. Hooks
only refresh a compatible index. For a missing workspace cache, a linked `.atlas`
can supply a private index copy if all watched paths and documents still resolve
to the same live sources and match the owner's snapshot. Check manifest and page
integrity before publication. Older v9 snapshots still serve their original root;
run `atlas index .` there once to enable reuse. Never copy sessions,
learning or embedding caches. All three check metadata for indexed files,
visited directories and missing roots/entrypoints. A change or a compatible snapshot
without the watch list triggers enumeration of configured roots. Reuse
requires matching size, modification time, change time and source metadata.
Rebuild cross-document relationships and statistics before atomic publication.
The hook checks a cooperative 400 ms budget during refresh, not during every
synchronous operation or the entire lookup. On a failed refresh, withhold old
nodes and request `atlas index .`. `focus` and `context --lexical` without
`--refresh` use the last snapshot. No document bodies are injected.

For local `all` ranking, union postings for the exact tokens after query expansion.
Hashing selects a page, not a token match. Document and section DF come from
separate deduplicated lists. Restore index order before scoring to preserve ties.
The single `index.json` snapshot contains a byte-addressed page array and a manifest;
keep one open file through the lookup. Check pages when read, not all at startup.
Large multi-section documents page their sections separately. A damaged page
requires a rebuild: a local hook withholds results, a cache-only lookup treats the
index as missing, and a writable query can repair it. Do not edit or reformat the
cache. The specialized decision views keep their own eligibility and scoring rules.

In ordinary `all` lookup, each non-task H2–H6 with direct prose contributes
non-overlapping windows of at most 60 lines, ending before the next heading.
Empty windows are skipped; structured decisions are separate intact units.
Compute IDF and mean nonempty field lengths across units, independently of files.
Combine heading, ancestors and body TF before a single saturation per term.
Require a heading or body hit. The strongest unit per file may boost its score
before truncation, capped at the file score. Body-only file hits receive half
the normal coefficient. Entry points and corroborated file-name lookups use the
unit for location only. `match.sectionBM25F.selected` distinguishes the chosen
window from an overriding link anchor. On source changes, restore ordinary units
only by a unique heading path and window; do not reuse their old BM25F score.

For non-explicit `all` queries, `localCoverage` counts directly matched Han
characters once and structured identifiers as whole tokens. Missing identifiers
or four consecutive unmatched Han characters weaken the result. Near-tied direct
matches may be ambiguous. These are heuristics, not calibrated probabilities.
`context` retains candidates regardless. Only `strong` or verified `active`
feedback starts a local branch. Other `partial` results and up to three
`ambiguous` candidates are transient `[Atlas route:suggestions]` leads. Compare
their scope without rerouting or changing focus. In `route --json` these are
`suggestions.results`, not an active `context`; status remains `no-match`.
Weak, empty and missing-index results can prompt verification without creating
a branch. The optional semantic `coverage` thresholds do not govern this.

On restore, check source revisions, explicit targets and supporting evidence.
Relocate a changed ordinary section only when the original heading is unique;
otherwise discard unreliable locations. Recheck learned evidence and decision
state separately. A changed focus calls for rereading, not a new task intent.

`atlas learn` is explicit, project-local retrieval feedback, not `record`. It
checks the owner and optional evidence against indexed non-task sources and
verifies the named token at each supplied line. It cannot check semantic identity.
Only submit independent evidence after confirming the intended business meaning.
One source (`candidate`) may fill a free slot. Two distinct content hashes for
one alias, term and owner line (`active`) may promote that owner and start a new
route. Conflicts (`ambiguous`), formal definitions (`declared`) and changed
revisions (`stale`) are ineligible. `atlas learn --list` shows the states;
`atlas learn --forget --alias NAME` revokes both mappings and counters. Hooks
revalidate learned references against indexed revisions after checking freshness.
A rollback cannot revive a superseded vote.

Report actual fallback incidents separately with `learn --report miss|mismatch
--alias NAME [--event ID]`. Reuse the event ID on retries, or rely on the session
key. Only the last 16 per-project, per-alias key digests are retained. `learn --gaps`
sorts by pending reports; two or more can trigger `localCoverage.repeatedGap` on
an unambiguous alias match. Counts cannot change ranking or create evidence.
When verification yields an active mapping, record the current count as the
`resolved` watermark. Later incidents are pending; if support is lost or conflicts
arise, all reports need review. This is not a count of correct answers.

Automatic reporting is off unless the project sets `feedback.trackMissAliases` to
an array of up to 500 approved short names. On a local hook question with session
identity, valid index, no focus or explicit chain, and zero candidates, count one
`miss` for a unique allowlisted name. Never infer `mismatch`. Do not duplicate an
automatic report. No writes from stateless lookups, manual routes or hybrid calls.
Unwritable feedback is nonfatal for hooks. The local learning file upgrades from
v1 to v2 on a changed write and stores up to 500 votes and 500 reported names.
Feedback-only configuration changes do not affect document revisions in new indexes.

## Choose a source by its job

| Claim type | Typical canonical source | Supporting evidence |
|---|---|---|
| Current architecture, terminology, or contract | Reference or architecture document | Code, schema, tests, runtime configuration |
| Repeatable release, recovery, or support action | Runbook, script, or registry | Successful rehearsal or live verification |
| Significant trade-off | Decision record | Options, constraints, decision evidence |
| Active implementation intent | Trellis task/spec | Current request, plan, code changes |
| Completed investigation or release | Archived task, issue, or release record | Logs, commands, snapshots |

An archived record explains why a current source changed. It does not state the
current fact unless fresh evidence re-verifies it.

## Design intent routes

Use an explicit route when the same request requires a stable read chain. Each
`allOfAny` group is mandatory; terms within a group are alternatives:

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

Keep routes narrow enough to avoid injecting unrelated context. Point to an
existing source; never copy the source content into configuration. Do not put
secrets in route terms or reasons. Set `exclusive: true` when the declared read
chain is complete and semantic supplements would add noise.

Explicit routes retain their configured order and sections in both lexical and
hybrid queries. Exclusive routes do not request embeddings. Non-exclusive routes
allow ranked supplements after the declared chain. This can lower answer-first
Top-1 when a route deliberately places prerequisites before the answer; change
an overly broad route in project config rather than overriding its order in the
retriever. Reconsider this boundary only with an explicit configuration contract
for unordered candidates. Tests in `test/hybrid.test.mjs` enforce these behaviors.

## Reconcile before writing

Use a stable identity key to search before editing, for example:

```text
deployment fact: environment + service + host/alias
API contract: bounded context + endpoint/message + version
configuration: service + profile + configuration key
decision: system + decision subject
```

Classify matching sources privately as canonical current source, supporting
source, duplicate, historical evidence, or unresolved conflict. Write only
after the intended maintained owner is clear.

Preserve reasoning only when it helps a later maintainer avoid a plausible wrong
choice: the problem, actual alternatives and their strongest reasons, the chosen
trade-off, verification limits, and what would justify reconsideration. Follow the
owner's existing format; do not impose a second note tree, mandatory categories,
or archive seals. Keep rationale and implementation in the same change.

Fact corrections update the owning prose in place. When a decision reverses,
make the current owner unambiguous and preserve still-useful old reasoning in an
existing ADR or historical record with a successor link. Archive immutability
proves unchanged bytes, not current validity. The legacy `record --claim` command
only appends claims and cannot perform this reconciliation automatically.
Structured decisions support explicit identity-based updates as described below;
neither mode detects semantic contradictions or verifies a claim's truth.

The approach borrows decision rationale and enforceable invariants from
[write-notes-like-deepseek](https://github.com/czm15053/write-notes-like-deepseek/tree/a6073d3933a919b5407213ab94e8122f17c4210c).
Its fixed lifecycle/class tree and mandatory note format are not Atlas policy.
Decision acceptance, rejection, and supersession belong to knowledge lifecycle;
they are distinct from the task state Trellis owns. Maintained project sources
continue to own the facts and rationale.
Retaining those owners avoids another migration, index, and synchronization duty.

## Structured decisions

The product goal is continuity with little upkeep: a new session can find the
maintained owner, distinguish current choices from rejected or superseded ones,
read their rationale, and update the same record after verification. Atlas
provides deterministic references and write boundaries; the agent owns semantic
judgment. This is a testable direction, not a claim of globally optimal retrieval.

Ordinary facts and procedures keep their existing format. Opt in only when a
decision's identity and lifecycle help future work. Source roles describe where
knowledge comes from; `kind: decision` and its status describe how to use it.
Unmarked prose is unclassified, not automatically accepted.

Write temporary JSON input (or use `--decision-file -` for stdin):

```json
{
  "id": "remote-routing-index",
  "title": "Remote routing index",
  "status": "rejected",
  "topic": "routing.storage.offline",
  "claim": "Require a remote database for every route lookup.",
  "reason": "A mandatory network service prevents offline routing.",
  "evidence": "The product's offline fallback requirement.",
  "revisit": "If offline operation is no longer required."
}
```

Use `atlas record --decision-file /tmp/decision.json --owner <existing.md>`.
The owner must already be in configured knowledge sources, including custom
directories, and cannot be a task artifact. This mode never initializes Atlas
or Trellis. `--dry-run --json` previews the exact block without writing a file or
cache. Normal execution refreshes the index; refresh failures are reported
separately from a successful source write.

- Required fields: `id`, `title`, `status`, `claim`, `reason`; settled decisions
  also require `evidence`. Optional `revisit` states when to reconsider.
- Optional `topic` uses the ID format and groups mutually exclusive choices in
  the same owner and applicability scope. Include environment/version where
  relevant; different scopes may coexist. The agent assigns the key after
  reading the actual decisions, never from similarity alone.
- IDs are owner-local, 1–80 lowercase letters/digits/`.`/`_`/`-`, starting with
  a letter or digit. Values are single-line summaries of at most 2000 characters;
  evidence can contain Markdown links. Unknown fields are rejected.
- Status is `proposed`, `accepted`, `rejected`, or `superseded`. Acceptance is a
  decision, not proof of implementation or factual correctness.
- Retrying identical content does nothing. Updating the same ID requires
  `--expect` with the current block's SHA-256 fingerprint (returned by writes
  and `context --json`). This guards against stale edits; it is not an archive seal.
- A settled claim stays intact. Reversal uses a new ID and changes the old status
  to `superseded`, with `supersededBy` pointing to an accepted successor in the
  same owner. Missing targets and cycles are rejected. Cross-owner supersession
  is unsupported in this first increment; use ordinary maintained ADR links
  when needed instead of duplicating a decision to fit the tool.
- With a shared `topic`, attempting to add another accepted decision returns
  `decision-conflict` without source or cache writes. It includes the existing
  claim, rationale, evidence, line range, and fingerprint. Preview also returns
  other same-topic records as `reviewCandidates`; rejected/proposed alternatives
  are context for review, not automatic conflicts. Untagged records and ordinary
  prose still need semantic review, and cross-owner conflicts are not detected.
- After verifying a reversal, write the new accepted ID with `--supersede OLD_ID
  --expect OLD_FINGERPRINT`. Preview shows both blocks; a single file replacement
  marks the old decision superseded and inserts the new one. Old rationale and
  evidence remain intact. An outdated fingerprint stops the write; an identical
  retry is idempotent. This mode requires the same topic and an accepted old
  decision. A settled topic cannot be silently changed or removed.
- The readable block is bounded by `<!-- atlas:decision ID -->` and
  `<!-- /atlas:decision -->`. Its title and fields appear once in Markdown.
  Only that block is replaced; surrounding prose and line endings are retained.
  Fenced examples are ignored. Legacy `--claim` cannot modify a decision block.

Index version 9 adds paged document and section postings. A compatible v7 or v8 snapshot
can supply prior revision IDs only after rereading and hashing the source. Run `atlas index .`
after upgrading or changing routing configuration, or to verify edits immediately.
Both `index` and `doctor` report invalid blocks with owner and line number and
exit nonzero (`doctor` inspects the last indexed snapshot). Routing marks invalid
decision sources as requiring repair before use. Session focus refreshes changed
decision references from the cache, without reinterpreting a control reply.

Retrieval exposes status and exact rationale ranges in lexical, hybrid, and
explicit routes. Default `all` preserves general retrieval. The agent can select
`--intent current` (accepted) or `--intent history` (rejected/superseded) in
`context` and `route`. These are decision-only views, not classifications of all
project facts; proposals and unclassified prose remain discoverable with `all`.
Eligible decision sections compete before the result limit and document
deduplication, so matching old text elsewhere in a file cannot masquerade as a
current decision. Explicit chains still preserve the configured read order and
states, with an exception notice in the output. Empty results mean no matching
classified decision was found, not proof that no answer exists.

Hybrid retrieval filters document candidates by the same eligible decisions and
retains the selected section. File-level embeddings cannot distinguish several
eligible decisions with zero lexical evidence in one file; that file is omitted
from this specialized view until a more specific topic/ID query or an `all` lookup
resolves it. No prompt heuristic or additional model service classifies intent.
Current/history routes keep separate session branches; control replies retain
the chosen intent. After reindexing, a current branch follows a known supersession
chain to its accepted successor. Manually introduced multiple accepted decisions
for one topic are reported by index/doctor and withheld from specialized views
until reconciled; default/explicit routes expose the validation warning.

Text output includes the selected decision
and at most three additional references per owner (a direct successor first);
JSON retains all references. This keeps long decision logs within routing budgets.

The design follows the rationale and supersession principle in
[Michael Nygard's ADR article](https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions).
[LongMemEval](https://arxiv.org/abs/2410.10813) distinguishes knowledge updates
and abstention from simple recall; its results are not Atlas measurements.
The local evidence is the end-to-end contract suites in `test/decisions.test.mjs`
and `test/decision-intent.test.mjs`, the synthetic decision-level benchmark, and
the existing retrieval benchmark. None proves an AI will always use the
returned knowledge correctly.

## Validation checklist

- The prompt route returns the intended source before Trellis task evidence.
- Archive paths are excluded from current routing.
- An unchanged second index reports reused files and zero rereads.
- Changed source or routing config becomes visible after reindex.
- Relative links point toward the canonical source rather than another copy.
- Delivery states the canonical source, evidence, lifecycle change, or
  `no durable update`.
