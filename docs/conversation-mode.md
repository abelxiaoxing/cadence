# Cadence conversation mode

In a trusted Pi terminal or a WebUI conversation in an explicitly selected project, enter `/cadence <goal>` once (or `/cadence` to discuss the goal).
Cadence stays enabled for the entire conversation, including after a goal finishes.
Continue using normal messages; do not repeat the command for clarification or another goal.
Type `退出 Cadence` or `exit cadence` (in Pi also `/cadence exit`) to leave the mode explicitly.
In the browser, toggle **Cadence** beside **Send**.
The selection takes effect on your next Send, not when you select the mode.
Leaving, closing Pi/browser and switching conversations detach; they do not cancel accepted work.
Browser conversation mode is retained by the project owner, not by a browser-only toggle, and works without a live Pi terminal.

## Normal path

1. Cadence reads project structure, configuration and targeted source files directly with readonly tools (`read`/`grep`/`find`/`ls`), reuses existing project documentation, and delegates broad or parallel exploration to `cadence_research` only when worthwhile.
2. Discuss requirements and decisions until nothing that changes the result is left open.
   - For discussion, architecture exploration, or code/plan review, Cadence answers directly or presents `cadence_design({next:"discuss"})` and never starts implementation.
   - For an implementation request where requirements are already clear, Cadence proceeds directly to `cadence_deliver` without asking unnecessary questions or requiring a separate plan-approval click.
   - When product, behavior or permission choices need alignment, a design card above the message box (or `/cadence design` in Pi) presents 1–4 short questions, one at a time.
   **Collapse design choices** leaves a one-line summary; **Expand design choices** returns to the same question without saving or sending.
   With multiple questions, use the arrows or select the progress count (for example, **2 / 2**) to jump to a question.
   A check marks a saved choice; **Recommended** alone does not.
   Choose an option, or select **Other idea**, type your answer and select **Use this answer**.
   Open **View trade-offs** for reasons, costs and acceptance.
   Submitting the final answer sends your choices in one atomic request — proceeding directly to implementation for `next:"deliver"` or continuing discussion for `next:"discuss"`, without sending your chat draft or attachments.
   After submission, the saved choices scroll with the conversation instead of staying above the message box.
   Select **Review choices** on the original entry to reopen the answers, then **Close choices** to return to the conversation.
   If your choices were saved but not sent, select **Retry sending choices** when available.
   A result that is still unconfirmed is checked, not sent again.
3. On delivery admission, the owner binds one immutable execution agreement (goal, selected outcomes and choices, design, checks, setup/build/links, delivery policy, model and role bindings) and starts implementation immediately.
   You can inspect the readonly execution agreement anytime inside the workflow card.
   By default one Engineer works on code, tests, helpers and fixtures together.
   For local-merge work, an explicit `parallel` request or a configured planning model can first produce a readonly dependency DAG.
4. Expand progress or the workflow card to see the recorded stage, tasks, changed files, verification results and readonly agreement.
   The latest settled delivery shows a compact outcome summary directly (merged commit, branch-only with conflict reason and copyable branch name, failed, canceled, or unknown), including when the project owner is stopped.
   Local delivery shows **Prepare environment → Implement code → Final checks → Local merge**; direct editing shows **Check environment → Implement code → Final checks → Complete delivery**.
   The Engineer implements, reviews and updates relevant documents; the owner verifies the final candidate and delivers.
   It preserves the candidate and reports the reason if required evidence is missing, a process cannot be confirmed closed, or repair cannot proceed within the agreement.
5. Completion returns the conversation to Cadence **ready**, not ordinary mode.
   Ask for status, more detail, cancellation, or the next goal normally.

The browser and the Pi terminal share both the Pi session and the owner-held Cadence control state (mode toggle, pending design choices with optimistic revision checks, and workflow runs).
In Pi, `/cadence <goal>` accepts multiline pasted goals directly and `/cadence status` inspects the latest run; `/cadence exit` (or `退出 Cadence` / `exit cadence`) leaves Cadence mode without canceling accepted work.
A workflow started in either place appears in the browser, including after owner restarts or while the owner is stopped (via pure readonly cold reads).
The summary shows the goal, activity or outcome, real changed files, recorded elapsed time when available and **Stop** while running.
Research uses a shorter summary.
If the result says **not merged**, read the reason and copy the task branch.
**Discuss merging** adds a question to your draft without sending or merging.
An applied local update remains recorded even if cleanup fails.
When uncommitted work was carried over, check the backup reference: it expires 30 days after settlement only if it still points to the recorded object.
Deviations and checks set aside remain visible.
Expand a check to see its recorded status and exit code.
For an unknown result, refresh to check the record; this never starts the work again.
A saved native mode is active only in a trusted interactive terminal; print/RPC sessions keep ordinary tools and can still exit with `/cadence exit`.
In Pi, the agent panel shows only running subagents belonging to the current conversation, not other Pi conversations in the same directory.
With an empty focused input, press ↓ to choose a running agent and Enter to read it; ended agents leave the list automatically.
A transcript you already opened stays readable when its agent finishes, without further background queries.
With none running, ↓ stays with the editor.
Completion keeps a compact summary; use `/cadence-history` (or `cadence_status` for one step) when you explicitly need retained results/transcripts.
Resuming the same Pi conversation can observe its ongoing work; new and forked conversations do not inherit that live display.
Resume and compaction retain the mode/context; each user Send carries a deterministic delivery ID so lost replies or refreshes never duplicate or replay work.
Opening a different conversation does not enable Cadence there.
Restore never replays a command or automatically resumes an interrupted queue.
When an observation reply is lost, ask for status; do not infer that the action was absent.

In browser chat history, consecutive tools can show read, search and command counts.
**Show steps** keeps intermediate Bash errors with the rest of the process when a later Bash call returned normally and the same turn ended with an answer.
Expand the process, then the command, to inspect its recorded error output; folding it does not mark the command as successful.
A final Bash failure and errors in a running or interrupted reply remain visible.

## Design alignment and direct delivery

A stopped or restarted execution service does not lose workflow history or require a live owner just to inspect previous outcomes.
Cold reads project completed, branch-only, failed, canceled and unknown runs, step results, transcripts and readonly execution agreements directly from private service storage without starting an owner or modifying disk.
Pre-upgrade saved proposals decode strictly read-only and never execute automatically after an upgrade.

Every control mutation (mode switch, design publish, design edit/submit) carries an explicit revision so concurrent WebUI and Pi CLI edits never silently overwrite one another.
Submitting a design batch in the browser validates the revision, saves the final answers and sends the turn in one atomic owner request.
Follow-up `cadence_research` calls preserve submitted design choices; only an admitted `cadence_deliver` consumes the matching design.
Reconnecting Pi does not undo an exit from the browser.
If the other client changes the choices while you submit, Cadence refuses the stale delivery instead of starting work with different answers.
Browsing, reconnecting and choosing a model alone never start the execution service.
`CADENCE_AUTOSTART=0` still refuses on-demand startup, not healthy reuse.

## Messages while a reply is running

An ordinary browser turn starts independently of turns in other Pi sessions, even in the same directory.
**Starting** means the service has accepted the turn and is preparing it, not that it is queued or the model has replied.
The browser shows it as a spinner in the conversation header and in the reply's place; screen readers still read the status word.
You can stop it without stopping the other sessions.
Only one browser run at a time is allowed in a session.
If the owner refuses a new Send (for example because storage is full), no turn is created; the message waits in the conversation as not delivered, with **Put back in the message box** for its text, and nothing sends it later.
Until that text is put back or something new is typed, the empty message box sends nothing and takes no image.
The owner does not limit how many sessions have a turn running.

The service accepts a further message for a reply that is still running, in one of two ways.
A **steer** reaches the model at its next opportunity, after the tool calls in progress and before its next request, and continues the conversation as its own turn from there.
A **queued** message waits and is sent once the reply has ended normally.
Either one uses the running reply's directory and model, carries no images, and is never read as mode entry, mode exit, or a delivery command.
A queued message that is still waiting can be withdrawn; a steer is in the model's queue as soon as it is accepted.
If the reply fails, is stopped or the service restarts first, a waiting message is not delivered and nothing sends it later: the conversation says which messages were left, and you send one again if you still want it.
Stopping the reply stops all of it, including what was sent into it.
In the browser, press **Ctrl+Enter** (**⌘Enter** on macOS) to send and **Enter** for a new line; while a reply runs, **Ctrl+Enter** (**⌘Enter**) steers, **Alt+Enter** queues, and the two buttons beside Stop do the same.
While the `@` file list is open, **Enter** inserts the highlighted path and never sends a message, even when the list is empty or loading.
**Esc** closes the list; **Shift+Enter** adds a line break.
Waiting messages are listed under the conversation with a control to withdraw each one, or to withdraw it and put its text back into the message box; a message left undelivered offers its text back the same way.

## Resume a sent conversation on another device

Open the same authenticated workbench on the other device with the **complete conversation link**: `/app?project=<project-key>#chat=<session-id>`.
The project and chat identities in that link select the same server-held conversation even with empty or blocked browser storage.
Its sent history, Cadence mode, working directory, model preference and linked work come from the service, not from the first device's pending-send display.
A link grants neither access nor execution authority: authenticate normally and send any new request explicitly.
Without that complete link, the other browser is not promised an automatic return to the first browser's last conversation.

Opening the link only observes; browsing never prepares or starts the project's execution service.
Only an explicit **Send** may prepare it on demand.
Leaving, closing or disconnecting a viewer does not cancel accepted work; reconnecting does not resend a message, resume an interrupted queue or start new deliveries.
A stale or unavailable observation keeps readable history but cannot establish that work stopped; distinguish connection freshness from the workflow's last observed status.

Unsent text and images are not synchronized across devices.
Text drafts and pending model choices are local to that browser session when storage is available; images remain local to the tab.
A large paste appears as a numbered marker in the message box.
Select its label to read or edit the text, or remove it with the adjacent button.
If the browser restores only the draft, you see the expanded text.
Ordinary messages, Cadence messages, steers and queued messages use the same character limit.
Send transfers long text in parts as **one message**; it never splits a prompt into several turns or writes it to your project.
The model's context window is a separate token limit, including conversation history and tool output.
If an upload fails before submission, use **Put back in the message box** when offered.
Nothing is resubmitted automatically.
For an ordinary Send, the message appearing in the conversation is the visible confirmation; routine progress and the matching receipt are announced to screen readers without adding a row to the composer.
While a Send prepares execution, the model control shows a spinner in place of a status word and keeps a known model's name; its name for screen readers and its tooltip still say what is happening.
A preparation failure keeps your text the same way, as a not-delivered message with its way back into the message box, and explains whether preparation was never dispatched, is unconfirmed, or was confirmed before a later wait failed.
An uncertain final Send keeps its original command identity for observation only: do not send it again merely because its reply was lost.

## Images in the WebUI

Use **Add images**, paste a screenshot, or drop image files onto the composer.
Each selected image has a thumbnail and a remove button, both named for the file for screen readers; opening the thumbnail shows it enlarged with its name.
A message can contain images without text.
PNG, JPEG and WebP are supported.
Cadence imposes no image count or size limit on user attachments; available browser/host memory and the selected model provider still constrain what can be sent.
Choose a model whose catalog supports image input.
An incompatible model refuses the message rather than dropping its images.
Ordinary and Cadence conversations use the same image input.

Selecting images is local to the tab and does not upload or start execution.
Only Send uploads them, bound to that exact conversation, branch, model and message; navigating away abandons an unsent continuation, never an admitted turn.
Unsent pictures are not saved in browser storage and disappear on refresh; the text draft remains.
After Pi records a sent image, it appears in the conversation history and remains viewable after refresh (including retained reads when the project owner is stopped).
Click a history thumbnail to open it at full size.
Unsupported media from existing Pi sessions remains omitted; unavailable images show a notice without changing their session files.
Images are private conversation content, not public download links.
Text redaction does not sanitize words or secrets inside pixels: inspect screenshots before sending them to a model.

### Comparing screenshots during long tasks

In Cadence mode and its workers, the two newest tool images since the last assistant or user message share one allowance across all tools, including extension `custom` messages.
A smaller model limit per request or per message reduces that allowance, since providers can combine parallel results into one message.
User attachments take priority over tool previews under a request limit; if the attachments alone exceed it, choose fewer references or a compatible model.
With Pi image auto-resizing on, these are previews (up to 960 pixels per side and 256 KiB of base64 each).
Turning off auto-resizing preserves their original size, not older tool images.
Image blocking and text-only models suppress tool previews; failed previews become text, not another tool call.
This does not change ordinary Pi chat, user attachments, recorded messages, nested tool inputs or files.
It does not save generated files for you.

Workers apply the allowance before Pi clones context and again after context extensions.
In a native terminal Pi clones first; Cadence runs in `context_with_system`, after `context` handlers but not necessarily last among other `context_with_system` handlers.
Trusted extensions that rewrite the provider payload or run later can change what is sent.
Cadence removes recognizable embedded image data from tool output, not arbitrary encodings or user prose.
Small PNG previews are checked for damaged chunks without recompression; a preview is not a full integrity check or a visual verdict.

Keep the originals in the appropriate workspace.
Compare one pair at a time, record paths and observations as text, and read a crop again when detail matters.
An omitted or unavailable image is not evidence that the scene passed review.

### Local visual review and protected assets

Ask for local review explicitly and put the exact paths in the **milestone acceptance** (or `## Acceptance` for a single milestone without a milestone list).
For example:

```markdown
## Milestones

- [render] Render preview — save [preserve-asset:art/scene.blend] and inspect [visual-local:shots/front.png] for clipped labels.
- [layout] Check layout — compare [visual-local:shots/front.png] with [visual-local:shots/narrow.png].
```

Use plain checkout-relative files with forward slashes, up to 256 UTF-8 bytes per path, not URLs, globs, credentials, dependency trees, links or temporary directories.
The tags do not grant writes, request generation, add files to Git or copy anything.
Put a required output in an agreed delivery path.
A file saved only in scratch, outside the checkout or in a removed workspace is not a durable deliverable.

`visual-local` also protects the file.
The existing independent readonly Verifier uses the pinned **planning** model (or the inherited model), not the Engineer's conversation or a newly selected service.
It must allow `read` and image input, with Pi image blocking off.
Use a direct numeric loopback URL (`127.0.0.1` or `[::1]`), zero catalog rates and a Pi HTTP adapter with guarded fetch (Responses, Chat Completions or Anthropic Messages).
No proxies or redirects.
Only opt in if you know the local endpoint is unmetered and does not forward data.
Cadence cannot verify what runs behind it.
Check pixels for sensitive information yourself.
Other workers in this delivery do not receive tool image previews.
This does not sandbox trusted extensions, change ordinary chat or remove user attachments.

The reviewer opens named PNG, JPEG or WebP files in batches of at most two.
It checks previews, not the original's fine detail.
With resizing off, provide previews that already fit.
Split large sets across milestones: the verdict has room for 64 findings in total.
Each required file needs its own observation or objective issue.
The review step ties findings to paths, source digests and the owner's actual check steps.
Only an image in the corresponding outgoing tool batch counts, not matching text, a previous screenshot or a tool argument.
A subjective suggestion is not a defect or human approval.
Missing, changed or unreadable evidence, an unsupported model or a preview absent from the successful request cannot pass.
Inspect the saved result before resuming; never pay to regenerate merely because review failed.

`preserve-asset` works without vision.
The owner reports what is saved in this checkout, integrated in Git or recoverable from a prior Wave checkpoint.
Previews list at most eight paths; protection covers all declarations.
If cleanup would discard the only confirmed copy, the owner retains the original worktree, reports its location and may pause rather than reset it.
This consumes disk space.
Save the needed files yourself before removing it; resuming in a new checkout does not import retained files.

### Authorizing one Engineer image model

To let a delivery use a particular Pi image model, put the following marker on its own **first line** in the message that starts implementation (after `/cadence` on entry).
Replace the example provider, model ID and image API with the exact values from your owner's Pi profile:

```text
[cadence-image studio/renderer studio-images]
Generate one paid concept using the project's protected tool, key front-view-v1. Save the original and a preview. Do not retry or upload references.
```

This grants access to **one model**, not a spending limit, a new chat model or permission to bypass the project's paid-operation checks.
State which operations and costs you authorize; the trusted tool must enforce them.
The marker is not a coordinator tool argument.
A quoted example, an earlier discussion, a generated design submission, a resume note and project files do not grant access.
Once admitted, the selection stays with that run across attempts and restarts.
A continuation is a new delivery and needs its own grant.
Older agreements without a selection stay chat-only.
**Resume does not add a grant.**
If the paused job needs a new permission, first inspect existing receipts and files, then decide separately whether to end it and authorize a new delivery.

Configure the image entry in Pi with `type: "image"`, its own `api` and an endpoint, and enable its trusted image implementation before starting.
An extension can contribute `images` under the same provider as chat, without registering replacement credentials, endpoints or chat models.
The Engineer exposes the authorized image through `ctx.modelRegistry.getAvailableOfType("image", provider)`.
For generation, register a `generate_once_` tool in the extension factory as below.
Each reserved invocation may call `ctx.modelRegistry.generateImages` once; use the returned model unchanged.
The Coordinator, planner, researchers and independent verifier receive no image-generation grant.
Trusted extensions still run host code; this is not a sandbox or a guarantee about billing inside a provider.

### Preventing repeat generation

An extension author can opt an Engineer tool into run-wide protection by naming it `generate_once_<name>` and declaring a **required string** argument `cadenceKey`.
Use one stable non-secret business ID per intended output, for example `front-view-v1` (1–256 UTF-8 bytes, no controls or surrounding whitespace).
Reuse it across tools, assignments, retries and Waves.
This is not authorization to use a paid tool.

Before execution the owner records the key digest and step in private run storage.
Unknown, succeeded and failed all block another call with this key in this run, even after restart.
Cancellation after reservation can leave an unknown outcome even if execution never started.
Check the original step, saved file and provider receipt if uncertain.
Do not invent a new key to bypass a refusal.
A successful tool result alone proves neither saving nor visual review, approval or integration.
The key can appear in the usual tool arguments.
The receipt contains no image, prompt, raw key or credential.
This does not deduplicate across new runs or cover arbitrary shell commands, unmarked tools, ordinary Pi sessions or retries inside a provider.

## Models and project knowledge

The first native use defaults to the current Pi provider/model/API/thinking selection.
Each conversation keeps its own working directory and exact provider/model/API/thinking preference.
Ask Cadence to change its model in Pi, or use the model button beside the browser composer; it changes future messages and plans in that conversation, not other conversations or admitted runs.
A confirmed model choice is also remembered in `<agent-dir>/cadence/settings.json` (normally `~/.pi/agent/cadence/settings.json`) as the default for new conversations across projects; restoring an existing conversation does not replace that default.
The WebUI can list and select models as soon as it opens, even before choosing a folder or starting the project's execution service.
This is a readonly view of Pi's configured models, not a provider connectivity check; opening the list never starts execution, calls a model or refreshes credentials.
Before execution is ready, a model/thinking choice stays with the local draft.
A choice on the folder-less entry carries into the next new conversation you open.
Send starts or reuses the project service, verifies that exact selection and only then submits the message; if it is unavailable, the draft stays and no other model is substituted.
Reopening the picker reads the current configuration again without starting execution.
A preview read failure has a **Read again** action, not a requirement to start a service.
The browser restores an available saved preference on explicit Send and shows it dimmed until then; reads/login do not install a choice.
With no choice and no saved preference, Send opens the model list and continues the original message after your choice when the same service connection is ready.
Closing the picker or stopping/replacing that service ends the unsent continuation; your draft stays, and choosing a model never restarts a stopped service.
Exiting Cadence changes mode, not your pending model choice.
If no usable preference exists, choose once; an unreadable preference file falls back to the current Pi model, and choosing a model rewrites it.
An accepted message keeps its original directory and exact model.
A workflow keeps its directory, runtime settings and approved role choices unless you explicitly change a role for that run.
Conversations in different subdirectories of one checkout share the same owner, not one working directory.
Tools and check commands use the conversation directory; declared write paths stay relative to the displayed checkout root, including in isolated Git worktrees.
Changing the current conversation's model applies to subsequent messages and deliveries in that conversation; changing another conversation's model does not.
An unavailable remembered model is not silently substituted.
When the same remembered model remains available but its configured `thinkingLevelMap` narrows, Cadence aligns the thinking level to the nearest selectable level and notifies you; if the model itself is no longer available, Cadence falls back cleanly to the current Pi model (native) or opens the model picker with a readable notice (WebUI).
Pi's original model and authentication sources remain authoritative; Cadence does not copy credentials.

### Workflow role models

In an attached WebUI, open **More → Model & role settings** (mobile: **Preferences**) or click **Model & role settings…** at the bottom of the model picker.
Cadence stores its independent model preferences (default conversation model, favorite models and workflow role bindings) in `<agent-dir>/cadence/settings.json` (or `<agent-dir>/cadence/servers/<name>.settings.json` for named services), cleanly separated from Pi's own `settings.json` and from the service `.env` secrets.
Four workflow roles can be assigned independently—`coordinator` (Design & Coordination, strong model recommended), `planning` (Route Planning, strong model recommended), `implementation` (Engineering & Delivery, balanced model recommended) and `research` (Readonly Research, fast/light model recommended).
Leave any role unset to inherit the current conversation model automatically.
Legacy `CADENCE_MODEL_*` lines in `.env` remain read-only fallbacks until settings are saved in `settings.json`.
There are no new credential or endpoint settings; Cadence discovers every provider authenticated in Pi (OAuth `/login`, API keys, environment variables, cloud credential chains and `models.json`) and prefers the agent directory's own managed Pi release when present.

No restart is needed for role edits.
Each admitted delivery binds the current role defaults for its lifetime.
A narrower thinking range shows both the requested and effective levels.
An unavailable configured model stops work; it is never replaced by the conversation model.

In an active workflow’s progress card, **Change a role model for this run** lets you select the model for a future worker of the selected purpose.
Choose **Review change**, check the run, role and old and new models inline, then **Confirm change** or **Cancel**.
A change to the binding invalidates an open confirmation.
**Use the conversation model** restores the admitted conversation model, not today’s `.env`.
Workers already preparing or running finish normally, with the usual Stop semantics.
Subsequent workers of that role use the new model, on the same candidate with its recorded evidence.
A joint landing refuses changes while its participants share a verification.
The change history and each worker’s model are available in the workflow details and `/cadence-history`.
Changes are browser-only; neither chat text nor a coordinator tool authorizes one.
A service running older code cannot gain this action without an upgrade; restarting it does not resume its old runs.

Repository investigation and discussion do not edit business code.
Approved work maintains the relevant existing project documents named in the agreement; its process reports, step results and acceptance baseline stay in private service storage, outside the checkout.
`.cadence/project.md` is a compact knowledge index; optional `.cadence/knowledge/` topics fill gaps, not duplicate existing `engineering/`, `docs/` or `.trellis/spec/`.
Human text and unrelated conventions are preserved.
Workers receive actual selected project knowledge, the approved goal/decisions/acceptance, their assignment and relevant failure/check evidence.
Source paths and partial coverage are recorded; longer documents remain available for on-demand reads.

### Verification

Normally one Engineer keeps the same Pi session, tools and working directory for the change.
A working-copy agreement never needs a separate planner.
For isolated work a `parallel` hint or a configured planning model requests a readonly dependency plan.
A shared foundation lands in the integration worktree before its consumers start.
Each independent Engineer sees the integrated code, a short summary and the actual diffstat of its prerequisites.
Use separate test files for independent tasks; keep work that needs the same test file together.

After reviewing the change and updating relevant documents, the Engineer reports `completed`, optionally listing changed executable test files in `tests` (not helpers or fixtures), or `blocked` with a reason.
The owner checks changed non-fixture test files for empty content and new focus/skip markers, pins the declared tests for verification and runs them through the configured runner alongside all repository gates.
If a check fails, the Engineer can fix both code and tests together.
Leaving a previously declared test out of a later report does not drop it.
When renaming or replacing tests, list a distinct new executable test file for each removed path.

The candidate must stay unchanged during verification and until the worker closes.
If checks leave changed or unexpected files, Cadence identifies the affected paths and rejects that result.
Only changes that can be safely attributed and repaired within the controlled workspace go back to the Engineer for correction.
Repairs, replay on a changed branch and combined deliveries require fresh checks on the resulting candidate.

#### Read the execution timeline

**Needs attention** lists issues on the loaded timeline, not necessarily a paused workflow.
**Recovered** shows planner failures followed by successful planning in the same wave.
**Past issues** includes earlier attempts in merged waves and completed runs.
**Cleanup warnings** stay separate even after a merge: inspect the recorded result before removing anything.
Select a filter again to return to the timeline.
Expand a step to see its original status and evidence.

#### Resume a paused wave

The Coordinator's acceptance reply records dispatch, not completion.
The workflow card shows the current state; **Paused** means the workflow is not running.
`retry-limit` is a Wave breaker and can also mean the Wave failed without a retry.
Model-request retries count Pi attempts within a worker, not assignment corrections, replacement workers or new Wave attempts.
Check the failed worker, stage, class, SDK events, model output and request observations.
Preparing a request does not prove it was sent, and a missing HTTP status does not rule out a request.
For registration, extension or authentication failures, fix the owner's Pi environment first.
Check for saved outputs before retrying anything that may have incurred a charge.
After a restart, reopen the linked conversation to see the persisted pause.
Reading it does not resume work.

**Resume** checks a sealed local candidate again in a fresh worktree, including any replay onto a moved target branch.
If the wave paused before it had a seal, it starts again from the target branch.
A changed checkpoint is refused, not silently substituted.
**Retry wave** plans the current wave again.
Neither choice repeats earlier merged waves.
Unreported edits remain in the paused worktree for inspection and are not merged automatically.
The optional decision note goes to this wave's planner and Engineers.
It does not amend the agreement, waive checks or unlock tests.

#### Pause, breakpoints and plan amendments (rolling Epics)

Multi-wave `cadence-epic/2` deliveries run automatically up to 64 waves and can be paused in place without forking a new run:

- **Pause after wave** pauses cleanly after the current wave merges and writes its checkpoint (and can be canceled before the wave finishes).
- **Pause now** stops dispatching new work immediately, joins active workers cleanly, preserves any already-sealed candidate, and waits for any uninterruptible branch move or post-move checkpoint to settle before pausing.
- **Wave breakpoints** can be toggled on future pending milestones without creating a new contract revision.
- **Paused amendments**: discuss changes naturally in the same conversation while paused.
  The coordinator calls `cadence_amend_epic` to stage a draft only; the owner computes the real diff and permission impact (checks, installs, limits, seal invalidation) and presents a single confirmation card (**Apply & Resume**, **Apply (stay paused)**, or **Dismiss**).
  Completed waves, delivery mode, target branch and repository-protected checks remain immutable; while an Epic is paused in a conversation, competing deliveries and conflicting historical rollbacks are blocked (start a new conversation for an independent task).
  Review the actual new requirements, dependencies, commands and check settings before applying.
  If the draft changes, review the replacement; you cannot apply it from the previous details.
  A single-wave delivery cannot be expanded into a multi-wave Epic.
  Repository checks and runner inputs must still match admission when drafting and applying.
- **Rollback** only removes the Epic's own later commits.
  A user commit or another delivery between waves blocks rollback, even when the last wave is still at the branch tip.
  If a later checkpoint cannot be locked for removal, Git refuses the rollback before moving the checkout.
  Resolve the contention and explicitly retry.

#### Continue a retained local delivery

Ask Cadence in the original project folder to continue a failed or canceled local delivery.
In the browser, **Draft a continuation request** only fills the composer; review it and press Send.
The original run keeps its outcome and is never restarted.
A new agreement identifies the source run, starting commit and retained changes, including deletions.
The owner keeps the original choices, outcomes, setup and checks.
Additional checks can be included, not substitutions or waivers.
A new check cannot use a runner file or package script modified by the retained work.
If a check uses package scripts, any `package.json` it reads must contain a JSON object.

The owner restores code, tests, helpers and fixtures together in a fresh isolated worktree.
Previously declared tests remain required but editable; verification and delivery target the current branch tip.
If preparation fails, the original worktree remains intact.

This requires a settled failed or canceled single-Engineer local delivery with an unmerged retained integration, valid ownership evidence and an intact acceptance baseline.
It is unavailable for working-copy edits, parallel assignments, an explicit planning model, unknown outcomes, changed protected inputs, or an unprovable base.
A retained worktree may still be available for diagnosis even when its changes are too large to restore or replace a file with a directory or vice versa.
Historical strict test-first agreements are read-only: they cannot be continued, upgraded or executed.
For older runs without a recorded replay parent, the actual and recorded HEAD must still be the original target commit.
The owner never guesses a base or reuses an earlier approval.

#### Test command configuration

For example, a Python project can set `"testFile": ["python3", "-m", "pytest", "{file}"]` in `.cadence/config.json`.
Use a fixed executable and separate arguments, not a shell string.
`{file}` and `{dir}` are relative to the project execution directory; `{stem}` is the filename without its last extension.
The owner binds this template in the execution agreement.
If your repository uses multiple test configurations, use a project-owned entry such as `["node", "scripts/test-file.mjs", "{file}"]` and list any indirectly loaded configuration in `runnerInputs`.
Have the entry select the exact file and exit 126 with a diagnostic if it cannot run that file.
List repository files it loads in `runnerInputs`; installed entries under a linked `node_modules` are accepted only through the owner's confirmed link.
For per-file tests, exits 126, 127 and 9009 stop the workflow as an unavailable command, not a request to repair the product.
Every agreement needs at least one final check, even with a test template.
Choose commands that actually exercise the requested behavior and work in a fresh worktree.
This witnesses command results and fixed file bytes, not individual assertions: Cadence does not interpret framework reports.
Document or build work can instead rely on approved commands alone.
Only the explicit `baselineChecks` run as preconditions after setup.
These must pass before editing.
Any `preserve` outcome, even alongside new behavior, requires a precondition that checks existing behavior.
List a gate in both places if it must pass both before and after the work.

Repairable check failures go back to the same Engineer with actual evidence after the command settles.
For check failures, the service prioritizes blocking diagnostics over passing logs and unrelated suggestions when preparing the worker's excerpt.
Warnings remain relevant when they are the only failure signal or the check treats them as errors.
The recorded check result and exit status stay available in step details; filtering does not waive a check or rerun a command.

Earlier agreements, named cases, reviewer verdicts and ledgers remain available as historical records.
You can inspect a retired agreement but cannot revalidate or start it; a new delivery requires a new agreement.
Private proposals, grants, native/auth outcomes and transcripts stay outside the checkout.
Markdown is not execution authority.
Old task summaries and history are neither imported nor reset.

### Batch test adapters

After the running owner supports `testFiles`, a project can opt in with an entry like this (the project supplies the adapter):

```json
{
  "testFiles": ["node", "scripts/test-files.mjs", "--report", "{report}", "--", "{files}"]
}
```

`{files}` expands to one argument per exact project-relative test path.
`{report}` is a new private path named `<nonce>.json`.
Each placeholder must appear exactly once as a standalone argument.
No shell is involved.
When both templates are declared, the owner binds and displays only `testFiles`, even for one file.
It never falls back on failure.
Existing approvals keep their original commands.
Change the repository's runner configuration outside a workflow that freezes it.

The adapter must exclusively create a private UTF-8 report (mode `0600` on Unix) at that path.
For example, for a successful run:

```json
{
  "schema": "cadence-test-witness/1",
  "nonce": "<nonce>",
  "files": [
    {"file":"test/a.test.ts","status":"passed","executed":2,"passed":2,"failed":0,"durationMs":41}
  ]
}
```

Include every requested file exactly once and no others.
Counts and `durationMs` are nonnegative safe integers; `executed` is `passed + failed`.
Exit 0 requires a nonempty pass for every file.
An unavailable adapter should exit 126.
Missing reports, contradictory counts, filters that leave a module empty and configuration errors cannot establish a pass.
The adapter is trusted project code, not a sandbox; the nonce identifies the invocation, not the author.

## Execution and delivery

The plan chooses one delivery policy:

- **Local merge:** requires an existing Git branch and configured commit identity.
  Once admitted, each delivery creates its own `cadence/<goal>-<run-id>` branch and one stable worktree; mode entry and research create neither.
  Assignments that neither depend on one another nor write the same file run side by side, each in a temporary worktree beside it (up to 4 concurrent assignments by default).
  Verified changes from independent worktrees are integrated into the stable candidate.
  The target is the current local branch bound at admission, not necessarily `main`; the conversation stays in its original directory.
  The agreement binds that branch, not a commit of it: the run starts from the branch's head when it is admitted, so another delivery landing in the meantime does not invalidate concurrent work.
  The owner commits only declared file changes, runs declared tests and real repository checks, then moves the target branch to that exact commit.
  Local task commits and moving the target branch are part of admitted `local-merge` delivery.
  Git hooks and commit signing are disabled for these internal commits; verification is explicitly declared instead.
  No remote push occurs.
- **Working copy:** explicit direct host-tool editing, serialized among workflows, including for non-Git directories.
  No commit or merge.
  Failed or canceled work leaves actual edits in place; this is not transactional application or a sandbox.

A local-merge plan works from committed history: uncommitted changes in your checkout are not its input and do not stop it from starting.
When it lands, uncommitted and staged changes to other files are kept as they are by Git's own fast-forward, and no other file of yours is touched.
Uncommitted changes to the very files the delivery changes are carried over onto the new commit instead of stopping it.
Those files are first saved as they are (staged state, worktree state, `git rm --cached` on-disk bytes for both tracked and ignored files, and untracked files of the same name) in a commit under the private reference `refs/cadence/wip-backup/<run-id>`; your own stash list is not used.
Then each is brought forward: where Git can merge your change with the delivered one it does, and what you had staged stays staged; a file a declared build derives takes the delivered version; a file one side deleted, that `.gitattributes` marks `binary` or `-merge`, or that is not text stays as you had it, as an uncommitted change against the delivered one (with staged deletions via `git rm --cached` preserved in the index alongside their on-disk bytes); and text both changed is reconciled by a worker in a copy of its own, never in your checkout, with a file it cannot settle—or whose output is missing or non-regular—handed back to you holding both versions between Git's conflict markers.
The result names every such file and what was done with it.
`git show refs/cadence/wip-backup/<run-id>:<file>` prints a file as it was, and `git stash apply --index refs/cadence/wip-backup/<run-id>` puts all of them back once those files have no uncommitted changes; the reference is deleted, by its exact commit, 30 days after the run settled.
Bytes that `git update-index --assume-unchanged` or `--skip-worktree` hide are carried over the same way, and the flag is left on.
A write path naming a directory covers the files below it; in Git, working-copy edits outside the declared writes fail the run (the edits stay).
A target branch that moved while the delivery worked, through another delivery or your own commits, is followed: the delivery's single commit is replayed onto the branch's current head and verified again as the commit that will land.
Conflicts are settled in three layers, the cheapest first.
What a declared build derives is never merged: outputs a build writes as a whole are left as the branch has them and rebuilt from the merged sources, and a file a build only refreshes (a table of content hashes) has its values recomputed on all three sides before it is merged, so only entries both sides changed are left.
The same file changed in different places merges by itself.
Lines Git cannot merge go to a worker that is given both versions and what the branch gained, and has to keep what both sides do; it edits only those files, and the delivery does not continue while a line Git marked is still there.
If that does not produce something that passes, recovery may give the merge up and do the work again on the branch as it is now.
The merged commit must satisfy this agreement and the fixed cases, inputs and repository checks of concurrent deliveries that landed on the same source files and are still on the branch.
Verified work is never thrown away: when nothing can be put on the branch (it was deleted, no merge with what it gained passes verification, or your checkout has an uncommitted submodule pointer or a file where the delivery has a directory of the same name), the last commit that passed the required tests and repository gates is delivered on the task branch, the run completes, and its result says first that it was not merged, why, and the `git merge` command that takes it in.
Cadence never force-pushes, never uses your stash list and never silently cleans an uncertain worktree; the only files of yours it rewrites are the ones a landing changes that you had uncommitted changes to, and only after saving them under the private reference above.
The named task branch is kept.
Only owned worktrees at the delivered commit, after it landed and without any residue, are removed with plain `git worktree remove`.
Ignored setup/build output such as `node_modules` also retains the worktree; failures, cancellation and unknown outcomes never trigger cleanup.
Separate WebUI or terminal conversations may run independent local-merge workflows concurrently; the owner does not limit how many runs or investigations are active.
Shell steps (setup, builds and checks) of all runs are admitted by what the machine can take right now: a `heavy` check counts as four cores and 2 GiB, any other step as one core and 512 MiB, and a step that does not fit waits in arrival order instead of being refused.
Model workers are not held back; a provider's own rate limits are absorbed by request retries.
A single conversation still permits only one approved implementation at a time; open another conversation for an independent goal.
A local-merge workflow holds a checkout only for the fast-forward of the worktree that has its target branch checked out; everything else it does holds nothing.
When no worktree has that branch checked out, for example because you switched your checkout to another branch, the branch reference alone is moved and no working file is touched.
Nothing is checked in your checkout: every declared check runs on the exact commit, in the delivery's own worktree.
Deliveries to the same target branch land in the order they became ready; deliveries to different branches never wait on one another.
Those that are ready at the same time, and share the same setup, build, and pinned model and runtime, land together: the first in line replays each of the others onto the one before it in its own worktree, rebuilds what the builds derive and commits it as that delivery's own commit, then verifies every member’s fixed acceptance inputs, cases and repository gates on the last commit, retaining member-specific evidence.
The branch is then moved once, and every delivery keeps its own commit, task branch and record, which says which run verified it and at which commit.
If that last commit does not pass, half as many are tried, on commits that are already there, down to the first delivery alone, which then goes its ordinary way with repairs; a delivery that cannot be placed on the one before it without a decision, or that does not build there, stays in line with everyone behind it.
The commits in between are built but not verified by themselves; only the last one of a group is.
A branch you are rebasing, a checkout with an unfinished merge or unresolved conflicts in its index, and files you are saving at that very moment are waited for without a deadline; the delivery lands once they are free.
So is a fast-forward Git itself refuses: nothing is touched, the reason Git gave is shown, and the next look at the checkout takes what is there then into account.
Ordinary browser conversations do not wait for this access.
Like separate Pi terminals, they can edit the same files as each other or as a workflow.
Coordinate overlapping edits yourself: a delivery lands through Git and never overwrites uncommitted work, but ordinary conversations edit files directly and can overwrite one another.
There is no fixed total delivery-duration quota.
Agents have no fixed total runtime deadline.
Setup/check commands default to no timeout; an explicitly approved per-command timeout still applies, including in older plans.
Cancel/Stop never interrupt the moving of the target branch (a hung Git command therefore delays Stop until Git exits).
Local-merge plans need nonignored code and knowledge targets; use working-copy delivery for ignored documentation.
Generated workflow notes remain separate.
An owner restart never restarts work automatically.
An interrupted run can be shown as `unknown`, or paused at a verified wave checkpoint.
Credential-looking text in plans and research questions is shown and approved redacted.

An isolated worktree does **not** inherit ignored build output, credentials or profiles.
For `local-merge` agreements without dependency installation (`policy.installs: false`), omitting `links` lets the owner auto-discover plain untracked Git-ignored `node_modules` directories at proposal time, display and bind them into the approval digest, and link each worktree to its own private copy of the authorized dependencies.
External symbolic links are refused.
Cleanup verifies each link’s identity before unlinking it (passing `links: []` disables auto-discovery).
A repository may put `checks`, `testFile`, `testFiles`, `runnerInputs` and/or `build` in `.cadence/config.json`.
See [Batch test adapters](#batch-test-adapters) for the opt-in alternative to serial per-file checks.
For example, `{"testFile":["node","--test","{file}"],"checks":[{"name":"verify","command":"bun run verify","tier":"heavy"}],"runnerInputs":["scripts/test-bootstrap.mjs"]}`.
Use `runnerInputs` for additional fixed files, relative to the checkout root, such as indirect test configuration or helpers loaded by a wrapper.
The list is displayed before approval; after setup the owner pins the files' contents or absence.
Cadence protects its own declarations, recognized direct local command entries, invoked package scripts and common dedicated test configuration.
It does not infer all indirect configuration from a shell command or freeze every project manifest.
If a mixed-purpose file such as `pyproject.toml`, `Cargo.toml`, `go.mod` or `pom.xml` controls your tests, list it explicitly or use a separate fixed test configuration when the manifest itself must change.
Installation still needs approval.
Project checks and any additional checks are combined before approval; conflicting definitions of the same name are refused.
The card and digest bind the commands, and revalidation preserves that snapshot.
An existing `.cadence/derived.json` build is still read when `build` is absent from the new file.
Move the declaration rather than defining it twice.
The build declaration has this shape: `{"build": [{"name", "command", "outputs"?, "refreshes"?, "timeoutMs"?}]}`, at most eight steps, run in order.
`outputs` are paths the command writes as a whole from the sources (bundles, generated code); `refreshes` are files whose entries people maintain and whose values the command only recomputes in place; a step names at least one path, and a path is one or the other.
An agreement that leaves `build` out is bound to that declaration at admission; `build: []` declares none, and an explicit list replaces it.
The owner runs the steps after edits and again after every merge with the target branch; a step that changes anything it did not declare fails the round.
Investigate any other prerequisites during planning.
If dependencies/setup are needed, include the exact commands and their execution placement in the plan for explicit approval: `candidate` for preparation needed once in the stable candidate, or `worktree` for the candidate and each parallel child.
Every delivery worktree has a detached HEAD, so a check must not depend on the name of the checked-out branch.
The plan's displayed service runtime policy includes private temporary directories for this delivery: Cadence supplies `TMPDIR`, `TEMP` and `TMP` to checks and workers, including recovery, so the plan can simply name the project commands.
These directories are centralized under `<stateHome>/cadence-tmp-v1/`, outside Git and on each workspace's disk; concurrent workspaces are isolated, and no terminal export or extra setup confirmation is needed.
If that configured location is unsuitable, execution reports the problem rather than scattering fallback directories in HOME or next to the checkout.
Only the service's own scratch directories may be removed after successful work and confirmed worker/check closure; the run stays active until cleanup settles.
Cancel/Stop retain the remaining directories, not undo a removal or delivery already completed; failures report retained resource paths.
This permits no dependency installation, profile copying, service restart or unrelated external writes.
Other command-local exports still do not persist into later processes.
No dependency/browser download or source-profile copying is implicit.
Baseline checks are separate from acceptance checks that need newly implemented files.
The owner stops a feedback loop at four failed checkpoints, or sooner for repeated failure or unchanged work.
An implementation can receive one fresh Engineer after a confirmed clean worker crash or, for a single assignment, exhausted feedback.
Each parallel assignment can recover once from a confirmed clean crash without restarting its siblings.
Combined verification and replay share one separate fresh repair.
Textual merge conflicts have one reconciliation attempt; after Git settles the conflict the same Engineer can fix compatibility checks within the agreement.
If replay would change fixed inputs, Cadence keeps the last accepted result on the task branch.
If there is none yet, it can restore and verify the original sealed commit for task-branch delivery only.
An unverified commit is never reported as accepted.
A blocker stops the assignment; there is no automatic re-planning, replay of canceled work or retry of an unknown operation.
Transient model-request failures recover inside the original SDK worker, with visible, cancellable backoff; completed tool results stay with that worker, and a workflow stage that holds checkout access keeps it.
The retry line shows the provider's reason when available; [workflow retry limits](#waiting-for-an-unstable-provider) never raise your Pi settings.
An exhausted or nonretryable model request stops the delivery with partial work preserved and the provider's reason on the failed step, rather than rerunning the entire step or launching another model just to diagnose an unavailable provider.
An unchanged failure and identical recovery strategy cannot become an endless replay loop.
A concrete external blocker is reported with preserved work, not a generic request to type “continue”.
Final candidate checks must pass before the target branch is moved, and the commit that lands is the commit that passed them.
Repairs stay in the same named candidate, invalidate its earlier acceptance, and are verified on the resulting candidate.
A delivery whose turn to land finds the branch moved makes one attempt, in its turn, to take the new head in and verify again; if that needs repair it steps aside, repairs in its own worktree and is next again, so no other delivery waits for the repair.
The user’s unrelated index is never committed.
Unresolved failures remain failures; no rollback is fabricated.

To request orderly closure, ask Cadence to cancel in Pi, or use **Cancel workflow — request stop** in the browser (the browser coordinator cannot cancel).
A pending or unknown cancellation is not reported as stopped.
Failures, timeouts and unknown process/auth/storage outcomes remain distinct; an owner that cannot settle unknown work restarts itself and recovers automatically.

## Reading request diagnostics

Expand **Request diagnostics** under a browser reply or in **Open subagent context**.
The number identifies the latest ordinary model request in that worker, including a new attempt after a retry, not a workflow step or a count of tool executions.
Older records may have no diagnostics.
Workflow transcripts retain the latest snapshot; recent browser replies keep it in owner memory only, so it can disappear after eviction or restart.
There is no extra model call, polling endpoint or request-body log.

- **Request timing**: preparation runs from Pi's turn start to the worker's stream entry.
  Context transformation includes extension work and the image passes; the three times overlap.
  A zero can mean less than half a millisecond.
- **From stream start**: payload preparation, first parsed provider event, first nonempty text delta and assistant end are separate offsets.
  A provider event can precede text by a long time.
  It includes local work and transport, not a measurement of server prefill.
  A tool-only response may have no text.
  HTTP status depends on the transport.
- **Input / window**: Pi's estimate uses the projected transcript, not the provider's tokenizer.
  When available, reported input includes uncached input plus cache reads and writes.
  The percentage is input divided by the catalog window, not remaining generation capacity.
  Cache share uses reads divided by that same reported input, not a ratio of requests.
  Only an explicitly provider-reported bill appears here.
- **Request contents**: counts cover the transcript passed to Pi's provider adapter, before provider-specific formatting.
  Tool time adds available recorded durations; parallel durations may overlap.
  Image bytes count all base64 image blocks, including user attachments, while the tool budget excludes user attachments.
  Automatic compactions count completed threshold or overflow compactions in this worker; before/after sizes are Pi estimates, not billed tokens.
- Missing observations show a dash or no row.
  Error categories describe model requests, not failed shell commands or checks.
  An ended request, HTTP status or model summary does not establish tool success, verification or delivery.

## Long assignments and context pressure

For workflow workers, **Input budget** is the model window less Pi's configured compaction reserve, floored at zero.
Pressure compares the pre-deduplication estimate to that budget, not to the total model window or a provider bill.
It is a working target, not a hard cut that can discard instructions to fit a request.

- Below 50%, no tool text is folded.
- At 50%, repeated historical reads, searches and shell output of at least 2,048 UTF-16 code units can refer to an identical earlier result of the same tool and error status.
  A read can also point to identical text already in the current project instructions.
- At 85%, the minimum drops to 512 code units.
  The latest tool batch, distinct file versions and error messages, tool call pairs and owner checkpoints stay available.
  **Context changes** shows the estimated savings, not a measured cache hit.

The original Pi history, assets and check evidence are unchanged.
Pi still chooses safe compaction boundaries using its own session estimates and model settings; the pressure indicator does not start another summary request.
After compaction the worker supplies missing original assignment constraints and the latest owner correction alongside the summary, without resending the user command.
The correction names the assignment, wave when applicable, checkpoint, failed steps and a bounded sample of changed files when observed.
Earlier approved test amendments still apply.
A summary or a report is not proof of acceptance.
If the required input itself cannot fit, narrow the assignment rather than replaying failed work.

## Waiting for an unstable provider

The WebUI shows the retry number and scheduled delay when a model stream breaks, then shows when the replacement request is in progress.
There is no need to send the same message again while recovery is active.
Refreshing or leaving the page only detaches; return to observe the same accepted turn, or use its existing Stop/Cancel control.
Automatic recovery resends only the failed model request: it does not repeat completed tool operations, renew approval, switch models or replay work after a service restart.
A failed partial answer stays in history and is not presented as a complete reply.
Waiting, requests and tool work stay in the same SDK session without a total runtime deadline.

For unattended workflows, Pi decides whether a failure is retryable and schedules the only backoff.
The configured `retry.maxRetries` is an upper bound; `retry.enabled: false` or zero retries disables automatic request recovery.
All transient failures of the same request share the attempt count even if the category changes.

- Temporary throttling permits at most six retries, server failures four, network or interrupted streams three, and timeouts or other Pi-retryable errors two.
  A reliable HTTP `Retry-After` or `retry-after-ms` on throttling or server failure can extend that wait, never shorten it.
  A hint beyond `retry.maxAgentDelayMs` stops the request instead of retrying early.
- Check credentials, account quota, model capabilities or parameters before continuing a rejected request.
  A network timeout is not a reason to run the last tool again.
- With retries and compaction enabled, Pi can compact and retry an overflow or recoverable truncation once, not repeatedly submit the same oversized input.
  Pi handles its own summary requests separately.
- A settled readonly research process failure may be retried once in isolation when retries are enabled, but a terminal model failure does not start a fresh worker.

These workflow limits do not change interactive conversations or native Pi settings.

An Engineer with retries enabled can also stop a draft that keeps generating the same tool input and try a different approach once in that session.
This can happen even for legitimate repetitive data; prefer a short authorized generator or focused edit for bulk changes.
No tools from the interrupted draft run, and earlier tool results stay available.
If it happens again the Engineer stops and reports why, without restarting the task.
This intervention does not apply to ordinary conversations, planning, research, thinking or tool execution.

`OpenAI Responses stream ended before a terminal response event` means the stream ended without a protocol completion event, not necessarily that the local timeout was too short.
An already closed stream cannot be repaired by waiting on that connection.
If every attempt fails the same way, check the upstream provider/proxy's streaming support and timeout policy; automatic recovery is not a fix for a consistently malformed stream.

Native Pi's main dialogue uses Pi's own retry settings, separately from Cadence's service workers.
Cadence does not change those settings or load a user profile into a worker.
If a native dialogue stops, distinguish exhausted retries from disabled/overridden settings or cancellation before changing its retry limits.

## Service and compatibility

An explicit native mode entry or current user Send may start or reuse its local project owner on demand.
It does not install a system service, enable boot startup, select another account's credentials or expose a public listener.
Pi says once which command stops an owner it started; when Pi runs on Bun, Node must be on `PATH`.
An existing owner/configuration is reused, not silently replaced after a connection failure.
System-service installation and remote access remain separate explicit operations described in [Service management](service-management.md) and [Remote access](remote-access.md).

`/cadence-history [run-id]` provides readonly diagnostics without model calls or service startup; see [History and diagnostics](history.md).
The WebUI uses the same execution engine with a separate, context-bound browser confirmation path.
The message box starts at one line and grows as you type unless you set its height manually.
On desktop, hover over or focus the Git branch beside the folder to see changed files (●), untracked files (?), and commits ahead (↑) or behind (↓) the locally recorded upstream.
Select the branch to list changes in the conversation folder, then select a file to inspect staged and unstaged differences.
Refresh reads the local workspace again without fetching, staging or changing files.
On desktop the top bar shows the conversation title; the folder is in the composer.
Latency, context limits and cache hit rate appear directly in the desktop top bar when available.
Under **More** (mobile: **Preferences**), switch language or toggle between Obsidian (default) and Soft Mint.
Use **Alt+N** for a new conversation, **Ctrl+B** for history, **Ctrl+Shift+B** for the inspector (use **⌘** instead of **Ctrl** on Mac), and **/** outside an editor to focus your draft.
Star a conversation to keep it in **Favorites** in this browser.
Automatic short labels do not rename the underlying Pi session.
Use the conversation outline to jump to a question or a heading in the current reply.
File references with line numbers open the corresponding preview when available.
Code blocks support line numbers and an expanded reading view.
To save the current conversation, choose **More → Export conversation as Markdown** (mobile: open the title menu and look under **Actions**).
The same message box moves from the welcome screen to float above the conversation.
Scroll up to read with a compact box, click it to keep writing, or use the down arrow to return to the latest reply.
Drafts and attachments keep the box open.
Stop remains available during a reply.
Desktop notifications are enabled by default when your browser allows them.
On your first send, the browser may ask for permission; you can change it in the site's browser settings.
While the tab is hidden, Cadence can notify you when a task finishes or design choices need your input.
In the model picker, use the scope tabs to switch between the filtered and full lists.
**Tab** moves focus rather than switching lists.
On mobile, the composer has two rows: model and Cadence controls above, attachments, text and Send below.
Each running workflow appears as a collapsed row in the conversation with its own **Stop** button.
Tap the row for progress and subagents; no monitoring panel is pinned above the keyboard.
On desktop, the workflow bar shows the goal and up to four numbered subagent shortcuts.
The thin bar shows context usage for the current conversation or selected subagent.
Each shortcut shows that agent’s own percentage when known, not task completion.
Select the goal or chevron to expand or collapse progress without leaving the conversation.
The summary shows the current phase, tasks and subagent activity.
Use the eye for a preview, or select a number to open that agent’s transcript.
Escape or a click outside closes the summary.
**Stop** beside a research goal requests cancellation of that run.
After the run finishes, expand its entry in the conversation.
**Steps and checks** opens the full record in place, both here and in the workflow bar.
Read from the top, load **Earlier workflow steps**, or choose **Go to active step**.
Expand a step to see its preview and request its recorded result separately.
Models, execution context, Git delivery and runtime diagnostics have their own disclosures.
Choose **Open subagent context** on a step, or select a child directly in **Subagents**.
A live transcript follows new activity until you scroll up; a settled one opens at the top.
Use **Earlier agent activity** to inspect an archived page while the latest page continues to refresh, and **Latest messages** to return.
Tool arguments and output are bounded, redacted previews, not a complete command log.
Older pages can expire; the separate step result remains available.
A crash can leave the most recent previews unsaved.
Return directly from a subagent to the conversation or task you were reading.
Workflow titles in the sidebar expand there without switching conversations.
On mobile use the top bar.
Active workflows are listed at the top of **Conversation history** with **Cancel workflow — request stop**; this includes native-started workflows, and an unavailable observation is not proof of no work.
The old task creation/Save/Start/check/human-Review controls are retired on both clients and refused by the service.
Existing task records remain readonly; they are not converted into workflows.
Existing browser conversations enter the new mode only on explicit Send/activation; old tasks are not converted into workflows.
Saved pre-upgrade pending proposals remain strictly read-only and never auto-execute.
Losing a response only observes its original command/run identity; it never retries execution.
Exit does not stop accepted work, and **Cancel workflow — request stop** remains independent of conversation mode.
There is no generic browser shell or PTY.
Conversation response completion is distinct from workflow completion; expand the workflow to see delivery and check outcomes.

### Research scope, timing and retained results

Each research call accepts as many independent questions as the goal needs (up to 32) and optional specific `roots` (default: the conversation directory).
The service asks all of them at once; a provider's own rate limits are absorbed by request retries.
Every question has its own outcome.
An answer is recorded as soon as it is given, whatever happens to the other questions; a question whose subagent failed is asked once more by itself after the others, and if it still has no answer the result says why in the provider's own words.
The investigation is complete when any question was answered.

In both the browser and Pi, a new plan links the answers recorded during the same send by default.
You don't need to copy investigation IDs.
A steer or queued follow-up starts its own set of answers when the model receives the message, not when you queue it.
Withdrawing it before delivery leaves the current message unchanged.
In Pi, opening a session or branch picker and then canceling also leaves the current send's research in place, including answers still on their way.
A partial result contributes only its recorded answers; if there are none, the plan can still be published.
If Cadence asks you to choose a design first, the design keeps the answers available when it was shown.
Submit that design as usual: the first plan published in response defaults to those answers and any newly recorded ones.
A refused publication does not use up the design's answers.
If repeated invalid tool calls stop a reply, Cadence shows the last field it can safely identify.
It does not restart the workflow.
In a later message the coordinator can look up recent investigations and recheck their sources without starting the same investigation again.
In the browser or Pi, return to the branch containing the original design before submitting it, provided the batch has not been replaced.
A sibling branch does not inherit the choices, even when a new batch asks identical questions.
Restoring a branch neither submits the design nor starts work.
Cadence does not search old chats for similar goals.
A refused delivery keeps the recorded research and design references intact so the coordinator can correct and repeat the call.

Provide the actual investigation directory, especially for large mounted/backup trees; do not begin by enumerating `/` or broad parent directories.
Research tools are readonly and bounded.
Search limits and omitted coverage are reported explicitly; a partial search does not prove that no other matching file exists.
The bounded `grep` tool searches literal text, not regular expressions.
No files are copied to accelerate research.

Readonly runs hold no checkout access and never wait for a delivery; questions inside a run overlap too.
An investigation in a conversation with its own active implementation waits for that implementation, while other conversations remain independent.
Agents have no total process deadline or substitute idle/step/tool-call quota.
Leaving the page or losing a coordinator bridge does not cancel accepted investigations.
Explicit Cancel/Stop retain their actual closure and recorded source.
A timeout that confirms direct-child close does not prove all descendants stopped, nor does it prove any survived.

Research replies include `runId` and step identities.
Ask for `cadence_status` with the exact `runId`, `stepId`, and optionally `transcript: true` to inspect an earlier result after another run.
Native transcripts list the retained range; use `page` with `transcript: true` for one numbered page.
Selecting a retained run is readonly and does not replace the current run or restart work.
Native status/history and the browser's **Timing and runtime** details show the actual owner build/epoch and recorded queue/worker timestamps; the worker SDK version can differ from the terminal Pi host.
A parent session may record a whole batch of tool results together, so those timestamps are not the service's completion times.

Long workflows retain earlier steps in readonly pages rather than stopping at a step count.
Open **Earlier workflow steps** in the WebUI, **Earlier steps** in native history, or use `cadence_status` with the returned `stepsBefore` as `before`.
Route revisions and failed attempts remain visible; a later successful attempt never rewrites their original outcomes.
An admitted dependency plan does not change while workers are running.

## Discover active Pi work

The unified WebUI sidebar automatically lists active work in this account and state home, including projects you have never selected.
An interactive terminal must load the Cadence extension: a real model/tool round appears even without `/cadence`, but an idle terminal or idle owner does not.
Terminal rounds are listed as read-only; Cadence turns and workflows show their actual phases (including ordinary turn startup and workflow queueing) and existing authorized controls.
In the selected project, a conversation with a live reply or linked workflow stays at the front of history.
Its workflow disclosure names each run; work without a reliable conversation link has a separate details entry.
Readonly discovery still distinguishes separate terminal instances and does not repeat owner work already represented here.

Click an activity to remember its directory and read the shared Pi session at the observed branch.
This does not start or associate an owner, grant execution consent or expand workbench Stop.
If Pi has not flushed its first session file, the page says history is not yet readable; it never invents messages or treats that session as a new draft.
A different session-directory configuration can leave an activity visible but its history unavailable; Cadence never follows an arbitrary reported session path.
A fixed observed branch stays fixed until you choose another branch; background discovery cannot take over your open page.

Finished activity leaves the list without closing its history page.
Lost or partial reads are marked out of date or unknown, not evidence of success or completion; uncertain rows have a short retention window.
This discovers neither idle terminals nor other accounts/hosts, and does not provide remote control of ordinary CLI Pi.

## Investigating installed packages

Research and route planning use readonly tools.
Their searches can inspect installed packages outside the checkout.
Use Pi's standard `read`, `ls`, `grep` and `find` with an explicit host path to inspect an installed package; `~` refers to the service account's home.
Searches follow Pi's `.gitignore` behavior; inspect ignored dependencies and backups with explicit file paths and directory listings rather than treating no matches as proof that they do not exist.
`grep` accepts one regular expression by default, or `literal: true` for exact text; `find` accepts glob patterns such as `**/*.ts`.
Read one file at a time with `offset` and `limit`, following the next-offset notice for remaining text.
For truncated searches or listings, follow the tool's limit notice or narrow the query; ordinary file tools have no `depth`, batch or cursor parameters.
Searches use already available `rg` and `fd`/`fdfind` binaries or Pi's existing tool cache; missing tools are reported without automatically downloading or installing them.

Readonly subagents do not have shell or editing tools: use the direct listing, search and read tools rather than a `bash` pipeline.
Approved implementation workers keep their existing shell and editing tools.
This distinction preserves execution consent; it is not an OS sandbox or permission to copy credentials or profiles.

### Pi settings and tools

On Send, Cadence captures persisted Pi preferences from its owner's selected agent directory and the conversation directory.
Pi merges user settings with trusted project `.pi/settings.json`.
Automatic compaction (including model-specific token settings), agent-level request retries and configured standard tools take effect without a second Cadence configuration.
For example, Pi's `defaultTools: ["+grep", "+find", "+ls"]` adds those tools to ordinary conversations; unattended workflow edit workers automatically inherit the workflow's authorized readonly search tools (`grep`, `find`, `ls`) alongside their coding tools unless explicitly restricted by `defaultTools`.
Selecting `powershell` is also supported when that backend is available on the host.

A delivery agreement shows the runtime summary.
Changing settings/tools requires a fresh agreement before execution; accepted work keeps its snapshot through implementation and final verification.
Workers do not copy profiles into worktrees or write settings back.
Persisted Pi project trust controls project **settings**, not execution consent.
Ordinary Send and implementation use Pi's resource loader in the SDK worker, including skills, extensions, Codemode, Tool Search and configured MCP servers.
These are trusted host programs: an extension can execute code and Pi can connect to enabled MCP servers.
The agreement pins execution preferences, not a copy of external programs.
Configure only trusted tools and sign in interactively before running unattended.
Readonly roles do not load third-party extensions; the Engineer keeps the same tools across feedback rounds.
Text tools remain usable without language servers.

`cadence setup lsp` inspects known Pi user packages without activating a project or contacting language servers.
Prefer working tools already supplied by Pi extensions or MCP.
If absent, review the package it names; `cadence setup lsp --install` explicitly authorizes a one-time install through Pi's package manager (including possible npm scripts).
This is separate from approval of a delivery.
Configure server downloads in the extension and verify tools in a fresh session.
It does not certify compatibility or install language servers itself.

Service differences remain explicit: cache warming and provider-internal retries are off; HTTP idle timeout follows Pi, including an explicit `httpIdleTimeoutMs: "disabled"`.
Network inactivity is not an Agent deadline or a limit on thinking time.
The status line distinguishes waiting for model output, thinking, writing a reply, generating tool arguments and retrying a request.
The repetition hint clears when the pattern breaks or the block ends; seeing it does not mean that a request was interrupted.
This does not add an Agent lifetime deadline.
Shell output is bounded/redacted rather than written to raw spill files; per-command timeout and explicit Cancel/Stop still apply.
