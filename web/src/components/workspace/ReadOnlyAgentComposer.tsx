/** Read-only composer bar shown while viewing a single subagent transcript. */
import type { ReactNode } from "react";
import { FiFolder } from "react-icons/fi";
import type { WorkspaceGit } from "../../client/use-workspace-git";
import { useT } from "../../i18n/locale";
import { WorkspaceGitChip } from "./WorkspaceGitChip";
import { SubagentContextStrip } from "./workflow/SubagentTelemetry";

export function ReadOnlyAgentComposer({
  label,
  model,
  folderName,
  folderTitle,
  git,
  costUsd,
  context,
  stop,
}: {
  label: string;
  model?: string;
  folderName?: string;
  folderTitle?: string;
  git?: WorkspaceGit;
  costUsd?: number;
  context?: { tokens?: number | null; window?: number | null };
  stop?: ReactNode;
}) {
  const { t } = useT();
  return (
    <section
      className="readonly-composer"
      aria-label={t("Subagent read-only view")}
    >
      <div className="readonly-composer-shell">
        <SubagentContextStrip
          tokens={context?.tokens}
          window={context?.window}
        />
        <div className="readonly-composer-box">
          <p className="readonly-composer-target">
            {t("Viewing {name} (read-only)", { name: label })}
          </p>
          <div className="readonly-composer-tools">
            {model && <span className="readonly-composer-model">{model}</span>}
            {folderName && (
              <span
                className="readonly-composer-folder"
                title={folderTitle ?? folderName}
              >
                <FiFolder aria-hidden="true" />
                <span>{folderName}</span>
              </span>
            )}
            <WorkspaceGitChip git={git} />
            {costUsd !== undefined && costUsd > 0 && (
              <span className="composer-cost">{`$${costUsd.toFixed(2)}`}</span>
            )}
            <span className="readonly-composer-spacer" />
            {stop}
          </div>
        </div>
      </div>
    </section>
  );
}
