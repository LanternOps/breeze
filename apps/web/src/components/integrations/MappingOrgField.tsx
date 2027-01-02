import { useEffect, useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useUnsavedGuard } from "../settings/partnerSettings/useUnsavedGuard";
import { useUnsavedForm } from "../settings/unsavedForms";
import type { MappedThing } from "./useMappingMove";

/**
 * The organizations chosen in a mapping list and not saved yet. An arrow key on
 * a closed list is a change at each step, so a choice is a draft until Save.
 * Kept beside the list and not in the row: a search or another page takes the
 * row away, not what was chosen in it.
 */
export function useMappingDrafts<T>(rows: readonly T[], asThing: (row: T) => MappedThing, organizations: readonly { id: string }[]) {
  const { t } = useTranslation("integrations");
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(new Map());

  const choose = (thing: MappedThing, orgId: string) =>
    setDrafts((open) => {
      const next = new Map(open);
      if (orgId === (thing.orgId ?? "")) next.delete(thing.id);
      else next.set(thing.id, orgId);
      return next;
    });

  /** Saved: also when the list could not be read after it and still shows the old organization. */
  const drop = (id: string) =>
    setDrafts((open) => (open.has(id) ? new Map([...open].filter(([other]) => other !== id)) : open));

  // Done by a colleague, no longer in the list, or no longer to choose: nothing is left to save.
  useEffect(() => {
    setDrafts((open) => {
      if (open.size === 0) return open;
      const now = new Map(rows.map(asThing).map((thing) => [thing.id, thing.orgId ?? ""]));
      const kept = [...open].filter(([id, orgId]) =>
        now.has(id) && now.get(id) !== orgId && (orgId === "" || organizations.some((org) => org.id === orgId)));
      return kept.length === open.size ? open : new Map(kept);
    });
    // `asThing` is a function of the module.
  }, [rows, organizations]);

  useUnsavedGuard(drafts.size > 0, t("mappingDraft.leave"));
  // And the page asks before another entry takes the list away.
  useUnsavedForm(drafts.size > 0);

  return { of: (thing: MappedThing) => drafts.get(thing.id), choose, drop };
}

interface Props {
  thing: MappedThing;
  organizations: readonly { id: string; name: string }[];
  /** The choice for no organization. */
  placeholder: string;
  drafts: Pick<ReturnType<typeof useMappingDrafts>, "of" | "choose">;
  mayChange: boolean;
  busy: boolean;
  /** Asks or sends, as `useMappingMove` decides. */
  onSave(orgId: string | null): void;
  testId: string;
  /** What else the row offers while nothing in it waits to be saved. */
  children?: ReactNode;
}

const BUTTON =
  "inline-flex h-9 shrink-0 items-center rounded-md px-3 text-xs font-medium aria-disabled:cursor-not-allowed aria-disabled:opacity-50";

/**
 * The organization of one thing of a vendor. Save and Discard go when they have
 * done their work: the list around it gives their focus to the field
 * (`useListFocus`; the row carries `data-focus-row`).
 */
export function MappingOrgField({ thing, organizations, placeholder, drafts, mayChange, busy, onSave, testId, children }: Props) {
  const { t } = useTranslation("integrations");
  const noteId = useId();
  const saved = thing.orgId ?? "";
  const value = drafts.of(thing) ?? saved;
  const changed = value !== saved;

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={value}
          onChange={(event) => {
            if (!busy) drafts.choose(thing, event.target.value);
          }}
          aria-label={t("mappingMove.field", { name: thing.name })}
          aria-describedby={changed ? noteId : undefined}
          disabled={!mayChange}
          aria-disabled={busy || undefined}
          data-focus-first=""
          className={`h-9 w-full max-w-xs rounded-md border bg-background px-2 text-sm outline-hidden focus:ring-2 focus:ring-primary/30 disabled:opacity-50 aria-disabled:opacity-50 ${changed ? "border-warning-strong" : ""}`}
          data-testid={testId}
        >
          <option value="">{placeholder}</option>
          {thing.orgId && !organizations.some((org) => org.id === thing.orgId) && (
            <option value={thing.orgId}>{thing.orgName ?? thing.orgId}</option>
          )}
          {organizations.map((org) => (
            <option key={org.id} value={org.id}>
              {org.name}
            </option>
          ))}
        </select>
        {changed ? (
          <>
            <button
              type="button"
              onClick={() => {
                if (!busy && mayChange) onSave(value || null);
              }}
              aria-disabled={busy || !mayChange}
              aria-label={t("mappingDraft.saveFor", { name: thing.name })}
              className={`${BUTTON} bg-primary text-primary-foreground hover:opacity-90`}
              data-testid={`${testId}-save`}
            >
              {t("common:actions.save")}
            </button>
            <button
              type="button"
              onClick={() => {
                if (!busy) drafts.choose(thing, saved);
              }}
              aria-disabled={busy}
              aria-label={t("mappingDraft.discardFor", { name: thing.name })}
              className={`${BUTTON} border hover:bg-muted`}
              data-testid={`${testId}-discard`}
            >
              {t("mappingDraft.discard")}
            </button>
          </>
        ) : (
          children
        )}
      </div>
      {/* Always there, so that the text is read out when it comes. */}
      <p id={noteId} role="status" className="text-xs text-warning-ink">
        {changed ? t("mappingDraft.notSaved") : null}
      </p>
    </>
  );
}
