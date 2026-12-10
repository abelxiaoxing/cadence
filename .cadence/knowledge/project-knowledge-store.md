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

### Publication binds recorded answers; consumption checks freshness

Kind: contract

Why: Auto-link only the owner's indexed `step.investigation`; a step ID, zero exit or preview alone proves no answer.
Cache hits retain the original result, time, commit and citations.
New plans default to confirmed-design then current-Send IDs, deduplicated; explicit lists (even `[]`) override, and unknown IDs fail publication.
Revalidation uses the snapshot.
Workers recheck cited files in their own checkout; even uncited answers expire after 14 days.
Clipping normalized text invalidates its citations; trimming whitespace does not.
Partial results report attempts per unanswered question.

Anchors: `src/service/workflows/research.ts#investigate`, `src/service/contracts/workflow.ts#workflowPlanInput`, `src/service/workflows/queries.ts#publishProposal`, `src/service/investigations.ts#INVESTIGATIONS`

Source: this delivery, workflow research and contract tests.

### Shell-free Stage 6 curation and zero-edit reuse

Kind: contract

Why: Isolated V5 delivery checks C0 before `learn`; independent final review follows it.
A new store, affected anchors, lint findings, named documents, lessons, revisions, deviations, idle routes or due rotation can trigger shell-free curation in the stable worktree.
With no signal, `learn` skips the worker.
Local delivery admits managed edits only if Git confirms the store is not ignored; edits must leave no blocking lint findings.
Zero edits allow reuse of checks, not approval, for the same base, candidate, clean tree, revision, scope and checked source digest.
Only untouched managed knowledge paths may join the scope.
Knowledge edits or replay require fresh checks.

Anchors: `src/service/workflows/knowledge.ts#storeDeliverable`, `src/service/workflows/verifier.ts#verificationRound`, `test/workflow-delivery-runtime.test.ts#zero-edit shell-free learn()`

Source: `test/workflow-knowledge.test.ts`, `test/workflow-evidence-handoff.test.ts`.
