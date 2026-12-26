/* Adapted from pi-web-ui Dialog.tsx confirm/input/select presentation.
 * MIT (c) 2026 xing-shuyin. Native dialog replaces extension response/appSend. */
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
} from "react";
import { FiX } from "react-icons/fi";
import { useT } from "../../i18n/locale";
export function ActionDialog({
  title,
  children,
  initialFocus,
  onClose,
}: {
  title: string;
  children: ReactNode;
  initialFocus?: RefObject<HTMLElement | null>;
  /** Omitted while the dialog must stay open, such as during a restart. */
  onClose?: () => void;
}) {
  const { t } = useT();
  const ref = useRef<HTMLDialogElement>(null),
    id = useId(),
    close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const previous = document.activeElement,
      dialog = ref.current;
    dialog?.showModal();
    initialFocus?.current?.focus({ preventScroll: true });
    return () => {
      dialog?.close();
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus({ preventScroll: true });
    };
  }, [initialFocus]);
  return (
    <dialog
      ref={ref}
      className="action-dialog"
      aria-labelledby={id}
      onCancel={(event) => {
        event.preventDefault();
        close.current?.();
      }}
    >
      <header>
        <h2 id={id}>{title}</h2>
        {onClose && (
          <button
            type="button"
            className="dialog-close"
            aria-label={t("Close")}
            title={t("Close")}
            onClick={onClose}
          >
            <FiX aria-hidden="true" />
          </button>
        )}
      </header>
      {children}
    </dialog>
  );
}
