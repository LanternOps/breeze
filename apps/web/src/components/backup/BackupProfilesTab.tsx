import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Plus, ArrowLeft } from "lucide-react";
import { fetchWithAuth, useAuthStore } from "../../stores/auth";
import { LoadErrorState } from "../shared/states/LoadErrorState";
import { LoadingState } from "../shared/states/LoadingState";
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from "../shared/states/loadError";
import { useOrgScope } from "@/hooks/useOrgScope";
import { usePermissions } from "@/lib/permissions";
import { runAction, ActionError, handleActionError } from "@/lib/runAction";
import { setHashParams, useHashParam } from "@/lib/useHashParam";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { Dialog } from "../shared/Dialog";
import { EntityLink } from "../shared/EntityLink";
import { ObjectList } from "../shared/list/ObjectList";
import { useListFocus } from "../shared/list/useListFocus";
import type { ActionTargets, ListColumn, ObjectAction } from "../shared/list/types";
import { ScopeBadge } from "../shared/ScopeBadge";
import { BackupProfileEditor } from "./BackupProfileEditor";
import { BackupProfilePolicies } from "./BackupProfilePolicies";
import { createTemplates, selectionChips, type BackupProfile, type Template } from "./backupProfileDraft";
import { LinkNotFound, useLinkNotFound } from "./LinkNotFound";
import { readJsonBody } from "@/lib/readJsonBody";

export { createTemplates, selectionChips, type BackupProfile } from "./backupProfileDraft";

/** `profile` in the address while a new one is made; `template` beside it once one was picked. */
const NEW = "new";
const WRITE = "backup:write";

type ReferencingPolicy = { policyId: string; policyName: string };

function TemplateGrid({ templates, onPick }: { templates: Template[]; onPick: (template: Template) => void }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {templates.map((template) => {
        const Icon = template.icon;
        return (
          <button
            key={template.id}
            type="button"
            onClick={() => onPick(template)}
            className="flex flex-col gap-1 rounded-md border p-3 text-left transition hover:border-primary/40 hover:bg-primary/5 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="flex items-center gap-2 text-sm font-medium">
              <Icon className="h-4 w-4 text-muted-foreground" />
              {template.title}
            </span>
            <span className="text-xs text-muted-foreground">{template.description}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Why a profile cannot be deleted: the configuration policies that use it, as links. */
function ProfileInUseDialog({ profile, blockedBy, onClose }: {
  profile: BackupProfile;
  blockedBy: ReferencingPolicy[] | null;
  onClose: () => void;
}) {
  const { t } = useTranslation(["backup", "common"]);
  const mayOpen = usePermissions().can("devices", "read");
  const policies = blockedBy ?? profile.policies?.map(({ id, name }) => ({ policyId: id, policyName: name })) ?? [];
  const title = t("backup:profiles.inUseTitle", { name: profile.name });
  return (
    <Dialog open onClose={onClose} title={title} maxWidth="md" className="p-6">
      <div className="space-y-3 break-words">
        <h3 className="text-base font-semibold">{title}</h3>
        <p className="text-sm text-muted-foreground">
          {t("backup:profiles.deleteInUse", { count: Math.max(profile.inUseByPolicies, policies.length) })}
        </p>
        {policies.length > 0 && (
          <div data-testid="backup-profile-used-by" className="flex max-h-48 flex-wrap items-center gap-x-3 overflow-y-auto text-sm">
            <span className="text-muted-foreground">{t("backup:profiles.usedByPolicies")}</span>
            {policies.map((policy) => (mayOpen
              ? <EntityLink key={policy.policyId} kind="policy" id={policy.policyId} name={policy.policyName} />
              : <span key={policy.policyId}>{policy.policyName}</span>
            ))}
          </div>
        )}
      </div>
      <div className="mt-6 flex justify-end">
        <button type="button" onClick={onClose} className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted">
          {t("common:actions.close")}
        </button>
      </div>
    </Dialog>
  );
}

// ── Main component ─────────────────────────────────────────────────────────────
export default function BackupProfilesTab() {
  const { t } = useTranslation(["backup", "common"]);
  const [profiles, setProfiles] = useState<BackupProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  // False when the server refuses this user's changes whatever the role allows
  // (a user limited to sites). Absent on an older API: the role alone decides.
  const [writable, setWritable] = useState(true);
  const { permissions, can } = usePermissions();
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide !== false);
  const allOrganizations = useOrgScope().scope === "all";
  const canWrite = writable && can("backup", "write");
  const canChange = (profile: BackupProfile) => canWrite && (!profile.partnerId || canManagePartnerWide);
  // Without an organization in the header a new profile can only be for all of them.
  const canCreate = canWrite && (!allOrganizations || canManagePartnerWide);

  // What is open is in the address, so a reload opens it again and Back closes it.
  const [linkedId, setLinkedId] = useHashParam("profile");
  const [templateId, setTemplateId] = useHashParam("template");
  const open = (profile: string, template = "") => setHashParams({ profile, template }, { push: true });
  const close = useCallback(() => setLinkedId(""), [setLinkedId]);
  // The profile as it was when its editor opened: a list that is read again does not change it.
  const [opened, setOpened] = useState<BackupProfile | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<BackupProfile | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteBlockedBy, setDeleteBlockedBy] = useState<ReferencingPolicy[] | null>(null);

  // Here and not in the list alone, which goes with its last profile.
  const focusRoot = useRef<HTMLDivElement>(null);
  useListFocus(focusRoot, t("backup:profiles.title"));

  const latest = useRef(0);
  const fetchProfiles = useCallback(async () => {
    const mine = ++latest.current;
    setLoading(true);
    setLoadError(null);
    try {
      const response = await fetchWithAuth("/backup/profiles?includeInactive=true");
      if (!response.ok) {
        const refusal = loadErrorFromStatus(response.status, await response.json().catch(() => null));
        if (mine === latest.current) setLoadError(refusal);
        return;
      }
      const payload = await readJsonBody<{ canWrite?: boolean; data?: BackupProfile[] }>(response);
      if (mine !== latest.current) return; // a newer read answers for this one
      setWritable(payload.canWrite !== false);
      setProfiles(Array.isArray(payload.data) ? payload.data : []);
    } catch (err) {
      console.error("Failed to load backup profiles", err);
      if (mine === latest.current) setLoadError(loadErrorFromThrown(err));
    } finally {
      if (mine === latest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchProfiles();
  }, [fetchProfiles]);

  const linked = linkedId && linkedId !== NEW ? profiles.find((profile) => profile.id === linkedId) : undefined;
  const mayOpenLinked = linked !== undefined && canChange(linked);
  useEffect(() => {
    setOpened((now) => {
      if (!linkedId || linkedId === NEW) return null;
      if (now?.id === linkedId) return now;
      return linked && mayOpenLinked ? linked : null;
    });
  }, [linkedId, linked, mayOpenLinked]);
  const [linkProblem, dismissLinkProblem] = useLinkNotFound({
    id: linkedId === NEW ? "" : linkedId,
    found: mayOpenLinked || (opened !== null && opened.id === linkedId),
    listed: !loading && !loadError && permissions !== undefined,
    clear: close,
  });

  const templates = createTemplates();
  const closeEditor = () => {
    // Written in place and quietly: the page would take a change of the hash for the person leaving, and ask again.
    setTemplateId("");
    close();
  };
  const savedEditor = () => {
    closeEditor();
    void fetchProfiles();
  };

  const closeDelete = () => {
    setDeleteTarget(null);
    setDeleteBlockedBy(null);
  };
  const handleDelete = async (profile: BackupProfile) => {
    setDeleteBusy(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/backup/profiles/${profile.id}`, { method: "DELETE" }),
        errorFallback: t("backup:profiles.deleteFailed"),
        successMessage: t("backup:profiles.deleted"),
      });
      closeDelete();
      void fetchProfiles();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (err instanceof ActionError && err.status === 409) {
        // In-use race (a policy linked it since the list loaded). The API names
        // the blocking policies: show them, or the user is told "can't delete"
        // with no way to find out what to unlink.
        const referencing = (err.body as { referencingPolicies?: ReferencingPolicy[] } | undefined)?.referencingPolicies;
        setDeleteBlockedBy(Array.isArray(referencing) ? referencing : []);
        void fetchProfiles();
        return;
      }
      if (!(err instanceof ActionError)) {
        handleActionError(err, t("backup:profiles.deleteFailed"));
      }
    } finally {
      setDeleteBusy(false);
    }
  };

  // ── Editor and template picker ───────────────────────────────────────────────
  const template = templates.find(({ id }) => id === templateId);
  if (opened || (linkedId === NEW && canCreate && !loading && template)) {
    return (
      <BackupProfileEditor
        key={opened?.id ?? template?.id}
        profile={opened}
        startWith={template?.build ?? (() => templates.at(-1)!.build())}
        allOrganizations={allOrganizations}
        canManagePartnerWide={canManagePartnerWide}
        onClose={closeEditor}
        onSaved={savedEditor}
      />
    );
  }
  if (linkedId === NEW && canCreate && !loading && !loadError) {
    return (
      <div className="space-y-4">
        <button
          type="button"
          onClick={close}
          className="inline-flex items-center gap-1.5 text-sm text-muted-foreground transition hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t("common:actions.back")}
        </button>
        <div>
          <h2 className="text-lg font-semibold">{t("backup:profiles.templateTitle")}</h2>
          <p className="text-sm text-muted-foreground">{t("backup:profiles.templatePickPrompt")}</p>
        </div>
        <TemplateGrid templates={templates} onPick={({ id }) => open(NEW, id)} />
      </div>
    );
  }

  // ── List view ────────────────────────────────────────────────────────────────
  const columns: ListColumn<BackupProfile>[] = [
    {
      id: "name", label: t("backup:profiles.nameLabel"), sortKey: "name", card: "title", locked: true,
      exportValue: (profile) => profile.name,
      cell: (profile) => (
        <div className="max-w-xs">
          <span className="break-words font-medium">{profile.name}</span>
          {profile.description && <p className="truncate text-xs font-normal text-muted-foreground" title={profile.description}>{profile.description}</p>}
        </div>
      ),
    },
    {
      id: "owner", label: t("common:labels.organization"), sortKey: "owner", card: "subtitle",
      exportValue: (profile) => profile.orgName ?? "",
      cell: (profile) => (profile.partnerId
        ? <ScopeBadge orgId={profile.orgId} partnerId={profile.partnerId} isSystem={false} />
        : <span data-testid="backup-profile-owner">{profile.orgName}</span>),
    },
    {
      id: "sources", label: t("backup:profiles.sourcesTitle"), sortKey: "sources",
      exportValue: (profile) => selectionChips(profile.selections).join(", "),
      cell: (profile) => (
        <div className="flex flex-wrap gap-1.5">
          {selectionChips(profile.selections).map((chip) => (
            <span key={chip} className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{chip}</span>
          ))}
        </div>
      ),
    },
    {
      id: "state", label: t("common:labels.status"), sortKey: "state",
      exportValue: (profile) => (profile.isActive ? 0 : 1),
      cell: (profile) => (profile.isActive
        ? t("common:states.active")
        : <span className="rounded-full bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning-ink">{t("common:states.inactive")}</span>),
    },
    {
      id: "policies", label: t("backup:profiles.policiesColumn"), sortKey: "policies",
      exportValue: (profile) => profile.inUseByPolicies,
      cell: (profile) => <BackupProfilePolicies profile={profile} />,
    },
  ];
  const withRow = (run: (profile: BackupProfile) => void) => async (targets: ActionTargets<unknown>) => {
    const profile = targets.mode === "ids" ? profiles.find((row) => row.id === targets.ids[0]) : undefined;
    if (profile) run(profile);
  };
  const actions: ObjectAction<BackupProfile, unknown>[] = [
    {
      id: "edit", label: t("common:actions.edit"), permission: WRITE, surfaces: ["row"], primary: true,
      visibleFor: canChange, appliesTo: () => true, run: withRow((profile) => open(profile.id)),
    },
    {
      id: "delete", label: t("common:actions.delete"), permission: WRITE, surfaces: ["row"], confirm: "destructive",
      visibleFor: canChange, appliesTo: () => true,
      run: withRow((profile) => {
        setDeleteBlockedBy(null);
        setDeleteTarget(profile);
      }),
    },
  ];

  return (
    <div ref={focusRoot} className="space-y-4">
      {linkProblem && (
        <LinkNotFound text={t("backup:profiles.linkNotFound")} onClose={dismissLinkProblem} testId="backup-profile-link-not-found" />
      )}
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{t("backup:profiles.title")}</h2>
          <p className="text-sm text-muted-foreground">{t("backup:profiles.subtitle")}</p>
        </div>
        {canCreate && !loadError && (
          <button
            type="button"
            onClick={() => open(NEW)}
            className="inline-flex shrink-0 items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90"
          >
            <Plus className="h-4 w-4" />
            {t("backup:profiles.newProfile")}
          </button>
        )}
      </div>

      {loadError && (
        <LoadErrorState
          testId="backup-profiles-error"
          error={loadError}
          title={t("backup:profiles.loadFailed")}
          onRetry={() => void fetchProfiles()}
        />
      )}

      {!loading && !loadError && profiles.length === 0 && (
        <div className="rounded-md border border-dashed p-6">
          <p className="text-sm font-medium">{t("backup:profiles.emptyTitle")}</p>
          {canCreate && (
            <>
              <p className="mb-4 mt-1 text-sm text-muted-foreground">{t("backup:profiles.emptyBody")}</p>
              <TemplateGrid templates={templates} onPick={({ id }) => open(NEW, id)} />
            </>
          )}
        </div>
      )}
      {loading && profiles.length === 0 && <LoadingState layout="rows" columns={columns.length} testId="backup-profiles-loading" />}
      {profiles.length > 0 && (
        <ObjectList<BackupProfile>
          listId="backup-profiles"
          hashPrefix="profiles"
          label={t("backup:profiles.title")}
          object={t("backup:profiles.object")}
          columns={allOrganizations ? columns : columns.filter((column) => column.id !== "owner" || profiles.some((profile) => profile.partnerId))}
          defaultColumns={columns.map((column) => column.id)}
          source={{ kind: "static", rows: profiles, whole: true, loading }}
          getRowId={(profile) => profile.id}
          getRowLabel={(profile) => profile.name}
          rowSelection={false}
          actions={actions}
          testId="backup-profiles"
        />
      )}

      {deleteTarget && (deleteTarget.inUseByPolicies > 0 || deleteBlockedBy ? (
        <ProfileInUseDialog profile={deleteTarget} blockedBy={deleteBlockedBy} onClose={closeDelete} />
      ) : (
        <ConfirmDialog
          open
          onClose={closeDelete}
          onConfirm={() => void handleDelete(deleteTarget)}
          isLoading={deleteBusy}
          title={t("backup:profiles.deleteTitle")}
          message={t("backup:profiles.deleteConfirmBody", { name: deleteTarget.name })}
          confirmLabel={t("common:actions.delete")}
          confirmTestId="backup-profile-delete-confirm"
        />
      ))}
    </div>
  );
}
