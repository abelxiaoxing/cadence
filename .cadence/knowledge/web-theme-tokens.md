# Web theme tokens and timeline palette

## Source checks and shipped styles

### Passing source contrast checks does not prove a rule ships

`rootTokens` reads two-space `:root` declarations from `SHEETS`, including the `--tl-*` palette in `optical-tokens.css`; the design-input border test also checks canonical `cadence.css` because a source sheet can pass without being imported.

Anchors: `test/web/workspace-style-checks.ts#rootTokens`, `web/src/optical-tokens.css#--tl-input`, `test/web/theme-shipped.test.tsx#ships the design input's resting border in the canonical browser stylesheet`, `web/src/components/workspace/design.css#.design-custom textarea:not(:focus)`

### Built-bundle cases need web/dist, so they live apart from the source-sheet cases

`test/web/theme-shipped.test.tsx` reads `web/dist/assets/cadence.css`, which only `node scripts/build-web.mjs` writes (gitignored, absent in a fresh worktree).
A targeted `vitest run --config web/vitest.config.ts <files>` does not build, so a shipped case there fails with ENOENT, asserting nothing.
Keep source-sheet cases in `test/web/theme.test.tsx`, shipped ones in `test/web/theme-shipped.test.tsx`, each calling `expectWorkspaceReadingSizes`; `bun run verify` runs that file after "web build".
After a stylesheet change, run it against a real build.

Anchors: `test/web/theme-shipped.test.tsx#browserStylesheet`, `test/web/theme.test.tsx#workspace sheets: workspace reading sizes reach component, compact and inherited text`, `test/web/workspace-style-checks.ts#expectWorkspaceReadingSizes`, `scripts/verify.mjs#web build`

### Contrast depends on every painted surface

A selected reasoning level sits on the selected model card, not directly on the menu.
Compose menu, card and button fills before measuring the label, including the opaque menu fallback.
Check action glyphs against the actual fill, including Stop's translucent resting and hover tints.
Agent labels use their context fill; timeline graphics and text have different contrast thresholds.
Keep browser theme metadata, PWA launch colors and prism base colors aligned with `--bg-canvas`.
Workspace font roles must reach the elements that render status text, including right-inspector error and truncation paragraphs and the centre preview layer's notes on `var(--bg)`, in source and canonical CSS.

Anchors: `web/src/styles/composer.css#.model-item.current`, `web/src/styles/layout.css#.workbench-right-body .inspector-note`, `web/src/styles/files.css#.file-preview-layer .inspector-note`, `test/web/theme.test.tsx#pressed level`

### A timeline swatch must override both the vendor border and fill

The pinned `.vis-item` supplies its own blue border and background, so a lane sets both and the per-tool rule overrides both lane colours before the error override.

Anchors: `web/build-vis-style.ts#extractVisStyles`, `web/src/timeline/timeline.css#.rtr-tlbody .vis-item.rtr-tc`, `web/src/timeline/timeline-client.ts#toolClass`

### The mode toggle's base and disabled declarations are pinned by the capsule contrast test

The capsule readability test reads the base `.mode-toggle` `background: transparent` and `.mode-toggle:disabled` `opacity: 1` from the stylesheet source and asserts both, so a restyle that drops or changes either declaration fails it.

Anchors: `test/web/theme.test.tsx#keeps the disabled mode label, model and placeholder readable on the input capsule`, `web/src/styles/composer.css#.mode-toggle:disabled`

### An exact .toBe() on a multi-line declaration keeps the space after the opening paren

`declaration()` stores each value with its whitespace runs collapsed to one space, so a rule written across lines — the folder-setup `radial-gradient(` — reads back as `radial-gradient( ellipse …` with a space after `(` and before `)`; verify the normalized string with postcss before asserting an exact match.

Anchors: `test/web/workspace-style-checks.ts#declaration`, `test/web/theme.test.tsx#gives the no-project welcome a soft brand glow and a glass card`, `web/src/styles/shell.css#.folder-setup .chat-messages`

## Centre column stacking

### The centre preview layer must stay above the transcript's floating parts and below the drawers

`.file-preview-layer` (`--z-file-preview`: 18) covers the question rail (`--z-question-rail`: 15) and jump status (`--z-jump-status`: 16) of the chat it replaces, while the drawer scrim (`--z-drawer-scrim`: 19) and inspector drawer (`--z-drawer`: 20) stay over it so a narrow window's file tree remains clickable.
Global layer tokens (`--z-*`) live in `optical-tokens.css` and are asserted per stacking context via `ruleValue` in `workspace-layout.test.tsx`; local intra-component stacking indices (`-1`, `1..6`) stay literal.

Anchors: `web/src/optical-tokens.css#--z-file-preview`, `web/src/styles/files.css#.file-preview-layer`, `web/src/styles/transcript-rail.css#.qn-rail`, `web/src/styles/transcript.css#.chat-jump-status`, `test/web/workspace-layout.test.tsx#global z-index tokens preserve monotone stacking order within each stacking context`

### Inline decisions and scrolling records

While answering, the dock shares one inset but anchors the glass backing to the form's grid row only.
The solid question card scrolls within the visual viewport, reserving a track for its sticky toggle.
Only the collapsed title elides text.
Keep the selected tint, recommendation badge and keyboard outline independent in both schemes.
Trace labels retain the flat keyed heads; a disclosure does not add a filtered card over the focus target.

Anchors: `web/src/styles/composer.css#.composer-dock:has(> .design-card[data-choices])`, `web/src/components/workspace/design.css#.design-toggle`, `test/web/theme.test.tsx#keeps design choices on their own row`, `web/src/components/workspace/design.css#.design-card[data-choices]`, `web/src/layout/use-mobile-viewport.ts#useMobileViewport`, `test/web/trace-reading.test.tsx`
