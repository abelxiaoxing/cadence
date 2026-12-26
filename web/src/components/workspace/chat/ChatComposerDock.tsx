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
  leaving?: boolean;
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
  deck?: ReactNode;
  designCard?: ReactNode;
  git?: WorkspaceGit;
  costUsd?: number;
  composerProps: Omit<ChatComposerProps, "anchor" | "workspace">;
}

export function ChatComposerDock({
  t,
  centerEntry,
  leaving,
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
  deck,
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
            ? t("Editing message")
            : t("Continuing from here")}
        </strong>
        {anchor.label && (
          <span className="composer-anchor-quote">{anchor.label}</span>
        )}
        {attaching && <span>{t("Reading the message's images…")}</span>}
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
          title={t("Cancel")}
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
        <span>{t("Earlier branch")}</span>
      </div>
    </div>
  ) : undefined;

  return (
    <>
      {(centerEntry || (leaving && !mobile && !hidden)) && (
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
      <div className="composer-island" ref={dockRef}>
        {deck}
        <div className="composer-dock">
          {designCard}
          <ChatComposer
            {...composerProps}
            anchor={strip}
            workspace={
              mobile
                ? undefined
                : {
                    folderName: folderLabel?.name ?? workingFolder,
                    folderPrefix: folderLabel?.prefix,
                    folderSeparator: folderLabel?.separator,
                    folderTitle: workingFolder,
                    onOpenFolder,
                    git,
                    costUsd,
                  }
            }
          />
        </div>
      </div>
    </>
  );
}
