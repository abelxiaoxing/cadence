# Cadence conversation mode

In a trusted Pi terminal or a WebUI conversation in an explicitly selected project, enter `/cadence <goal>` once (or `/cadence` to discuss the goal).
Cadence stays enabled for the entire conversation, including after a goal finishes.
Continue using normal messages; do not repeat the command for clarification or another goal.
Type `退出 Cadence` or `exit cadence` (in Pi also `/cadence exit`) to leave the mode explicitly; in the browser the mode switch beside **Send** sets whether your next message uses Cadence without sending immediately: turning it on enters Cadence when you send your next message, and turning it off exits Cadence and sends your next message as an ordinary turn.
Leaving, closing Pi/browser and switching conversations detach; they do not cancel accepted work.
Browser conversation mode is retained by the project owner, not by a browser-only toggle, and works without a live Pi terminal.

## Normal path

1. Cadence delegates focused readonly repository investigations, reuses existing project documentation, and consolidates questions in the main conversation.
2. Discuss requirements and decisions until nothing that changes the result is left open.
   Cadence checks project facts first.
   If nothing affecting behavior, results or permission is undecided, it can prepare a plan directly.
   You can also keep exploring.
   In the browser, a card above the message box shows one question at a time.
   You can still read, write and send chat messages.
   **Collapse design choices** leaves a one-line summary.
   **Expand design choices** returns to the same question, unfinished answer and open trade-offs.
   Neither action saves an answer or sends anything.
   If you refresh this tab while the card is collapsed, it remembers the current question until submission, not any unsaved text.
   With multiple questions, use the arrows or select the progress count (for example, **2 / 2**) to jump to a question.
   A check marks a saved choice; **Recommended** alone does not.
   With focus on the choices, Left and Right move between questions, a number picks an option and Escape pauses.
   If the question list is open, Escape first closes it and returns focus to the progress count.
   Use **Resume choices** to continue.
   These shortcuts do not apply in text fields.
   Choose an option, or select **Other idea**, type your answer and select **Use this answer**.
   Each saved answer advances the card.
   Open **View trade-offs** for reasons, costs and acceptance.
   Go back to change an answer or explicitly use the remaining recommendations; changing a choice can remove questions that no longer apply.
   **Review choices** opens the saved choices, even if you collapsed the review earlier.
   Use **Back to plan status** or Escape to return without changing an answer.
   Saving the last answer requests a plan once, whether you picked an option or gave a custom answer.
   The coordinator proposes the plan; the owner attaches your actual answers to the corresponding results.
   It does not send your chat draft or attachments, and it does not start implementation.
   Review the assumptions in the agreement before starting work.
3. Cadence presents one readable delivery agreement: expected result, high-level technical design, acceptance, decisions, assumptions, setup/check commands, managed dependency links, documents to update and delivery policy.
   For a submitted batch, the same card shows the result, key decisions, assumptions and approval scope **from the actual plan** once the owner binds the agreement to your current answers and the completed conversation turn.
   A failed, stopped or unconfirmed reply does not substitute an older plan; review your choices or continue the discussion.
   The **Plan to confirm** card is above the input, not over your chat.
   A result of your last answer can open there; ordinary plans only open automatically for a new result of your own Send, without interrupting typing.
   **Continue discussion** folds it and focuses your message without sending or removing text, images or choices.
   Reopen it with **View current plan**.
   Check the project and folder, delivery target, model choices, installation rights, setup commands and managed dependencies here.
   Tools run on the service host, not in a sandbox.
   Open **Technical details** for the full design, checks, binding and agreement.
   Opening or closing the proposal does not send a message, start the execution service, validate the plan or approve it.
   After approval one Engineer normally implements the agreement directly.
   For local-merge work an explicit parallel request or a planning model can first produce a readonly dependency plan.
   Only the service starts workers; it never delegates approval.
   If a route is refused, the same planner receives the reason and can correct it without repeating the investigation; repeated refusals without progress end planning before any assignment starts.
   The agreement identifies new behavior, behavior to preserve, or executable document/build checks.
   Each required check must pass.
4. In the browser, only **Start implementation** on the current card authorizes that agreement once.
   **Selected results and conditions** lists each agreed deliverable with its own limits, such as which logs may be deleted, when, and with whose approval.
   Each result names the questions it implements; Cadence inserts the actual saved choices, including custom answers, beside it.
   These entries are part of the agreement given to the workers, not a browser interpretation of tables or prose in the technical details.
   A design submission missing these entries cannot publish a startable result.
   For a local branch delivery, the card identifies setup for the stable candidate or for every assignment worktree.
   Opening the full agreement to inspect the checks and implementation details is optional.
   There is no second confirmation page; progress, Stop and the eventual result appear in the conversation.
   Sending an approval phrase such as `按计划实施` on its own while a plan awaits confirmation only points you to the card.
   It does not send a message, validate or approve.
   Recalled or restored approval text does not become a new chat or in-reply message.
   Ordinary discussion and fresh in-reply messages still work normally.
   When validation is needed, review the updated context and choose **Start implementation** afterward (see below).
   In Pi, type `按计划实施` after the plan to authorize those exact bytes, or use the Start tool's native confirmation of the complete plan.
   Native confirmation retains its raw-terminal guard.
   Quoted/generated text, an old session entry and vague agreement are not approval; browser authentication alone is not consent.
5. Expand progress to see the recorded stage and tasks.
   Local delivery shows **Prepare environment → Implement code → Final checks → Local merge**; direct editing shows **Check environment → Implement code → Final checks → Complete delivery**.
   Older entries may lack stage or duration information.
   Activity, recovery or a passed check alone does not mean that a merge happened.
   The Engineer writes tests, implements and reviews the change, including documentation; the owner runs the checks and delivers.
   Nothing asks for more approval.
   It preserves the candidate and reports the reason if required evidence is missing, a process cannot be confirmed closed, or repair cannot proceed within the agreement.
6. Completion returns the conversation to Cadence **ready**, not ordinary mode.
   Ask for status, more detail, cancellation, or the next goal normally.

Native mode is branch-aware; browser mode follows its server-owned conversation identity.
The browser and the terminal share the conversation itself (it is the same Pi session), but each keeps its own Cadence mode and plan approval: entering Cadence in one does not enter it in the other.
A workflow started in either place appears after its turn in the browser.
The summary shows the goal, activity or outcome, recorded elapsed time when available and **Stop** while running.
Research uses a shorter summary.
If the result says **not merged**, read the reason and copy the task branch.
**Discuss merging** adds a question to your draft without sending or merging.
An applied local update remains recorded even if cleanup fails.
When uncommitted work was carried over, check the backup reference: it expires 30 days after settlement only if it still points to the recorded object.
Deviations and checks set aside remain visible.
Expected pre-edit failures are evidence of the baseline: expand the step for its actual failure status and exit code.
For an unknown result, refresh to check the record; this never starts the work again.
A saved native mode is active only in a trusted interactive terminal; print/RPC sessions keep ordinary tools and can still exit with `/cadence exit`.
In Pi, the agent panel shows only running subagents belonging to the current conversation, not other Pi conversations in the same directory.
With an empty focused input, press ↓ to choose a running agent and Enter to read it; ended agents leave the list automatically.
A transcript you already opened stays readable when its agent finishes, without further background queries.
With none running, ↓ stays with the editor.
Completion keeps a compact summary; use `/cadence-history` (or `cadence_status` for one step) when you explicitly need retained results/transcripts.
Resuming the same Pi conversation can observe its ongoing work; new and forked conversations do not inherit that live display.
Resume and compaction retain the mode/context, not execution grants.
Opening a different conversation does not enable Cadence there.
Restore never replays a command or automatically resumes an interrupted queue.
When an observation reply is lost, ask for status; do not infer that the action was absent.

In browser chat history, consecutive tools can show read, search and command counts.
**Show steps** keeps intermediate Bash errors with the rest of the process when a later Bash call returned normally and the same turn ended with an answer.
Expand the process, then the command, to inspect its recorded error output; folding it does not mark the command as successful.
A final Bash failure and errors in a running or interrupted reply remain visible.

## Restore a saved plan without sending a message

A stopped or restarted execution service does not require another discussion or a model-generated replacement plan.
Refreshing, reconnecting or returning to the conversation does not automatically open a saved proposal.
On the latest path in the original session file, a plan that still matches its submitted choices is readable in the design card.
A copy of that file can show the same history, but it cannot start or validate the original design agreement.
If further discussion or a terminal message changes the conversation, the design agreement is no longer available to start.
Until replaced, you can still read it with **View current plan** above the message box.
Older design agreements with no record tying them to the submitted answers stay read-only there, even after further discussion or changes to the answers; validation cannot turn one into a verified design result.
Use that control for ordinary plans too.
You can also view the current proposal from an older branch; return to the latest branch to validate or approve it.
Use **Restore execution and validate plan** on the plan card; if the service is already running, **Validate plan again** refreshes its execution context.
A full browser session store does not prevent you from starting a current design plan.
The execution service records the first grant’s expiry for that binding.
Reloading the page, switching conversations or requesting another grant cannot extend it.
Once the service observes expiry, moving its clock back does not restore the grant.
Choose **Validate plan again**, review the new binding and confirm it on the card.

Validation may start or reuse the selected project's owner and applies the model shown in the composer, without substituting another model or changing the account's default.
It keeps the plan content, records a fresh execution binding and leaves the original snapshot intact.
It sends no chat message, calls no model, creates no task branch/worktree and approves no implementation.
Review the displayed model, runtime and target branch; changed environment evidence is labelled, and this tab also shows the previous context for comparison.
Then click **Start implementation** on the same card.
A current plan remains directly approvable; validation is not an extra step for every ordinary approval.

An unknown turn outcome, unreadable plan, changed conversation or unavailable selected model still blocks safely.
If an approval reply is lost, the page observes its original request rather than submitting another execution; reloading does not repeat it.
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
Either one uses the running reply's directory and model, carries no images, and is never read as plan approval, mode entry or exit.
A queued message that is still waiting can be withdrawn; a steer is in the model's queue as soon as it is accepted.
If the reply fails, is stopped or the service restarts first, a waiting message is not delivered and nothing sends it later: the conversation says which messages were left, and you send one again if you still want it.
Stopping the reply stops all of it, including what was sent into it.
In the browser, type while the reply runs: **Enter** steers, **Alt+Enter** queues, and the two buttons beside Stop do the same.
Waiting messages are listed under the conversation with a control to withdraw each one, or to withdraw it and put its text back into the message box; a message left undelivered offers its text back the same way.

## Resume a sent conversation on another device

Open the same authenticated workbench on the other device with the **complete conversation link**: `/app?project=<project-key>#chat=<session-id>`.
The project and chat identities in that link select the same server-held conversation even with empty or blocked browser storage.
Its sent history, Cadence mode, working directory, model preference and linked work come from the service, not from the first device's pending-send display.
A link grants neither access nor plan approval: authenticate normally and make any new execution confirmation explicitly.
Without that complete link, the other browser is not promised an automatic return to the first browser's last conversation.

Opening the link only observes; browsing never prepares or starts the project's execution service.
Only an explicit **Send** or plan-validation action may prepare it on demand.
Leaving, closing or disconnecting a viewer does not cancel accepted work; reconnecting does not resend a message, resume an interrupted queue or inherit approval.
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
Cadence imposes no image count or size limit; available browser/host memory and the selected model provider still constrain what can be sent.
Choose a model whose catalog supports image input.
An incompatible model refuses the message rather than dropping its images.
Ordinary and Cadence conversations use the same image input.
Images alongside an approval phrase are a discussion message, not plan approval.

Selecting images is local to the tab and does not upload or start execution.
Only Send uploads them, bound to that exact conversation, branch, model and message; navigating away abandons an unsent continuation, never an admitted turn.
Unsent pictures are not saved in browser storage and disappear on refresh; the text draft remains.
After Pi records a sent image, it appears in the conversation history and remains viewable after refresh (including retained reads when the project owner is stopped).
Click a history thumbnail to open it at full size.
Unsupported media from existing Pi sessions remains omitted; unavailable images show a notice without changing their session files.
Images are private conversation content, not public download links.
Text redaction does not sanitize words or secrets inside pixels: inspect screenshots before sending them to a model.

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
The browser restores an available saved preference on explicit Send or plan validation and shows it dimmed until then; reads/login do not install a choice.
With no choice and no saved preference, Send opens the model list and continues the original message after your choice when the same service connection is ready.
Closing the picker or stopping/replacing that service ends the unsent continuation; your draft stays, and choosing a model never restarts a stopped service.
Exiting Cadence changes mode, not your pending model choice.
If no usable preference exists, choose once; an unreadable preference file falls back to the current Pi model, and choosing a model rewrites it.
An accepted message keeps its original directory and exact model.
A workflow keeps its directory, runtime settings and approved role choices unless you explicitly change a role for that run.
Conversations in different subdirectories of one checkout share the same owner, not one working directory.
Tools and check commands use the conversation directory; a plan's declared write paths stay relative to the displayed checkout root, including in isolated Git worktrees.
Changing the current conversation's model makes its older unaccepted plan require fresh validation and approval in the browser, not another chat message; changing another conversation's model does not.
An unavailable remembered model is not silently substituted.
When the same remembered model remains available but its configured `thinkingLevelMap` narrows, Cadence aligns the thinking level to the nearest selectable level and notifies you; if the model itself is no longer available, Cadence falls back cleanly to the current Pi model (native) or opens the model picker with a readable notice (WebUI).
Pi's original model and authentication sources remain authoritative; Cadence does not copy credentials.

### Workflow role models

In an attached WebUI, open **More → Workflow role defaults** (mobile: **Preferences**).
Choose a purpose and an exact Pi catalog entry, then save.
The editor reads and updates the service’s `.env` directly, including for named services.
Hand edits use the three delivery keys shown in `config/.env.example`; each value is a one-line JSON object with `provider`, `model`, `api` and `thinking`.
Older diagnosis and knowledge entries are left intact but no longer launch workers.
Remove a key to inherit the conversation model.
There are no new credential or endpoint settings.
Services started without `--server-config` normally use `<agent-dir>/cadence/.env`; workbench-created project owners share the workbench’s file without sharing its port or token.
If a live owner belongs to a different service file, new Cadence work is refused rather than using that file; history is still readable.

No restart is needed for role edits.
Check each purpose on the plan card before approval.
Changing a role default invalidates a pending plan’s binding; revalidate it.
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

### Test-first delivery

Normally one Engineer keeps the same Pi session, tools and working directory for the change.
A working-copy agreement never needs a separate planner.
For isolated work a `parallel` hint or a configured planning model requests a readonly dependency plan.
A shared foundation lands in the integration worktree before its consumers start.
Each independent Engineer sees the integrated code, a short summary and the actual diffstat of its prerequisites.
Tests and fixtures already fixed in that checkout cannot be changed again.
Use separate test files for independent tasks; keep work that needs the same test file together.

For new behavior, the Engineer adds or extends tests, then reports the changed test files before editing product code.
Cadence checks that only tests and fixtures changed and rejects newly added focus or skip markers.
It runs the approved test command, records the failure without committing it, then freezes test and fixture bytes.
The baseline is labeled as expected while preserving the real exit status.
The Engineer implements the change, reviews it and updates relevant documents before reporting completion.
The owner checks the frozen files and runner inputs, runs the tests again and requires all repository checks, including heavy gates, to pass.
The service checks existing managed project knowledge for blocking issues; no separate maintenance turn is required.
After the original worker closes, Cadence checks that the result is still the candidate that passed.
Replaying on a changed branch or combining deliveries requires fresh checks on the new tip.

#### Continue a retained local delivery

If an Engineer finds a defect in a frozen test, it can report the problem, evidence and exact proposed corrections instead of changing the test or distorting the product to satisfy it.
The original run stops and keeps its outcome, worktree and diagnostic files.
It is never unlocked or restarted.

Ask Cadence in the original project folder to **prepare a continuation plan**.
In the browser, **Draft a continuation request** only fills the composer; review it and press Send.
You can ask for a summary of the retained changes and any proposed test correction before requesting a plan.
By default the plan includes the saved suggestion, if any.
To decline it, ask to **keep the original frozen tests unchanged**, or request different exact replacements.
The new agreement identifies its source, starting commit, files (including deletions), frozen inputs and whether they will be restored unchanged or with specific replacements.
Read the changes before approving: a failing command does not prove that the assertions still cover the same requirements.
For an older failure without a proposed fix, provide the exact old and new text and the reason if the retained evidence does not establish them.
A suggestion that cannot be applied exactly is not saved as a default.
The blocker and the retained work are still recorded.
No approval permits arbitrary edits to frozen tests.
The owner keeps the original choices, outcomes, setup and checks.
Additional checks can be included, not substitutions or waivers.
A new check cannot use a runner file or package script modified by the retained work.
If a check uses package scripts, any `package.json` it reads must contain a JSON object.

Start only the new agreement.
In one fresh isolated worktree the owner runs setup, restores the tests and fixtures with only the approved corrections, and for behavior requires a new failing baseline **without** the preserved implementation.
Only then does it restore the remaining work, start the Engineer with the inputs protected, run normal verification and attempt delivery to the current branch tip.
If preparation fails, the original worktree remains intact.
A later eligible failure can itself be continued with fresh approval.

This requires a settled failed or canceled single-Engineer local delivery with an unmerged retained integration, valid ownership evidence and an intact acceptance baseline.
It is unavailable for working-copy edits, parallel assignments, an explicit planning model, unknown outcomes, changed protected inputs, or an unprovable base.
A retained worktree may still be available for diagnosis even when its changes are too large to restore or replace a file with a directory or vice versa.
For behavior work, a changed test or fixture outside the frozen set prevents continuation: the owner cannot treat it as part of the witnessed baseline or restore it later as product code.
For command and preservation work, tests and fixtures can be restored with other files unless they are protected runner inputs.
For older runs without a recorded replay parent, the actual and recorded HEAD must still be the original target commit.
The owner never guesses a base or reuses an earlier approval.

#### Test command configuration

For example, a Python project can set `"testFile": ["python3", "-m", "pytest", "{file}"]` in `.cadence/config.json`.
Use a fixed executable and separate arguments, not a shell string.
`{file}` and `{dir}` are relative to the project execution directory; `{stem}` is the filename without its last extension.
The service displays this template before approval and never discovers a different command during revalidation.
Each reported test file must first fail and later pass with the same command.
If your repository uses multiple test configurations, use a project-owned entry such as `["node", "scripts/test-file.mjs", "{file}"]` and list any indirectly loaded configuration in `runnerInputs`.
Have the entry select the exact file and exit 126 with a diagnostic if it cannot run that file.
List repository files it loads in `runnerInputs`; installed entries under a linked `node_modules` are accepted only through the owner's confirmed link.
For per-file tests, exits 126, 127 and 9009 stop the workflow as an unavailable command, not an expected failure or a request to repair the product.
Without a template Cadence needs approved fast checks: at least one must fail before implementation and all must pass afterward.
Choose commands that actually exercise the requested behavior and work in a fresh worktree.
This witnesses command results and fixed file bytes, not individual assertions: Cadence does not interpret framework reports.
Document or build work can instead rely on approved commands alone.
Only the explicit `baselineChecks` run as preconditions after setup.
These must pass before editing.
Any `preserve` outcome, even alongside new behavior, requires a precondition that checks existing behavior.
List a gate in both places if it must pass both before and after the work.
The owner refuses a missing precondition or a behavior plan with neither a test template nor a fast check before publication.
Older proposals with different execution terms remain readable; publish a new agreement rather than reusing their approval.

Settled check failures go back to the same Engineer with actual evidence.
For check failures, the service prioritizes blocking diagnostics over passing logs and unrelated suggestions when preparing the worker's excerpt.
Warnings remain relevant when they are the only failure signal or the check treats them as errors.
The recorded check result and exit status stay available in step details; filtering does not waive a check or rerun a command.

Earlier agreements, named cases, reviewer verdicts and ledgers remain available as historical records.
You can inspect a retired agreement but cannot revalidate or start it; a new delivery requires a new agreement and explicit approval.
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
A baseline requires exit 1 and `failed` status with at least one failed test in **each** file.
The sole zero-test exception is an identified, not-yet-implemented local import (`failureKind: "missing-local-module"` with all three counts zero).
An unavailable adapter should exit 126.
Missing reports, contradictory counts, filters that leave a module empty and configuration errors do not establish an expected failure.
The adapter is trusted project code, not a sandbox; the nonce identifies the invocation, not the author.

## Execution and delivery

The plan chooses one delivery policy:

- **Local merge:** requires an existing Git branch and configured commit identity.
  After approval, each delivery creates its own `cadence/<goal>-<run-id>` branch and one stable worktree; mode entry and research create neither.
  Assignments that neither depend on one another nor write the same file run side by side, each in a temporary worktree beside it (up to 4 concurrent assignments by default).
  Approved changes from independent worktrees are integrated into the stable candidate.
  The target is the current local branch displayed in the agreement, not necessarily `main`; the conversation stays in its original directory.
  The agreement binds that branch, not a commit of it: the run starts from the branch's head when it is admitted, and another delivery landing in the meantime does not make a plan you have not approved yet go stale.
  The owner commits only declared file changes, runs fixed tests and real repository checks, then moves the target branch to that exact commit.
  Local task commits and moving the target branch are included in the plan approval.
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
After an owner restart, an unfinished run is shown as `unknown` with its retained worktrees; it is never resumed.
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
An agreement that leaves `build` out is bound to that declaration when it is published, and the plan card shows the commands for approval with the rest; `build: []` declares none, and an explicit list replaces it.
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
A subagent keeps retrying far longer than an interactive session does (12 retries, about half an hour of backoff, unless you turned Pi's retries off), and the retry line shows what the provider said.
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

## Waiting for an unstable provider

The WebUI shows the retry number and scheduled delay when a model stream breaks, then shows when the replacement request is in progress.
There is no need to send the same message again while recovery is active.
Refreshing or leaving the page only detaches; return to observe the same accepted turn, or use its existing Stop/Cancel control.
Automatic recovery resends only the failed model request: it does not repeat completed tool operations, renew approval, switch models or replay work after a service restart.
A failed partial answer stays in history and is not presented as a complete reply.
Waiting, requests and tool work stay in the same SDK session without a total runtime deadline.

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

An explicit native mode entry, current user Send or browser plan-validation action may start or reuse its local project owner on demand.
It does not install a system service, enable boot startup, select another account's credentials or expose a public listener.
Pi says once which command stops an owner it started; when Pi runs on Bun, Node must be on `PATH`.
An existing owner/configuration is reused, not silently replaced after a connection failure.
System-service installation and remote access remain separate explicit operations described in [Service management](service-management.md) and [Remote access](remote-access.md).

`/cadence-history [run-id]` provides readonly diagnostics without model calls or service startup; see [History and diagnostics](history.md).
The WebUI uses the same execution engine with a separate, context-bound browser confirmation path.
Expand a workflow in the conversation, then choose **Open workflow details**.
Read from the top, load **Earlier workflow steps**, or choose **Go to active step**.
Expand a step to see its preview and request its recorded result separately.
Models, execution context, Git delivery and runtime diagnostics have their own disclosures.
Choose **Open subagent context** on a step, or select a child directly in **Subagents**.
A live transcript follows new activity until you scroll up; a settled one opens at the top.
Use **Earlier agent activity** to inspect an archived page while the latest page continues to refresh, and **Latest messages** to return.
Tool arguments and output are bounded, redacted previews, not a complete command log.
Older pages can expire; the separate step result remains available.
A crash can leave the most recent previews unsaved.
Go back to the execution and then the conversation, or directly back to your starting view.
On mobile use the top bar.
Active workflows are listed at the top of **Conversation history** with **Cancel workflow — request stop**; this includes native-started workflows, and an unavailable observation is not proof of no work.
The old task creation/Save/Start/check/human-Review controls are retired on both clients and refused by the service.
Existing task records remain readonly; they are not converted into workflows.
Existing browser conversations enter the new mode only on explicit Send/activation; old tasks are not converted into workflows.
Approval grants are neither stored in the browser nor restored after restart.
Losing a response only observes its original command/run identity; it never retries execution.
Exit does not stop accepted work, and **Cancel workflow — request stop** remains independent of conversation mode.
There is no generic browser shell/PTY, service management/recovery or checkpoint pause/resume feature.
Conversation response completion is distinct from workflow completion; read the workflow's line and view for actual delivery/check outcomes.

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
In the browser, you can return to the branch containing the published design in its original session file and submit it even after an intervening discussion, provided the card has not been replaced.
If another branch has its own plan, replying “use your recommendations” there discusses that plan; it does not bring back the other branch’s questions.
Even when no research was needed, a plan cannot become the design card’s result unless Cadence can verify where those questions were published.
If the filesystem does not provide a file creation time, the browser owner keeps the original file open for that design.
Submit it before the owner restarts.
In Pi, you can return to the original design reply in `/tree` after discussing it, or reopen the original session file where you left it, and submit the saved design.
Renaming the session, labeling the reply or changing the thinking level does not prevent you from returning to that reply.
Without a file creation time, return to the reply while the same Pi session is open.
With `--no-session`, you can leave the reply in `/tree` and return to it even after `/reload` in the same Pi session.
If the browser continued on another branch, reopening follows that branch.
On either surface, an imported or replacement file can show the same choices, but submitting them there neither inherits nor uses up the original file's answers.
You still submit the design yourself; restoring it neither sends a message nor approves a plan.
An ordinary follow-up, a different branch or a replacement design does not inherit evidence just because an older card or investigation is visible.
If an unrelated goal produces its own plan, use **Start implementation** on that plan’s card.
Starting it does not consume the earlier design’s unused research.
Cadence does not search old chats for similar goals.
Publishing a plan is not approval; later validation keeps the plan's recorded references.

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
Readonly roles do not load third-party extensions; the Engineer keeps one set of tools across the baseline and completion reports.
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
