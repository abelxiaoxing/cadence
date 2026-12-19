/** Inline create/rename input row used inside the file list and search tree. */
import { type ReactNode, useEffect, useRef } from "react";
import { FiCheck, FiX } from "react-icons/fi";
import {
  isComposingEvent,
  isPostCompositionEnter,
} from "../../../app/use-app-shortcuts";
import { useT } from "../../../i18n/locale";

export function InlineNameForm({
  icon,
  prefix,
  value,
  placeholder,
  ariaLabel,
  selectionRange,
  busy,
  onChange,
  onSubmit,
  onCancel,
}: {
  icon: ReactNode;
  prefix?: string | null;
  value: string;
  placeholder: string;
  ariaLabel: string;
  selectionRange?: [number, number];
  busy?: boolean;
  onChange(value: string): void;
  onSubmit(): void;
  onCancel(): void;
}) {
  const { t } = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const initialRange = useRef(selectionRange);
  const prevBusy = useRef(Boolean(busy));

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    if (initialRange.current) {
      input.setSelectionRange(initialRange.current[0], initialRange.current[1]);
    }
  }, []);

  useEffect(() => {
    if (prevBusy.current && !busy) {
      inputRef.current?.focus({ preventScroll: true });
    }
    prevBusy.current = Boolean(busy);
  }, [busy]);

  return (
    <form
      className="file-item file-inline-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) onSubmit();
      }}
      onBlur={(event) => {
        if (busy) return;
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          onCancel();
        }
      }}
    >
      <span className="file-icon" aria-hidden="true">
        {icon}
      </span>
      {prefix ? (
        <span className="file-target-prefix" title={prefix}>
          {prefix}/
        </span>
      ) : null}
      <input
        ref={inputRef}
        className="file-inline-input"
        value={value}
        placeholder={placeholder}
        aria-label={ariaLabel}
        readOnly={busy}
        onChange={(event) => {
          if (!busy) onChange(event.target.value);
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (isComposingEvent(event)) {
            if (isPostCompositionEnter(event)) event.preventDefault();
            return;
          }
          if (event.key === "Escape" && !busy) {
            event.preventDefault();
            onCancel();
          }
        }}
      />
      <button
        type="submit"
        className="file-inline-btn confirm"
        disabled={busy}
        aria-label={t("Confirm")}
        title={t("Confirm")}
        onMouseDown={(event) => event.preventDefault()}
      >
        <FiCheck aria-hidden="true" />
      </button>
      <button
        type="button"
        className="file-inline-btn cancel"
        disabled={busy}
        aria-label={t("Cancel")}
        title={t("Cancel")}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onCancel}
      >
        <FiX aria-hidden="true" />
      </button>
    </form>
  );
}
