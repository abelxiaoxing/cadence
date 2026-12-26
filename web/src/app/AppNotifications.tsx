/** Background events are opt-out through the browser's site permissions. */
import { useEffect, useRef } from "react";
import { useT } from "../i18n/locale";

export function useDocumentTitle({
  signInRequired,
  hasError,
  attention,
  mobileStatusDot,
  mobileTitle,
  chatId,
  projectLabel,
}: {
  signInRequired: boolean;
  hasError: boolean;
  attention?: "design";
  mobileStatusDot?: "ok" | "busy" | "error" | "";
  mobileTitle: string;
  chatId: string | null;
  projectLabel: string;
}): void {
  const { t } = useT();
  useEffect(() => {
    if (typeof document === "undefined") return;
    const prefix = signInRequired
      ? `[${t("Sign-in required")}] `
      : hasError
        ? `[${t("Error")}] `
        : attention === "design"
          ? `[${t("Choices")}] `
          : mobileStatusDot === "busy"
            ? "● "
            : "";
    const subject = chatId
      ? projectLabel
        ? `${mobileTitle} · ${projectLabel}`
        : mobileTitle
      : projectLabel || "";
    document.title = subject
      ? `${prefix}${subject} — Cadence`
      : `${prefix}${t("Cadence task workspace")}`;
  }, [
    t,
    signInRequired,
    hasError,
    attention,
    mobileStatusDot,
    mobileTitle,
    chatId,
    projectLabel,
  ]);
}

export function useBackgroundNotifications({
  signInRequired,
  attention,
  busy,
  projectLabel,
}: {
  signInRequired: boolean;
  attention?: "design";
  busy: boolean;
  projectLabel: string;
}) {
  const { t } = useT();
  const active = useRef(new Set<Notification>());
  useEffect(() => {
    if (signInRequired) return;
    const notes = active.current;
    // Signing out or leaving this project retires its notification handlers.
    return () => {
      for (const note of notes) {
        try {
          note.close();
        } catch {
          /* Notification may already be dismissed. */
        }
      }
      notes.clear();
    };
  }, [signInRequired]);
  const prevNotifyStateRef = useRef<{
    attention?: "design";
    busy: boolean;
  }>({ attention, busy });
  useEffect(() => {
    const prev = prevNotifyStateRef.current;
    prevNotifyStateRef.current = { attention, busy };
    if (
      signInRequired ||
      typeof document === "undefined" ||
      !document.hidden ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    let body: string | null = null;
    if (attention === "design" && prev.attention !== "design")
      body = t("Design choices are waiting for your input.");
    else if (prev.busy && !busy && !attention)
      body = t("Background task finished.");
    if (!body) return;
    try {
      const note = new Notification(
        projectLabel ? `Cadence · ${projectLabel}` : "Cadence",
        { body },
      );
      active.current.add(note);
      note.onclick = () => {
        window.focus();
        note.close();
      };
      note.onclose = () => {
        active.current.delete(note);
      };
    } catch {
      /* Notification delivery is optional. */
    }
  }, [signInRequired, attention, busy, projectLabel, t]);
}
