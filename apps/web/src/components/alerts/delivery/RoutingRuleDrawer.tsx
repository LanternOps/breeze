import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MONITOR_KINDS } from '@breeze/shared';
import { Drawer } from '../../shared/Drawer';
import { fetchWithAuth } from '../../../stores/auth';
import { fetchAllSites } from '@/lib/fetchAllSites';
import ReadFailed from '../../shared/ReadFailed';
import { MissingValue } from '../../shared/states/MissingValue';
import { StateRegion } from '../../shared/states/StateRegion';
import { loadErrorFromThrown, type LoadError } from '../../shared/states/loadError';
import { lockedFields } from '../../settings/PermissionFieldset';
import PermissionMissing from './PermissionMissing';
import type { ChannelChoice } from './useDeliveryResource';
import type { UnlistedChannel } from './useUnlistedChannels';
import { isPartnerRail, type EscalationPolicy, type EditableRoutingRule } from './deliveryActions';

const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;

export type RoutingDrawerValues = {
  name: string; priority: number; severities: string[]; monitorKinds: string[]; siteIds: string[];
  channelIds: string[]; escalationPolicyId: string | null; enabled: boolean; ownerScope: 'organization' | 'partner';
};

export default function RoutingRuleDrawer({ open, readOnly = false, mode, rule, initialChannelIds, initialEscalationPolicyId, ownerScope, showOwnerScope, needsSite = false, orgId, channels, unlisted = () => 'unknown', policies, saving, onSave, onCancel, onDirtyChange }: {
  open: boolean;
  /** For a person without the right to change alerts: every field is locked, there is no Save, and it says why. */
  readOnly?: boolean;
  /** 'default' edits only channels + escalation of the Everything else row. */
  mode: 'rule' | 'default';
  rule: EditableRoutingRule | null;
  initialChannelIds?: string[];
  initialEscalationPolicyId?: string | null;
  ownerScope: 'organization' | 'partner';
  showOwnerScope: boolean;
  /** A person limited to some sites: a rule without a site holds for all of them, and the server refuses it. */
  needsSite?: boolean;
  orgId: string | null;
  channels: ChannelChoice[];
  /** What a channel of the rule is that `channels` does not hold. */
  unlisted?: (id: string) => UnlistedChannel;
  policies: EscalationPolicy[];
  saving: boolean;
  onSave: (values: RoutingDrawerValues) => void;
  onCancel: () => void;
  /** Says whether something was changed that is not saved. */
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { t } = useTranslation('alerts');
  const [values, setValues] = useState<RoutingDrawerValues>(() => ({
    name: rule?.name ?? '', priority: rule?.priority ?? 10,
    severities: rule?.conditions.severities ?? [], monitorKinds: rule?.conditions.monitorKinds ?? [], siteIds: rule?.conditions.siteIds ?? [],
    channelIds: rule?.channelIds ?? initialChannelIds ?? [], escalationPolicyId: rule?.escalationPolicyId ?? initialEscalationPolicyId ?? null,
    enabled: rule?.enabled ?? true, ownerScope,
  }));
  const [initial] = useState(values);
  const dirty = JSON.stringify(values) !== JSON.stringify(initial);
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  const [sites, setSites] = useState<Array<{ id: string; name: string }>>([]);
  const [sitesError, setSitesError] = useState<LoadError | null>(null);
  const [sitesAttempt, setSitesAttempt] = useState(0);

  useEffect(() => {
    setSites([]);
    setSitesError(null);
    if (!open || mode !== 'rule' || values.ownerScope !== 'organization' || !orgId) return;
    let cancelled = false;
    fetchAllSites<{ id: string; name: string }>(`/orgs/sites?organizationId=${orgId}`)
      .then((list) => { if (!cancelled) setSites(list); })
      .catch((err: unknown) => { if (!cancelled) setSitesError(loadErrorFromThrown(err)); });
    return () => { cancelled = true; };
  }, [open, mode, values.ownerScope, orgId, sitesAttempt]);

  const toggle = (key: 'severities' | 'monitorKinds' | 'siteIds' | 'channelIds', id: string) =>
    setValues((v) => ({ ...v, [key]: v[key].includes(id) ? v[key].filter((x) => x !== id) : [...v[key], id] }));
  const compatiblePolicies = policies.filter((p) => values.ownerScope === 'partner' ? isPartnerRail(p) : true);
  const missing = mode === 'default' ? [] : [
    ...(values.name.trim() ? [] : [t('deliveryPage.nameMissing')]),
    ...(values.channelIds.length > 0 ? [] : [t('deliveryPage.routing.channelMissing')]),
    ...(needsSite && values.siteIds.length === 0 ? [t('deliveryPage.routing.siteMissing')] : []),
  ];
  const missingId = useId();
  const escalationRef = useRef<HTMLSelectElement>(null);
  const title = readOnly ? t('deliveryPage.actions.viewNamed', { name: mode === 'default' ? t('deliveryPage.routing.everythingElse') : rule?.name ?? '' }) : mode === 'default' ? t('deliveryPage.routing.editDefault') : rule ? t('deliveryPage.routing.editRule') : t('deliveryPage.routing.newRule');

  return (
    <Drawer open={open} onClose={onCancel} title={title} width="max-w-lg" dataTestId="routing-rule-drawer" closeDisabled={saving}>
      <div className={`flex-1 space-y-5 overflow-y-auto px-5 py-4 ${lockedFields(!readOnly)}`} data-testid="routing-rule-drawer-body">
        {readOnly && <PermissionMissing />}
        {mode === 'rule' && !rule && showOwnerScope && (
          <fieldset className="space-y-2 rounded-md border p-3" data-testid="routing-rule-owner">
            <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">{t('notificationChannelsPage.scope')}</legend>
            {(['partner', 'organization'] as const).map((scope) => (
              <label key={scope} className="flex items-center gap-2 text-sm">
                <input type="radio" checked={values.ownerScope === scope} onChange={() => setValues((v) => ({ ...v, ownerScope: scope, siteIds: [] }))} data-testid={`routing-rule-owner-${scope === 'partner' ? 'partner' : 'org'}`} />
                {scope === 'partner' ? t('notificationChannelsPage.allOrganizations') : t('notificationChannelsPage.thisOrganizationOnly')}
              </label>
            ))}
          </fieldset>
        )}
        {mode === 'rule' && (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block text-xs font-medium text-muted-foreground">{t('notificationChannelsPage.name')}
                <input readOnly={readOnly} value={values.name} onChange={(e) => setValues((v) => ({ ...v, name: e.target.value }))} data-testid="routing-rule-name"
                  className="read-only:bg-muted/40 mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm" />
              </label>
              <label className="block text-xs font-medium text-muted-foreground">{t('deliveryPage.routing.priority')}
                <input type="number" readOnly={readOnly} min={1} max={100} value={values.priority} onChange={(e) => setValues((v) => ({ ...v, priority: Number(e.target.value) || 10 }))} data-testid="routing-rule-priority"
                  className="read-only:bg-muted/40 mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm" />
              </label>
            </div>
            <ChipGroup label={t('deliveryPage.routing.severities')} hint={t('deliveryPage.routing.leaveEmptyForAll')}>
              {SEVERITIES.map((sev) => (
                <Chip key={sev} disabled={readOnly} active={values.severities.includes(sev)} onClick={() => toggle('severities', sev)} testId={`routing-rule-severity-${sev}`}>
                  {t(/* i18n-dynamic */ `notificationChannelsPage.severity.${sev}`)}
                </Chip>
              ))}
            </ChipGroup>
            <ChipGroup label={t('deliveryPage.routing.monitorKinds')} hint={t('deliveryPage.routing.leaveEmptyForAll')}>
              {MONITOR_KINDS.map((kind) => (
                <Chip key={kind} disabled={readOnly} active={values.monitorKinds.includes(kind)} onClick={() => toggle('monitorKinds', kind)} testId={`routing-rule-kind-${kind}`}>
                  {t(/* i18n-dynamic */ `monitoring:kinds.${kind}`)}
                </Chip>
              ))}
            </ChipGroup>
            <StateRegion label={t('deliveryPage.routing.sites')}>
            {values.ownerScope === 'organization' && (sites.length > 0 || sitesError) && (
              <ChipGroup label={t('deliveryPage.routing.sites')} hint={needsSite ? t('deliveryPage.routing.siteMissing') : t('deliveryPage.routing.leaveEmptyForAll')}>
                {sitesError?.kind === 'forbidden' && (
                  <p role="alert" data-testid="routing-sites-refused" className="text-xs text-destructive">{t('common:shared.accessDenied.message')}</p>
                )}
                {sitesError && sitesError.kind !== 'forbidden' && (
                  <ReadFailed
                    message={t('deliveryPage.routing.sitesLoadFailed')}
                    onRetry={() => setSitesAttempt((attempt) => attempt + 1)}
                    testId="routing-sites-error"
                    retryTestId="routing-sites-retry"
                  />
                )}
                {sites.map((s) => (
                  <Chip key={s.id} disabled={readOnly} active={values.siteIds.includes(s.id)} onClick={() => toggle('siteIds', s.id)} testId={`routing-rule-site-${s.id}`}>{s.name}</Chip>
                ))}
              </ChipGroup>
            )}
            </StateRegion>
          </>
        )}
        <div>
          <p className="text-xs font-medium text-muted-foreground">{t('deliveryPage.routing.sendTo')}</p>
          {mode === 'default' && <p className="mb-2 text-xs text-muted-foreground">{t('deliveryPage.routing.everythingElseHint')}</p>}
          <div className="mt-2 space-y-1">
            {channels.map((ch) => (
              <label key={ch.id} className={`flex items-center gap-2 rounded-md px-2 py-1 ${readOnly ? '' : 'cursor-pointer hover:bg-muted'}`}>
                <input type="checkbox" aria-label={ch.name} data-testid={`routing-rule-channel-${ch.id}`} disabled={readOnly} checked={values.channelIds.includes(ch.id)} onChange={() => toggle('channelIds', ch.id)} className="h-4 w-4 rounded border-muted" />
                <span className="text-sm">{ch.name}</span><span className="text-xs text-muted-foreground">({ch.type})</span>
              </label>
            ))}
            {values.channelIds.filter((id) => !channels.some((ch) => ch.id === id)).map((id) => {
              const channel = unlisted(id);
              // It stays ticked until the person takes it out: the rule is saved as they see it.
              // The next one moves up when it goes: the second click of a double click is not for that one.
              return <label key={id} onClick={(e) => { if (e.detail > 1 && !(e.target instanceof HTMLInputElement)) e.preventDefault(); }} className={`flex items-center gap-2 rounded-md px-2 py-1 ${readOnly ? '' : 'cursor-pointer hover:bg-muted'}`}>
                <input type="checkbox" data-testid="routing-rule-unlisted-channel" checked disabled={readOnly} className="h-4 w-4 rounded border-muted"
                  onChange={(e) => {
                    if ((e.nativeEvent as MouseEvent).detail > 1) return;
                    // The box goes with the channel, so the focus moves on before, and to no other channel.
                    escalationRef.current?.focus();
                    toggle('channelIds', id);
                  }} />
                {channel === 'deleted'
                  ? <span className="text-sm font-medium text-warning-ink">{t('deliveryPage.routing.deletedChannel')}</span>
                  : <span className="text-sm">{channel === 'unknown' ? <MissingValue reason="unknown" /> : channel.name}</span>}
              </label>;
            })}
            {channels.length === 0 && values.channelIds.length === 0 && <p className="text-xs text-muted-foreground">{t('notificationChannelsPage.noChannelsConfiguredYet')}</p>}
          </div>
        </div>
        <label className="block text-xs font-medium text-muted-foreground">{t('deliveryPage.routing.escalateVia')}
          <select ref={escalationRef} disabled={readOnly} value={values.escalationPolicyId ?? ''} onChange={(e) => setValues((v) => ({ ...v, escalationPolicyId: e.target.value || null }))} data-testid="routing-rule-escalation"
            className="mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm">
            <option value="">{t('deliveryPage.routing.noEscalation')}</option>
            {compatiblePolicies.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        {mode === 'rule' && (
          <label className={`flex items-center gap-2 text-sm ${readOnly ? '' : 'cursor-pointer'}`}>
            <input type="checkbox" data-testid="routing-rule-enabled" disabled={readOnly} checked={values.enabled} onChange={(e) => setValues((v) => ({ ...v, enabled: e.target.checked }))} className="h-4 w-4 rounded border-muted" />
            {t('notificationChannelsPage.enabled')}
          </label>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t px-5 py-4" data-testid="routing-rule-drawer-footer">
        {!readOnly && missing.length > 0 && <p id={missingId} data-testid="routing-rule-missing" className="min-w-0 flex-1 text-sm text-muted-foreground">{missing.join(' ')}</p>}
        <button type="button" onClick={onCancel} data-testid="routing-rule-drawer-cancel" disabled={saving} className="h-9 rounded-md border px-4 text-sm font-medium text-muted-foreground hover:text-foreground">{readOnly ? t('common:actions.close') : t('common:actions.cancel')}</button>
        {!readOnly && <button type="button" onClick={() => onSave(values)} disabled={missing.length > 0 || saving} aria-describedby={missing.length > 0 ? missingId : undefined} data-testid="routing-rule-drawer-save"
          className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60">{t('common:actions.save')}</button>}
      </div>
    </Drawer>
  );
}

function ChipGroup({ label, hint, children }: { label: string; hint: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className="mb-2 text-xs text-muted-foreground">{hint}</p>
      <div className="flex flex-wrap gap-2">{children}</div>
    </div>
  );
}
function Chip({ active, disabled, onClick, testId, children }: { active: boolean; disabled: boolean; onClick: () => void; testId: string; children: React.ReactNode }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick} data-testid={testId} aria-pressed={active}
      className={`rounded-full border px-3 py-1 text-xs font-medium transition ${active ? 'border-primary bg-primary/10 text-primary' : 'enabled:hover:bg-muted'}`}>{children}</button>
  );
}
