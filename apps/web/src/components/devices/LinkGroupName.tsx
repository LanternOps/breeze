// The heading of the Linked Profiles tab: the group's name, and the field that changes it.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Loader2, Pencil } from "lucide-react";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";
import { useRecordFetch } from "@/hooks/useRecordOrg";
import { usePermissions } from "../../lib/permissions";
import { handleActionError, runAction } from "../../lib/runAction";

/** The API's limit (`updateLinkGroupSchema`). */
const MAX_NAME = 255;

export function LinkGroupName({ groupId, name, fallback, onRenamed }: {
  groupId: string;
  name: string | null;
  /** What the heading says for a group without a name. */
  fallback: string;
  onRenamed: (groupId: string, name: string | null) => void;
}) {
  const { t } = useTranslation("devices");
  const fetchWithAuth = useRecordFetch();
  const canRename = usePermissions().can("devices", "write");
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const editRef = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  const editing = draft !== null;

  // The field that had the focus is gone; the button that opened it is back.
  useEffect(() => {
    if (wasEditing.current && !editing) editRef.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (draft === null || saving) return;
    const next = draft.trim() || null;
    if (next === (name || null)) {
      setDraft(null);
      return;
    }
    const failure = t("deviceLinkedProfilesTab.groupName.failed");
    setSaving(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/devices/link-groups/${groupId}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: next }),
          }),
        errorFallback: failure,
        successMessage: t("deviceLinkedProfilesTab.groupName.saved"),
      });
      onRenamed(groupId, next);
      setDraft(null);
    } catch (err) {
      // What was typed stays in the field; the toast says why.
      handleActionError(err, failure);
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <>
        <h3 className="min-w-0 break-words text-sm font-semibold">{name || fallback}</h3>
        {canRename && (
          <button
            ref={editRef}
            type="button"
            data-testid="linked-profiles-edit-name"
            aria-label={t("deviceLinkedProfilesTab.groupName.edit")}
            title={t("deviceLinkedProfilesTab.groupName.edit")}
            onClick={() => setDraft(name ?? "")}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </>
    );
  }

  return (
    <form onSubmit={(event) => void save(event)} className="flex min-w-0 flex-wrap items-center gap-2">
      <input
        autoFocus
        type="text"
        data-testid="linked-profiles-name"
        aria-label={t("deviceLinkedProfilesTab.groupName.label")}
        placeholder={fallback}
        maxLength={MAX_NAME}
        value={draft}
        readOnly={saving}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || saving) return;
          event.stopPropagation();
          setDraft(null);
        }}
        className="w-64 min-w-0 max-w-full rounded-md border bg-background px-3 py-1.5 text-sm"
      />
      <button
        type="submit"
        disabled={saving}
        className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
      >
        {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
        {t("common:actions.save")}
      </button>
      <button
        type="button"
        disabled={saving}
        onClick={() => setDraft(null)}
        className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50"
      >
        {t("common:actions.cancel")}
      </button>
    </form>
  );
}
