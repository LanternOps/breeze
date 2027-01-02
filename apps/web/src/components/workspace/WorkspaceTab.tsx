import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { ActionMenu, type ActionMenuItem } from "../shared/ActionMenu";
import { useTranslation } from "react-i18next";

interface WorkspaceTabProps {
  id: string;
  title: string;
  isActive: boolean;
  unreadCount: number;
  hasApprovalPending: boolean;
  isStreaming: boolean;
  onSelect: () => void;
  onClose: () => void;
  onRename: (title: string) => void;
  /** #9427 W3: present only when the tab holds a session that can move to the side panel. */
  onContinueInPanel?: () => void;
}

const tabShellClassName = (isActive: boolean) =>
  cn(
    "group relative flex min-w-0 max-w-[200px] items-center gap-1.5 rounded-t-lg border border-b-0 px-3 py-2 text-sm font-medium transition-colors",
    isActive
      ? "border-border bg-muted text-foreground"
      : "border-transparent bg-muted/30 text-muted-foreground hover:bg-muted/50 hover:text-foreground",
  );

export default function WorkspaceTab({
  title,
  isActive,
  unreadCount,
  hasApprovalPending,
  isStreaming,
  onSelect,
  onClose,
  onRename,
  onContinueInPanel,
}: WorkspaceTabProps) {
  const { t } = useTranslation("ai");
  const [isEditing, setIsEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState(title);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isEditing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [isEditing]);

  const startEditing = () => {
    setDraftTitle(title);
    setIsEditing(true);
  };

  const commitRename = () => {
    const trimmed = draftTitle.trim();
    if (trimmed && trimmed !== title) {
      onRename(trimmed);
    }
    setIsEditing(false);
  };

  const cancelRename = () => {
    setDraftTitle(title);
    setIsEditing(false);
  };

  // An <input> cannot be a descendant of the tab's <button> (invalid HTML —
  // interactive content inside interactive content), so the editing state
  // renders a plain <div> shell instead of swapping content inside the button.
  if (isEditing) {
    return (
      <div className={tabShellClassName(isActive)} data-testid="workspace-tab-editing">
        {isStreaming && (
          <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-primary" />
        )}
        <input
          ref={inputRef}
          type="text"
          value={draftTitle}
          onChange={(e) => setDraftTitle(e.target.value)}
          onBlur={commitRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitRename();
            } else if (e.key === "Escape") {
              e.preventDefault();
              cancelRename();
            }
          }}
          maxLength={255}
          aria-label={t("workspaceTab.renameLabel")}
          data-testid="workspace-tab-rename-input"
          className="min-w-0 max-w-[150px] rounded border border-primary bg-background px-1 py-0.5 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
        />
      </div>
    );
  }

  const menuItems: ActionMenuItem[] = [
    { id: "rename", label: t("workspaceTab.renameLabel"), onSelect: startEditing, testId: "workspace-tab-rename" },
    ...(onContinueInPanel
      ? [{
        id: "continue-in-panel",
        label: t("aiConversationMove.continueInPanel"),
        onSelect: onContinueInPanel,
        testId: "workspace-tab-continue-in-panel",
      }]
      : []),
  ];

  // Gate B #8: the tab is a div role="tab" holding sibling buttons (select,
  // menu, close), so no interactive element nests inside a <button>.
  return (
    <div
      role="tab"
      aria-selected={isActive}
      className={tabShellClassName(isActive)}
      data-testid="workspace-tab"
    >
      <button
        type="button"
        onClick={onSelect}
        className="flex min-w-0 items-center gap-1.5"
        data-testid="workspace-tab-select"
      >
        {/* Streaming indicator */}
        {isStreaming && (
          <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-primary" />
        )}

        <span
          className="truncate"
          data-testid="workspace-tab-title"
          title={t("workspaceTab.renameHint")}
          onDoubleClick={(e) => {
            e.stopPropagation();
            startEditing();
          }}
        >
          {title}
        </span>

        {/* Unread badge */}
        {unreadCount > 0 && !isActive && (
          <span className="flex h-4 min-w-[16px] shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground">
            {unreadCount > 9 ? "9+" : unreadCount}
          </span>
        )}

        {/* Approval pending dot */}
        {hasApprovalPending && !isActive && (
          <span
            className="h-2 w-2 shrink-0 rounded-full bg-warning-strong"
            title={t("workspaceTab.approvalPending")}
          />
        )}
      </button>

      <ActionMenu
        label={t("aiConversationMove.tabMenu")}
        items={menuItems}
        testId="workspace-tab-menu"
        triggerTabIndex={isActive ? 0 : -1}
        triggerClassName={cn(
          "shrink-0 rounded p-0.5 transition-colors hover:bg-muted-foreground/20",
          isActive
            ? "text-muted-foreground hover:text-foreground"
            : "text-muted-foreground opacity-0 focus-visible:opacity-100 group-hover:opacity-100",
        )}
      />

      {/* Close button */}
      <button
        type="button"
        tabIndex={-1}
        onClick={onClose}
        aria-label={t("common:actions.close")}
        data-testid="workspace-tab-close"
        className={cn(
          "shrink-0 rounded p-0.5 transition-colors hover:bg-muted-foreground/20",
          isActive
            ? "text-muted-foreground hover:text-foreground"
            : "text-muted-foreground opacity-0 group-hover:opacity-100",
        )}
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}
