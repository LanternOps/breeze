import '@/lib/i18n';
import { useEffect, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { runAction, handleActionError, ActionError } from '@/lib/runAction';
import { useOrgStore } from '../../stores/orgStore';
import { useDefaultOwnerScope } from '@/hooks/useDefaultOwnerScope';
import { useDefaultTimezone } from '@/hooks/useDefaultTimezone';
import { nextCronOccurrenceAt } from '@breeze/shared';
import { DETECTION_CLASSES } from './constants';
import { useSensitiveDataLabels } from './useSensitiveDataLabels';
import SensitiveDataAccessDenied from './SensitiveDataAccessDenied';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { QuestionOrganization } from '../shared/QuestionOrganization';
import { useUnsavedForm } from '../settings/unsavedForms';
import { showToast } from '../shared/Toast';
import { rowsIn } from '../security/readListBody';
import { ObjectList } from '../shared/list/ObjectList';
import type { ActionTargets, ObjectAction } from '../shared/list/types';
import { EmptyState, ReadRegion, readBody, useRead } from '../shared/states';
import { PolicyOrganization } from './PolicyOrganization';
import { policyColumns, usePolicyAccess, type Policy } from './policyColumns';

type FormState = {
  name: string;
  detectionClasses: string[];
  isActive: boolean;
  scheduleType: string;
  intervalMinutes: number;
  cron: string;
  // `schedule.enabled` as stored. The form has no control for it, so an edit
  // sends it back unchanged — the API defaults a missing value to `true`, which
  // would silently re-enable a paused schedule (#9683). undefined = never set.
  scheduleEnabled?: boolean;
  // Stored but not editable here; the API replaces `schedule` wholesale on PUT,
  // so they must be sent back or an edit silently resets them.
  scheduleTimezone?: string;
  scheduleDeviceIds?: string[];
};

/** Next cron firing as a browser-local string, or null when it cannot be computed. */
function nextCronRunLabel(cron: string, timezone?: string): string | null {
  if (!cron.trim()) return null;
  const iso = nextCronOccurrenceAt(cron, timezone || 'UTC');
  return iso ? formatDateTime(iso) : null;
}

const defaultForm: FormState = {
  name: '',
  detectionClasses: ['credential'],
  isActive: true,
  scheduleType: 'manual',
  intervalMinutes: 60,
  cron: '',
};

export default function PoliciesTab() {
  const { t } = useTranslation('security');
  const { dataTypeLabel } = useSensitiveDataLabels();
  const access = usePolicyAccess();
  // Why the last change was refused; a failed read is said in the list's place.
  const [error, setError] = useState<string>();

  // Edit/Create state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(defaultForm);
  const [showForm, setShowForm] = useState(false);
  // The form as it was opened.
  const opened = useRef(defaultForm);
  useUnsavedForm(showForm && JSON.stringify(form) !== JSON.stringify(opened.current));
  const [saving, setSaving] = useState(false);
  // A new cron schedule runs in this zone; a stored one without a zone runs in UTC.
  const defaultTimezone = useDefaultTimezone();
  const [deleteTarget, setDeleteTarget] = useState<Policy | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Ownership axis (#2131, mirrors software PolicyForm #2126): partner-scope
  // creators may own the policy partner-wide ("all orgs"). Gate on the JWT
  // scope; default to partner-wide when viewing All orgs. Create-only.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);
  const { isPartnerScope, defaultOwnerScope } = useDefaultOwnerScope();
  const [ownerScope, setOwnerScope] = useState<'organization' | 'partner'>('organization');
  // Someone who may not manage policies of every organization names one instead.
  const asksOrg = isPartnerScope && access.partnerWideRefused;
  const [policyOrg, setPolicyOrg] = useState<string | null>(null);
  const [orgHeld, setOrgHeld] = useState(false);
  const orgSelect = useRef<HTMLSelectElement>(null);
  const [formNumber, setFormNumber] = useState(0);

  const read = useRead(
    '/sensitive-data/policies',
    async (url, signal) => rowsIn((await readBody<{ data?: Policy[] }>(await fetchWithAuth(url, { signal }))).data),
    { keepOnFailure: (rows) => rows.length > 0 },
  );

  // The policies whose Active change is on its way: until it was refused, or the list was read
  // again. Before that the row shows the old state, and a click would send the same change twice.
  const switching = useRef(new Map<string, 'sent' | 'saved'>());
  const [, redraw] = useState(0);
  const mark = (id: string, state: 'sent' | 'saved' | null) => {
    if (state) switching.current.set(id, state);
    else switching.current.delete(id);
    redraw((n) => n + 1);
  };
  useEffect(() => {
    for (const [id, state] of switching.current) if (state === 'saved') mark(id, null);
  }, [read.data, read.error]);

  const openCreate = () => {
    setEditingId(null);
    setForm(defaultForm);
    opened.current = defaultForm;
    setOwnerScope(defaultOwnerScope);
    setOrgHeld(false);
    setFormNumber((n) => n + 1);
    setShowForm(true);
  };

  const openEdit = (policy: Policy) => {
    const classes = Array.isArray(policy.detectionClasses) ? policy.detectionClasses as string[] : ['credential'];
    const schedule = policy.schedule as Record<string, unknown> | null;
    setEditingId(policy.id);
    const stored: FormState = {
      name: policy.name,
      detectionClasses: classes,
      isActive: policy.isActive,
      scheduleType: typeof schedule?.type === 'string' ? schedule.type : 'manual',
      intervalMinutes: typeof schedule?.intervalMinutes === 'number' ? schedule.intervalMinutes : 60,
      cron: typeof schedule?.cron === 'string' ? schedule.cron : '',
      scheduleEnabled: typeof schedule?.enabled === 'boolean' ? schedule.enabled : undefined,
      scheduleTimezone: typeof schedule?.timezone === 'string' && schedule.timezone ? schedule.timezone : undefined,
      scheduleDeviceIds: Array.isArray(schedule?.deviceIds)
        ? (schedule.deviceIds as unknown[]).filter((v): v is string => typeof v === 'string')
        : undefined,
    };
    setForm(stored);
    opened.current = stored;
    setShowForm(true);
  };

  const toggleClass = (cls: string) => {
    setForm((prev) => {
      const current = prev.detectionClasses;
      if (current.includes(cls)) {
        return current.length > 1 ? { ...prev, detectionClasses: current.filter((c) => c !== cls) } : prev;
      }
      return { ...prev, detectionClasses: [...current, cls] };
    });
  };

  // Every mutation goes through runAction so a failure is always toasted
  // (#3531); the delete ConfirmDialog stays open on failure and the page
  // `error` banner would otherwise render behind it.
  const reportFailure = (err: unknown, fallback: string) => {
    handleActionError(err, fallback);
    if (err instanceof ActionError && err.status === 401) return;
    setError(err instanceof Error ? err.message : fallback);
  };

  const handleSave = async () => {
    if (!form.name.trim()) return;
    if (!editingId && asksOrg && !policyOrg) {
      setOrgHeld(true);
      orgSelect.current?.focus();
      return;
    }
    setSaving(true);
    setError(undefined);
    const saveFallback = t('sensitiveDataPoliciesTab.errors.savePolicy', {
      defaultValue: 'Failed to save policy',
    });
    try {
      const schedule: Record<string, unknown> = { type: form.scheduleType };
      if (form.scheduleType === 'interval') schedule.intervalMinutes = form.intervalMinutes;
      if (form.scheduleType === 'cron') schedule.cron = form.cron;
      if (editingId && form.scheduleEnabled !== undefined) schedule.enabled = form.scheduleEnabled;
      if (editingId && form.scheduleTimezone) schedule.timezone = form.scheduleTimezone;
      if (!editingId && form.scheduleType === 'cron') schedule.timezone = defaultTimezone;
      if (editingId && form.scheduleDeviceIds?.length) schedule.deviceIds = form.scheduleDeviceIds;

      const body = {
        name: form.name,
        detectionClasses: form.detectionClasses,
        isActive: form.isActive,
        schedule,
        // Create-only: updates never move a policy between ownership axes.
        ...(editingId || !isPartnerScope ? {} : asksOrg ? { ownerScope: 'organization', orgId: policyOrg } : { ownerScope }),
      };

      const url = editingId ? `/sensitive-data/policies/${editingId}` : '/sensitive-data/policies';
      const method = editingId ? 'PUT' : 'POST';

      await runAction({
        request: () => fetchWithAuth(url, { method, body: JSON.stringify(body) }),
        errorFallback: saveFallback,
        onUnauthorized: handleSessionExpired,
      });

      setShowForm(false);
      setError(undefined);
      read.reload();
      showToast({
        message: editingId
          ? t('sensitiveDataPoliciesTab.toasts.policyUpdated', { defaultValue: 'Policy updated' })
          : t('sensitiveDataPoliciesTab.toasts.policyCreated', { defaultValue: 'Policy created' }),
        type: 'success',
      });
    } catch (err) {
      reportFailure(err, saveFallback);
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    const fallback = t('sensitiveDataPoliciesTab.errors.deletePolicy', {
      defaultValue: 'Failed to delete policy',
    });
    try {
      await runAction({
        request: () => fetchWithAuth(`/sensitive-data/policies/${deleteTarget.id}`, { method: 'DELETE' }),
        errorFallback: fallback,
        onUnauthorized: handleSessionExpired,
      });
      const deletedName = deleteTarget.name;
      setDeleteTarget(null);
      setError(undefined);
      read.reload();
      showToast({
        message: t('sensitiveDataPoliciesTab.toasts.policyDeleted', {
          defaultValue: 'Policy "{{name}}" deleted',
          name: deletedName,
        }),
        type: 'success',
      });
    } catch (err) {
      reportFailure(err, fallback);
    } finally {
      setDeleting(false);
    }
  };

  const handleToggleActive = async (policy: Policy) => {
    if (switching.current.has(policy.id)) return;
    mark(policy.id, 'sent');
    const fallback = t('sensitiveDataPoliciesTab.errors.updatePolicy', {
      defaultValue: 'Failed to update policy',
    });
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/sensitive-data/policies/${policy.id}`, {
            method: 'PUT',
            body: JSON.stringify({ isActive: !policy.isActive }),
          }),
        errorFallback: fallback,
        successMessage: t(/* i18n-dynamic */ `sensitiveDataPoliciesTab.toasts.${policy.isActive ? 'policyOff' : 'policyOn'}`, { name: policy.name }),
        onUnauthorized: handleSessionExpired,
      });
      setError(undefined);
      mark(policy.id, 'saved');
      read.reload();
    } catch (err) {
      mark(policy.id, null);
      reportFailure(err, fallback);
    }
  };

  const columns = policyColumns({ t, dataTypeLabel, orgName: (orgId) => organizations.find(({ id }) => id === orgId)?.name, refusalOf: access.toggleRefusal, isSwitching: (id) => switching.current.has(id), mayWrite: access.mayWrite, onToggle: handleToggleActive });
  const rowActions = (policies: Policy[]): ObjectAction<Policy, unknown>[] => {
    const act = (open: (policy: Policy) => void) => async (targets: ActionTargets<unknown>) => {
      const policy = targets.mode === 'ids' ? policies.find(({ id }) => id === targets.ids[0]) : undefined;
      if (policy) open(policy);
    };
    return [
      {
        id: 'edit', label: t('common:actions.edit'), primary: true, permission: 'devices:write', surfaces: ['row'],
        accessibleName: (policy) => t('sensitiveDataLabels.a11y.editPolicy', { name: policy.name }),
        appliesTo: access.changeable, run: act(openEdit),
      },
      {
        id: 'delete', label: t('sensitiveDataPoliciesTab.deleteDialog.confirm'), permission: 'devices:write', surfaces: ['row'],
        confirm: 'destructive', appliesTo: access.changeable, run: act(setDeleteTarget),
      },
    ];
  };

  if (read.error?.kind === 'forbidden') return <SensitiveDataAccessDenied />;

  // The server takes no change that leaves such a policy on.
  const formRefusal = form.isActive ? access.scheduleRefusal({ type: form.scheduleType, enabled: form.scheduleEnabled }) : null;
  const cronZone = editingId ? form.scheduleTimezone || 'UTC' : defaultTimezone;
  const formCronNextRun = form.scheduleType === 'cron' ? nextCronRunLabel(form.cron, cronZone) : null;

  return (
    <>
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 sm:flex-nowrap">
        <div>
          <h2 className="text-lg font-semibold">
            {t('sensitiveDataPoliciesTab.heading', { defaultValue: 'Scan Policies' })}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t('sensitiveDataPoliciesTab.description')}
          </p>
        </div>
        {access.mayWrite && (
          <button
            type="button"
            onClick={openCreate}
            className="inline-flex h-9 shrink-0 items-center gap-2 whitespace-nowrap rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <Plus className="h-4 w-4" /> {t('sensitiveDataPoliciesTab.actions.newPolicy', { defaultValue: 'New Policy' })}
          </button>
        )}
      </div>
      {access.refused && <p className="text-sm text-muted-foreground">{t('sensitiveDataPoliciesTab.access.noPermission')}</p>}

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>
      )}

      {/* Inline form */}
      {showForm && (
        <div className="rounded-lg border bg-card p-5 shadow-xs">
          <h3 className="text-sm font-semibold">
            {editingId
              ? t('sensitiveDataPoliciesTab.form.editPolicy', { defaultValue: 'Edit Policy' })
              : t('sensitiveDataPoliciesTab.form.createPolicy', { defaultValue: 'Create Policy' })}
          </h3>
          <div className="mt-4 grid gap-4">
            {/* Ownership scope — partner-scope creators only, create-only (#2131) */}
            {!editingId && asksOrg && <PolicyOrganization key={formNumber} held={orgHeld} selectRef={orgSelect} onChange={setPolicyOrg} />}
            {!editingId && isPartnerScope && !asksOrg && (
              <fieldset className="space-y-2 rounded-md border p-4" data-testid="sensitive-policy-owner">
                <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">
                  {t('sensitiveDataPoliciesTab.form.scope', { defaultValue: 'Scope' })}
                </legend>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    checked={ownerScope === 'partner'}
                    onChange={() => setOwnerScope('partner')}
                    data-testid="sensitive-policy-owner-partner"
                  />
                  {t('sensitiveDataPoliciesTab.form.allOrganizations', {
                    defaultValue: 'All organizations',
                  })}{' '}
                  <span className="text-muted-foreground">
                    {t('sensitiveDataPoliciesTab.form.partnerWidePolicyParenthetical', {
                      defaultValue: '(partner-wide policy)',
                    })}
                  </span>
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    checked={ownerScope === 'organization'}
                    onChange={() => setOwnerScope('organization')}
                    data-testid="sensitive-policy-owner-org"
                  />
                  {t('sensitiveDataPoliciesTab.form.thisOrganizationOnly', {
                    defaultValue: 'This organization only',
                  })}
                </label>
              </fieldset>
            )}
            <div>
              <label className="text-sm font-medium">{t('sensitiveDataPoliciesTab.form.name', { defaultValue: 'Name' })}</label>
              <input
                value={form.name}
                onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                placeholder={t('sensitiveDataPoliciesTab.form.policyNamePlaceholder', {
                  defaultValue: 'Policy name',
                })}
                className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div>
              <label className="text-sm font-medium">
                {t('sensitiveDataPoliciesTab.form.detectionClasses', {
                  defaultValue: 'Detection Classes',
                })}
              </label>
              <div className="mt-2 flex flex-wrap gap-2">
                {DETECTION_CLASSES.map((cls) => (
                  <button
                    key={cls.value}
                    type="button"
                    data-print={form.detectionClasses.includes(cls.value) ? 'keep' : undefined}
                    onClick={() => toggleClass(cls.value)}
                    className={`rounded-full border px-3 py-1 text-xs font-medium transition ${
                      form.detectionClasses.includes(cls.value)
                        ? 'border-primary bg-primary/10 text-primary'
                        : 'hover:bg-muted'
                    }`}
                  >
                    {dataTypeLabel(cls.value)}
                  </button>
                ))}
              </div>
            </div>
            <div className="grid gap-4 sm:grid-cols-3">
              <div>
                <label className="text-sm font-medium">
                  {t('sensitiveDataPoliciesTab.form.scheduleType', { defaultValue: 'Schedule Type' })}
                </label>
                <select
                  value={form.scheduleType}
                  onChange={(e) => setForm((prev) => ({ ...prev, scheduleType: e.target.value }))}
                  className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
                >
                  <option value="manual">{t('sensitiveDataPoliciesTab.schedule.manual', { defaultValue: 'Manual' })}</option>
                  <option value="interval">{t('sensitiveDataPoliciesTab.schedule.interval', { defaultValue: 'Interval' })}</option>
                  <option value="cron">{t('sensitiveDataPoliciesTab.schedule.cron', { defaultValue: 'Cron' })}</option>
                </select>
              </div>
              {form.scheduleType === 'interval' && (
                <div>
                  <label className="text-sm font-medium">
                    {t('sensitiveDataPoliciesTab.form.intervalMinutes', {
                      defaultValue: 'Interval (minutes)',
                    })}
                  </label>
                  <input
                    type="number"
                    min={5}
                    max={10080}
                    value={form.intervalMinutes}
                    onChange={(e) => setForm((prev) => ({ ...prev, intervalMinutes: Number(e.target.value) }))}
                    className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
                  />
                </div>
              )}
              {form.scheduleType === 'cron' && (
                <div>
                  <label className="text-sm font-medium">
                    {cronZone === 'UTC'
                      ? t('sensitiveDataPoliciesTab.form.cronExpressionUtc', {
                          defaultValue: 'Cron Expression (UTC)',
                        })
                      : t('sensitiveDataPoliciesTab.form.cronExpressionZone', {
                          defaultValue: 'Cron Expression ({{zone}})',
                          zone: cronZone,
                        })}
                  </label>
                  <input
                    value={form.cron}
                    onChange={(e) => setForm((prev) => ({ ...prev, cron: e.target.value }))}
                    placeholder={t('sensitiveDataPoliciesTab.form.cronPlaceholder', {
                      defaultValue: '0 2 * * *',
                    })}
                    className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
                  />
                  {formCronNextRun && (
                    <p className="mt-1 text-xs text-muted-foreground" data-testid="sensitive-policy-cron-next-run">
                      {t('sensitiveDataPoliciesTab.form.cronNextRun', {
                        defaultValue: 'Next run (your local time): {{time}}',
                        time: formCronNextRun,
                      })}
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
          {formRefusal && <p className="mt-4 text-sm text-muted-foreground" role="status">{formRefusal}</p>}
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" onClick={() => setShowForm(false)} className="h-9 rounded-md border px-4 text-sm font-medium hover:bg-muted">
              {t('common:actions.cancel', { defaultValue: 'Cancel' })}
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={saving || !form.name.trim() || formRefusal !== null}
              className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              {saving
                ? t('sensitiveDataPoliciesTab.actions.saving', { defaultValue: 'Saving...' })
                : editingId
                  ? t('sensitiveDataPoliciesTab.actions.update', { defaultValue: 'Update' })
                  : t('common:actions.create', { defaultValue: 'Create' })}
            </button>
          </div>
        </div>
      )}

      {/* Table */}
      <ReadRegion
        read={read}
        label={t('sensitiveDataPoliciesTab.heading')}
        errorTitle={t('sensitiveDataPoliciesTab.errors.fetchPolicies', { defaultValue: 'Failed to fetch policies' })}
        layout="rows"
        testId="sensitive-policies"
      >
        {(policies) => (
          <ObjectList<Policy>
            listId="sensitive-data.policies"
            label={t('sensitiveDataPoliciesTab.heading')}
            object={t('sensitiveDataPoliciesTab.heading')}
            columns={columns}
            defaultColumns={columns.map((column) => column.id)}
            source={{ kind: 'static', rows: policies, whole: true }}
            getRowId={(policy) => policy.id}
            getRowLabel={(policy) => policy.name}
            actions={rowActions(policies)}
            rowSelection={false}
            states={{ empty: <EmptyState title={access.mayWrite ? t('sensitiveDataPoliciesTab.empty') : t('sensitiveDataPoliciesTab.emptyNone')} testId="sensitive-policies-empty" /> }}
            testId="sensitive-policies-list"
          />
        )}
      </ReadRegion>
    </div>
    <ConfirmDialog
      open={deleteTarget !== null}
      onClose={() => setDeleteTarget(null)}
      onConfirm={handleConfirmDelete}
      title={t('sensitiveDataPoliciesTab.deleteDialog.title', { defaultValue: 'Delete Scan Policy' })}
      message={deleteTarget && (
        <>
          {t('sensitiveDataPoliciesTab.deleteDialog.message', {
            defaultValue:
              'Are you sure you want to delete "{{name}}"? This action cannot be undone and any scheduled scans under this policy will stop.',
            name: deleteTarget.name,
          })}
          <QuestionOrganization orgId={deleteTarget.orgId} />
        </>
      )}
      confirmLabel={t('sensitiveDataPoliciesTab.deleteDialog.confirm', { defaultValue: 'Delete Policy' })}
      variant="destructive"
      isLoading={deleting}
    />
    </>
  );
}
