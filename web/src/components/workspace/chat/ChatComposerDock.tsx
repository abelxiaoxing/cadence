/** Composer dock, send-anchor strip, and centered welcome view. */
import type { ReactNode, RefObject } from "react";
import {
  FiChevronDown,
  FiCornerDownRight,
  FiEdit2,
  FiFolder,
} from "react-icons/fi";
import type { SendAnchor } from "../../../client/conversation-anchor";
import type { WorkspaceGit } from "../../../client/use-workspace-git";
import type { Translator } from "../../../i18n/locale";
import { shortestUniqueFolderLabel } from "../../../navigation/folder-labels";
import { ConversationTreeIcon } from "../BranchesPanel";
import { ChatComposer, type ChatComposerProps } from "../ChatComposer";
import { ChatWelcome } from "../ChatWelcome";

export interface ChatComposerDockProps {
  t: Translator["t"];
  centerEntry: boolean;
  mobile: boolean;
  hidden: boolean;
  nextCadence: boolean;
  workingFolder?: string;
  knownProjectPaths?: readonly string[];
  onOpenFolder?(): void;
  dockRef: RefObject<HTMLDivElement | null>;
  anchor: SendAnchor | null;
  pinned: boolean;
  running: boolean;
  attaching: boolean;
  busy: boolean;
  pending: string;
  onJumpToAnchor?(): void;
  onReleaseAnchor(): void;
  designCard?: ReactNode;
  git?: WorkspaceGit;
  costUsd?: number;
  composerProps: Omit<ChatComposerProps, "anchor" | "workspace">;
}

export function ChatComposerDock({
  t,
  centerEntry,
  mobile,
  hidden,
  nextCadence,
  workingFolder,
  knownProjectPaths,
  onOpenFolder,
  dockRef,
  anchor,
  pinned,
  running,
  attaching,
  busy,
  pending,
  onJumpToAnchor,
  onReleaseAnchor,
  designCard,
  git,
  costUsd,
  composerProps,
}: ChatComposerDockProps) {
  const folderLabel = workingFolder
    ? shortestUniqueFolderLabel(workingFolder, knownProjectPaths ?? [])
    : null;
  const strip = anchor ? (
    <div className="composer-anchor">
      {anchor.kind === "edit" ? (
        <FiEdit2 aria-hidden="true" />
      ) : (
        <FiCornerDownRight aria-hidden="true" />
      )}
      <div className="composer-anchor-text" role="status">
        <strong>
          {anchor.kind === "edit"
            ? t("Rewriting a message")
            : t("Continuing after an earlier turn")}
        </strong>
        {anchor.label && (
          <span className="composer-anchor-quote">{anchor.label}</span>
        )}
        <span>
          {anchor.kind === "edit"
            ? t(
                "Send starts a new path beside this message; it and the turns after it stay on the old path, outside the new context.",
              )
            : t(
                "Send starts a new path after that turn; the turns after it stay on the old path, outside the new context.",
              )}{" "}
          {t(
            "Only the conversation is rewound: files on disk stay as they are.",
          )}
        </span>
        {attaching && <span>{t("Reading the message's images…")}</span>}
        {anchor.media && (
          <span>
            {t("Attachments that were not kept are not attached again.")}
          </span>
        )}
      </div>
      <div className="composer-anchor-actions">
        {onJumpToAnchor && (
          <button type="button" className="ghost" onClick={onJumpToAnchor}>
            {t("Jump to message")}
          </button>
        )}
        <button
          type="button"
          className="ghost"
          title={t("Cancel and restore the draft that was here")}
          disabled={busy || !!pending}
          onClick={onReleaseAnchor}
        >
          {t("Cancel")}
        </button>
      </div>
    </div>
  ) : pinned && !running ? (
    <div className="composer-anchor quiet">
      <ConversationTreeIcon />
      <div className="composer-anchor-text" role="status">
        <span>
          {t(
            "Viewing an earlier path, not the latest. A message sent now continues from the end of what is shown; the rest stays in the session.",
          )}
        </span>
      </div>
    </div>
  ) : undefined;

  return (
    <>
      {centerEntry && (
        <ChatWelcome
          prism={
            !mobile ? { active: !hidden, cadence: nextCadence } : undefined
          }
          hint={
            mobile && workingFolder
              ? t("New conversation runs in this folder")
              : undefined
          }
        >
          {mobile && workingFolder && onOpenFolder && (
            <button
              type="button"
              className="mobile-welcome-folder"
              title={workingFolder}
              aria-label={t("Switch working folder")}
              onClick={onOpenFolder}
            >
              <FiFolder aria-hidden="true" />
              {folderLabel?.prefix && (
                <span className="status-cwd-prefix">
                  {folderLabel.prefix}
                  {folderLabel.separator}
                </span>
              )}
              <span>{folderLabel?.name || workingFolder}</span>
              <FiChevronDown aria-hidden="true" />
            </button>
          )}
        </ChatWelcome>
      )}
      <div className="composer-dock" ref={dockRef}>
        {designCard}
        <ChatComposer
          {...composerProps}
          anchor={strip}
          workspace={{
            folderName: folderLabel?.name ?? workingFolder,
            folderPrefix: folderLabel?.prefix,
            folderSeparator: folderLabel?.separator,
            folderTitle: workingFolder,
            onOpenFolder,
            git,
            costUsd,
          }}
        />
      </div>
    </>
  );
}
