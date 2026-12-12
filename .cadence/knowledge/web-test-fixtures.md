# Web test fixtures

## Mocked service boundaries

### A mocked model catalog's version must carry UUID v4 identities

`sendCommand` decodes the captured command with the catalog's `ChoiceVersion`, and `decodeChoiceVersion` runs `decodeId` (UUID v4) on `epoch` and `catalogId`; a non-UUID fixture such as `fixture` is refused as `The message was not sent (invalid)` and the transport's command mock is never called.

Anchors: `test/web/workspace-states.test.tsx#modeToggle`, `web/src/client/conversation-send.ts#sendCommand`, `src/service/contracts/models.ts#decodeChoiceVersion`

## Headless React roots

### A headless `createRoot` in the node-environment web tests inspects trees instead of rendering host elements

The container is an `EventTarget` with `nodeType`, `tagName` and a bare `EventTarget` as `ownerDocument`, so a component is called as a function inside a `Probe` that returns `null` and its element is read from the captured tree; call a hook-using component on every `Probe` render or React reports a changed hook count, judge focus effects by recorded `focus` calls, because react-dom's commit also reads `document.activeElement`.

Anchors: `test/web/file-manager.test.tsx#headlessRoot`, `test/web/file-manager.test.tsx#layerHarness`, `test/web/workspace-layout.test.tsx#centreOf`

### A headless Web test stubs `window` and `document`, with one URL under both `location` names

react-dom's commit and `root.unmount()` need a `window` stub (`location`, `HTMLIFrameElement`), and a `LocaleProvider` needs `document` (`documentElement`, `title`) for the effect that writes `document.title`; `project-route.ts` reads the bare `location` global as well as `window.location`, so one URL stub must sit under both names, carrying the `reload` spy a refused sign-in calls.

Anchors: `test/web/statusbar.test.tsx#commitConnection`, `test/web/entry-recovery.test.tsx`
