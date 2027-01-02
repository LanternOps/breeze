import { useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useUnsavedForm } from "../../settings/unsavedForms";
import type { UpdateRuleSetInput, YaraRuleSetSummary } from "./ruleSetsApi";

const FIELD = "mt-1 w-full rounded-md border bg-background px-3 text-sm";

/** The name and the description of a rule set. It sends only what the person changed. */
export default function RuleSetDetailsForm({
  set,
  busy,
  onSave,
  onClose,
}: {
  set: Pick<YaraRuleSetSummary, "name" | "description">;
  busy: boolean;
  onSave: (patch: UpdateRuleSetInput) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("security");
  const id = useId();
  // As the form was opened: the set can be read again meanwhile, with a change by someone else.
  const [opened] = useState({ name: set.name, description: set.description ?? "" });
  const [name, setName] = useState(opened.name);
  const [description, setDescription] = useState(opened.description);
  const patch: UpdateRuleSetInput = {
    ...(name.trim() !== opened.name.trim() ? { name: name.trim() } : {}),
    ...(description.trim() !== opened.description.trim() ? { description: description.trim() } : {}),
  };
  const changed = Object.keys(patch).length > 0;
  useUnsavedForm(changed);
  // The pencil that opened the form is gone, and the focus with it. The form can open late,
  // after a read: then not from who went on to something else.
  const nameRef = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (!document.activeElement || document.activeElement === document.body) nameRef.current?.focus();
  }, []);

  return (
    <form
      className="w-full max-w-xl space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (busy || name.trim() === "") return;
        if (changed) onSave(patch);
        else onClose();
      }}
    >
      <div>
        <label htmlFor={`${id}-name`} className="text-xs font-medium text-muted-foreground">{t("detectionRules.create.name")}</label>
        <input
          ref={nameRef}
          id={`${id}-name`}
          data-testid="rule-set-name-input"
          value={name}
          maxLength={255}
          readOnly={busy}
          onChange={(e) => setName(e.target.value)}
          className={`${FIELD} h-9`}
        />
      </div>
      <div>
        <label htmlFor={`${id}-description`} className="text-xs font-medium text-muted-foreground">{t("detectionRules.create.description")}</label>
        <textarea
          id={`${id}-description`}
          data-testid="rule-set-description-input"
          value={description}
          maxLength={2000}
          readOnly={busy}
          rows={3}
          onChange={(e) => setDescription(e.target.value)}
          className={`${FIELD} py-2`}
        />
      </div>
      <div className="flex gap-2">
        <button
          type="submit"
          data-testid="rule-set-details-save"
          disabled={busy || name.trim() === ""}
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
        >
          {t("common:actions.save")}
        </button>
        <button type="button" data-testid="rule-set-details-cancel" onClick={onClose} className="rounded-md border px-3 py-1.5 text-sm">
          {t("common:actions.cancel")}
        </button>
      </div>
    </form>
  );
}
