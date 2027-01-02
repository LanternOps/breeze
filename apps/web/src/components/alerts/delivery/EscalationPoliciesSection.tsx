import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Trash2 } from 'lucide-react';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { ScopeBadge } from '../../shared/ScopeBadge';
import { EmptyState } from '../../shared/EmptyState';
import { NoMatchState } from '../../shared/states/NoMatchState';
import { ActionError } from '../../../lib/runAction';
import { useCloseWhenSiteLimited } from '../../../lib/siteLimit';
import type { ChannelChoice } from './useDeliveryResource';
import { DeliverySearch, useDeliverySearch } from './DeliverySearch';
import { DiscardQuestion, LinkFailed } from './RecordFormParts';
import { useUnlistedChannels, type UnlistedChannel } from './useUnlistedChannels';
import { useRecordForm } from './useDeliveryHash';
import EscalationPolicyDrawer, { type EscalationDrawerChange, type EscalationDrawerValues } from './EscalationPolicyDrawer';
import { runEscalationPolicyDelete, runEscalationPolicySave, canEditEscalationPolicy, isPartnerRail, type EditableEscalationPolicy, type EscalationPolicy } from './deliveryActions';

export default function EscalationPoliciesSection({ policies, channels, siteLimited = false, mayWrite = true, mayWriteUnknown = false, currentOrgId, isPartnerScope, defaultOwnerScope, onChanged, onUnauthorized }: {
  policies: EscalationPolicy[]; channels: ChannelChoice[]; currentOrgId: string | null;
  isPartnerScope: boolean; defaultOwnerScope: 'organization' | 'partner';
  /** The person is limited to some sites: they read the policies, and change none. */
  siteLimited?: boolean;
  /** False for a person without the right to change alerts: they read what is there, in locked forms. */
  mayWrite?: boolean;
  /** Nobody knows yet whether they have it: nothing is offered, and no form opens. */
  mayWriteUnknown?: boolean;
  onChanged: () => Promise<void>; onUnauthorized: () => void;
}) {
  const { t } = useTranslation('alerts');
  const [creating, setCreating] = useState(false);
  const opens = (p: EscalationPolicy): p is EditableEscalationPolicy => canEditEscalationPolicy(p, { currentOrgId, isPartnerScope });
  // The policy whose form is open is in the address, so a link can open it.
  const form = useRecordForm('escalation', id => policies.filter(opens).find(p => p.id === id));
  const editing = form.record;
  const reading = !mayWrite && !mayWriteUnknown;
  const mayChange = mayWrite && !siteLimited;
  const readOnly = siteLimited || reading;
  const drawer = { open: !mayWriteUnknown && ((creating && mayChange) || editing !== null), policy: creating ? null : editing };
  const [dirty, setDirty] = useState(false);
  const [askingDiscard, setAskingDiscard] = useState(false);
  const closeDrawer = () => { setAskingDiscard(false); setCreating(false); setDirty(false); form.close(); };
  const requestClose = () => { if (dirty) setAskingDiscard(true); else closeDrawer(); };
  const { setUnsaved } = form;
  const handleDirtyChange = useCallback((value: boolean) => { setDirty(value); setUnsaved(value && !creating); }, [creating, setUnsaved]);
  const [deleting, setDeleting] = useState<EditableEscalationPolicy | null>(null);
  // What can be read stays open, as it is saved.
  useCloseWhenSiteLimited(readOnly, creating || dirty || askingDiscard || deleting !== null, () => {
    setDeleting(null);
    if (creating || form.left) { closeDrawer(); return; }
    setAskingDiscard(false); setDirty(false); setUnsaved(false);
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const search = useDeliverySearch('policyq', policies, (policy) => [policy.name]);

  // That a channel is deleted is the server's word. One that it does not name and that is not in the list is asked for its name.
  const missingIds = (p: EscalationPolicy | null) => (p && p.inherited !== true ? p.missingChannelIds ?? [] : []);
  const unlistedIn = (p: EscalationPolicy) => p.inherited === true || !Array.isArray(p.steps) ? [] : p.steps.flatMap((step) =>
    Array.isArray(step?.channelIds) ? step.channelIds.filter((id) => typeof id === 'string' && !channels.some((channel) => channel.id === id) && !missingIds(p).includes(id)) : []);
  const nameOf = useUnlistedChannels(policies.flatMap(unlistedIn));
  const unlistedOf = (p: EscalationPolicy | null) => (id: string): UnlistedChannel => (missingIds(p).includes(id) ? 'deleted' : nameOf(id));

  const run = async (fn: () => Promise<void>, fallback: string) => {
    setSaving(true); setError(undefined);
    try { await fn(); await onChanged(); closeDrawer(); setDeleting(null); }
    catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) setError(err instanceof Error ? err.message : fallback);
    } finally { setSaving(false); }
  };
  const save = (values: EscalationDrawerValues, changed: EscalationDrawerChange) => {
    const { policy } = drawer;
    // Nothing was changed, so there is nothing to send: another person's change stays.
    if (policy && Object.keys(changed).length === 0) { closeDrawer(); return; }
    void run(() => runEscalationPolicySave(policy
      ? { id: policy.id, ...changed }
      : { name: values.name.trim(), steps: values.steps, ownerScope: isPartnerScope ? values.ownerScope : 'organization', orgId: currentOrgId },
    { onUnauthorized }), t('deliveryPage.escalation.failedToSave'));
  };

  return (
    <section className="space-y-3" data-testid="delivery-escalation">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">{t('deliveryPage.sections.escalation')}</h2>
        {mayChange && <button type="button" onClick={() => setCreating(true)} data-testid="escalation-new" className="inline-flex min-h-9 items-center gap-1.5 rounded-md border px-3 py-1 text-sm font-medium hover:bg-muted">
          <Plus className="h-3.5 w-3.5 shrink-0" /> {t('deliveryPage.escalation.new')}
        </button>}
      </div>
      {error && <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}
      {form.missing && !creating && <LinkFailed testId="escalation-link-failed" message={t('deliveryPage.escalation.linkFailed')} />}
      <DeliverySearch state={search} scope={t('deliveryPage.search.policies')} testId="escalation-search" />
      {policies.length === 0 ? (
        <EmptyState
          size="sm"
          title={t('deliveryPage.escalation.emptyTitle')}
          description={t('deliveryPage.escalation.emptyDescription')}
          testId="escalation-empty"
          action={mayChange && (
            <button type="button" onClick={() => setCreating(true)} data-testid="escalation-empty-new" className="inline-flex items-center gap-1.5 rounded-md border px-3 text-sm font-medium hover:bg-muted">
              <Plus className="h-3.5 w-3.5" /> {t('deliveryPage.escalation.new')}
            </button>
          )}
        />
      ) : search.shown.length === 0 ? (
        <NoMatchState size="sm" object={t('deliveryPage.search.policyObjects')} onClearFilters={() => search.setSearch('')} testId="escalation-no-match" />
      ) : (
        <ul className="space-y-2">
          {search.shown.map((p) => {
            const faulty = p.missingChannelSteps ?? [];
            return (
            <li key={p.id} data-testid={`escalation-row-${p.id}`} className="flex items-center gap-3 rounded-md border bg-muted/20 px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{p.name}</span>
                  {isPartnerRail(p) && <ScopeBadge orgId={null} partnerId="" isSystem={false} testId="escalation-partner-wide-badge" />}
                  {faulty.length > 0 && <span data-testid="escalation-deleted-channel" className="inline-flex items-center rounded-full border border-warning/30 bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-warning-ink">
                    {t('deliveryPage.escalation.deletedChannelSteps', { count: faulty.length, steps: faulty.join(', ') })}
                  </span>}
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t('deliveryPage.escalation.stepCount', { count: p.inherited === true ? p.stepCount : Array.isArray(p.steps) ? p.steps.length : 0 })}
                  {p.inherited !== true && Array.isArray(p.steps) && p.steps.length ? ` · ${p.steps.map((s) => `${s?.delayMinutes ?? '—'}m`).join(' → ')}` : ''}
                </p>
              </div>
              {readOnly && !mayWriteUnknown && opens(p) && (
                <button type="button" onClick={() => form.open(p.id)} data-testid="escalation-row-view" aria-label={t('deliveryPage.actions.viewNamed', { name: p.name })} className="rounded-md px-2 py-1 text-xs font-medium hover:bg-muted">{t('common:actions.view')}</button>
              )}
              {mayChange && opens(p) && (
                <div className="flex items-center gap-1">
                  <button type="button" onClick={() => form.open(p.id)} data-testid="escalation-row-edit" aria-label={t('deliveryPage.actions.editNamed', { name: p.name })} className="rounded-md px-2 py-1 text-xs font-medium hover:bg-muted">{t('common:actions.edit')}</button>
                  <button type="button" onClick={() => setDeleting(p)} data-testid="escalation-row-delete" aria-label={t('deliveryPage.actions.deleteNamed', { name: p.name })} className="rounded-md p-1 text-destructive hover:bg-muted"><Trash2 className="h-3.5 w-3.5" /></button>
                </div>
              )}
            </li>
            );
          })}
        </ul>
      )}
      {drawer.open && (
        <EscalationPolicyDrawer key={`${readOnly ? 'view' : 'edit'}-${drawer.policy?.id ?? 'new'}`} open readOnly={readOnly} permissionMissing={reading} policy={drawer.policy} channels={channels} unlisted={unlistedOf(drawer.policy)} orgId={drawer.policy?.orgId ?? currentOrgId} ownerScope={drawer.policy ? (drawer.policy.orgId === null ? 'partner' : 'organization') : defaultOwnerScope} showOwnerScope={isPartnerScope} saving={saving} onSave={save} onCancel={requestClose} onDirtyChange={handleDirtyChange} />
      )}
      <DiscardQuestion
        title={t('deliveryPage.escalation.discardTitle')} testId="escalation-discard" unsaved={drawer.open && dirty}
        open={askingDiscard || form.left} onDiscard={closeDrawer}
        onStay={() => { setAskingDiscard(false); if (form.left) form.stay(); }}
      />
      <ConfirmDialog
        open={mayChange && deleting !== null} onClose={() => setDeleting(null)} isLoading={saving} variant="destructive"
        title={t('common:actions.delete')} message={t('deliveryPage.escalation.deleteConfirm', { name: deleting?.name ?? '' })}
        confirmTestId="escalation-delete-confirm"
        onConfirm={() => { if (deleting) void run(() => runEscalationPolicyDelete(deleting, { onUnauthorized }), t('deliveryPage.escalation.failedToDelete')); }}
      />
    </section>
  );
}
