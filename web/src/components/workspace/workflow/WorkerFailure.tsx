import type { WorkflowStep } from "../../../../../src/service/contracts/workflow.ts";
import { type MessageKey, useT } from "../../../i18n/locale";

function remediation(category: string): MessageKey {
  switch (category) {
    case "provider-registration-conflict":
      return "Check Pi extensions for conflicting provider registrations. Keep the chat provider and its authentication intact.";
    case "model-auth-unavailable":
      return "Check the selected model’s credentials in the project owner’s Pi profile.";
    case "model-not-registered":
      return "Check that the selected model is registered in the project owner’s Pi profile.";
    case "auxiliary-model-unavailable":
      return "Check the auxiliary model’s registration and credentials in Pi.";
    case "auxiliary-model-not-authorized":
      return "Check that the auxiliary model’s provider, model and API match the authorized selection.";
    case "extension-initialization-failed":
      return "Check which Pi extensions failed to load and correct their configuration.";
    case "prompt-preflight-failed":
      return "Review the prompt and the worker’s preflight checks.";
    case "transport-failure":
      return "Check the provider endpoint and transport settings.";
    case "provider-timeout":
      return "Check provider availability and request timeouts.";
    default:
      return "Review the recorded step result and Pi configuration before retrying.";
  }
}

/** Observations belong to one worker step, never a previous worker or the coordinator. */
export function WorkerFailure({ step }: { step: WorkflowStep }) {
  const { t, tx } = useT();
  const failure = step.workerFailure;
  if (!failure) return null;
  return (
    <div
      className="workflow-worker-failure"
      style={{ overflowWrap: "anywhere" }}
    >
      <strong>
        {t("Failure stage: {stage} · {category}", {
          stage: failure.stage,
          category: failure.class,
        })}
      </strong>
      <p className="epic-breaker-summary">
        {t(
          "SDK events: {events} · Model output: {bytes} B · Model request retries: {retries}",
          {
            events: failure.sdkEvents,
            bytes: failure.modelOutputBytes,
            retries: failure.retryAttempts,
          },
        )}
      </p>
      <p className="epic-breaker-summary">
        {t("Preflight: {state}", {
          state:
            failure.preflight === "UNKNOWN"
              ? t("unknown")
              : tx(failure.preflight),
        })}
        {" · "}
        {failure.requestPrepared
          ? t("Request prepared")
          : t("Request preparation not observed")}
        {" · "}
        {failure.actualResponseStatus === "UNKNOWN"
          ? t("HTTP response status unknown")
          : t("HTTP response: {status}", {
              status: failure.actualResponseStatus,
            })}
      </p>
      <p className="epic-breaker-summary">{t(remediation(failure.class))}</p>
    </div>
  );
}
