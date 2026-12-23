import { useEffect, useRef } from "react";
import { FiChevronUp } from "react-icons/fi";
import { refusedAccess } from "../../client/observation-read";
import { loginReturnFresh, signInAgain } from "../../client/project-route";
import { type MessageKey, useT } from "../../i18n/locale";
import { ConnectionStatus } from "../../layout/StatusItem";

type Phase =
  | "folder"
  | "connecting"
  | "updating"
  | "chat"
  | "task"
  | "stopped"
  | "not-started"
  | "independent";
/** What a phase states while it is neither quiet nor a diagnosed problem. The
 * quiet phases (chat, task, stopped, not-started) show their dot and latency
 * alone; a stopped or not-started service keeps its statement only as the
 * item's accessible name. */
const statements = {
  folder: "Choose a working folder",
  connecting: "Connection",
  updating: "Connection",
  stopped: "Execution stopped",
  "not-started": "Execution not started",
  independent: "Browsing only",
} as const satisfies Partial<Record<Phase, MessageKey>>;
const isStopped = (phase: Phase): phase is "stopped" | "not-started" =>
  phase === "stopped" || phase === "not-started";

export function accessRevoked(error?: string) {
  return refusedAccess(error);
}

/** This item occupies the same footer slot throughout a handoff. It observes
 * no service and supplies no authority to callers. Only a diagnosed problem
 * opens a disclosure. A ready connection and a positive stop (the service
 * stopped or not started) are equally quiet: a dot and its latency, named
 * for assistive technology alone; a pending or refused connection is a
 * statement. */
export function WorkspaceConnection({
  phase,
  entryError,
  projectStatus,
  projectError,
  viewerError,
  historyError,
  historyActionsUnavailable,
  readErrors = [],
  prepareOnly,
  retained,
  latency,
  latencyPlaceholder,
  onRefresh,
}: {
  phase: Phase;
  entryError?: string;
  projectStatus?: string;
  projectError?: string;
  viewerError?: string;
  historyError?: string;
  historyActionsUnavailable?: string;
  readErrors?: readonly (readonly [MessageKey, string | undefined])[];
  prepareOnly?: boolean;
  retained: boolean;
  latency: number | null;
  /** Localized measuring label shown in the figure slot while no sample is
   * known; omitted when undefined or empty. */
  latencyPlaceholder?: string;
  onRefresh(): void;
}) {
  const { t, tx } = useT();
  const diagnostic = (reason: string) => {
    const text =
      reason === "socket-timeout"
        ? t("No recent update from the task connection")
        : reason === "socket-closed"
          ? t("The task connection closed")
          : tx(reason);
    // Preserve the wire code beside a translated cause for support reports.
    return text !== reason && /^[a-z][a-z-]*$/.test(reason)
      ? `${text} (${reason})`
      : text;
  };
  const pending = phase === "updating" || phase === "connecting";
  // Keep a diagnosed problem during retry, until a positive observation
  // supersedes it. App keys this display lifetime to the selected view.
  const failure = useRef<{
    entryError?: string;
    projectError?: string;
    viewerError?: string;
    historyError?: string;
  }>(undefined);
  if (entryError || projectError || viewerError || historyError)
    failure.current = { entryError, projectError, viewerError, historyError };
  else if (!pending) failure.current = undefined;
  const cause = failure.current;
  const refusal = [
    cause?.entryError,
    cause?.projectError,
    cause?.viewerError,
  ].find(refusedAccess);
  const revoked = refusal !== undefined;
  // Read retries are silent. Only show diagnostics when deliberately opened;
  // never announce a transient failure or imply the old view is current.
  const unavailable = !!cause || readErrors.some(([, code]) => code);
  const quiet =
    !revoked &&
    !unavailable &&
    (phase === "chat" || phase === "task" || isStopped(phase));
  const quietPending = !revoked && !unavailable && pending;
  const label = t(
    revoked
      ? "Sign-in required"
      : unavailable
        ? "Connection"
        : isStopped(phase)
          ? statements[phase]
          : phase === "chat" || phase === "task"
            ? "Connected"
            : statements[phase],
  );
  const dot = revoked
    ? "error"
    : quietPending
      ? "busy"
      : pending || unavailable
        ? ""
        : phase === "task" || phase === "chat"
          ? "ok"
          : "";
  // A missing key returns to the password page by itself, once per refusal.
  // A refusal right after a sign-in return, or one a new key cannot fix,
  // leaves the way back to the inline button below.
  const returns =
    revoked && refusal === "unauthenticated" && !loginReturnFresh();
  useEffect(() => {
    if (returns) signInAgain();
  }, [returns]);
  const item = (
    <ConnectionStatus
      dot={dot}
      tip={t("Connection status is not execution outcome.")}
      latency={pending || unavailable || revoked ? null : latency}
      latencyPlaceholder={
        pending || unavailable || revoked ? undefined : latencyPlaceholder
      }
    >
      {quiet ? undefined : quietPending ? (
        <span className="visually-hidden">{label}</span>
      ) : (
        label
      )}
    </ConnectionStatus>
  );
  // A refusal is never a disclosure: it states itself, and either returns
  // to the password page or offers the one button that does.
  if (revoked || !unavailable) {
    const again = (
      <button type="button" onClick={signInAgain}>
        {t("Sign in again")}
      </button>
    );
    return quiet ? (
      // biome-ignore lint/a11y/useSemanticElements: the quiet connection item, a dot and its latency, not a form fieldset
      <div
        className="workspace-connection"
        role="group"
        aria-label={t("Connection status: {state}", { state: label })}
      >
        {item}
      </div>
    ) : (
      <div className="workspace-connection">
        {item}
        {revoked && !returns && again}
      </div>
    );
  }
  return (
    <details
      className="workspace-connection"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !event.currentTarget.open) return;
        event.currentTarget.open = false;
        event.currentTarget.querySelector("summary")?.focus();
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          event.currentTarget.open = false;
      }}
    >
      <summary aria-label={t("Connection status: {state}", { state: label })}>
        {item}
        <FiChevronUp aria-hidden="true" />
      </summary>
      <div className="connection-details">
        <strong>{t("Status details")}</strong>
        {projectStatus && (
          <p>
            {t("Execution service: {status}", { status: tx(projectStatus) })}
          </p>
        )}
        {phase === "independent" && (
          <p>
            {t(
              "The execution service runs independently; browsing history does not attach it to this workbench.",
            )}
          </p>
        )}
        {(phase === "stopped" || phase === "not-started") && (
          <p>{t("Ready to prepare execution")}</p>
        )}
        {historyActionsUnavailable && <p>{historyActionsUnavailable}</p>}
        {unavailable && retained && <p>{t("Last known state")}</p>}
        {cause?.entryError && (
          <p>
            {t("Workbench observation: {code}.", {
              code: diagnostic(cause.entryError),
            })}
          </p>
        )}
        {cause?.projectError && (
          <p>
            {t("Project observation: {code}.", {
              code: diagnostic(cause.projectError),
            })}
          </p>
        )}
        {cause?.historyError && (
          <p>
            {t("History unavailable: {reason}.", {
              reason: diagnostic(cause.historyError),
            })}
          </p>
        )}
        {prepareOnly && (
          <p>
            {t(
              "The conversation is unreadable; Send can prepare but not submit this draft.",
            )}
          </p>
        )}
        {readErrors.map(
          ([source, code]) =>
            code && <p key={source}>{t(source, { code: diagnostic(code) })}</p>,
        )}
        {cause?.viewerError && (
          <p>
            {t("Viewer observation: {code}.", {
              code: diagnostic(cause.viewerError),
            })}
          </p>
        )}
        {(cause?.viewerError === "stale" ||
          cause?.projectError === "stale") && (
          <p>{t("Context changed; refresh before continuing.")}</p>
        )}
        {pending && !cause && (
          <p>{t("Waiting for current state from this connection.")}</p>
        )}
        <button type="button" onClick={onRefresh}>
          {t("Refresh")}
        </button>
      </div>
    </details>
  );
}
