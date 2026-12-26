import { useEffect, useRef, useState } from "react";
import { FiZap } from "react-icons/fi";
import { useT } from "../../i18n/locale";

export type ModeFacts = { active: boolean; armed: boolean; known: boolean };
export type ComposerMode = "unknown" | "on" | "armed" | "leaving" | "off";
export function composerMode({
  known,
  active,
  armed,
}: ModeFacts): ComposerMode {
  if (!known) return "unknown";
  if (active) return armed ? "on" : "leaving";
  return armed ? "armed" : "off";
}
const classes = {
  unknown: "unknown",
  on: "on",
  armed: "on armed",
  leaving: "off leaving",
  off: "off",
} as const;

/** Only a change of selection stages an intent. Send commits it to the conversation. */
export function CadenceModeButton({
  disabled,
  onClick,
  disabledReason,
  ...facts
}: ModeFacts & {
  disabled: boolean;
  disabledReason?: string;
  onClick(): void;
}) {
  const { t } = useT();
  const state = composerMode(facts);
  const pressed = state === "on" || state === "armed";
  const prev = useRef<{ known: boolean; pressed: boolean } | null>(null);
  const [transition, setTransition] = useState<"enter" | "exit" | null>(null);

  useEffect(() => {
    const prior = prev.current;
    prev.current = { known: facts.known, pressed };
    if (!prior || !prior.known || !facts.known || prior.pressed === pressed)
      return;
    setTransition(pressed ? "enter" : "exit");
  }, [facts.known, pressed]);

  useEffect(() => {
    if (!transition) return;
    const timer = setTimeout(
      () => setTransition(null),
      transition === "enter" ? 460 : 360,
    );
    return () => clearTimeout(timer);
  }, [transition]);

  const unavailable = state === "unknown";
  const reason = unavailable
    ? t("Cadence state unavailable")
    : disabled
      ? disabledReason
      : undefined;
  const chatHint = facts.active
    ? t("Leave Cadence on the next send.")
    : t("Send a regular message without entering Cadence.");
  const cadenceHint = t("Use Cadence from the next message until you exit.");
  return (
    <fieldset className="composer-mode" aria-label={t("Mode for next send")}>
      <button
        type="button"
        className="mode-chat"
        aria-pressed={unavailable ? undefined : !pressed}
        disabled={disabled || unavailable}
        title={reason ?? chatHint}
        aria-description={reason ?? chatHint}
        onClick={pressed ? onClick : undefined}
      >
        {t("Chat")}
      </button>
      <button
        type="button"
        className={`mode-toggle ${classes[state]}`}
        data-transition={transition ?? undefined}
        aria-label={unavailable ? reason : "Cadence"}
        aria-pressed={unavailable ? undefined : pressed}
        disabled={disabled || unavailable}
        title={reason ?? cadenceHint}
        aria-description={reason ?? cadenceHint}
        onClick={!pressed && !unavailable ? onClick : undefined}
      >
        <FiZap className="mode-toggle-icon" aria-hidden="true" />
        <span className="mode-toggle-label">Cadence</span>
      </button>
    </fieldset>
  );
}
