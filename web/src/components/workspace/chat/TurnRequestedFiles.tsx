/** Zero-fetch summary of recorded `edit`/`write` tool targets inside one turn.
 * Owns its disclosure toggle locally so opening the list does not re-render
 * the surrounding `ChatTurnView` Markdown and tool steps. */
import { memo, useMemo, useState } from "react";
import { FiChevronDown, FiChevronRight, FiFileText } from "react-icons/fi";
import { useT } from "../../../i18n/locale";
import type { IndexedStep } from "../ChatSteps";
import {
  resolvePreviewTarget,
  useFilePreviewLink,
} from "../file-preview-context";

export const TurnRequestedFiles = memo(function TurnRequestedFiles({
  replies,
  executionCwd,
  onLocateStep,
}: {
  replies: readonly IndexedStep[];
  executionCwd?: string;
  onLocateStep(stepKey: string): void;
}) {
  const { t } = useT();
  const previewLink = useFilePreviewLink();
  const [filesOpen, setFilesOpen] = useState(false);
  const [lastShownByPath, setLastShownByPath] = useState<
    Readonly<Record<string, number>>
  >({});

  const requestedFiles = useMemo(() => {
    const byPath = new Map<
      string,
      {
        path: string;
        writes: number;
        edits: number;
        failed: boolean;
        stepKeys: string[];
      }
    >();
    for (const { step, key } of replies) {
      if (
        step.role !== "tool" ||
        (step.name !== "edit" && step.name !== "write")
      )
        continue;
      const target = step.target.trim();
      if (!target) continue;
      const existing = byPath.get(target);
      const errored = Boolean(step.error || step.state === "failed");
      if (existing) {
        if (step.name === "write") existing.writes++;
        else existing.edits++;
        if (errored) existing.failed = true;
        existing.stepKeys.push(key);
      } else {
        byPath.set(target, {
          path: target,
          writes: step.name === "write" ? 1 : 0,
          edits: step.name === "edit" ? 1 : 0,
          failed: errored,
          stepKeys: [key],
        });
      }
    }
    return [...byPath.values()];
  }, [replies]);

  if (requestedFiles.length === 0) return null;

  return (
    <div className="turn-files-summary">
      <button
        type="button"
        className="turn-files-toggle"
        aria-expanded={filesOpen}
        onClick={() => setFilesOpen((shown) => !shown)}
      >
        {filesOpen ? (
          <FiChevronDown aria-hidden="true" />
        ) : (
          <FiChevronRight aria-hidden="true" />
        )}
        <FiFileText aria-hidden="true" />
        <span>
          {t("Files in tool requests ({count})", {
            count: requestedFiles.length,
          })}
        </span>
      </button>
      {filesOpen && (
        <ul className="turn-files-list">
          {requestedFiles.map((item) => {
            const canPreview =
              !!previewLink &&
              !!resolvePreviewTarget(
                item.path,
                previewLink.baseCwd,
                executionCwd,
              );
            return (
              <li key={item.path} className="turn-files-item">
                {canPreview && previewLink ? (
                  <button
                    type="button"
                    className="turn-files-path turn-files-link"
                    title={`${item.path} · ${t("Open current file on disk (not a historical snapshot)")}`}
                    onClick={() => previewLink.open(item.path, executionCwd)}
                  >
                    {item.path}
                  </button>
                ) : (
                  <span className="turn-files-path" title={item.path}>
                    {item.path}
                  </span>
                )}
                <span className="turn-files-meta">
                  {item.writes > 0 &&
                    t("write ×{count}", { count: item.writes })}
                  {item.writes > 0 && item.edits > 0 && " · "}
                  {item.edits > 0 && t("edit ×{count}", { count: item.edits })}
                  {item.failed && ` · ${t("Error recorded")}`}
                </span>
                <button
                  type="button"
                  className="ghost turn-files-locate"
                  onClick={() => {
                    const total = item.stepKeys.length;
                    const prev = lastShownByPath[item.path];
                    const idx = prev === undefined ? 0 : (prev + 1) % total;
                    onLocateStep(item.stepKeys[idx]);
                    if (total > 1) {
                      setLastShownByPath((map) => ({
                        ...map,
                        [item.path]: idx,
                      }));
                    }
                  }}
                >
                  {item.stepKeys.length > 1
                    ? lastShownByPath[item.path] === undefined
                      ? `${t("View change")} (${item.stepKeys.length})`
                      : `${t("View change")} (${(lastShownByPath[item.path] % item.stepKeys.length) + 1}/${item.stepKeys.length})`
                    : t("View change")}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
});
