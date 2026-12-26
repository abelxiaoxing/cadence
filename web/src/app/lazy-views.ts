/** Shared lazy entry definitions for `assets/legacy-history.js` and
 * `assets/overlays.js` so `App`, `AppInspector` and `Workbench` reuse the same
 * loaded module cache and SSR tests can preload on demand. */
import { lazyComponent } from "../layout/lazy-component";

export const LazyDiffView = lazyComponent(() =>
  import("../components/review/DiffView").then((m) => m.DiffView),
);
export const LazyAppHistoryContent = lazyComponent(() =>
  import("./AppHistoryContent").then((m) => m.AppHistoryContent),
);
export const LazyAppToolbar = lazyComponent(() =>
  import("./AppToolbar").then((m) => m.AppToolbar),
);
export const LazySearchBar = lazyComponent(() =>
  import("../components/history/SearchBar").then((m) => m.SearchBar),
);
export const LazyGlobalSearchModal = lazyComponent(() =>
  import("../components/history/GlobalSearchModal").then(
    (m) => m.GlobalSearchModal,
  ),
);
export const LazyExportDialog = lazyComponent(() =>
  import("../components/history/ExportDialog").then((m) => m.ExportDialog),
);
export const LazyInspectorPanel = lazyComponent(() =>
  import("../components/workspace/InspectorPanel").then(
    (m) => m.InspectorPanel,
  ),
);

export const LazyCommandPalette = lazyComponent(() =>
  import("../components/workspace/CommandPalette").then(
    (m) => m.CommandPalette,
  ),
);
export const LazyFilePreviewLayer = lazyComponent(() =>
  import("../components/workspace/files/FilePreviewLayer").then(
    (m) => m.FilePreviewLayer,
  ),
);
export const LazyProjectPicker = lazyComponent(() =>
  import("../components/workspace/ProjectPicker").then((m) => m.ProjectPicker),
);
export const LazyServiceDialog = lazyComponent(() =>
  import("../components/workspace/ServiceDialog").then((m) => m.ServiceDialog),
);
export const LazyWorkflowCard = lazyComponent(() =>
  import("../components/workspace/WorkflowAgentView").then(
    (m) => m.WorkflowCard,
  ),
);
export const LazyWorkflowAgentView = lazyComponent(() =>
  import("../components/workspace/WorkflowAgentView").then(
    (m) => m.WorkflowAgentView,
  ),
);
