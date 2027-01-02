import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { PermissionAction, PermissionResource } from '@breeze/shared';
import { useJwtClaims } from '@/lib/authScope';
import { getExtensionRegistry } from '@/lib/extensions/registry';
import { useAuthStore } from '@/stores/auth';
import { extensionSlotDescriptorsFromRegistry } from '../extensions/ExtensionSlotHost';
import AccessDenied from '../shared/AccessDenied';
import { useMayChange, useMayChangeAgentRules, useMayChangeOrganization } from './PermissionFieldset';

/** False only when it is known that no enabled extension adds a section here. */
function useHasExtensionSections(): boolean {
  const [has, setHas] = useState(true);
  useEffect(() => {
    let gone = false;
    getExtensionRegistry().then(
      (registry) => {
        if (!gone) setHas(extensionSlotDescriptorsFromRegistry(registry, 'organization.settings.sections', 1).length > 0);
      },
      () => undefined,
    );
    return () => { gone = true; };
  }, []);
  return has;
}

/**
 * What a person may do with the tabs of an organization's settings, by what the
 * routes behind each tab ask for. A tab is closed only when it is known that the
 * person may not read it. UX only: every route checks the same again.
 *
 * - `hides(tab)`: the tab is not listed.
 * - `instead`: what stands in place of the open tab, for a link to a tab that is not listed.
 * - `readOnly`: nothing on the open tab can be changed, so the page says it once.
 */
export function useOrgSettingsTabAccess(activeTab: string): { hides: (tab: string) => boolean; instead: ReactNode; readOnly: boolean } {
  const { t } = useTranslation('settings');
  const jwt = useJwtClaims();
  const platformAdmin = useAuthStore((s) => s.user?.isPlatformAdmin) === true;
  const everything = useMayChange('*' as PermissionResource, '*' as PermissionAction);
  const readsTickets = useMayChange('tickets', 'read', { partnerWide: true });
  const readsSites = useMayChange('sites', 'read');
  const readsDevices = useMayChange('devices', 'read');
  const managesBilling = useMayChange('billing', 'manage');
  // Every other tab is read with `organizations:read`, which the page itself needs.
  const mayRead: Record<string, boolean> = {
    domains: readsTickets && (everything || platformAdmin),
    pax8: managesBilling,
    'approval-security': useMayChange('users', 'read'),
    'remote-access': readsSites && readsDevices,
    'event-logs': useMayChange('orgs' as PermissionResource, 'read'),
    'audit-retention': useMayChange('audit', 'read'),
  };

  const record = useMayChangeOrganization();
  const writes = useMayChange('organizations', 'write');
  const agentRules = useMayChangeAgentRules();
  const aiPolicy = useMayChange('ai_agents', 'write');
  const writesInvoices = useMayChange('invoices', 'write');
  // True where at least one card can be changed: then each locked card says it itself.
  const mayChange: Record<string, boolean> = {
    general: record,
    branding: record,
    notifications: record,
    portal: writes,
    ticketing: writes,
    security: record || agentRules,
    ai: record || writes || aiPolicy,
    'event-logs': agentRules,
    'remote-access': useMayChange('devices', 'execute'),
    billing: writesInvoices || managesBilling,
  };

  const hasExtensions = useHasExtensionSections();
  const ofCustomer = jwt.status === 'resolved' && jwt.claims.scope === 'organization';
  // For a person of the customer the page has a sentence of its own for Domains.
  const otherReason = activeTab === 'domains' && !(jwt.status === 'resolved' && !ofCustomer);
  const denied = mayRead[activeTab] === false && !otherReason;
  let instead: ReactNode = null;
  if (denied) {
    instead = <AccessDenied testId="org-settings-tab-denied" contactAdmin={!ofCustomer} message={activeTab === 'domains' ? t('orgDomains.forbidden') : undefined} />;
  } else if (activeTab === 'extensions' && !hasExtensions) {
    instead = <p className="text-sm text-muted-foreground" data-testid="org-settings-no-extensions">{t('orgSettingsPage.extensionsEmpty')}</p>;
  }

  return {
    hides: (tab) => mayRead[tab] === false || (tab === 'extensions' && !hasExtensions),
    instead,
    readOnly: instead === null && mayChange[activeTab] === false,
  };
}
