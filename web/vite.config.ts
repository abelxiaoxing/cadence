/* Adapted pi-web-ui Vite configuration; MIT (c) 2026 xing-shuyin.
 * Fixed local outputs; the builder independently audits names, bodies and closure. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { woff2OnlyKatexFonts } from "./build-katex-fonts.ts";
import { localVisStyles } from "./build-vis-style.ts";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  // Worktree development may explicitly reuse installed dependencies via links.
  // Keep the audited logical module IDs; the notice audit still checks every byte.
  resolve: { preserveSymlinks: true },
  publicDir: false,
  envDir: false,
  plugins: [
    woff2OnlyKatexFonts(),
    react(),
    localVisStyles(),
    {
      name: "cadence-startup-recovery",
      apply: "build",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "assets/start.js",
          source: readFileSync(
            new URL("./src/start.js", import.meta.url),
            "utf8",
          ),
        });
        for (const file of [
          "app.webmanifest",
          "icon.svg",
          "icon-192.png",
          "icon-512.png",
          "icon-maskable-512.png",
          "apple-touch-icon.png",
        ]) {
          this.emitFile({
            type: "asset",
            fileName: `assets/${file}`,
            source: readFileSync(new URL(`./src/pwa/${file}`, import.meta.url)),
          });
        }
      },
      transformIndexHtml: {
        order: "post",
        handler: () => [
          {
            tag: "script",
            attrs: { src: "/assets/start.js" },
            injectTo: "head-prepend" as const,
          },
          {
            tag: "link",
            attrs: {
              rel: "manifest",
              href: "/assets/app.webmanifest",
            },
            injectTo: "head" as const,
          },
          {
            tag: "link",
            attrs: {
              rel: "icon",
              type: "image/svg+xml",
              href: "/assets/icon.svg",
            },
            injectTo: "head" as const,
          },
          {
            tag: "link",
            attrs: {
              rel: "apple-touch-icon",
              href: "/assets/apple-touch-icon.png",
            },
            injectTo: "head" as const,
          },
        ],
      },
    },
  ],
  build: {
    target: "es2022",
    outDir: "dist",
    emptyOutDir: false,
    sourcemap: false,
    assetsInlineLimit: 0,
    cssCodeSplit: false,
    rollupOptions: {
      output: {
        entryFileNames: "assets/cadence.js",
        chunkFileNames: "assets/[name].js",
        assetFileNames: (asset) =>
          asset.names.some((name) => name.endsWith(".css"))
            ? "assets/cadence.css"
            : "assets/[name][extname]",
        codeSplitting: {
          groups: [
            {
              name: "react",
              priority: 40,
              includeDependenciesRecursively: false,
              test: (id) =>
                !id.endsWith(".css") &&
                /(?:node_modules[\\/](?:react|react-dom|scheduler|react-icons)[\\/]|(?:^|[\\/])src[\\/](?:image-content\.ts|service-contract\.ts|worker-public\.ts|service[\\/]contracts[\\/])|web[\\/]src[\\/](?:i18n[\\/]|client[\\/]build-identity\.ts$))/.test(
                  id,
                ),
            },
            {
              name: "katex",
              priority: 30,
              includeDependenciesRecursively: false,
              test: (id) =>
                !id.endsWith(".css") &&
                /(?:web[\\/]src[\\/]rich[\\/]katex-plugin\.ts$|node_modules[\\/](?:katex|rehype-katex|hast-util-from-html-isomorphic|hast-util-from-dom|hast-util-to-text|hast-util-is-element|hast-util-parse-selector|hastscript|web-namespaces|unist-util-find-after)[\\/])/.test(
                  id,
                ),
            },
            {
              name: "highlight-extra",
              priority: 30,
              test: /(?:web[\\/]src[\\/]rich[\\/]highlight-extra\.ts|node_modules[\\/]highlight\.js[\\/](?:es|lib)[\\/]languages[\\/](?:c|cpp|csharp|graphql|java|kotlin|less|lua|perl|php|r|ruby|scss|sql|swift)\.js)$/,
            },
            {
              name: "markdown",
              priority: 25,
              test: (id) =>
                !id.endsWith(".css") &&
                /(?:web[\\/]src[\\/](?:rich[\\/](?:code-highlight|code-lines|math-katex|remark-backslash-math|use-copy-feedback)\.ts$|components[\\/]rich[\\/](?:CopyButton|Markdown)\.tsx$|layout[\\/]toasts\.ts$)|node_modules[\\/](?:react-markdown|remark-gfm|remark-math|highlight\.js)[\\/])/.test(
                  id,
                ),
            },
            {
              name: "prism",
              priority: 20,
              includeDependenciesRecursively: false,
              test: /web[\\/]src[\\/]optics[\\/](?:PrismEngine\.ts|prism-shader\.ts|prism-math\.ts)$/,
            },
            {
              name: "legacy-history",
              priority: 20,
              includeDependenciesRecursively: false,
              test: /web[\\/]src[\\/](?:app[\\/](?:AppHistoryContent|AppToolbar)\.tsx|components[\\/]workspace[\\/](?:InspectorPanel|RunSummary)\.tsx|components[\\/]history[\\/](?:ContentExplorer|DetailPane|EntityPane|ExportDialog|GlobalSearchModal|GraphPane|LocalSearchBar|RunBrowser|SearchBar)\.tsx|components[\\/]review[\\/].*\.tsx|components[\\/]transcript[\\/](?:Message|MessageList|ToolCallBlock)\.tsx|history[\\/](?:download-export|search-page|search-request|search-summary)\.ts|review[\\/]preview-toc\.ts|rich[\\/]text-lines\.ts|timeline[\\/](?:TimelineView\.tsx|timeline-adapter\.ts|vis-style\.ts))$/,
            },
            {
              name: "overlays",
              priority: 20,
              includeDependenciesRecursively: false,
              test: /web[\\/]src[\\/](?:client[\\/]maintenance-observation\.ts|components[\\/]workspace[\\/](?:CommandPalette|ProjectPicker|RetainedStepResult|ServiceDialog|WorkflowAgentView)\.tsx|components[\\/]workspace[\\/]files[\\/](?:FilePreviewLayer|FilePreview|FilePreviewText)\.tsx|components[\\/]workspace[\\/]workflow[\\/]WorkflowCard\.tsx)$/,
            },
            {
              name: "vis-timeline",
              priority: 20,
              test: /node_modules[\\/]vis-timeline[\\/]/,
            },
          ],
        },
      },
    },
  },
});
