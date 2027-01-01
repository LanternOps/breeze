import { useCallback, useEffect, useMemo, useState } from "react";
import { FileText, Plus } from "lucide-react";
import { fetchWithAuth, useAuthStore } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import { useWholeList } from "@/hooks/useWholeList";
import { OrgName } from "../scripts/ScriptScope";
import { useDiscardGuard } from "../settings/useDiscardGuard";
import { CHIP_TONE } from "../shared/chipTones";
import { Dialog } from "../shared/Dialog";
import { ENTITY_LINK_CLASS } from "../shared/EntityLink";
import { SearchBox } from "../shared/filter/SearchBox";
import { ObjectList, type ListColumn, type ListQueryState, type ObjectAction } from "../shared/list";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import ReadFailed from "../shared/ReadFailed";
import SiteLimitNotice from "../shared/SiteLimitNotice";
import { EmptyState, MissingValue, readBody, useRead } from "../shared/states";
import { runAction, handleActionError } from "@/lib/runAction";
import { reportActionError } from "@/lib/reportActionError";
import { isUnknownOutcome, requireApiAnswer } from "@/lib/unknownOutcome";
import { navigateTo } from "@/lib/navigation";
import { formatDate } from "@/lib/dateTimeFormat";
import { usePermissions } from "@/lib/permissions";
import { useCloseWhenSiteLimited, useSiteLimit } from "@/lib/siteLimit";
import { useHashParams } from "@/lib/useHashParams";
import { useJwtClaims } from "@/lib/authScope";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";

/**
 * AI for Office — prompt template manager (spec §9.5, §10). Templates surface
 * in the add-in's empty-chat picker (Plan-4 Task 6 client route). Scope:
 * orgId NULL = partner-wide ("All orgs") row, else org-scoped. Scope is
 * immutable after create (templateUpdateSchema has no orgId — Plan-4 Task 5;
 * move a template by delete + recreate).
 *
 * The open template is in the address (`#templates&template=<id>`). Who is limited
 * to some sites reads it in the same form, with every field locked.
 *
 * Create/edit/delete controls render only for holders of
 * client_ai_templates:write. The API additionally requires an MFA-assured
 * session for those writes (when the caller's MFA policy requires one); a 403
 * MFA_REQUIRED surfaces through runAction's shared errors:MFA_REQUIRED toast.
 *
 * The create dialog's org choices come from GET /templates/org-options. If
 * that lookup fails, an organization-scoped session falls back to its own
 * org. The partner-wide option is offered only to sessions that may create
 * one (not organization scope, and canManagePartnerWide not false), mirroring
 * the server's partner_scope_required / canManagePartnerWidePolicies gates.
 */

/** The four Office hosts a template can target. Empty/all ⇒ shown everywhere. */
const TEMPLATE_HOSTS = [
  { value: "excel", label: "Excel" },
  { value: "word", label: "Word" },
  { value: "powerpoint", label: "PowerPoint" },
  { value: "outlook", label: "Outlook" },
] as const;
type TemplateHost = (typeof TEMPLATE_HOSTS)[number]["value"];
const HOST_LABEL: Record<string, string> = Object.fromEntries(
  TEMPLATE_HOSTS.map((h) => [h.value, h.label]),
);

/** Row shape of GET /client-ai/admin/templates (Plan-4 Task 5). */
interface TemplateRow {
  id: string;
  orgId: string | null;
  partnerId: string | null;
  orgName: string | null;
  name: string;
  description: string | null;
  promptBody: string;
  category: string | null;
  /** Host targeting: null ⇒ all apps; a subset ⇒ only those. */
  hosts: string[] | null;
  createdAt: string;
  updatedAt: string;
}

/** Compact app-target indicator for the list — "All apps" when unscoped. */
function HostBadges({ hosts }: { hosts: string[] | null }) {
  const { t } = useTranslation("ai");
  if (!hosts || hosts.length === 0) {
    return (
      <span className="text-xs text-muted-foreground">
        {t("templatesTab.allApps")}
      </span>
    );
  }
  return (
    <div
      className="flex flex-wrap gap-1"
      data-testid="ai-office-template-hosts"
    >
      {hosts.map((h) => (
        <span
          key={h}
          className={`inline-flex items-center rounded-full border px-1.5 py-0.5 chart-legend-xs ${CHIP_TONE.neutral}`}
        >
          {HOST_LABEL[h] ?? h}
        </span>
      ))}
    </div>
  );
}

type EditorState =
  | { mode: "closed" }
  | { mode: "create" }
  | { mode: "edit" | "view"; template: TemplateRow };

const HASH_TABS = ["templates"] as const;
const COLUMNS = ["name", "scope", "apps", "category", "updated"];

/** Who gets the template: every organization, or the one it names. */
function ScopeCell({ row }: { row: TemplateRow }) {
  const { t } = useTranslation("ai");
  if (row.orgId === null) {
    return (
      <span
        className={`inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium ${CHIP_TONE.neutral}`}
        data-testid="ai-office-template-scope-partner"
      >
        {t("templatesTab.allOrgs")}
      </span>
    );
  }
  return (
    <span data-testid="ai-office-template-scope-org">
      <OrgName orgId={row.orgId} name={row.orgName ?? t("templatesTab.org")} />
    </span>
  );
}

export default function TemplatesTab() {
  const { t } = useTranslation("ai");
  const { can } = usePermissions();
  const permitted = can("client_ai_templates", "write");
  const siteLimit = useSiteLimit();
  // They may read each template that they get, and change none.
  const mayOnlyRead = siteLimit === "limited";
  const siteLimited = mayOnlyRead && permitted;
  const canWrite = permitted && !siteLimited;
  // Choices for the create dialog (writers only). No data: not read yet, or the
  // lookup failed (use the own-org fallback below).
  const orgOptionsRead = useRead(
    canWrite ? "/client-ai/admin/templates/org-options" : null,
    async (url) =>
      (await readBody<{ data?: { orgId: string; orgName: string }[] }>(await fetchWithAuth(url))).data ?? [],
  );
  const orgOptions = orgOptionsRead.data;
  const jwt = useJwtClaims();
  const orgScoped =
    jwt.status === "resolved" && jwt.claims.scope === "organization";
  const ownOrgId = orgScoped ? jwt.claims.orgId : null;
  const ownOrgName = useOrgStore(
    (s) => s.organizations.find((o) => o.id === ownOrgId)?.name ?? null,
  );
  const canManagePartnerWide =
    useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const offerPartnerWide = !orgScoped && canManagePartnerWide;
  const orgs =
    orgOptions ??
    (ownOrgId
      ? [{ orgId: ownOrgId, orgName: ownOrgName ?? t("templatesTab.org") }]
      : []);
  const [editor, setEditor] = useState<EditorState>({ mode: "closed" });
  const [deleting, setDeleting] = useState<TemplateRow | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  // A partner-wide template is changed by who may manage what all organizations get.
  const mayChange = useCallback(
    (row: TemplateRow) => canWrite && (row.orgId !== null || offerPartnerWide),
    [canWrite, offerPartnerWide],
  );

  const list = useWholeList<TemplateRow>("/client-ai/admin/templates", async () => {
    const res = await fetchWithAuth("/client-ai/admin/templates");
    if (res.status === 401) void navigateTo("/login", { replace: true });
    return (await readBody<{ data?: TemplateRow[] }>(res)).data ?? [];
  }, "ai-office-templates");
  const { rows } = list.source;
  const { isBusy } = list;

  const [params, setParams] = useHashParams(HASH_TABS);
  const openId = params?.template?.[0];
  const openRow = useCallback((template: TemplateRow) => {
    setEditor({ mode: mayOnlyRead ? "view" : "edit", template });
    setParams({ template: template.id });
  }, [mayOnlyRead, setParams]);
  const closeEditor = () => {
    setEditor({ mode: "closed" });
    setParams({ template: null });
  };
  // An open form keeps what was typed: the address opens one only when none is open.
  const named = openId && editor.mode === "closed" ? rows.find((row) => row.id === openId) : undefined;
  const opens = named && (mayOnlyRead || mayChange(named)) ? named : undefined;
  useEffect(() => {
    if (opens) openRow(opens);
  }, [opens, openRow]);
  const linkFailed = openId !== undefined && editor.mode === "closed" && !opens
    && siteLimit !== "unknown" && !list.source.loading && !list.source.error;
  useCloseWhenSiteLimited(mayOnlyRead, editor.mode === "create" || editor.mode === "edit" || deleting !== null, () => {
    setDeleting(null);
    // The saved text of an open template stays, to read.
    if (editor.mode === "edit") setEditor({ mode: "view", template: editor.template });
    else if (editor.mode === "create") setEditor({ mode: "closed" });
  });

  const remove = async (row: TemplateRow): Promise<boolean> => {
    setDeleteBusy(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/client-ai/admin/templates/${row.id}`, {
            method: "DELETE",
          }),
        errorFallback: t("templatesTab.errors.delete"),
        successMessage: t("templatesTab.messages.deleted", {
          name: row.name,
        }),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: () => void navigateTo("/login", { replace: true }),
      });
      setDeleting(null);
      return true;
    } catch (err) {
      // Without an answer the list says whether it is gone.
      if (!reportActionError(err, t("templatesTab.errors.delete"))) return false;
      setDeleting(null);
      return true;
    } finally {
      setDeleteBusy(false);
    }
  };

  const columns = useMemo<ListColumn<TemplateRow>[]>(() => [
    {
      id: "name", label: t("common:labels.name"), locked: true, card: "title", sortKey: "name", exportValue: (row) => row.name,
      cell: (row) => (
        <div className="min-w-0 max-w-[22rem]">
          {mayOnlyRead || mayChange(row) ? (
            <button
              type="button"
              onClick={() => openRow(row)}
              disabled={isBusy(row.id)}
              className={`${ENTITY_LINK_CLASS} max-w-full text-left font-medium`}
              data-testid={`ai-office-template-name-${row.id}`}
            >
              <span className="min-w-0 break-words">{row.name}</span>
            </button>
          ) : (
            <span className="break-words font-medium">{row.name}</span>
          )}
          {row.description && <p className="truncate text-xs text-muted-foreground">{row.description}</p>}
        </div>
      ),
    },
    {
      id: "scope", label: t("templatesTab.columns.scope"), card: "subtitle", sortKey: "scope",
      exportValue: (row) => (row.orgId === null ? t("templatesTab.allOrgs") : (row.orgName ?? t("templatesTab.org"))),
      cell: (row) => <ScopeCell row={row} />,
    },
    {
      id: "apps", label: t("templatesTab.columns.apps"), sortKey: "apps",
      exportValue: (row) => (row.hosts?.length ? row.hosts.map((h) => HOST_LABEL[h] ?? h).join(", ") : t("templatesTab.allApps")),
      cell: (row) => <HostBadges hosts={row.hosts} />,
    },
    {
      id: "category", label: t("templatesTab.columns.category"), sortKey: "category", exportValue: (row) => row.category,
      cell: (row) => row.category ?? <MissingValue reason="none" />,
    },
    {
      id: "updated", label: t("templatesTab.columns.updated"), sortKey: "updated", exportValue: (row) => row.updatedAt,
      cell: (row) => <span className="whitespace-nowrap text-muted-foreground">{formatDate(row.updatedAt)}</span>,
    },
  ], [t, mayOnlyRead, mayChange, isBusy, openRow]);

  const actionOn = (id: string, label: string, act: (row: TemplateRow) => void): ObjectAction<TemplateRow, never> => ({
    id,
    label,
    surfaces: ["row"],
    permission: "client_ai_templates:write",
    visibleFor: mayChange,
    appliesTo: (row) => (list.isBusy(row.id) ? { reason: t("common:states.loading") } : true),
    run: async (targets) => {
      const row = targets.mode === "ids" ? rows.find((one) => one.id === targets.ids[0]) : undefined;
      if (row) act(row);
    },
  });
  const actions: ObjectAction<TemplateRow, never>[] = [
    { ...actionOn("edit", t("common:actions.edit"), openRow), primary: true },
    { ...actionOn("view", t("common:actions.view"), openRow), permission: undefined, visibleFor: () => mayOnlyRead, primary: true },
    { ...actionOn("delete", t("common:actions.delete"), setDeleting), confirm: "destructive" },
  ];
  const matches = useCallback((row: TemplateRow, { search }: ListQueryState) => {
    const needle = search.trim().toLowerCase();
    return [row.name, row.description ?? "", row.category ?? "", row.orgName ?? ""].some((text) => text.toLowerCase().includes(needle));
  }, []);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <h2 className="text-lg font-semibold">{t("templatesTab.title")}</h2>
          <p className="text-sm text-muted-foreground">{t("templatesTab.description")}</p>
        </div>
        {canWrite && (
          <button
            type="button"
            onClick={() => setEditor({ mode: "create" })}
            className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground"
            data-testid="ai-office-template-create"
          >
            <Plus className="h-4 w-4" aria-hidden="true" /> {t("templatesTab.newTemplate")}
          </button>
        )}
      </div>
      {siteLimited && <SiteLimitNotice about="promptTemplates" />}
      {linkFailed && (
        <p role="alert" data-testid="ai-office-template-link-failed" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink">
          {t("templatesTab.linkFailed")}
        </p>
      )}
      {list.staleNotice}
      <ObjectList<TemplateRow, never>
        listId="ai-office-templates"
        hashPrefix="templates"
        label={t("templatesTab.title")}
        object={t("templatesTab.object")}
        columns={columns}
        defaultColumns={COLUMNS}
        source={{ ...list.source, matches }}
        sortAllowed={(key) => COLUMNS.includes(key)}
        getRowId={(row) => row.id}
        getRowLabel={(row) => row.name}
        rowSelection={false}
        actions={actions}
        toolbar={(bar) => (
          <div className="flex min-w-0 grow basis-64 items-center rounded-lg max-sm:flex-col max-sm:items-stretch sm:max-w-md border bg-background px-2 py-1.5 focus-within:ring-2 focus-within:ring-ring">
            <SearchBox value={bar.search} onChange={bar.setSearch} scope={t("templatesTab.search")} wait={false} testId="ai-office-templates-filter-search" />
          </div>
        )}
        states={{
          empty: (
            <EmptyState
              icon={<FileText className="h-7 w-7" aria-hidden="true" />}
              title={canWrite ? t("templatesTab.empty") : t("templatesTab.none")}
              testId="ai-office-templates-empty"
            />
          ),
        }}
        testId="ai-office-templates"
      />

      {editor.mode !== "closed" && (canWrite || editor.mode === "view") && (
        <TemplateEditorDialog
          // Typed text does not go along into the form that only reads.
          key={editor.mode}
          state={editor}
          orgs={orgs}
          offerPartnerWide={offerPartnerWide}
          onRetryOrgs={orgOptionsRead.error && !orgScoped ? orgOptionsRead.reload : undefined}
          onClose={closeEditor}
          onSaved={() => {
            closeEditor();
            // The row waits for the new answer: until then it holds the old text.
            if (editor.mode === "edit") void list.once(editor.template.id, async () => true);
            else list.read.reload();
          }}
        />
      )}

      <ConfirmDialog
        open={canWrite && deleting !== null}
        onClose={() => setDeleting(null)}
        onConfirm={() => { if (deleting) void list.once(deleting.id, () => remove(deleting)); }}
        title={t("templatesTab.deleteDialog.title")}
        message={
          deleting
            ? t("templatesTab.deleteDialog.message", { name: deleting.name })
            : ""
        }
        confirmLabel={t("common:actions.delete")}
        isLoading={deleteBusy}
        confirmTestId="ai-office-template-delete-confirm"
      />
    </div>
  );
}

// ── Create/edit dialog ────────────────────────────────────────────────────────

function TemplateEditorDialog({
  state,
  orgs,
  offerPartnerWide,
  onRetryOrgs,
  onClose,
  onSaved,
}: {
  state: Exclude<EditorState, { mode: "closed" }>;
  orgs: { orgId: string; orgName: string }[];
  offerPartnerWide: boolean;
  /** Set when the organizations could not be read: reads them again. */
  onRetryOrgs?: () => void;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation("ai");
  const editing = state.mode === "create" ? null : state.template;
  const readOnly = state.mode === "view";
  const title = readOnly
    ? t("templatesTab.viewTemplate")
    : editing ? t("templatesTab.editTemplate") : t("templatesTab.newTemplate");
  const [name, setName] = useState(editing?.name ?? "");
  const [description, setDescription] = useState(editing?.description ?? "");
  const [category, setCategory] = useState(editing?.category ?? "");
  const [body, setBody] = useState(editing?.promptBody ?? "");
  // 'partner' or an orgId. Immutable in edit mode (templateUpdateSchema has no
  // orgId — Plan-4 Task 5). A creator who may not author partner-wide rows
  // starts on the first org; "" until the org list arrives.
  const defaultScope = offerPartnerWide ? "partner" : (orgs[0]?.orgId ?? "");
  const [scope, setScope] = useState<string>(
    editing ? (editing.orgId ?? "partner") : defaultScope,
  );
  useEffect(() => {
    if (editing) return;
    if (scope === "" || (scope === "partner" && !offerPartnerWide)) {
      setScope(defaultScope);
    }
  }, [editing, scope, offerPartnerWide, defaultScope]);
  // Disabled in edit mode, so an existing partner-wide row still displays.
  const showPartnerOption = offerPartnerWide || editing?.orgId === null;
  // Host targeting — empty array ⇒ "all apps" (server canonicalizes to null).
  const [hosts, setHosts] = useState<TemplateHost[]>(
    (editing?.hosts as TemplateHost[] | null | undefined) ?? [],
  );
  const [saving, setSaving] = useState(false);

  const toggleHost = (host: TemplateHost) =>
    setHosts((prev) =>
      prev.includes(host) ? prev.filter((h) => h !== host) : [...prev, host],
    );

  const valid =
    name.trim().length > 0 && body.trim().length > 0 && scope !== "";

  const dirty =
    name !== (editing?.name ?? "") ||
    description !== (editing?.description ?? "") ||
    category !== (editing?.category ?? "") ||
    body !== (editing?.promptBody ?? "") ||
    [...hosts].sort().join() !== [...(editing?.hosts ?? [])].sort().join();
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy: saving, onClose });

  const save = async () => {
    if (!valid || saving) return;
    setSaving(true);
    try {
      if (editing) {
        // templateUpdateSchema: name/description/promptBody/category only.
        await runAction({
          request: () =>
            fetchWithAuth(`/client-ai/admin/templates/${editing.id}`, {
              method: "PUT",
              body: JSON.stringify({
                name: name.trim(),
                description: description.trim() ? description.trim() : null,
                promptBody: body,
                category: category.trim() ? category.trim() : null,
                hosts,
              }),
            }),
          errorFallback: t("templatesTab.errors.update"),
          successMessage: t("templatesTab.messages.updated"),
          onUnauthorized: () => void navigateTo("/login", { replace: true }),
        });
      } else {
        // templateBodySchema: orgId null ⇒ partner-wide row. A 403
        // partner_scope_required (org-scope caller) surfaces via the toast.
        await runAction({
          request: () =>
            fetchWithAuth("/client-ai/admin/templates", {
              method: "POST",
              body: JSON.stringify({
                name: name.trim(),
                description: description.trim() ? description.trim() : null,
                promptBody: body,
                category: category.trim() ? category.trim() : null,
                hosts,
                orgId: scope === "partner" ? null : scope,
              }),
            }),
          errorFallback: t("templatesTab.errors.create"),
          successMessage: t("templatesTab.messages.created"),
          onUnauthorized: () => void navigateTo("/login", { replace: true }),
        });
      }
      onSaved();
    } catch (err) {
      handleActionError(
        err,
        editing
          ? t("templatesTab.errors.update")
          : t("templatesTab.errors.create"),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
    <Dialog
      open
      onClose={requestClose}
      title={title}
      maxWidth="3xl"
      className="p-6"
    >
      <h2 className="text-lg font-semibold">{title}</h2>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <label className="block text-sm">
          <span className="text-muted-foreground">
            {t("common:labels.name")}
          </span>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            readOnly={readOnly}
            maxLength={200}
            className="read-only:bg-muted/40 mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
            data-testid="ai-office-template-name"
          />
        </label>
        <label className="block text-sm">
          <span className="text-muted-foreground">
            {t("templatesTab.columns.category")}
          </span>
          <input
            type="text"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            readOnly={readOnly}
            maxLength={100}
            placeholder={readOnly ? undefined : t("templatesTab.categoryPlaceholder")}
            className="read-only:bg-muted/40 mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
            data-testid="ai-office-template-category"
          />
        </label>
        <label className="block text-sm sm:col-span-2">
          <span className="text-muted-foreground">
            {t("common:labels.description")}
          </span>
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            readOnly={readOnly}
            maxLength={2000}
            className="read-only:bg-muted/40 mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
            data-testid="ai-office-template-description"
          />
        </label>
        <label className="block text-sm sm:col-span-2">
          <span className="text-muted-foreground">
            {t("templatesTab.promptBody")}
          </span>
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            readOnly={readOnly}
            rows={6}
            maxLength={20000}
            className="read-only:bg-muted/40 mt-1 w-full rounded-md border bg-background px-3 py-2 font-mono text-sm"
            data-testid="ai-office-template-body"
          />
        </label>
        <div>
          <label className="block text-sm">
            <span className="text-muted-foreground">
              {t("templatesTab.columns.scope")}
            </span>
            <select
              value={scope}
              onChange={(e) => setScope(e.target.value)}
              disabled={editing !== null}
              className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm disabled:opacity-60"
              data-testid="ai-office-template-scope"
            >
              {showPartnerOption && (
                <option value="partner">{t("templatesTab.partnerWide")}</option>
              )}
              {orgs.map((o) => (
                <option key={o.orgId} value={o.orgId}>
                  {o.orgName}
                </option>
              ))}
              {readOnly && editing?.orgId && !orgs.some((o) => o.orgId === editing.orgId) && (
                <option value={editing.orgId}>{editing.orgName ?? t("templatesTab.org")}</option>
              )}
            </select>
            {editing !== null && !readOnly && (
              <span className="mt-1 block text-xs text-muted-foreground">
                {t("templatesTab.scopeImmutable")}
              </span>
            )}
          </label>
          {onRetryOrgs && editing === null && (
            <ReadFailed
              message={t("templatesTab.errors.organizations")}
              onRetry={onRetryOrgs}
              testId="ai-office-template-orgs-failed"
              retryTestId="ai-office-template-orgs-retry"
            />
          )}
        </div>
        <div className="block text-sm">
          <span className="text-muted-foreground">
            {t("templatesTab.columns.apps")}
          </span>
          <div className="mt-1 flex flex-wrap gap-3 rounded-md border bg-background px-3 py-2">
            {TEMPLATE_HOSTS.map((h) => (
              <label
                key={h.value}
                className="inline-flex items-center gap-1.5 text-sm"
              >
                <input
                  type="checkbox"
                  checked={hosts.includes(h.value)}
                  disabled={readOnly}
                  onChange={() => toggleHost(h.value)}
                  data-testid={`ai-office-template-host-${h.value}`}
                />
                {h.label}
              </label>
            ))}
          </div>
          {!readOnly && <span className="mt-1 block text-xs text-muted-foreground">
            {t("templatesTab.appsHint")}
          </span>}
        </div>
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <button
          type="button"
          onClick={requestClose}
          className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
          data-testid="ai-office-template-close"
        >
          {readOnly ? t("common:actions.close") : t("common:actions.cancel")}
        </button>
        {!readOnly && <button
          type="button"
          onClick={() => void save()}
          disabled={!valid || saving}
          className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
          data-testid="ai-office-template-save"
        >
          {saving
            ? t("common:states.saving")
            : editing
              ? t("templatesTab.saveChanges")
              : t("templatesTab.createTemplate")}
        </button>}
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}
