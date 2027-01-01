import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FileText, Plus } from 'lucide-react';
import '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { useJwtClaims } from '@/lib/authScope';
import { fetchAllOrganizationsFrom } from '../../lib/fetchAllOrganizations';
import { ActionError, runAction, handleActionError } from '../../lib/runAction';
import { reportActionError } from '../../lib/reportActionError';
import { isUnknownOutcome, requireApiAnswer } from '../../lib/unknownOutcome';
import ReadFailed from '../shared/ReadFailed';
import { Dialog } from '../shared/Dialog';
import { PageHeader } from '../shared/PageHeader';
import { StatusPill } from '../billing/shared/StatusPill';
import {
  listContractTemplates,
  createContractTemplate,
  archiveContractTemplate,
  restoreContractTemplate,
  type ContractTemplateWithLatest,
  type TemplateOwnerScope,
} from '../../lib/api/contractTemplates';
import ArchiveTemplateDialog from './ArchiveTemplateDialog';
import { useAuthStore } from '../../stores/auth';
import { usePermissions } from '@/lib/permissions';
import { setHashParams, useHashParam } from '@/lib/useHashParam';
import { useWholeList } from '@/hooks/useWholeList';
import { OrgName } from '../scripts/ScriptScope';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { CHIP_TONE } from '../shared/chipTones';
import { ENTITY_LINK_CLASS, entityHref } from '../shared/EntityLink';
import { EmptyState, loadErrorFromStatus } from '../shared/states';
import { SearchBox } from '../shared/filter/SearchBox';
import { ObjectList, type ListColumn, type ListQueryState, type ObjectAction } from '../shared/list';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

interface Organization {
  id: string;
  name: string;
}

const COLUMNS = ['name', 'owner', 'status', 'latestVersion'];
const STATUS_ROLE = { active: 'success', archived: 'neutral' } as const;

/** The agreement-template library at /agreements/templates (spec §6).
 *
 *  Moved from components/contracts/TemplatesTab.tsx: a row click now NAVIGATES
 *  to /agreements/templates/:id instead of swapping a local `selectedId` into an
 *  inline editor, which is what made a template unlinkable (spec §1).
 *  `openCreate` is how /agreements/templates/new renders this list with its
 *  create dialog already open. */
export default function TemplatesPage({ openCreate = false }: { openCreate?: boolean }) {
  const { t } = useTranslation('billing');
  const jwt = useJwtClaims();
  const isOrgScope = jwt.status === 'resolved' && jwt.claims.scope === 'organization';
  const isPartnerScope = jwt.status === 'resolved' && jwt.claims.scope === 'partner' && !!jwt.claims.partnerId;

  // UX only: every write route asks for agreements:write, and one on a template
  // of all organizations for the right to manage those as well.
  const canWrite = usePermissions().can('agreements', 'write');
  const managesAllOrgs = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const offerPartnerWide = isPartnerScope && managesAllOrgs;

  const [orgs, setOrgs] = useState<Organization[]>([]);
  // A failed read leaves the org column blank; the create dialog has to say so,
  // because there an organization must be picked.
  const [orgsStatus, setOrgsStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [orgNames, setOrgNames] = useState<Record<string, string>>({});
  const [archivedParam] = useHashParam('archived');
  const includeArchived = archivedParam === '1';

  // The template that the archive question names; the request takes its id.
  const [archiving, setArchiving] = useState<{ id: string; name: string } | null>(null);

  // Create dialog state.
  const [dialogOpen, setDialogOpen] = useState(false);
  const [formName, setFormName] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [formOwnerScope, setFormOwnerScope] = useState<TemplateOwnerScope>(
    offerPartnerWide ? 'partner' : 'organization',
  );
  const [formOrgId, setFormOrgId] = useState('');
  const [formError, setFormError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  const list = useWholeList<ContractTemplateWithLatest>(includeArchived ? 'with archived' : 'in use', async () => {
    const res = await listContractTemplates({ includeArchived });
    if (res.status === 401) UNAUTHORIZED();
    const body = (await res.json().catch(() => null)) as { data?: ContractTemplateWithLatest[] } | null;
    if (!res.ok) throw loadErrorFromStatus(res.status, body);
    if (!body?.data) throw new Error('the agreement templates came without a body');
    return body.data;
  }, 'contract-templates');

  const loadOrgs = useCallback(async () => {
    setOrgsStatus('loading');
    try {
      const list = await fetchAllOrganizationsFrom<Organization>('/orgs/organizations');
      setOrgs(list);
      setOrgNames(Object.fromEntries(list.map((o) => [o.id, o.name])));
      setOrgsStatus('ready');
    } catch {
      setOrgsStatus('error');
    }
  }, []);
  useEffect(() => { void loadOrgs(); }, [loadOrgs]);

  const openDialog = () => {
    setFormName('');
    setFormDescription('');
    setFormOwnerScope(offerPartnerWide ? 'partner' : 'organization');
    setFormOrgId('');
    setFormError(undefined);
    setDialogOpen(true);
  };

  // /agreements/templates/new renders this list with the create dialog already
  // open — openDialog resets every field, so this is exactly the "New" button.
  // It opens once, when the scope and the grants are known: the owner's default follows from it,
  // and a second run would reopen the dialog the user just dismissed.
  const createPending = useRef(openCreate);
  const mayOpen = jwt.status === 'resolved' && canWrite;
  useEffect(() => {
    if (!createPending.current || !mayOpen) return;
    createPending.current = false;
    openDialog();
  }, [mayOpen]);

  const submitCreate = async () => {
    const name = formName.trim();
    if (!name) {
      setFormError(t('contracts.templatesTab.createDialog.nameRequired'));
      return;
    }
    if (formOwnerScope === 'organization' && !formOrgId) {
      setFormError(t('contracts.templatesTab.createDialog.orgRequired'));
      return;
    }
    setFormError(undefined);
    setSubmitting(true);
    try {
      const created = await runAction<{ data: { id: string } }>({
        request: () =>
          createContractTemplate({
            name,
            description: formDescription.trim() || undefined,
            ownerScope: formOwnerScope,
            orgId: formOwnerScope === 'organization' ? formOrgId : undefined,
          }),
        errorFallback: t('contracts.templatesTab.createError'),
        successMessage: t('contracts.templatesTab.created'),
        onUnauthorized: UNAUTHORIZED,
      });
      setDialogOpen(false);
      // No reload — the page is about to unmount into the new template's editor.
      if (created?.data?.id) void navigateTo(`/agreements/templates/${created.data.id}`);
    } catch (err) {
      handleActionError(err, t('contracts.templatesTab.createError'));
    } finally {
      setSubmitting(false);
    }
  };

  // Both answer whether the list has to be read again.
  const archive = async (id: string): Promise<boolean> => {
    try {
      await runAction({
        request: () => archiveContractTemplate(id),
        errorFallback: t('contracts.templatesTab.archiveError'),
        successMessage: t('contracts.templatesTab.archiveSuccess'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: UNAUTHORIZED,
      });
      return true;
    } catch (err) {
      return reportActionError(err, t('contracts.templatesTab.archiveError'));
    }
  };

  const restore = async ({ id, name }: { id: string; name: string }): Promise<boolean> => {
    try {
      await runAction({
        request: () => restoreContractTemplate(id),
        errorFallback: t('contracts.templatesTab.restoreError'),
        successMessage: t('contracts.templatesTab.restoreSuccess', { name }),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: UNAUTHORIZED,
      });
      return true;
    } catch (err) {
      const restoredByOther = err instanceof ActionError && err.status === 409;
      return reportActionError(err, t('contracts.templatesTab.restoreError')) || restoredByOther;
    }
  };

  const ownerLabel = useCallback((tpl: ContractTemplateWithLatest): string => (
    tpl.ownerScope === 'partner' ? t('contracts.templatesTab.allOrgs') : orgNames[tpl.orgId] ?? t('contracts.templatesTab.ownerOrg')
  ), [orgNames, t]);

  const columns = useMemo<ListColumn<ContractTemplateWithLatest>[]>(() => {
    const statusLabel = (tpl: ContractTemplateWithLatest) => t(/* i18n-dynamic */ `contracts.templatesTab.status.${tpl.status}`);
    return [
      {
        id: 'name', label: t('contracts.templatesTab.columns.name'), locked: true, card: 'title',
        sortKey: 'name', exportValue: (tpl) => tpl.name,
        cell: (tpl) => (
          <div data-testid="contract-template-row" data-template-id={tpl.id}>
            <a
              href={entityHref('agreementTemplate', tpl.id)}
              onClick={(e) => {
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                void navigateTo(entityHref('agreementTemplate', tpl.id));
              }}
              className={`${ENTITY_LINK_CLASS} font-medium text-foreground`}
              data-testid="contract-template-open"
            >
              {tpl.name}
            </a>
            {tpl.description && <div className="text-xs text-muted-foreground">{tpl.description}</div>}
          </div>
        ),
      },
      {
        id: 'owner', label: t('contracts.templatesTab.columns.owner'), sortKey: 'owner', exportValue: ownerLabel,
        cell: (tpl) => (tpl.ownerScope === 'partner' ? (
          <span
            data-testid="contract-template-all-orgs-badge"
            className={`inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium ${CHIP_TONE.info}`}
          >
            {t('contracts.templatesTab.allOrgs')}
          </span>
        ) : orgNames[tpl.orgId] ? (
          <OrgName orgId={tpl.orgId} name={orgNames[tpl.orgId]!} />
        ) : (
          <span className="text-muted-foreground">{ownerLabel(tpl)}</span>
        )),
      },
      {
        id: 'status', label: t('contracts.templatesTab.columns.status'), sortKey: 'status', exportValue: statusLabel,
        cell: (tpl) => <StatusPill role={STATUS_ROLE[tpl.status]} label={statusLabel(tpl)} />,
      },
      {
        id: 'latestVersion', label: t('contracts.templatesTab.columns.latestVersion'),
        sortKey: 'latestVersion', exportValue: (tpl) => tpl.latestVersion?.versionNumber ?? null,
        cell: (tpl) => (
          <span className="text-muted-foreground">
            {tpl.latestVersion
              ? t('contracts.templatesTab.versionLabel', {
                  number: tpl.latestVersion.versionNumber,
                  status: t(/* i18n-dynamic */ `contracts.templateEditor.versionStatus.${tpl.latestVersion.status}`),
                })
              : t('contracts.templatesTab.noVersions')}
          </span>
        ),
      },
    ];
  }, [t, orgNames, ownerLabel]);

  const mayWrite = (tpl: ContractTemplateWithLatest) => tpl.ownerScope !== 'partner' || (!isOrgScope && managesAllOrgs);
  const actionOn = (
    id: 'archive' | 'restore',
    status: ContractTemplateWithLatest['status'],
    act: (tpl: ContractTemplateWithLatest) => unknown,
  ): ObjectAction<ContractTemplateWithLatest, never> => ({
    id,
    label: t(/* i18n-dynamic */ `contracts.templatesTab.${id}`),
    permission: 'agreements:write',
    surfaces: ['row'],
    primary: true,
    accessibleName: id === 'restore' ? (tpl) => t('contracts.templatesTab.restoreNamed', { name: tpl.name }) : undefined,
    visibleFor: (tpl) => tpl.status === status && mayWrite(tpl),
    appliesTo: (tpl) => (list.isBusy(tpl.id) ? { reason: t('common:states.loading') } : true),
    run: async (targets) => {
      const tpl = targets.mode === 'ids' ? list.source.rows.find((row) => row.id === targets.ids[0]) : undefined;
      if (tpl) await act(tpl);
    },
  });
  const actions = [
    actionOn('archive', 'active', (tpl) => setArchiving({ id: tpl.id, name: tpl.name })),
    actionOn('restore', 'archived', (tpl) => list.once(tpl.id, () => restore(tpl))),
  ];
  const matches = useCallback((tpl: ContractTemplateWithLatest, { search }: ListQueryState) => {
    const needle = search.trim().toLowerCase();
    return needle === '' || [tpl.name, tpl.description ?? '', ownerLabel(tpl)].some((text) => text.toLowerCase().includes(needle));
  }, [ownerLabel]);

  const closeCreate = () => setDialogOpen(false);
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: formName !== '' || formDescription !== '' || formOrgId !== '',
    busy: submitting,
    onClose: closeCreate,
  });

  return (
    <div className="space-y-4" data-testid="contract-templates-tab">
      {/* No description: AgreementsShell renders the relationship sentence (spec §6). */}
      <PageHeader
        title={t('agreements.tabs.templates')}
        actions={canWrite && (
          <button
            type="button"
            onClick={openDialog}
            data-testid="contract-templates-create-btn"
            className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <Plus className="h-4 w-4" />
            {t('contracts.templatesTab.newTemplate')}
          </button>
        )}
      />

      {list.staleNotice}
      <ObjectList<ContractTemplateWithLatest, never>
        listId="agreement-templates"
        label={t('agreements.tabs.templates')}
        object={t('contracts.templatesTab.object')}
        columns={columns}
        defaultColumns={COLUMNS}
        source={{ ...list.source, matches }}
        sortAllowed={(key) => COLUMNS.includes(key)}
        getRowId={(tpl) => tpl.id}
        getRowLabel={(tpl) => tpl.name}
        rowSelection={false}
        actions={actions}
        toolbar={(bar) => (
          <>
            <div className="flex min-w-0 grow basis-64 items-center rounded-lg max-sm:flex-col max-sm:items-stretch sm:max-w-md border bg-background px-2 py-1.5 focus-within:ring-2 focus-within:ring-ring">
              <SearchBox value={bar.search} onChange={bar.setSearch} scope={t('contracts.templatesTab.search')} wait={false} testId="contract-templates-filter-search" />
            </div>
            <label className="flex min-h-[24px] items-center gap-1.5 text-sm text-muted-foreground">
              <input
                type="checkbox"
                className="h-4 w-4 rounded border-border"
                checked={includeArchived}
                onChange={(e) => setHashParams({ archived: e.target.checked ? '1' : '', page: '' })}
                data-testid="contract-templates-include-archived"
              />
              {t('contracts.templatesTab.includeArchived')}
            </label>
          </>
        )}
        states={{
          empty: (
            <EmptyState
              icon={<FileText className="h-7 w-7" aria-hidden="true" />}
              title={t('contracts.templatesTab.empty.title')}
              description={t('contracts.templatesTab.empty.description')}
              testId="contract-templates-empty"
            />
          ),
        }}
        testId="contract-templates"
      />

      <ArchiveTemplateDialog
        template={archiving}
        onClose={() => setArchiving(null)}
        onConfirm={(id) => { setArchiving(null); void list.once(id, () => archive(id)); }}
      />

      <Dialog
        open={dialogOpen}
        onClose={requestClose}
        title={t('contracts.templatesTab.createDialog.title')}
        labelledBy="contract-template-create-title"
        maxWidth="md"
        alignTop
        className="p-5"
      >
        <div className="space-y-4" data-testid="contract-template-create-dialog">
          <h3 id="contract-template-create-title" className="text-base font-semibold">{t('contracts.templatesTab.createDialog.title')}</h3>

          <div className="space-y-1">
            <label htmlFor="tpl-name" className="text-sm font-medium">
              {t('contracts.templatesTab.createDialog.name')}
            </label>
            <input
              id="tpl-name"
              value={formName}
              onChange={(e) => setFormName(e.target.value)}
              placeholder={t('contracts.templatesTab.createDialog.namePlaceholder')}
              data-testid="contract-template-name"
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="tpl-description" className="text-sm font-medium">
              {t('contracts.templatesTab.createDialog.description')}
            </label>
            <input
              id="tpl-description"
              value={formDescription}
              onChange={(e) => setFormDescription(e.target.value)}
              placeholder={t('contracts.templatesTab.createDialog.descriptionPlaceholder')}
              data-testid="contract-template-description"
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>

          {offerPartnerWide && (
            <fieldset className="space-y-2 rounded-md border p-3" data-testid="contract-template-owner">
              <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">
                {t('contracts.templatesTab.createDialog.scope')}
              </legend>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="ownerScope"
                  checked={formOwnerScope === 'partner'}
                  onChange={() => setFormOwnerScope('partner')}
                  data-testid="contract-template-owner-partner"
                />
                {t('contracts.templatesTab.createDialog.allOrganizations')}
                <span className="text-muted-foreground">
                  {t('contracts.templatesTab.createDialog.partnerWide')}
                </span>
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="ownerScope"
                  checked={formOwnerScope === 'organization'}
                  onChange={() => setFormOwnerScope('organization')}
                  data-testid="contract-template-owner-org"
                />
                {t('contracts.templatesTab.createDialog.thisOrgOnly')}
              </label>
            </fieldset>
          )}

          {formOwnerScope === 'organization' && (
            <div className="space-y-1">
              <label htmlFor="tpl-org" className="text-sm font-medium">
                {t('contracts.templatesTab.createDialog.organization')}
              </label>
              <select
                id="tpl-org"
                value={formOrgId}
                onChange={(e) => setFormOrgId(e.target.value)}
                data-testid="contract-template-org"
                disabled={orgsStatus !== 'ready'}
                className="disabled:opacity-50 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              >
                <option value="">{orgsStatus === 'loading' ? t('common:states.loading') : t('contracts.templatesTab.createDialog.selectOrg')}</option>
                {orgs.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
              {orgsStatus === 'error' && (
                <ReadFailed
                  testId="contract-template-org-error"
                  message={t('contracts.templatesTab.createDialog.orgsUnread')}
                  onRetry={() => loadOrgs()}
                />
              )}
            </div>
          )}

          {formError && (
            <p className="text-sm text-destructive" data-testid="contract-template-create-error">
              {formError}
            </p>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setDialogOpen(false)}
              disabled={submitting}
              className="h-9 rounded-md border px-4 text-sm font-medium hover:bg-muted"
            >
              {t('contracts.templatesTab.createDialog.cancel')}
            </button>
            <button
              type="button"
              onClick={() => void submitCreate()}
              disabled={submitting}
              data-testid="contract-template-create-submit"
              className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
            >
              {submitting
                ? t('contracts.templatesTab.createDialog.creating')
                : t('contracts.templatesTab.createDialog.create')}
            </button>
          </div>
        </div>
      </Dialog>
      {discardDialog}
    </div>
  );
}
