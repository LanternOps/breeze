import DeliveryRuleSetPreview from './delivery/DeliveryRuleSetPreview';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import AlertsTabStrip from './AlertsTabStrip';
import { TabIntro } from '../shared/TabIntro';
import type { NotificationChannel } from './NotificationChannelList';
import ChannelsSection from './delivery/ChannelsSection';
import RoutingSection from './delivery/RoutingSection';
import EscalationPoliciesSection from './delivery/EscalationPoliciesSection';
import type { EscalationPolicy, RoutingRule } from './delivery/deliveryActions';
import { useDeliveryResource } from './delivery/useDeliveryResource';
import { useOrgStore } from '../../stores/orgStore';
import { useDefaultOwnerScope } from '@/hooks/useDefaultOwnerScope';
import { useReadOrgId } from '@/hooks/useReadOrgId';
import { navigateTo } from '@/lib/navigation';
import { usePageHistory } from '@/lib/usePageHistory';
import { usePermissions } from '@/lib/permissions';
import { useSiteLimit } from '@/lib/siteLimit';
import { ReadOnlyNote } from '../settings/PermissionFieldset';
import AccessDenied from '../shared/AccessDenied';
import ReadFailed from '../shared/ReadFailed';
import { ScopeBadge } from '../shared/ScopeBadge';
import SiteLimitNotice from '../shared/SiteLimitNotice';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import { type LoadError } from '../shared/states/loadError';
import '../../lib/i18n';
export default function DeliveryPage() {
  const { t } = useTranslation('alerts');
  // A link typed into the address is a step within this page: its own question about unsaved text is the only one.
  usePageHistory();
  const { currentOrgId } = useOrgStore();
  const { isPartnerScope, defaultOwnerScope } = useDefaultOwnerScope();
  // Without an organization the three lists hold only what belongs to the partner.
  const allOrganizations = defaultOwnerScope === 'partner';
  const readOrgId = useReadOrgId();
  const suffix = readOrgId ? `&orgId=${encodeURIComponent(readOrgId)}` : '';
  const channels = useDeliveryResource<NotificationChannel>(`/alerts/delivery/rails?rail=channels${suffix}`);
  const routing = useDeliveryResource<RoutingRule>(`/alerts/delivery/rails?rail=routing${suffix}`);
  const policies = useDeliveryResource<EscalationPolicy>(`/alerts/delivery/rails?rail=escalation${suffix}`);
  const onUnauthorized = useCallback(() => { void navigateTo('/login', { replace: true }); }, []);
  // Bumped whenever a channel/routing rule/escalation policy is created or edited so the
  // "Test this rule set" preview below re-resolves instead of showing a stale answer (#6497 G1-3).
  const [rulesVersion, setRulesVersion] = useState(0);
  const onChanged = async () => { setRulesVersion(v => v + 1); await Promise.all([channels.reload(), routing.reload(), policies.reload()]); };
  const outdated = [channels, routing, policies].filter(resource => resource.refreshFailed);
  const choices = [...channels.data.map(({ id, name, type, enabled }) => ({ id, name, type, enabled })), ...channels.inherited];
  // Channels, escalation policies and the last rule hold for the whole organization; a rule can hold for some sites.
  const siteLimit = useSiteLimit();
  const siteLimited = siteLimit === 'limited';
  const { permissions, can } = usePermissions();
  const mayWrite = can('alerts', 'write');
  const mayWriteUnknown = permissions === undefined;
  const props = { siteLimited, mayWrite, mayWriteUnknown, currentOrgId, isPartnerScope, defaultOwnerScope, onChanged, onUnauthorized };
  const sectionTitle = {
    channels: t('deliveryPage.sections.channels'),
    routing: t('deliveryPage.sections.routing'),
    escalation: t('deliveryPage.sections.escalation'),
  };
  // A failed part keeps its heading, which says what is missing.
  const state = (resource: { status: string; error: LoadError | null; reload: () => unknown }, key: keyof typeof sectionTitle) => {
    if (resource.status === 'loading') return <p role="status" data-state-loading="">{t('deliveryPage.loading')}</p>;
    if (!resource.error) return null;
    return <section className="space-y-3">
      <h2 className="text-lg font-semibold">{sectionTitle[key]}</h2>
      <LoadErrorState error={resource.error} title={t('deliveryPage.loadFailed')} onRetry={resource.reload} testId={`delivery-${key}-error`} />
    </section>;
  };
  // One refusal for the page, not the same one three times.
  if ([channels, routing, policies].every(resource => resource.error?.kind === 'forbidden')) return <div className="space-y-6">
    <AlertsTabStrip currentPath="/alerts/delivery" />
    <AccessDenied testId="delivery-denied" />
  </div>;
  return <div className="space-y-6">
    <AlertsTabStrip currentPath="/alerts/delivery" />
    <TabIntro>{t('deliveryPage.subtitle')}</TabIntro>
    {allOrganizations && <p className="max-w-prose text-pretty text-sm text-muted-foreground" data-testid="delivery-all-organizations">{t('deliveryPage.allOrganizations')}</p>}
    {siteLimited && mayWrite && <SiteLimitNotice about="alertDelivery" />}
    <ReadOnlyNote allowed={mayWrite || mayWriteUnknown} className="" />
    {outdated.length > 0 && <ReadFailed variant="warning" message={t('deliveryPage.refreshFailed')} testId="delivery-refresh-failed" retryTestId="delivery-refresh-retry"
      onRetry={() => Promise.all(outdated.map(resource => resource.reload()))} />}
    <StateRegion label={t('deliveryPage.sections.channels')} className="space-y-6">
    {state(channels, 'channels')}
    {channels.status === 'success' && <>
      <ChannelsSection {...props} channels={channels.data}
        routing={siteLimit === 'none' && [routing, policies].every(list => list.status === 'success' && !list.refreshFailed) ? { rules: routing.data, policies: policies.data } : undefined} />
      {channels.inherited.length > 0 && <section data-testid="delivery-inherited-channels" className="space-y-3">
        <h2 className="text-lg font-semibold">{t('deliveryPage.sections.inheritedChannels')}</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{channels.inherited.map(channel => <div key={channel.id}
          data-testid={`delivery-inherited-channel-${channel.id}`} className="rounded-lg border bg-card p-4 shadow-sm">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 [overflow-wrap:anywhere] font-medium">{channel.name}</span>
            <ScopeBadge orgId={null} partnerId="" isSystem={false} />
          </div>
          <p className="mt-1 text-sm text-muted-foreground">{t(/* i18n-dynamic */ `notificationChannelList.channelType.${channel.type}`, { defaultValue: channel.type })}</p>
          <p className="mt-2 text-xs text-muted-foreground">{t('deliveryPage.routing.partnerRowHint')}</p>
        </div>)}</div>
      </section>}
    </>}
    </StateRegion>
    <StateRegion label={t('deliveryPage.sections.routing')}>
    {state(routing, 'routing')}
    {channels.status === 'success' && routing.status === 'success' && policies.status === 'success' &&
      <RoutingSection {...props} siteLimitUnknown={siteLimit === 'unknown'} channels={choices} rules={routing.data} policies={policies.data} />}
    </StateRegion>
    <DeliveryRuleSetPreview siteLimited={siteLimited} orgId={currentOrgId} refreshToken={rulesVersion} channels={choices} />
    <StateRegion label={t('deliveryPage.sections.escalation')}>
    {state(policies, 'escalation')}
    {channels.status === 'success' && policies.status === 'success' &&
      <EscalationPoliciesSection {...props} channels={choices} policies={policies.data} />}
    </StateRegion>
  </div>;
}
