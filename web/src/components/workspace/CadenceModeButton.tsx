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

/** Toggling selects the mode for the next Send without sending immediately. */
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

  const label =
    state === "unknown" ? t("Cadence state unavailable") : "Cadence";
  return (
    <button
      type="button"
      className={`mode-toggle ${classes[state]}`}
      data-transition={transition ?? undefined}
      aria-label={label}
      aria-pressed={state === "unknown" ? undefined : pressed}
      disabled={disabled || state === "unknown"}
      title={(disabled && disabledReason) || label}
      onClick={onClick}
    >
      <FiZap className="mode-toggle-icon" aria-hidden="true" />
      <span className="mode-toggle-label">Cadence</span>
      {state !== "unknown" && (
        <span className="mode-switch" aria-hidden="true" />
      )}
    </button>
  );
}
