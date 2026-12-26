import { type KeyboardEvent, useId } from "react";
import { isComposingEvent } from "../../app/use-app-shortcuts";

function moveTab(event: KeyboardEvent<HTMLButtonElement>) {
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    isComposingEvent(event)
  )
    return;
  const { key, currentTarget } = event;
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
  const tabs = currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
    'button[role="tab"]:enabled',
  );
  if (!tabs?.length) return;
  event.preventDefault();
  const index = Array.prototype.indexOf.call(tabs, currentTarget);
  const step = key === "ArrowRight" ? 1 : -1;
  const next =
    key === "Home"
      ? tabs[0]
      : key === "End"
        ? tabs[tabs.length - 1]
        : tabs[(index + step + tabs.length) % tabs.length];
  next.focus();
  if (next !== currentTarget) next.click();
}

/** One live panel whose contents are replaced when the selected tab changes. */
export function useTabPanel(selected: string) {
  const id = useId();
  return {
    tab: (key: string) => ({
      role: "tab",
      id: `${id}-${key}`,
      "aria-controls": id,
      "aria-selected": key === selected,
      tabIndex: key === selected ? 0 : -1,
      onKeyDown: moveTab,
    }),
    panel: { role: "tabpanel", id, "aria-labelledby": `${id}-${selected}` },
  };
}

/** Let native Tab order handle the interior, including newly enabled controls. */
export function containTab(event: KeyboardEvent<HTMLElement>) {
  if (
    event.defaultPrevented ||
    event.key !== "Tab" ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    isComposingEvent(event)
  )
    return;
  const panel = event.currentTarget;
  const controls = panel.querySelectorAll<HTMLElement>(
    'button:enabled,input:enabled,textarea:enabled,select:enabled,a[href],[tabindex="0"]',
  );
  // Check the outgoing edge first. Long catalogs should not need layout
  // measurements for every model on every keystroke.
  const edge = (fromStart: boolean) => {
    for (let i = 0; i < controls.length; i++) {
      const control = controls[fromStart ? i : controls.length - 1 - i];
      if (
        control.tabIndex >= 0 &&
        !control.closest("[hidden],[inert],:disabled") &&
        control.getClientRects().length
      )
        return control;
    }
    return panel;
  };
  if (event.target === panel || event.target === edge(event.shiftKey)) {
    event.preventDefault();
    edge(!event.shiftKey).focus();
  }
}
