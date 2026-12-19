import { useMemo, useState } from "react";
import type { WorkbenchResult } from "../../../../src/service/contracts/workbench.ts";
import { useT } from "../../i18n/locale";
import { CopyButton } from "../rich/CopyButton";

export const RETAINED_OUTPUT_LINE_LIMIT = 400;

/** The displayed file, not the step summary. Reading/polling belongs to the view. */
export function RetainedStepResult({
  file,
}: {
  file: Extract<WorkbenchResult, { kind: "file" }>;
}) {
  const { t } = useT();
  const [limit, setLimit] = useState(RETAINED_OUTPUT_LINE_LIMIT);
  const view = useMemo(() => {
    const lines = file.text.split("\n");
    const total = lines.length;
    if (total <= limit) {
      return { text: file.text, shown: total, total, truncated: false };
    }
    return {
      text: lines.slice(0, limit).join("\n"),
      shown: limit,
      total,
      truncated: true,
    };
  }, [file.text, limit]);

  return (
    <div className="retained-result toolcall-output">
      <div className="toolcall-output-label">
        {t("Step result")}
        <CopyButton
          text={file.text}
          label={t("Copy output")}
          className="output-copy"
        />
      </div>
      <pre className="workflow-detail">{view.text}</pre>
      {view.truncated && (
        <p className="file-diff-more">
          {t("Showing the first {shown} of {total} lines.", {
            shown: view.shown,
            total: view.total,
          })}{" "}
          {view.total - view.shown > RETAINED_OUTPUT_LINE_LIMIT && (
            <>
              <button
                type="button"
                onClick={() =>
                  setLimit((prev) => prev + RETAINED_OUTPUT_LINE_LIMIT)
                }
              >
                {t("Show {count} more lines", {
                  count: RETAINED_OUTPUT_LINE_LIMIT,
                })}
              </button>{" "}
            </>
          )}
          <button
            type="button"
            onClick={() => setLimit(Number.POSITIVE_INFINITY)}
          >
            {t("Show all lines")}
          </button>
        </p>
      )}
      {file.limited && <p>{t("Preview is truncated.")}</p>}
    </div>
  );
}
