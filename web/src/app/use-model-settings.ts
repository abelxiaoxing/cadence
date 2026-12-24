/** Thin shell hook for Cadence's model & role settings dialog and favorite
 * model list (keeps App.tsx free of settings state and preserves memo stability). */
import { useCallback, useEffect, useState } from "react";
import type { ServiceClient } from "../../../src/service-client.ts";
import { readWorkbenchSettings } from "../client/model-preview";

const EMPTY_FAVORITES: readonly string[] = Object.freeze([]);

export function useModelSettings({
  client,
  actionsReady,
  canUseWorkbench,
  epoch,
}: {
  client: ServiceClient;
  actionsReady: boolean;
  canUseWorkbench: boolean;
  epoch: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [favoriteModels, setFavoriteModels] =
    useState<readonly string[]>(EMPTY_FAVORITES);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    void revision;
    if (!actionsReady && !canUseWorkbench) {
      setFavoriteModels(EMPTY_FAVORITES);
      return;
    }
    const abort = new AbortController();
    if (actionsReady && epoch) {
      void client
        .workbenchRead({ kind: "workflow-role-settings" }, abort.signal)
        .then((reply) => {
          if (abort.signal.aborted) return;
          if (
            reply.kind === "ok" &&
            reply.value.kind === "workflow-role-settings"
          ) {
            const next = reply.value.favoriteModels ?? [];
            setFavoriteModels(next.length ? next : EMPTY_FAVORITES);
          }
        })
        .catch(() => {});
    } else if (canUseWorkbench) {
      void readWorkbenchSettings(abort.signal)
        .then((settings) => {
          if (abort.signal.aborted) return;
          const next = settings.favoriteModels;
          setFavoriteModels(next.length ? next : EMPTY_FAVORITES);
        })
        .catch(() => {});
    }
    return () => abort.abort();
  }, [client, actionsReady, canUseWorkbench, epoch, revision]);

  const openSettings = useCallback(() => setOpen(true), []);
  const closeSettings = useCallback(() => setOpen(false), []);
  const refreshSettings = useCallback(
    () => setRevision((count) => count + 1),
    [],
  );

  return {
    open,
    openSettings,
    closeSettings,
    favoriteModels,
    refreshSettings,
  };
}
