/** Permanent delete confirmation modal for FilesPanel. */
import { hostPath, type UserFileEntry } from "../../../client/user-files";
import { useT } from "../../../i18n/locale";
import { ActionDialog } from "../../actions/ActionDialog";

export function FileDeleteDialog({
  entry,
  baseCwd,
  busy,
  onClose,
  onConfirm,
}: {
  entry: UserFileEntry;
  baseCwd: string;
  busy: boolean;
  onClose(): void;
  onConfirm(): void;
}) {
  const { t } = useT();
  return (
    <ActionDialog
      title={t("Delete {name}", { name: entry.name })}
      onClose={busy ? undefined : onClose}
    >
      <p>
        {entry.directory
          ? t(
              "This folder and all of its contents will be permanently deleted.",
            )
          : t("This file will be permanently deleted.")}
      </p>
      <code className="file-delete-path">
        {baseCwd ? hostPath(baseCwd, entry.path) : entry.path}
      </code>
      <footer>
        <button type="button" disabled={busy} onClick={onClose}>
          {t("Cancel")}
        </button>
        <button
          type="button"
          className="danger"
          // biome-ignore lint/a11y/noAutofocus: explicit delete confirmation dialog
          autoFocus
          disabled={busy}
          onClick={onConfirm}
        >
          {busy ? t("Deleting…") : t("Delete")}
        </button>
      </footer>
    </ActionDialog>
  );
}
