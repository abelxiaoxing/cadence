import { FiFolder } from "react-icons/fi";
import { useT } from "../../i18n/locale";
import { shortestUniqueFolderLabel } from "../../navigation/folder-labels";

/** The statusbar's folder chip (pi `status-cwd`): the folder's own name (with
 * the shortest unique parent prefix when known projects share a basename), and
 * the whole path as its hover title. */
export function WorkingFolderButton({
  path,
  knownPaths,
  disabled = false,
  onClick,
  onPreload,
}: {
  path?: string;
  knownPaths?: readonly string[];
  disabled?: boolean;
  onClick(): void;
  onPreload?(): void;
}) {
  const { t } = useT();
  const label = path ? shortestUniqueFolderLabel(path, knownPaths ?? []) : null;
  return (
    <button
      type="button"
      className="status-cwd"
      title={path || t("Choose working folder")}
      aria-label={t("Switch working folder")}
      disabled={disabled}
      onMouseEnter={onPreload}
      onFocus={onPreload}
      onClick={onClick}
    >
      <FiFolder aria-hidden="true" />
      {label?.prefix && (
        <span className="status-cwd-prefix">
          {label.prefix}
          {label.separator}
        </span>
      )}
      <span>{label?.name || t("Choose working folder")}</span>
    </button>
  );
}
