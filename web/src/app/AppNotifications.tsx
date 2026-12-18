/** Document tab title sync and isolated opt-in redacted desktop notifications.
 * Keeping notification toggle state in this leaf avoids re-rendering `App`
 * when toggling background alerts. */
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { FiBell, FiBellOff } from "react-icons/fi";
import { useT } from "../i18n/locale";

const NOTIFICATIONS_STORAGE_KEY = "cadence-notifications";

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
  attention?: "plan" | "design";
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
        : attention === "plan"
          ? `[${t("Plan ready")}] `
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

export const AppNotificationAction = memo(function AppNotificationAction({
  signInRequired,
  attention,
  busy,
  projectLabel,
}: {
  signInRequired: boolean;
  attention?: "plan" | "design";
  busy: boolean;
  projectLabel: string;
}) {
  const { t } = useT();
  const [notifyEnabled, setNotifyEnabled] = useState(() => {
    try {
      return localStorage.getItem(NOTIFICATIONS_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const activeNotificationsRef = useRef(new Set<Notification>());

  // Close any open desktop notifications immediately on 401/403 revocation.
  useEffect(() => {
    if (!signInRequired) return;
    for (const note of activeNotificationsRef.current) {
      try {
        note.close();
      } catch {
        /* Already closed. */
      }
    }
    activeNotificationsRef.current.clear();
  }, [signInRequired]);

  // Optional background desktop notifications (generic redacted copy only).
  const prevNotifyStateRef = useRef<{
    attention?: "plan" | "design";
    busy: boolean;
  }>({ attention, busy });
  useEffect(() => {
    const prev = prevNotifyStateRef.current;
    prevNotifyStateRef.current = { attention, busy };
    if (
      !notifyEnabled ||
      signInRequired ||
      typeof document === "undefined" ||
      !document.hidden ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    let body: string | null = null;
    if (attention === "plan" && prev.attention !== "plan")
      body = t("A plan is ready for your approval.");
    else if (attention === "design" && prev.attention !== "design")
      body = t("Design choices are waiting for your input.");
    else if (prev.busy && !busy && !attention)
      body = t("Background task finished.");
    if (!body) return;
    try {
      const note = new Notification(
        projectLabel ? `Cadence · ${projectLabel}` : "Cadence",
        { body },
      );
      activeNotificationsRef.current.add(note);
      note.onclick = () => {
        window.focus();
        note.close();
      };
      note.onclose = () => {
        activeNotificationsRef.current.delete(note);
      };
    } catch {
      /* Notification delivery is optional. */
    }
  }, [notifyEnabled, signInRequired, attention, busy, projectLabel, t]);

  const toggleNotifications = useCallback(() => {
    if (typeof Notification === "undefined") return;
    if (notifyEnabled) {
      setNotifyEnabled(false);
      try {
        localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "0");
      } catch {}
      return;
    }
    const enable = () => {
      setNotifyEnabled(true);
      try {
        localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
      } catch {}
    };
    if (Notification.permission === "granted") {
      enable();
    } else if (Notification.permission !== "denied") {
      void Notification.requestPermission().then((perm) => {
        if (perm === "granted") enable();
      });
    }
  }, [notifyEnabled]);

  if (typeof Notification === "undefined") return null;
  return (
    <button
      type="button"
      aria-pressed={notifyEnabled}
      aria-label={t("Desktop notifications")}
      onClick={toggleNotifications}
    >
      {notifyEnabled ? (
        <FiBell aria-hidden="true" />
      ) : (
        <FiBellOff aria-hidden="true" />
      )}
      <span className="more-menu-text">
        {t("Desktop notifications")}
        <small>
          {t(
            notifyEnabled
              ? "Notify when a background tab needs attention."
              : "Off. Enable to alert when background work needs you.",
          )}
        </small>
      </span>
    </button>
  );
});
