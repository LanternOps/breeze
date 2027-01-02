import { useEffect, useId, useState, type ReactNode } from 'react';
import ReadFailed from '../../shared/ReadFailed';
import { MissingValue } from '../../shared/states/MissingValue';
import { StateRegion } from '../../shared/states/StateRegion';
import { useDeliveryResource } from './useDeliveryResource';
import { useTranslation } from 'react-i18next';
import { Plus, Trash2 } from 'lucide-react';
import { Drawer } from '../../shared/Drawer';
import PermissionMissing from './PermissionMissing';
import type { ChannelChoice } from './useDeliveryResource';
import type { UnlistedChannel } from './useUnlistedChannels';
import type { EditableEscalationPolicy } from './deliveryActions';

type Step = { delayMinutes: number; channelIds: string[]; userIds: string[]; renotify?: { everyMinutes: number; maxTimes: number } };
export type EscalationDrawerValues = { name: string; steps: Step[]; ownerScope: 'organization' | 'partner' };

/** The parts of a stored policy that were changed in the form, as it was opened. */
export type EscalationDrawerChange = { name?: string; steps?: Step[] };

const emptyStep = (): Step => ({ delayMinutes: 15, channelIds: [], userIds: [] });
const positiveInteger = (value: unknown): number | undefined => {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isInteger(number) && number > 0 ? number : undefined;
};

function normalizeSteps(raw: unknown): { steps: Step[]; repaired: boolean } {
  if (!Array.isArray(raw) || raw.length === 0) return { steps: [emptyStep()], repaired: true };
  let repaired = false;
  const steps = raw.map((value): Step => {
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const ids = (value: unknown): string[] => Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
    const step: Step = {
      delayMinutes: positiveInteger(source.delayMinutes) ?? 15,
      channelIds: ids(source.channelIds),
      userIds: ids(source.userIds),
    };
    const everyMinutes = positiveInteger(source.renotify?.everyMinutes);
    const maxTimes = positiveInteger(source.renotify?.maxTimes);
    if (everyMinutes !== undefined && everyMinutes <= 1440 && maxTimes !== undefined && maxTimes <= 10) {
      step.renotify = { everyMinutes, maxTimes };
    }
    // userIds is optional in the API; its empty form value is not a repair.
    repaired ||= Object.keys(source).some(key => !['delayMinutes', 'channelIds', 'userIds', 'renotify'].includes(key))
      || source.delayMinutes !== step.delayMinutes
      || JSON.stringify(source.channelIds) !== JSON.stringify(step.channelIds)
      || (source.userIds !== undefined && JSON.stringify(source.userIds) !== JSON.stringify(step.userIds))
      || (source.renotify !== undefined && (!step.renotify
        || source.renotify.everyMinutes !== step.renotify.everyMinutes
        || source.renotify.maxTimes !== step.renotify.maxTimes
        || Object.keys(source.renotify).some(key => !['everyMinutes', 'maxTimes'].includes(key))));
    return step;
  });
  return { steps, repaired };
}

export default function EscalationPolicyDrawer({ open, readOnly = false, permissionMissing = false, policy, channels, unlisted = () => 'unknown', orgId, ownerScope, showOwnerScope, saving, onSave, onCancel, onDirtyChange }: {
  open: boolean;
  /** To read only: every field is locked, and there is no Save. */
  readOnly?: boolean;
  /** It is locked because the person lacks the permission, and says so. */
  permissionMissing?: boolean;
  policy: EditableEscalationPolicy | null; channels: ChannelChoice[]; orgId: string | null;
  /** What a channel of a step is that `channels` does not hold. */
  unlisted?: (id: string) => UnlistedChannel;
  ownerScope: 'organization' | 'partner'; showOwnerScope: boolean; saving: boolean;
  onSave: (values: EscalationDrawerValues, changed: EscalationDrawerChange) => void; onCancel: () => void;
  /** Says whether something was changed that is not saved. */
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { t } = useTranslation('alerts');
  const validationId = useId();
  const invalidMinutes = (value: number) => !Number.isInteger(value) || value < 1 || value > 1440;
  const invalidDelay = (value: number) => !Number.isInteger(value) || value < 1 || value > 10080;
  const invalidTimes = (value: number) => !Number.isInteger(value) || value < 1 || value > 10;
  const [initial] = useState(() => policy ? normalizeSteps(policy.steps) : { steps: [emptyStep()], repaired: false });
  // As it was opened: the list can be read again meanwhile, with another person's change.
  const [initialName] = useState(policy?.name ?? '');
  const [values, setValues] = useState<EscalationDrawerValues>(() => ({
    name: initialName,
    steps: initial.steps,
    ownerScope,
  }));
  const dirty = JSON.stringify(values) !== JSON.stringify({ name: initialName, steps: initial.steps, ownerScope });
  // Steps that were adjusted to the current format differ from the stored ones, and the form says so.
  const changed: EscalationDrawerChange = {
    ...(values.name !== initialName ? { name: values.name.trim() } : {}),
    ...(initial.repaired || JSON.stringify(values.steps) !== JSON.stringify(initial.steps) ? { steps: values.steps } : {}),
  };
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  const targetQuery = new URLSearchParams({ rail: 'users', ownerScope: values.ownerScope });
  if (orgId && values.ownerScope !== 'partner') targetQuery.set('orgId', orgId);
  const users = useDeliveryResource<{ id: string; name: string }>(`/alerts/delivery/rails?${targetQuery}`);
  const setStep = (i: number, patch: Partial<Step>) => setValues((v) => ({ ...v, steps: v.steps.map((s, j) => (j === i ? { ...s, ...patch } : s)) }));
  const toggleChannel = (i: number, id: string) => setStep(i, { channelIds: values.steps[i]!.channelIds.includes(id) ? values.steps[i]!.channelIds.filter((c) => c !== id) : [...values.steps[i]!.channelIds, id] });
  const occurrenceLimitExceeded = values.steps.reduce((total, step) => total + 1 + (step.renotify?.maxTimes ?? 0), 0) > 50;
  const stepsWithFaults = values.steps.flatMap((s, i) => invalidDelay(s.delayMinutes) || s.channelIds.length + s.userIds.length === 0
    || (s.renotify && (invalidMinutes(s.renotify.everyMinutes) || invalidTimes(s.renotify.maxTimes))) ? [i + 1] : []);
  // Every reason for which Save is off, beside Save: the message at the field may be out of sight.
  const missing = [
    ...(values.name.trim() ? [] : [t('deliveryPage.nameMissing')]),
    ...(stepsWithFaults.length ? [t('deliveryPage.escalation.stepsInvalid', { steps: stepsWithFaults.join(', ') })] : []),
    ...(users.status === 'success' ? [] : [t('deliveryPage.escalation.usersMissing')]),
  ];
  // A recipient without a name here is still one: the list of users or channels does not hold it.
  const unnamed = (ids: string[], known: { id: string }[]) => ids.filter(id => !known.some(one => one.id === id));
  const unnamedRecipient = (id: string, name: ReactNode) => (
    <label key={id} className="flex items-center gap-2 px-2 py-1 text-sm"><input type="checkbox" checked disabled readOnly className="h-4 w-4 rounded border-muted" />{name}</label>
  );
  const reasonIds = [...(occurrenceLimitExceeded ? [`${validationId}-limit`] : []), ...(missing.length ? [`${validationId}-missing`] : [])].join(' ');
  const canSave = !occurrenceLimitExceeded && users.status === 'success' && values.name.trim().length > 0 && values.name.trim().length <= 255 && values.steps.length > 0 && values.steps.length <= 10
    && values.steps.every((s) => !invalidDelay(s.delayMinutes) && s.channelIds.length + s.userIds.length > 0 && s.channelIds.length <= 100 && s.userIds.length <= 100
      && (!s.renotify || (Number.isInteger(s.renotify.everyMinutes) && s.renotify.everyMinutes >= 1 && s.renotify.everyMinutes <= 1440
        && Number.isInteger(s.renotify.maxTimes) && s.renotify.maxTimes >= 1 && s.renotify.maxTimes <= 10)));

  return (
    <Drawer open={open} onClose={onCancel} title={readOnly ? t('deliveryPage.escalation.view') : policy ? t('deliveryPage.escalation.edit') : t('deliveryPage.escalation.new')} width="max-w-lg" dataTestId="escalation-policy-drawer" closeDisabled={saving}>
      <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4" data-testid="escalation-policy-drawer-body">
        {permissionMissing && <PermissionMissing />}
        {initial.repaired && <p data-testid="escalation-legacy-repaired" className="text-sm text-muted-foreground">{t('deliveryPage.escalation.legacyRepaired')}</p>}
        {!policy && showOwnerScope && (
          <fieldset className="space-y-2 rounded-md border p-3" data-testid="escalation-owner">
            <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">{t('notificationChannelsPage.scope')}</legend>
            {(['partner', 'organization'] as const).map((scope) => (
              <label key={scope} className="flex items-center gap-2 text-sm">
                <input type="radio" checked={values.ownerScope === scope} onChange={() => setValues((v) => ({ ...v, ownerScope: scope, steps: v.steps.map(step => ({ ...step, userIds: [] })) }))} data-testid={`escalation-owner-${scope === 'partner' ? 'partner' : 'org'}`} />
                {scope === 'partner' ? t('notificationChannelsPage.allOrganizations') : t('notificationChannelsPage.thisOrganizationOnly')}
              </label>
            ))}
          </fieldset>
        )}
        <label className="block text-xs font-medium text-muted-foreground">{t('notificationChannelsPage.name')}
          <input maxLength={255} readOnly={readOnly} value={values.name} onChange={(e) => setValues((v) => ({ ...v, name: e.target.value }))} data-testid="escalation-name" className="read-only:bg-muted/40 mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm" />
        </label>
        <div className="space-y-3">
          <p className="text-xs font-medium text-muted-foreground">{t('deliveryPage.escalation.steps')}</p>
          {values.steps.map((step, i) => (
            <div key={i} data-step="" className="space-y-2 rounded-md border p-3" data-testid={`escalation-step-${i}`}>
              <div className="flex items-end gap-3">
                <label className="block flex-1 text-xs font-medium text-muted-foreground">{t('deliveryPage.escalation.delayMinutes')}
                  <input type="number" min={1} max={10080} readOnly={readOnly} value={step.delayMinutes} onChange={(e) => setStep(i, { delayMinutes: Number(e.target.value) })} data-testid={`escalation-step-${i}-delay`} aria-invalid={invalidDelay(step.delayMinutes) || undefined} aria-describedby={invalidDelay(step.delayMinutes) ? `${validationId}-${i}-delay` : undefined} className="read-only:bg-muted/40 mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm" />
                  {invalidDelay(step.delayMinutes) && <span id={`${validationId}-${i}-delay`} data-testid={`escalation-step-${i}-delay-error`} className="mt-1 block text-sm text-destructive">{t('deliveryPage.escalation.delayRange')}</span>}
                </label>
                {!readOnly && values.steps.length > 1 && (
                  <button type="button" onClick={() => setValues((v) => ({ ...v, steps: v.steps.filter((_, j) => j !== i) }))} aria-label={t('deliveryPage.escalation.removeStep')} data-testid={`escalation-step-${i}-remove`} className="h-9 rounded-md p-2 text-destructive hover:bg-muted"><Trash2 className="h-4 w-4" /></button>
                )}
              </div>
              <p className="text-xs font-medium text-muted-foreground">{t('deliveryPage.escalation.notifyChannels')}</p>
              {channels.map((ch) => (
                <label key={ch.id} className={`flex items-center gap-2 rounded-md px-2 py-1 ${readOnly ? '' : 'cursor-pointer hover:bg-muted'}`}>
                  <input type="checkbox" aria-label={ch.name} data-testid={`escalation-step-${i}-channel-${ch.id}`} aria-invalid={step.channelIds.length + step.userIds.length === 0 || undefined} aria-describedby={step.channelIds.length + step.userIds.length === 0 ? `${validationId}-${i}-targets` : undefined} disabled={readOnly} checked={step.channelIds.includes(ch.id)} onChange={() => toggleChannel(i, ch.id)} className="h-4 w-4 rounded border-muted" />
                  <span className="text-sm">{ch.name}</span><span className="text-xs text-muted-foreground">({ch.type})</span>
                </label>
              ))}
              {unnamed(step.channelIds, channels).map(id => {
                const channel = unlisted(id);
                // It stays ticked until the person takes it out: the step is saved as they see it.
                return <label key={id} className={`flex items-center gap-2 rounded-md px-2 py-1 ${readOnly ? '' : 'cursor-pointer hover:bg-muted'}`}>
                  <input type="checkbox" data-testid={`escalation-step-${i}-unlisted-channel`} checked disabled={readOnly} className="h-4 w-4 rounded border-muted"
                    onChange={e => {
                      // The box goes with the channel, so the focus moves on before.
                      e.currentTarget.closest('[data-step]')?.querySelector('input')?.focus();
                      toggleChannel(i, id);
                    }} />
                  {channel === 'deleted'
                    ? <span className="text-sm font-medium text-warning-ink">{t('deliveryPage.routing.deletedChannel')}</span>
                    : <span className="text-sm">{channel === 'unknown' ? <MissingValue reason="unknown" /> : channel.name}</span>}
                </label>;
              })}
              <StateRegion label={t('deliveryPage.escalation.notifyUsers')} className="space-y-2">
              <p>{t('deliveryPage.escalation.notifyUsers')}</p>
              {users.error?.kind === 'forbidden' && <p role="alert" data-testid={`escalation-step-${i}-users-refused`}>{t('common:shared.accessDenied.message')}</p>}
              {users.status === 'error' && users.error?.kind !== 'forbidden' && <ReadFailed message={t('deliveryPage.loadFailed')} onRetry={users.reload} retryTestId={`escalation-step-${i}-users-retry`} />}
              {users.status === 'loading' && <p role="status" data-state-loading="">{t('deliveryPage.loading')}</p>}
              {users.data.map(user => <label key={user.id} className="flex gap-2">
                <input type="checkbox" data-testid={`escalation-step-${i}-user-${user.id}`} aria-invalid={step.channelIds.length + step.userIds.length === 0 || undefined} aria-describedby={step.channelIds.length + step.userIds.length === 0 ? `${validationId}-${i}-targets` : undefined} disabled={readOnly} checked={step.userIds.includes(user.id)}
                  onChange={() => setStep(i, { userIds: step.userIds.includes(user.id)
                    ? step.userIds.filter(id => id !== user.id) : [...step.userIds, user.id] })} />{user.name}
              </label>)}
              {readOnly && users.status === 'success' && unnamed(step.userIds, users.data).map(id => unnamedRecipient(id, <MissingValue reason="unknown" />))}
              </StateRegion>
              {!readOnly && step.channelIds.length + step.userIds.length === 0 && <p id={`${validationId}-${i}-targets`} data-testid={`escalation-step-${i}-targets-error`} className="text-sm text-destructive">{t('deliveryPage.escalation.targetRequired')}</p>}
              <label className="flex gap-2"><input type="checkbox" disabled={readOnly} checked={!!step.renotify}
                data-testid={`escalation-step-${i}-repeat`}
                onChange={e => setStep(i, { renotify: e.target.checked ? { everyMinutes: 15, maxTimes: 1 } : undefined })} />
                {t('deliveryPage.escalation.repeat')}
              </label>
              {step.renotify && <div className="grid grid-cols-2 gap-3">
                <label>{t('deliveryPage.escalation.everyMinutes')}<input type="number" min={1} max={1440} readOnly={readOnly}
                  data-testid={`escalation-step-${i}-every`} aria-invalid={invalidMinutes(step.renotify.everyMinutes) || undefined} aria-describedby={invalidMinutes(step.renotify.everyMinutes) ? `${validationId}-${i}-every` : undefined} value={step.renotify.everyMinutes}
                  onChange={e => setStep(i, { renotify: { ...step.renotify!, everyMinutes: Number(e.target.value) } })} />
                  {invalidMinutes(step.renotify.everyMinutes) && <span id={`${validationId}-${i}-every`} data-testid={`escalation-step-${i}-every-error`} className="mt-1 block text-sm text-destructive">{t('deliveryPage.escalation.minutesRange')}</span>}</label>
                <label>{t('deliveryPage.escalation.maxTimes')}<input type="number" min={1} max={10} readOnly={readOnly}
                  data-testid={`escalation-step-${i}-times`} aria-invalid={invalidTimes(step.renotify.maxTimes) || undefined} aria-describedby={invalidTimes(step.renotify.maxTimes) ? `${validationId}-${i}-times` : undefined} value={step.renotify.maxTimes}
                  onChange={e => setStep(i, { renotify: { ...step.renotify!, maxTimes: Number(e.target.value) } })} />
                  {invalidTimes(step.renotify.maxTimes) && <span id={`${validationId}-${i}-times`} data-testid={`escalation-step-${i}-times-error`} className="mt-1 block text-sm text-destructive">{t('deliveryPage.escalation.timesRange')}</span>}</label>
              </div>}

            </div>
          ))}
          {!readOnly && values.steps.length < 10 && (
            <button type="button" onClick={() => setValues((v) => ({ ...v, steps: [...v.steps, { delayMinutes: (v.steps.at(-1)?.delayMinutes ?? 0) + 15, channelIds: [], userIds: [] }] }))} data-testid="escalation-add-step" className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted">
              <Plus className="h-3.5 w-3.5" /> {t('deliveryPage.escalation.addStep')}
            </button>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t px-5 py-4" data-testid="escalation-policy-drawer-footer">
        {!readOnly && occurrenceLimitExceeded && <p role="alert" id={`${validationId}-limit`} data-testid="escalation-policy-limit-error" className="min-w-0 flex-1 text-sm text-destructive">{t('deliveryPage.escalation.occurrenceLimit')}</p>}
        {!readOnly && missing.length > 0 && <p id={`${validationId}-missing`} data-testid="escalation-policy-missing" className="min-w-0 flex-1 text-sm text-muted-foreground">{missing.join(' ')}</p>}
        <button type="button" onClick={onCancel} data-testid="escalation-policy-drawer-cancel" disabled={saving} className="h-9 rounded-md border px-4 text-sm font-medium text-muted-foreground hover:text-foreground">{readOnly ? t('common:actions.close') : t('common:actions.cancel')}</button>
        {!readOnly && <button type="button" onClick={() => onSave(values, changed)} disabled={!canSave || saving} aria-describedby={reasonIds || undefined} data-testid="escalation-policy-drawer-save" className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60">{t('common:actions.save')}</button>}
      </div>
    </Drawer>
  );
}
