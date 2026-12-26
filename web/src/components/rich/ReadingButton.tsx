import { type ReactNode, useState } from "react";
import { createPortal } from "react-dom";
import { FiMaximize2 } from "react-icons/fi";
import { useT } from "../../i18n/locale";
import { ActionDialog } from "../actions/ActionDialog";
import "./reading.css";

/** Keep the inline scroll position, search ranges and transcript height intact. */
export function ReadingButton({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        className="reading-expand"
        type="button"
        title={t("Expand for reading")}
        aria-label={t("Expand for reading")}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <FiMaximize2 aria-hidden="true" />
      </button>
      {open &&
        createPortal(
          <ActionDialog title={title} onClose={() => setOpen(false)}>
            <div className="technical-reader">{children}</div>
          </ActionDialog>,
          document.body,
        )}
    </>
  );
}
