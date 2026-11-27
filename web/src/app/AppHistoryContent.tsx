/** Readonly recorded task header and tab body. */
import type { RunProjection } from "../../../src/service-contract.ts";
import type { BrowserClient } from "../client/browser";
import { ContentExplorer } from "../components/history/ContentExplorer";
import { DetailPane } from "../components/history/DetailPane";
import { EntityPane } from "../components/history/EntityPane";
import { PageControls } from "../components/history/PageControls";
import { RunBrowser } from "../components/history/RunBrowser";
import { MessageList } from "../components/transcript/MessageList";
import { ToolCallBlock } from "../components/transcript/ToolCallBlock";
import { RunSummary } from "../components/workspace/RunSummary";
import { usePage } from "../history/use-page";
import { useT } from "../i18n/locale";
import { Crystal } from "../optics/Crystal";
import { TimelineView } from "../timeline/TimelineView";
import type { ListRequest, ReadCursor, Scope, SearchHit } from "../types";

export function AppHistoryContent({
  historyClient,
  historyKey,
  chatId,
  agentOpen,
  scope,
  taskId,
  taskTitle,
  scopeTitle,
  snapshotSeq,
  selectedSnapshot,
  historyPlaceholder,
  seed,
  detail,
  hit,
  tab,
  runs,
  hasTaskObservation,
  onSelectTask,
  onSelectScope,
  onOpenSearch,
}: {
  historyClient: BrowserClient["client"];
  historyKey: string;
  chatId: string | null;
  agentOpen: boolean;
  scope: Scope | null;
  taskId: string | null;
  taskTitle: string;
  scopeTitle: string;
  snapshotSeq?: string;
  selectedSnapshot?: string;
  historyPlaceholder: string;
  seed: ListRequest | null;
  detail?: ReadCursor;
  hit?: SearchHit;
  tab: string;
  runs: readonly RunProjection[];
  hasTaskObservation: boolean;
  onSelectTask(id: string, title?: string): void;
  onSelectScope(value: Scope, snapshot?: string, label?: string): void;
  onOpenSearch(): void;
}) {
  const { t, tx } = useT();

  return (
    <>
      {scope && !agentOpen && (
        <header className="conversation-header">
          <div className="conversation-heading">
            {scope.kind !== "task" && taskId && (
              <button
                type="button"
                className="ghost"
                onClick={() => onSelectTask(taskId, taskTitle)}
              >
                {t("Back to task")}
              </button>
            )}

            <h2 title={taskTitle || scope.id}>
              {scope.kind === "task"
                ? taskTitle || t("Task {id}", { id: scope.id.slice(0, 8) })
                : scopeTitle ||
                  t("{kind} {id}", {
                    kind: tx(scope.kind),
                    id: scope.id.slice(0, 8),
                  })}
            </h2>
            {scope.kind === "child" && (
              <span className="conversation-badge">{t("Subagent")}</span>
            )}
          </div>
          <details className="conversation-info">
            <summary>
              {t("Recorded conversation")} ·{" "}
              {t("snapshot {seq}", { seq: snapshotSeq ?? "" })}
            </summary>
            <code>{scope.id}</code>
            <p>
              {t(
                "Pages and old outcomes are historical observations, not renewed consent.",
              )}
            </p>
          </details>
        </header>
      )}
      <div
        key={`${historyKey}:${taskId ?? "chat"}`}
        className="workspace-content"
        hidden={!!chatId || agentOpen}
      >
        {!seed && (
          <section className="empty-state">
            <span className="empty-logo" aria-hidden="true">
              <Crystal />
            </span>
            <h2>{historyPlaceholder}</h2>
            <p>
              {t(
                "History is readonly. Start new work in a conversation with /cadence.",
              )}
            </p>
          </section>
        )}
        {seed && detail ? (
          <div className="tab-body">
            {hit &&
              (hit.owner.entity.kind === "task" ||
                hit.owner.entity.kind === "message" ||
                hit.owner.entity.kind === "tool") && (
                <EntityPane
                  key={`${hit.owner.entity.id}:${hit.owner.entity.version}`}
                  client={historyClient}
                  seed={{
                    storeId: detail.storeId,
                    scope: detail.scope,
                    snapshotSeq: detail.snapshotSeq,
                    kind: hit.owner.entity.kind,
                    id: hit.owner.entity.id,
                    version: hit.owner.entity.version,
                  }}
                />
              )}
            <DetailPane
              key={`${detail.recordId}:${detail.recordVersion}`}
              client={historyClient}
              cursor={detail}
              highlight={hit?.range}
            />
          </div>
        ) : (
          seed && (
            <div
              key={`${scope?.kind}:${scope?.id}:${selectedSnapshot ?? "current"}`}
              className={
                tab === "messages" || tab === "tools"
                  ? "tab-body transcript-body"
                  : "tab-body"
              }
            >
              {tab === "messages" && (
                <MessageList client={historyClient} seed={seed} />
              )}
              {tab === "tools" && <Tools client={historyClient} seed={seed} />}
              {tab === "context" && (
                <ContentExplorer client={historyClient} seed={seed} />
              )}
              {tab === "timeline" && (
                <TimelineView
                  client={historyClient}
                  seed={seed}
                  onSearch={onOpenSearch}
                />
              )}
              {tab === "runs" && (
                <>
                  <section className="run-current">
                    <h3>{t("Runs in the current snapshot")}</h3>
                    {runs.length > 0 ? (
                      runs.map((r) => (
                        <RunSummary key={r.childRunId ?? r.runId} run={r} />
                      ))
                    ) : (
                      <p className="panel-empty">
                        {hasTaskObservation
                          ? t("No owner run projection in this snapshot.")
                          : t(
                              "No snapshot observed yet; absence is not proof of settlement.",
                            )}
                      </p>
                    )}
                  </section>
                  <h3>{t("Retained runs")}</h3>
                  <RunBrowser
                    key={taskId}
                    client={historyClient}
                    seed={{
                      ...seed,
                      scope: {
                        kind: "task",
                        id: taskId ?? seed.scope.id,
                      },
                    }}
                    onScope={onSelectScope}
                  />
                </>
              )}
            </div>
          )
        )}
      </div>
    </>
  );
}

function Tools({
  client,
  seed,
}: {
  client: BrowserClient["client"];
  seed: ListRequest;
}) {
  const pager = usePage(client, { ...seed, reader: "tools" });
  const page = pager.page;
  return (
    <section className="tools-list">
      <PageControls pager={pager} />
      <div className="tools-body">
        {page &&
          !("kind" in page) &&
          page.records.map((r) =>
            r.kind === "tool" ? (
              <ToolCallBlock
                key={`${r.owner.entity.id}:${r.version}`}
                record={r}
                client={client}
                seed={page.request}
              />
            ) : null,
          )}
      </div>
    </section>
  );
}
