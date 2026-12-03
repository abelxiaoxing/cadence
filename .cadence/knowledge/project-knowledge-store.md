# Project Knowledge Store

## Store Format and Budgets

### Bounded index and source-anchored topic cards

Managed project knowledge lives in `.cadence/project.md` (index, <= 4096 bytes) and `.cadence/knowledge/*.md` (up to 64 topic cards, <= 8192 bytes each, <= 1024 bytes per `###` entry, <= 204800 bytes total — `KNOWLEDGE_STORE`).
Every index route maps code paths to `target.md#Heading` and every topic entry ends with an `Anchors:` line naming existing repository paths or `path#exactSubstring` symbols.
`lintKnowledge` checks budgets, route syntax, target headings, anchor existence, unanchored entries and duplicate titles.

Anchors: `src/service/knowledge-store.ts#KNOWLEDGE_STORE`, `src/service/knowledge-store.ts#lintKnowledge`

### Worker reading order and knowledge allowance

When preparing worker prompts, `WorkflowRunner.worker` allocates remaining headroom under `WORKFLOW_LIMITS.context` (32 KiB after the agreement brief) to `projectKnowledge`, capping Stage 1 research without routes to `KNOWLEDGE_LIMITS.contextBytes`.
`matchKnowledgeRoutes` ranks matched routes by specificity (exact path > deeper ancestor prefix > broad reverse overlap) so specific topic cards are never crowded out by broad directory routes.
Do not duplicate prose that already lives in source constants or user-facing manuals; anchor the owning symbol instead.

Anchors: `src/service/project-knowledge.ts#KNOWLEDGE_LIMITS`, `src/service/knowledge-store.ts#matchKnowledgeRoutes`, `test/knowledge-store.test.ts`

### Route-table-guided context focus

When `.cadence/project.md` exists and at least one routed card, named document or recorded investigation loaded, `projectKnowledge` keeps context focused on the route table, explicit reads, matched routes, `AGENTS.md`, scoped `*/AGENTS.md` and directly written Markdown files instead of speculative directory scans or link-crawled manuals.
Secondary routed cards cap at `KNOWLEDGE_LIMITS.sourceBytes` and `AGENTS.md` instructions reserve budget alongside private investigations so multi-route assignments never crowd out house rules; unrouted repos still run full discovery.

Anchors: `src/service/project-knowledge.ts#projectKnowledge`, `test/project-knowledge.test.ts`

## Investigation Reuse and Curation

### Citation-backed investigation notes with 14-day reuse

Readonly research and diagnosis workers persist compact, file-and-symbol-cited investigation notes under `INVESTIGATIONS` in private service storage rather than polluting the checkout.
A reuse alias names the original observation (result, time, commit and citations), never a new observation of a cached preview.
Worker reads revalidate cited files in the consuming worktree; even uncited historical leads stop including the answer at expiry.
Stage 1 also withholds the citable completed-step status when a zero-exit worker has no usable text, preserving its native result separately.
Clipping measures the normalized answer: removing a whitespace prefix does not invalidate complete citations, but actual omission does.
Partial-result notices report the actual attempt count for each unanswered question.

Anchors: `src/service/investigations.ts#INVESTIGATIONS`, `test/investigations.test.ts`

### Shell-free Stage 6 curation and zero-edit reuse

After Stage 5 review accepts a V5 delivery candidate, Stage 6 runs a shell-free curator inside the stable worktree when curation signals exist (new store, affected anchors, `lintKnowledge` findings, named documents, lessons, revisions, deviations, idle routes, or periodic rotation).
When an existing store already passes `lintKnowledge` cleanly with zero signals, `WorkflowKnowledge.learn` skips spawning a curator and marks zero-edit reuse directly; only Git's confirmed not-ignored answer admits managed store edits.
Zero-edit `C0` reuses the verified Stage 5 candidate without re-running checks; modified knowledge files must pass `lintKnowledge` cleanly before landing.

Anchors: `src/service/workflows/knowledge.ts#learn`, `test/workflow-knowledge.test.ts`, `test/workflow-evidence-handoff.test.ts`
