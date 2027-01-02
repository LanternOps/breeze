import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { fetchWithAuth } from "../../stores/auth";
import { ActionError, runAction } from "../../lib/runAction";
import { reportActionError } from "../../lib/reportActionError";
import { isUnknownOutcome, requireApiAnswer } from "../../lib/unknownOutcome";
import { useDiscardGuard } from "../settings/useDiscardGuard";
import { Dialog } from "../shared/Dialog";
import MissingFieldsHint from "../shared/MissingFieldsHint";
import { PACKAGE_CATEGORIES } from "./packageCategories";

/** The fields that PATCH /software/catalog/:id takes, as the form holds them. */
export interface PackageFields {
  name: string;
  vendor: string;
  category: string;
  description: string;
  websiteUrl: string;
  iconUrl: string;
  isManaged: boolean;
}

export interface EditablePackage extends PackageFields {
  id: string;
  /** Unset for a package that all organizations of the partner share. */
  orgId?: string;
}

interface Props {
  /** The package to edit; null keeps the dialog closed. */
  item: EditablePackage | null;
  /** Categories of the library, offered next to the standard ones. */
  categories: readonly string[];
  onClose: () => void;
  /** The saved row as the server answered it. */
  onSaved: (id: string, row: Record<string, unknown>) => void;
  /** The package on screen may be old: no answer came, or it is gone. */
  onStale: () => void;
}

const FIELDS = ["name", "vendor", "category", "description", "websiteUrl", "iconUrl", "isManaged"] as const;
const ADDRESSES = ["websiteUrl", "iconUrl"] as const;

const inputCls =
  "w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60";

export function isWebAddress(value: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

const fieldsOf = (item: PackageFields): PackageFields => ({
  name: item.name,
  vendor: item.vendor,
  category: item.category,
  description: item.description,
  websiteUrl: item.websiteUrl,
  iconUrl: item.iconUrl,
  isManaged: item.isManaged,
});

/** Only what the user changed: texts without outer blanks. */
function changesOf(before: PackageFields, form: PackageFields): Partial<PackageFields> {
  const changes: Record<string, string | boolean> = {};
  for (const field of FIELDS) {
    const value = form[field];
    if (value === before[field]) continue;
    const next = typeof value === "string" ? value.trim() : value;
    if (next !== before[field]) changes[field] = next;
  }
  return changes as Partial<PackageFields>;
}

/** Changes the details of a package in the software library, not its versions. */
export default function EditPackageDialog({ item, ...rest }: Props) {
  // A form per package: what was typed for one never stands in another.
  return item ? <EditPackageForm key={item.id} item={item} {...rest} /> : null;
}

function EditPackageForm({ item, categories, onClose, onSaved, onStale }: Omit<Props, "item"> & { item: EditablePackage }) {
  const { t } = useTranslation("policies");
  const id = useId();
  // The package as it was when the dialog opened: a later read of the list does
  // not touch what is typed, nor what counts as a change.
  const [before] = useState(() => fieldsOf(item));
  const [form, setForm] = useState(before);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const set = <K extends keyof PackageFields>(field: K, value: PackageFields[K]) =>
    setForm((prev) => ({ ...prev, [field]: value }));

  const changes = changesOf(before, form);
  const changed = Object.keys(changes).length > 0;
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: changed, busy: saving, closesOnHash: false, onClose });
  const missing = form.name.trim() ? [] : [t("common:labels.name")];
  const addressProblem = (field: (typeof ADDRESSES)[number]): string | null => {
    const next = changes[field];
    if (next === undefined) return null;
    if (next === "") return t("software.editPackageDialog.addressCannotBeRemoved");
    return isWebAddress(next) ? null : t("software.editPackageDialog.addressInvalid");
  };
  const blocked =
    saving || missing.length > 0 || !changed || ADDRESSES.some((field) => addressProblem(field));

  const save = async () => {
    if (blocked || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    const failed = t("software.editPackageDialog.failed");
    // The package's own organization, as for its deletion: in the view of all
    // organizations nothing else tells the server which one is meant.
    const url = item.orgId ? `/software/catalog/${item.id}?orgId=${item.orgId}` : `/software/catalog/${item.id}`;
    try {
      const saved = await runAction<{ data?: Record<string, unknown> }>({
        request: () => fetchWithAuth(url, { method: "PATCH", body: JSON.stringify(changes) }),
        errorFallback: failed,
        successMessage: t("software.editPackageDialog.saved", { name: form.name.trim() }),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: (data) => requireApiAnswer(data) as { data?: Record<string, unknown> },
      });
      onSaved(item.id, { ...item, ...changes, ...saved.data });
    } catch (err) {
      const gone = err instanceof ActionError && err.status === 404;
      if (reportActionError(err, failed) || gone) onStale();
    } finally {
      savingRef.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  const text = (field: "name" | "vendor", label: string, maxLength: number, hint?: string) => (
    <div className="space-y-1">
      <label className="block space-y-1">
        <span className="block text-sm font-medium">{label}</span>
        <input
          value={form[field]}
          maxLength={maxLength}
          disabled={saving}
          onChange={(event) => set(field, event.target.value)}
          aria-describedby={hint ? `${id}-${field}` : undefined}
          className={`h-10 ${inputCls}`}
        />
      </label>
      {hint && <p id={`${id}-${field}`} className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
  const address = (field: (typeof ADDRESSES)[number], label: string, hint?: string) => {
    const problem = addressProblem(field);
    const noteId = `${id}-${field}`;
    return (
      <div className="space-y-1">
        <label className="block space-y-1">
          <span className="block text-sm font-medium">{label}</span>
          <input
            type="url"
            value={form[field]}
            disabled={saving}
            onChange={(event) => set(field, event.target.value)}
            aria-invalid={problem !== null}
            aria-describedby={problem || hint ? noteId : undefined}
            className={`h-10 ${inputCls}`}
          />
        </label>
        {(problem || hint) && (
          <p id={noteId} className={`text-xs ${problem ? "text-destructive" : "text-muted-foreground"}`}>
            {problem ?? hint}
          </p>
        )}
      </div>
    );
  };
  const offered = Array.from(new Set(["", ...PACKAGE_CATEGORIES, ...categories, before.category]));

  return (
    <>
    <Dialog
      open
      onClose={requestClose}
      title={t("software.editPackageDialog.title")}
      labelledBy={`${id}-title`}
      maxWidth="lg"
      className="max-h-[90vh] overflow-y-auto p-6"
    >
      <form
        className="space-y-4"
        noValidate
        data-testid="edit-package-dialog"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div>
          <h3 id={`${id}-title`} className="text-base font-semibold">{t("software.editPackageDialog.title")}</h3>
          {!item.orgId && (
            <p className="mt-1 text-sm text-muted-foreground">{t("software.editPackageDialog.sharedByAll")}</p>
          )}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {text("name", t("common:labels.name"), 200,
            changes.name === undefined ? undefined : t("software.editPackageDialog.nameHint"))}
          {text("vendor", t("software.addPackageModal.vendor"), 200)}
        </div>
        <label className="block space-y-1">
          <span className="block text-sm font-medium">{t("software.addPackageModal.category")}</span>
          <select
            value={form.category}
            disabled={saving}
            onChange={(event) => set("category", event.target.value)}
            className={`h-10 ${inputCls}`}
          >
            {offered.map((category) => (
              <option key={category} value={category}>
                {category ? category.charAt(0).toUpperCase() + category.slice(1) : t("software.editPackageDialog.noCategory")}
              </option>
            ))}
          </select>
        </label>
        <label className="block space-y-1">
          <span className="block text-sm font-medium">{t("common:labels.description")}</span>
          <textarea
            value={form.description}
            maxLength={2000}
            rows={3}
            disabled={saving}
            onChange={(event) => set("description", event.target.value)}
            className={`py-2 ${inputCls}`}
          />
        </label>
        {address("websiteUrl", t("software.editPackageDialog.website"))}
        {address("iconUrl", t("software.editPackageDialog.icon"), t("software.editPackageDialog.iconHint"))}
        <div>
          <label className="flex items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              checked={form.isManaged}
              disabled={saving}
              onChange={(event) => set("isManaged", event.target.checked)}
              aria-describedby={`${id}-managed`}
            />
            {t("software.editPackageDialog.managed")}
          </label>
          <p id={`${id}-managed`} className="mt-1 text-xs text-muted-foreground">{t("software.editPackageDialog.managedHint")}</p>
        </div>
        <MissingFieldsHint id={`${id}-missing`} fields={missing} />
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={requestClose}
            disabled={saving}
            className="h-9 rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:opacity-50"
          >
            {t("common:actions.cancel")}
          </button>
          <button
            type="submit"
            disabled={blocked}
            aria-describedby={missing.length > 0 ? `${id}-missing` : undefined}
            data-testid="edit-package-save"
            className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {t("common:actions.save")}
          </button>
        </div>
      </form>
    </Dialog>
    {discardDialog}
    </>
  );
}
