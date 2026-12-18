# Web test fixtures

## Mocked service boundaries

### A mocked model catalog's version must carry UUID v4 identities

`sendCommand` decodes the captured command with the catalog's `ChoiceVersion`, and `decodeChoiceVersion` runs `decodeId` (UUID v4) on `epoch` and `catalogId`; a non-UUID fixture such as `fixture` is refused as `The message was not sent (invalid)` and the transport's command mock is never called.

Anchors: `test/web/workspace-states.test.tsx#modeToggle`, `web/src/client/conversation-send.ts#sendCommand`, `src/service/contracts/models.ts#decodeChoiceVersion`

## Headless React roots

### A headless `createRoot` in the node-environment web tests inspects trees instead of rendering host elements

The container is an `EventTarget` with `nodeType`, `tagName` and a bare `EventTarget` as `ownerDocument`, so a component is called as a function inside a `Probe` that returns `null` and its element is read from the captured tree; call a hook-using component on every `Probe` render or React reports a changed hook count, judge focus effects by recorded `focus` calls, because react-dom's commit also reads `document.activeElement`.

Anchors: `test/web/file-manager.test.tsx#headlessRoot`, `test/web/file-manager.test.tsx#layerHarness`, `test/web/workspace-layout.test.tsx#centreOf`

### Count interaction work on a mounted host, not elapsed test time

The chat fixture mounts React with controlled geometry and animation frames.
Its inspection helpers bypass the transcript query counter; projection probes are armed before mount and reset after layout settles.
For keyboard input, dispatch `focusin` and `focusout` around the edit.
A repeated plain Enter is the positive control for composing Enter.
The host does not insert clipboard text: set the selection and dispatch `input`, then check the rendered value and stored draft.
These tests measure work and behavior, not browser latency or frame rate.

Anchors: `test/web/chat-interaction-work.test.tsx#workspace`, `test/web/chat-interaction-work.test.tsx#projections`, `web/src/components/workspace/ChatComposer.tsx#onKeyDown`

### Reproducing the interaction work comparison

Run `node_modules/.bin/vitest run --config web/vitest.config.ts --reporter=verbose --silent=false test/web/chat-interaction-work.test.tsx test/web/stale-banner.test.tsx test/web/conversation-history.test.tsx` for the counters.
Compare identical tests before and after; JSX counts construction, not DOM mutations.
For 20 edits, scrollHeight reads/height writes fell from 20/40 to 0/0 at fixed height and 20/0 at the automatic minimum.
Recounts of a folded 100,000-character body fell from 40 to 0.
Ten crossings of 330 questions rebuilt 0 lists and 0 buttons instead of 10 and 3,300.

Anchors: `test/web/chat-interaction-work.test.tsx#workspace`, `test/web/chat-interaction-work.test.tsx#projections`

### Stream and navigation counters

Five body updates with real readers, sidebar and files panel (with or without a workflow) took agent reports/history groupings/file row JSX from 5/5/15 to 0/0/0.
Without advancing polls, three repeated history clicks (latest or pinned) took head reads/turn reads/content gaps from 3/3/3 to 0/0/0.
A duplicate click during refresh took head reads/cancellations from 2/1 to 1/0.
Across three title changes a slow append took older reads/cancellations from 4/3 to 1/0.
After a cursor move and persistent failure, older requests fell from 4 to 1 while all three head polls remained.

Anchors: `test/web/chat-interaction-work.test.tsx#body-only live reads`, `test/web/stale-banner.test.tsx#openedChat`, `test/web/conversation-history.test.tsx#history`

### A headless Web test stubs `window` and `document`, with one URL under both `location` names

react-dom's commit and `root.unmount()` need a `window` stub (`location`, `HTMLIFrameElement`), and a `LocaleProvider` needs `document` (`documentElement`, `title`) for the effect that writes `document.title`; `project-route.ts` reads the bare `location` global as well as `window.location`, so one URL stub must sit under both names, carrying the `reload` spy a refused sign-in calls.

Anchors: `test/web/statusbar.test.tsx#commitConnection`, `test/web/entry-recovery.test.tsx`

## Prism shader replay

### Count the beam loop separately from WebGL draw time

Run `node_modules/.bin/vitest run --config web/vitest.config.ts --reporter=verbose --silent=false test/web/prism-` for source counts, not GPU instructions or FPS.
`replay` runs the shipped GLSL and a frozen reference with JS math; adapt vector syntax in the test, not the reference.
On six 1/60 s steps (32 × 18 samples, 1280 × 720), dark rotation went from 16,858 to 15,765 `atan` calls and from 337,160 to 299,535 beam Gaussians.
Keep faint tails in order and the dark mix for rounding parity.
Compare WebGL pixels immediately after drawing identical frames; time warmed, alternating draws without readback.

Anchors: `web/src/optics/prism-shader.ts#evalOpticalStage`, `web/src/optics/prism-math.ts#projectRefractedBeams`, `test/web/prism-beams.test.tsx#replay`, `test/web/prism-stage.test.tsx`

### Shared workflow reads and rendering work

Mount the conversation subscription and full execution reader against the same controlled client.
Hold the first request, advance the clock, deliver cloned pages, replace one same-length body, settle and release.
Count calls by request kind; the safety roster and historical pages are separate.
Measure Markdown mounts and JSX construction independently of elapsed labels.
These counts are not display latency.

Anchors: `test/web/chat-interaction-work.test.tsx#longRun`, `web/src/client/workflow-observation.ts#watchRun`, `web/src/components/workspace/workflow/WorkflowLine.tsx#ElapsedClock`
