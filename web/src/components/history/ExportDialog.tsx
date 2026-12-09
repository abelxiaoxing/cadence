import { useState } from "react";
import { requestDownload } from "../../history/download-export";
import { useT } from "../../i18n/locale";
import type { ExportRequest } from "../../types";
import { ActionDialog } from "../actions/ActionDialog";
export function ExportDialog({
  request,
  onClose,
}: {
  request: ExportRequest;
  onClose: () => void;
}) {
  const { t, tx } = useT();
  const [frozenRequest] = useState(request);
  const [format, setFormat] = useState(request.format),
    [status, setStatus] = useState("");
  return (
    <ActionDialog title={t("Export history")} onClose={onClose}>
      <p>
        {t("Selected {kind}: {id} · snapshot {seq}", {
          kind: tx(frozenRequest.scope.kind),
          id: frozenRequest.scope.id,
          seq: frozenRequest.snapshotSeq,
        })}
      </p>
      <label>
        {t("Format")}
        <select
          value={format}
          onChange={(e) =>
            setFormat(e.target.value === "markdown" ? "markdown" : "ndjson")
          }
        >
          <option value="ndjson">{t("NDJSON public archive")}</option>
          <option value="markdown">
            {t("Readable Markdown with footer metadata")}
          </option>
        </select>
      </label>
      <p>
        {t(
          "Exports the whole retained scope, not only the loaded pages; redactions and source omissions remain.",
        )}
      </p>
      <p>
        {t(
          "Completion is not verified here: check the downloaded file's footer; a missing footer means the download is incomplete.",
        )}
      </p>
      <button
        type="button"
        onClick={() => {
          try {
            requestDownload({ ...frozenRequest, format });
            setStatus(t("Download requested; completion not verified here."));
          } catch {
            setStatus(t("Download unavailable."));
          }
        }}
      >
        {t("Download")}
      </button>
      <p role="status">{status}</p>
    </ActionDialog>
  );
}
