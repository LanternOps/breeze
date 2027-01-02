import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, ArrowLeft } from "lucide-react";
import type { HypervBackupMethod } from "@breeze/shared";
import { runAction, ActionError, handleActionError } from "@/lib/runAction";
import { scrollErrorIntoView } from "@/lib/scrollToError";
import { i18n } from "@/lib/i18n";
import { fetchWithAuth } from "../../stores/auth";
import { useHypervCheckpointAvailability } from "../../hooks/useHypervCheckpointAvailability";
import {
  ToggleRow,
  FieldError,
  PathList,
} from "../configurationPolicies/featureTabs/backupTabPrimitives";
import { useUnsavedForm } from "../settings/unsavedForms";
import { useDiscardGuard } from "../settings/useDiscardGuard";
import {
  buildSelectionsPayload,
  inflateSelections,
  type BackupProfile,
  type Draft,
  type DraftSelections,
} from "./backupProfileDraft";

// ── Source section wrapper (flat editor: all four always visible) ─────────────
function SourceSection({
  title,
  description,
  enabled,
  onToggle,
  children,
}: {
  title: string;
  description: string;
  enabled: boolean;
  onToggle: (v: boolean) => void;
  children?: React.ReactNode;
}) {
  return (
    <div className="rounded-md border">
      <div className="flex items-center justify-between gap-4 px-4 py-3">
        <div>
          <p className="text-sm font-medium">{title}</p>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={title}
          onClick={() => onToggle(!enabled)}
          className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring ${enabled ? "bg-emerald-500/80" : "bg-muted"}`}
        >
          <span
            className={`inline-block h-5 w-5 rounded-full bg-white transition ${enabled ? "translate-x-5" : "translate-x-1"}`}
          />
        </button>
      </div>
      {enabled && children && (
        <div className="space-y-4 border-t px-4 py-4">{children}</div>
      )}
    </div>
  );
}

/** A list with the field that adds to it, under the name they share. */
function NamedList({ label, children }: { label: string; children: React.ReactNode }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id}>
      <span id={id} className="text-xs font-medium text-muted-foreground">
        {label}
      </span>
      <div className="mt-2">{children}</div>
    </div>
  );
}

// Backup method and consistency selects of the Hyper-V section. Its own
// component so the availability request is made only while the Hyper-V
// section is open, for the profile's own org (a partner-wide or new profile
// asks without one, i.e. for the ambient scope).
//
// While the server does not offer the checkpoint method for the org the select
// is hidden, but a stored `checkpoint` value is shown as a note and is not
// touched: saving the profile keeps it.
function HypervMethodFields({
  orgId,
  method,
  consistencyType,
  onChange,
}: {
  orgId: string | null;
  method: HypervBackupMethod;
  consistencyType: string;
  onChange: (patch: { method?: HypervBackupMethod; consistencyType?: string }) => void;
}) {
  const status = useHypervCheckpointAvailability(orgId);
  const checkpointSelected = status === "available" && method === "checkpoint";
  return (
    <>
      {status === "available" ? (
        <div>
          <label
            htmlFor="backup-profile-hyperv-method"
            className="text-xs font-medium text-muted-foreground"
          >
            {i18n.t("backup:profiles.hypervMethodLabel")}
          </label>
          <select
            id="backup-profile-hyperv-method"
            data-testid="backup-profile-hyperv-method"
            value={method}
            aria-describedby="backup-profile-hyperv-method-help"
            onChange={(e) =>
              onChange({ method: e.target.value === "checkpoint" ? "checkpoint" : "export" })
            }
            className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
          >
            <option value="export">{i18n.t("backup:profiles.hypervMethodExport")}</option>
            <option value="checkpoint">{i18n.t("backup:profiles.hypervMethodCheckpoint")}</option>
          </select>
          <p
            id="backup-profile-hyperv-method-help"
            className="mt-1 text-xs text-muted-foreground"
          >
            {i18n.t("backup:profiles.hypervMethodHelp")}
          </p>
        </div>
      ) : method === "checkpoint" && status === "unavailable" ? (
        <p
          data-testid="backup-profile-hyperv-method-off-note"
          className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-ink"
        >
          {i18n.t("backup:profiles.hypervMethodOffNote")}
        </p>
      ) : method === "checkpoint" && status === "error" ? (
        <p
          data-testid="backup-profile-hyperv-method-check-failed-note"
          className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-ink"
        >
          {i18n.t("backup:profiles.hypervMethodCheckFailedNote")}
        </p>
      ) : null}
      <div>
        <label
          htmlFor="backup-profile-hyperv-consistency"
          className="text-xs font-medium text-muted-foreground"
        >
          {i18n.t("backup:profiles.hypervConsistencyLabel")}
        </label>
        <select
          id="backup-profile-hyperv-consistency"
          data-testid="backup-profile-hyperv-consistency"
          disabled={checkpointSelected}
          value={consistencyType}
          onChange={(e) => onChange({ consistencyType: e.target.value })}
          className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
        >
          <option value="application">{i18n.t("backup:profiles.hypervConsistencyApp")}</option>
          <option value="crash">{i18n.t("backup:profiles.hypervConsistencyCrash")}</option>
        </select>
        {checkpointSelected ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {i18n.t("backup:profiles.hypervConsistencyCheckpointNote")}
          </p>
        ) : (
          <p
            data-testid="backup-profile-hyperv-consistency-export-help"
            className="mt-1 text-xs text-muted-foreground"
          >
            {i18n.t("backup:profiles.hypervConsistencyExportHelp")}
          </p>
        )}
      </div>
    </>
  );
}

// DOM order of the fields validate() can flag — used to scroll to whichever
// invalid field appears first in the panel (#6494).
const FIELD_ERROR_ORDER = ["name", "sources", "filePaths"] as const;

type BackupProfileEditorProps = {
  /** The profile as it was when the editor opened; null creates one. */
  profile: BackupProfile | null;
  /** What a new profile starts with. */
  startWith: () => DraftSelections;
  allOrganizations: boolean;
  canManagePartnerWide: boolean;
  onClose: () => void;
  onSaved: () => void;
};

/** Create or edit one profile. Mounted once per profile, so a list that is read again leaves the typed text alone. */
export function BackupProfileEditor({
  profile,
  startWith,
  allOrganizations,
  canManagePartnerWide,
  onClose,
  onSaved,
}: BackupProfileEditorProps) {
  const { t } = useTranslation(["backup", "settings"]);
  const editingId = profile?.id ?? null;
  const [stored] = useState<Draft>(() => profile
    ? {
        name: profile.name,
        description: profile.description ?? "",
        ownerScope: profile.partnerId ? "partner" : "organization",
        isActive: profile.isActive,
        selections: inflateSelections(profile.selections),
      }
    : {
        name: "",
        description: "",
        // A new profile belongs to the organization in the header; without one
        // it can only be for all of them.
        ownerScope: allOrganizations ? "partner" : "organization",
        isActive: true,
        selections: startWith(),
      });
  const [draft, setDraft] = useState<Draft>(stored);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const fieldErrorRefs = useRef<Record<string, HTMLElement | null>>({});
  const [saving, setSaving] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const dirty = JSON.stringify(draft) !== JSON.stringify(stored);
  useUnsavedForm(dirty);
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty,
    busy: saving,
    onClose,
    // This form is a page, not a window.
    question: {
      title: t("settings:discardChanges.title"),
      message: t("settings:partnerSettingsPage.unsavedConfirm"),
      confirmLabel: t("settings:discardChanges.confirm"),
    },
  });

  const updateSelections = <K extends keyof DraftSelections>(
    source: K,
    patch: Partial<DraftSelections[K]>,
  ) => {
    setDraft((prev) => ({
      ...prev,
      selections: {
        ...prev.selections,
        [source]: { ...prev.selections[source], ...patch },
      },
    }));
  };

  const validate = (): boolean => {
    const errors: Record<string, string> = {};
    if (!draft.name.trim()) {
      errors.name = i18n.t("backup:profiles.nameRequired");
    }
    const anyEnabled =
      draft.selections.file.enabled ||
      draft.selections.system_image.enabled ||
      draft.selections.mssql.enabled ||
      draft.selections.hyperv.enabled;
    if (!anyEnabled) {
      errors.sources = i18n.t("backup:profiles.needSource");
    }
    if (draft.selections.file.enabled && draft.selections.file.paths.length === 0) {
      errors.filePaths = i18n.t("backup:profiles.needPaths");
    }
    setFieldErrors(errors);
    // Bring the first invalid field into view — without this, submitting an
    // invalid form whose error renders above the fold reads as a no-op (#6494).
    const firstInvalidField = FIELD_ERROR_ORDER.find((field) => errors[field]);
    if (firstInvalidField) {
      scrollErrorIntoView(fieldErrorRefs.current[firstInvalidField]);
    }
    return Object.keys(errors).length === 0;
  };

  const handleSave = async () => {
    if (saving || !validate()) return;
    setSaving(true);
    try {
      const body = editingId
        ? {
            name: draft.name.trim(),
            description: draft.description.trim() || null,
            isActive: draft.isActive,
            selections: buildSelectionsPayload(draft.selections),
          }
        : {
            name: draft.name.trim(),
            ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
            ownerScope: draft.ownerScope,
            isActive: draft.isActive,
            selections: buildSelectionsPayload(draft.selections),
          };
      await runAction({
        request: () =>
          fetchWithAuth(editingId ? `/backup/profiles/${editingId}` : "/backup/profiles", {
            method: editingId ? "PATCH" : "POST",
            body: JSON.stringify(body),
          }),
        errorFallback: editingId
          ? i18n.t("backup:profiles.updateFailed")
          : i18n.t("backup:profiles.createFailed"),
        successMessage: editingId
          ? i18n.t("backup:profiles.updated")
          : i18n.t("backup:profiles.created"),
      });
      // Left meanwhile: what is open now is not this profile's.
      if (mounted.current) onSaved();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        handleActionError(err, editingId
          ? i18n.t("backup:profiles.updateFailed")
          : i18n.t("backup:profiles.createFailed"));
      }
    } finally {
      setSaving(false);
    }
  };

  // ── Editor ───────────────────────────────────────────────────────────────────
  return (
    <div className="max-w-3xl space-y-5">
      <button
        type="button"
        onClick={requestClose}
        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground transition hover:text-foreground"
      >
        <ArrowLeft className="h-4 w-4" />
        {i18n.t("common:actions.back")}
      </button>

      <div>
        <h2 className="text-lg font-semibold">
          {editingId
            ? i18n.t("backup:profiles.editTitle")
            : i18n.t("backup:profiles.createTitle")}
        </h2>
        <p className="text-sm text-muted-foreground">
          {i18n.t("backup:profiles.editorSubtitle")}
        </p>
      </div>

      <div className="space-y-4">
        <div ref={(el) => { fieldErrorRefs.current.name = el; }}>
          <label htmlFor="backup-profile-name" className="text-xs font-medium text-muted-foreground">
            {i18n.t("backup:profiles.nameLabel")}
          </label>
          <input
            id="backup-profile-name"
            value={draft.name}
            onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
            placeholder={i18n.t("backup:profiles.namePlaceholder")}
            className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
          <FieldError message={fieldErrors.name} />
        </div>

        <div>
          <label htmlFor="backup-profile-description" className="text-xs font-medium text-muted-foreground">
            {i18n.t("backup:profiles.descriptionLabel")}
          </label>
          <input
            id="backup-profile-description"
            value={draft.description}
            onChange={(e) =>
              setDraft((prev) => ({ ...prev, description: e.target.value }))
            }
            className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>

        {/* Ownership axis is create-only (immutable after, like every dual-axis table) */}
        {!editingId && (
          <div>
            <span id="backup-profile-scope-label" className="text-xs font-medium text-muted-foreground">
              {i18n.t("backup:profiles.scopeLabel")}
            </span>
            <div role="radiogroup" aria-labelledby="backup-profile-scope-label" className="mt-2 grid gap-3 sm:grid-cols-2">
              {(
                [
                  {
                    value: "organization" as const,
                    label: i18n.t("backup:profiles.scopeOrg"),
                    hint: i18n.t("backup:profiles.scopeOrgHint"),
                  },
                  {
                    value: "partner" as const,
                    label: i18n.t("backup:profiles.scopePartner"),
                    hint: i18n.t("backup:profiles.scopePartnerHint"),
                  },
                ] as const
              ).filter((option) => (
                option.value === "partner" ? canManagePartnerWide : !allOrganizations
              )).map((option) => (
                <label
                  key={option.value}
                  className={`flex cursor-pointer flex-col gap-0.5 rounded-md border p-3 text-sm transition has-focus-visible:ring-2 has-focus-visible:ring-ring ${
                    draft.ownerScope === option.value
                      ? "border-primary/40 bg-primary/10"
                      : "border-muted hover:border-muted-foreground/30"
                  }`}
                >
                  <input
                    type="radio"
                    name="profileOwnerScope"
                    value={option.value}
                    checked={draft.ownerScope === option.value}
                    onChange={() =>
                      setDraft((prev) => ({ ...prev, ownerScope: option.value }))
                    }
                    className="sr-only"
                  />
                  <span className="font-medium text-foreground">{option.label}</span>
                  <span className="text-xs text-muted-foreground">{option.hint}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        <ToggleRow
          label={i18n.t("backup:profiles.activeLabel")}
          description={i18n.t("backup:profiles.activeDescription")}
          checked={draft.isActive}
          onChange={(checked) => setDraft((prev) => ({ ...prev, isActive: checked }))}
        />
      </div>

      <div className="space-y-3">
        <div ref={(el) => { fieldErrorRefs.current.sources = el; }}>
          <h3 className="text-sm font-semibold">
            {i18n.t("backup:profiles.sourcesTitle")}
          </h3>
          <p className="text-xs text-muted-foreground">
            {i18n.t("backup:profiles.sourcesSubtitle")}
          </p>
          <FieldError message={fieldErrors.sources} />
        </div>

        <SourceSection
          title={i18n.t("backup:profiles.sourceFile")}
          description={i18n.t("backup:profiles.fileDesc")}
          enabled={draft.selections.file.enabled}
          onToggle={(v) => updateSelections("file", { enabled: v })}
        >
          <div ref={(el) => { fieldErrorRefs.current.filePaths = el; }}>
            <NamedList label={i18n.t("backup:profiles.pathsLabel")}>
              <PathList
                items={draft.selections.file.paths}
                backupFolders
                onAdd={(value) =>
                  updateSelections("file", {
                    paths: [...draft.selections.file.paths, value],
                  })
                }
                onRemove={(value) =>
                  updateSelections("file", {
                    paths: draft.selections.file.paths.filter((p) => p !== value),
                  })
                }
                inputLabel={i18n.t("backup:profiles.pathsLabel")}
                placeholder={i18n.t("backup:profiles.pathsPlaceholder")}
                emptyLabel={i18n.t("backup:profiles.noPaths")}
              />
            </NamedList>
            <FieldError message={fieldErrors.filePaths} />
          </div>
          <NamedList label={i18n.t("backup:profiles.excludesLabel")}>
            <PathList
              items={draft.selections.file.excludes}
              onAdd={(value) =>
                updateSelections("file", {
                  excludes: [...draft.selections.file.excludes, value],
                })
              }
              onRemove={(value) =>
                updateSelections("file", {
                  excludes: draft.selections.file.excludes.filter((p) => p !== value),
                })
              }
              inputLabel={i18n.t("backup:profiles.excludesLabel")}
              placeholder={i18n.t("backup:profiles.excludesPlaceholder")}
              emptyLabel={i18n.t("backup:profiles.noExcludes")}
            />
          </NamedList>
        </SourceSection>

        <SourceSection
          title={i18n.t("backup:profiles.sourceSystemState")}
          description={i18n.t("backup:profiles.systemStateDesc")}
          enabled={draft.selections.system_image.enabled}
          onToggle={(v) => updateSelections("system_image", { enabled: v })}
        >
          <ToggleRow
            label={i18n.t("backup:profiles.includeSystemStateLabel")}
            description={i18n.t("backup:profiles.includeSystemStateDesc")}
            checked={draft.selections.system_image.includeSystemState}
            onChange={(checked) =>
              updateSelections("system_image", { includeSystemState: checked })
            }
          />
        </SourceSection>

        <SourceSection
          title={i18n.t("backup:profiles.sourceSql")}
          description={i18n.t("backup:profiles.sqlDesc")}
          enabled={draft.selections.mssql.enabled}
          onToggle={(v) => updateSelections("mssql", { enabled: v })}
        >
          <div>
            <label htmlFor="backup-profile-sql-type" className="text-xs font-medium text-muted-foreground">
              {i18n.t("backup:profiles.sqlBackupTypeLabel")}
            </label>
            <select
              id="backup-profile-sql-type"
              value={draft.selections.mssql.backupType}
              onChange={(e) =>
                updateSelections("mssql", { backupType: e.target.value })
              }
              className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
            >
              <option value="full">{i18n.t("backup:profiles.sqlFull")}</option>
              <option value="differential">
                {i18n.t("backup:profiles.sqlDifferential")}
              </option>
              <option value="log">{i18n.t("backup:profiles.sqlLog")}</option>
            </select>
          </div>
          <NamedList label={i18n.t("backup:profiles.sqlExcludeDbLabel")}>
            <PathList
              items={draft.selections.mssql.excludeDatabases}
              onAdd={(value) =>
                updateSelections("mssql", {
                  excludeDatabases: [
                    ...draft.selections.mssql.excludeDatabases,
                    value,
                  ],
                })
              }
              onRemove={(value) =>
                updateSelections("mssql", {
                  excludeDatabases: draft.selections.mssql.excludeDatabases.filter(
                    (name) => name !== value,
                  ),
                })
              }
              inputLabel={i18n.t("backup:profiles.sqlExcludeDbLabel")}
              placeholder={i18n.t("backup:profiles.sqlExcludeDbPlaceholder")}
              emptyLabel={i18n.t("backup:profiles.noExcludedDbs")}
            />
          </NamedList>
        </SourceSection>

        <SourceSection
          title={i18n.t("backup:profiles.sourceHyperv")}
          description={i18n.t("backup:profiles.hypervDesc")}
          enabled={draft.selections.hyperv.enabled}
          onToggle={(v) => updateSelections("hyperv", { enabled: v })}
        >
          <HypervMethodFields
            orgId={profile?.orgId ?? null}
            method={draft.selections.hyperv.method}
            consistencyType={draft.selections.hyperv.consistencyType}
            onChange={(patch) => updateSelections("hyperv", patch)}
          />
          <NamedList label={i18n.t("backup:profiles.hypervExcludeVmsLabel")}>
            <PathList
              items={draft.selections.hyperv.excludeVms}
              onAdd={(value) =>
                updateSelections("hyperv", {
                  excludeVms: [...draft.selections.hyperv.excludeVms, value],
                })
              }
              onRemove={(value) =>
                updateSelections("hyperv", {
                  excludeVms: draft.selections.hyperv.excludeVms.filter(
                    (name) => name !== value,
                  ),
                })
              }
              inputLabel={i18n.t("backup:profiles.hypervExcludeVmsLabel")}
              placeholder={i18n.t("backup:profiles.hypervExcludeVmsPlaceholder")}
              emptyLabel={i18n.t("backup:profiles.noExcludedVms")}
            />
          </NamedList>
        </SourceSection>
      </div>

      <div className="flex items-center justify-end gap-2 border-t pt-4">
        <button
          type="button"
          onClick={requestClose}
          className="rounded-md border px-4 py-2 text-sm font-medium transition hover:bg-muted"
        >
          {i18n.t("common:actions.cancel")}
        </button>
        <button
          type="button"
          onClick={() => void handleSave()}
          aria-disabled={saving || undefined}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          {saving && <Loader2 className="h-4 w-4 animate-spin" />}
          {i18n.t("common:actions.save")}
        </button>
      </div>
      {discardDialog}
    </div>
  );
}
