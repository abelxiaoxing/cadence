# Project Knowledge Store

## Store Format and Budgets

### Bounded index and source-anchored topic cards

Keep the routing index lean: every worker receives it, but only the selected cards expand into context.
Each `###` entry gives one non-obvious condition and reason, then a plain `Anchors:` line naming existing paths or `path#exactSubstring` symbols.
`KNOWLEDGE_STORE` owns the byte budgets; check them with `lintKnowledge` rather than counting characters.
Skip change logs, dates and repeated source labels.

Anchors: `src/service/knowledge-store.ts#KNOWLEDGE_STORE`, `src/service/knowledge-store.ts#lintKnowledge`, `src/service/workflows/knowledge.ts#assertKnowledge`

### Worker reading order and knowledge allowance

When preparing worker prompts, `WorkflowRunner.worker` allocates remaining headroom under `WORKFLOW_LIMITS.context` (32 KiB after the agreement brief) to `projectKnowledge`, capping readonly research without routes to `KNOWLEDGE_LIMITS.contextBytes`.
`matchKnowledgeRoutes` ranks matched routes by specificity (exact path > deeper ancestor prefix > broad reverse overlap) so specific topic cards are never crowded out by broad directory routes.
Do not duplicate prose that already lives in source constants or user-facing manuals; anchor the owning symbol instead.

Anchors: `src/service/project-knowledge.ts#KNOWLEDGE_LIMITS`, `src/service/knowledge-store.ts#matchKnowledgeRoutes`, `test/knowledge-store.test.ts`, `test/independence.test.ts`

### Heading resolution is independent of excerpts

Lint and named or routed Markdown sections share one heading scan per document, ignoring fenced examples.
`KNOWLEDGE_LIMITS.sectionScanBytes` bounds that scan, not the excerpt; a partial final line cannot establish a heading.
If the scan stops before proving absence, report the route as unverified, not missing.
Both findings block only changes touching the table or its target.

Anchors: `src/service/knowledge-store.ts#resolveKnowledgeSections`, `src/service/project-knowledge.ts#sectionExcerpt`, `test/knowledge-store.test.ts`

### Route-table-guided context focus

When `.cadence/project.md` exists and at least one routed card, named document or recorded investigation loaded, `projectKnowledge` keeps context focused on the route table, explicit reads, matched routes, `AGENTS.md`, scoped `*/AGENTS.md` and directly written Markdown files instead of speculative directory scans or link-crawled manuals.
Secondary routed cards cap at `KNOWLEDGE_LIMITS.sourceBytes` and `AGENTS.md` instructions reserve budget alongside private investigations so multi-route assignments never crowd out house rules; unrouted repos still run full discovery.

Anchors: `src/service/project-knowledge.ts#projectKnowledge`, `test/project-knowledge.test.ts`

## Investigation Reuse and Curation

### Delivery binds recorded answers; consumption checks freshness

Auto-link only the owner's indexed `step.investigation`; a step ID, zero exit or preview alone proves no answer.
Cache hits retain the original result, time, commit and citations.
New deliveries default to confirmed-design then current-Send IDs, deduplicated; explicit lists (even `[]`) override, and unknown IDs fail admission.
Workers recheck cited files in their own checkout; even uncited answers expire after 14 days.
Clipping normalized text invalidates its citations; trimming whitespace does not.
Partial results report attempts per unanswered question.

Anchors: `src/service/workflows/research.ts#investigate`, `src/service/contracts/workflow.ts#workflowPlanInput`, `src/service/workflows/queries.ts#admit`, `src/service/investigations.ts#INVESTIGATIONS`

### The Engineer maintains knowledge before completion

The Engineer handles review, named documents and affected anchors in the same change.
Deterministic knowledge lint can reject the combined candidate before repository gates.
No maintenance timer or revision count triggers model work; a missing store is not a request to create one.
Local delivery admits managed edits only if Git confirms the store is not ignored; edits must leave no blocking lint findings.
Managed knowledge paths may join the scope without an edit; a write requires fresh verification.
Existing private usage records are left untouched.

Anchors: `src/service/workflows/knowledge.ts#storeDeliverable`, `src/service/workflows/verifier.ts#verifyCandidate`, `test/workflow-knowledge.test.ts`, `test/knowledge-store.test.ts`
