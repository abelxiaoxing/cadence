# History and diagnostics

Cadence has one engineering execution path: enter `/cadence`, align requirements (using optional design choices when needed) and let the persistent owner verify and deliver the result.
History is evidence, not a second task manager or renewed execution consent.

## Current workflows

- In the conversation, select a workflow's line to open its steps: test baselines, executed checks, quality cleanup, delivery and failures.
  **Open subagent context** shows the retained transcript; **Read retained step result** reads the retained result rather than its clipped status preview.
- A delivery's view lists the agreement's assignments with each one's state (queued, running, completed, failed), its steps, and its own worktree when it ran beside others.
  While assignments run side by side, the line in the conversation counts them by state instead of naming steps.
- A delivery links fixed acceptance cases to approved outcomes, executed checks and the verified candidate.
  One runner process may cover several named cases.
  Earlier deliveries could record a deviation when they could not meet an acceptance item or decision as written.
  The completed line then says "delivered with N deviations", and the view leads with each one: what could not be met, why, what was delivered instead and which declared checks it set aside.
  A check set aside this way ran and failed; it is labelled as set aside, never as passed.
- A workflow belongs to the conversation that started it, in the browser or in the terminal, and its line stays after the turn it started in.
  An active workflow is also listed under **Running conversations** in the browser sidebar.
- In a trusted Pi terminal, `/cadence-history` lists workflows without asking a model.
  The listing is paged in ID order, not chronological order; larger histories show scan progress first, and **Continue scanning** resumes it.
  An expired scan requires a fresh observation, and an unreadable record stays visibly unavailable; nothing is deleted, repaired or resumed.
  `/cadence-history <run-id>` opens one exact run directly.
  Use **Full result** or **Subagent transcript** for step evidence, and the arrow/page/Home/End keys to read long text.

The native history command only attaches to an already-running project owner; it never starts a service, selects a model, approves work, executes tools or cancels a run.
It remains usable without a selected model.
If no owner is available, use the explicit service commands in [Service management](service-management.md).
Known omitted or truncated source content is still omitted or truncated; viewing a full retained result cannot recreate unrecorded data.
Historical Agent reviews retain their recorded verdict and are labelled automatic.

## Shared conversation history

Browser conversations are the project's Pi sessions, the same files `pi -r` and `/resume` list in the terminal.
The browser sidebar lists sessions started in either place, newest first, and labels where each one started.
Each row there offers **Rename** and **Archive**.
A rename is recorded in the session as the terminal's `/name` records it, so both places show the name; an emptied name titles the conversation by its first message again.
An archived conversation is left out of that list; archiving only hides it there, and its session file stays where Pi keeps it, so `pi -r` still lists it.
The archive button beside **Conversation history** shows the archived conversations, each with **Unarchive**; an archived conversation still opens from there or by its link, where its header says it is archived.
Rename and archive need the project's execution service running: while it is stopped the actions are shown disabled, and the next message you send starts it.
A conversation can be continued from either side: open it in the browser, or run `/resume` (or `pi --session <id>`) in the terminal.
Sessions from the selected checkout and its conversation directories are listed, and only those of the account the service runs as.

Pi keeps a session as a tree.
When a message continues an earlier point, the session forks a new path instead of losing anything:

- In the browser, **Continue from here** under an earlier reply makes the next message start a new path after that turn, and **Edit and resend** under one of your messages puts it back in the composer (with its images) so the rewritten message starts a new path beside it.
  The later turns stay visible but dimmed, a strip above the composer says what is being rewritten and has **Cancel**, and only the conversation is rewound: files on disk are not changed.
- Where a message has several versions, `‹ 2/3 ›` beside it steps between their paths.
- The **Tree** tab of the right panel (the path count in the conversation header opens it) shows the conversation tree; choose a line to read that path, and **Show the latest** to follow the newest again.
  The address keeps the path shown, so a refresh returns to it.
- In the terminal, `/tree` shows the same tree.

A terminal holds its own copy of an open session.
If the browser continues it meanwhile, the terminal says so; run `/resume` and choose the session again to see those messages.
A message sent in the terminal first starts a new path from where the terminal is.

Sessions are stored as Pi writes them, including tool output; the browser redacts the service's credentials from what it shows.
Old Cadence conversations from before the shared Pi-session store are no longer supported.
There is no import or migration command: start a new conversation.
Existing files are preserved, not deleted or reset; their IDs cannot be silently reused for empty sessions.
This does not retire ordinary Pi session history.

## Existing task archives

The old `/cadence-inspect` interface and browser **Legacy task** creation route are removed.
Old create, Save, Generate, Start, check and human-Review requests are refused by the service, including from stale clients.
There is no feature flag to re-enable them.

Existing task summaries, private history and stored task-to-conversation links are preserved without migration, reset or cleanup.
Navigation back to the unsupported old conversations is removed.
Use **Retained task history** in `/cadence-history`, or select a retained task in the browser:

- Read recorded plans, runs, children, checks, changes and human Review evidence.
- Search the selected task/run/child scope with exact, case-sensitive literal search.
- Export that scope as Markdown or NDJSON.
  Native export requires an explicitly confirmed new destination and verifies the complete stream, digest, trailer and EOF.
  A browser download request alone is not proof that the download completed.

These task search/export formats do not apply to the separate workflow store; current workflows provide retained run/step results and transcripts instead.
A historical record cannot restart work or confer approval.

## Cancellation and uncertain outcomes

Leaving history, switching conversations/projects or closing a client only detaches.
For current work, use the conversation's explicit Cancel workflow action or ask Cadence to cancel in Pi.
Archived task IDs are not current process handles and cannot be canceled through the retired task API.
Orderly Stop of the exact running owner remains available separately; an older running owner must be stopped before switching implementations.
No history read clears locks, repairs uncertain state, retries execution or infers that missing observations mean work has stopped.
