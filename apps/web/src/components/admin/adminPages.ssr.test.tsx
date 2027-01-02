// @vitest-environment node
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import AccountDeletionRequestDetail from './AccountDeletionRequestDetail';
import AccountDeletionRequestsList from './AccountDeletionRequestsList';
import AiKillSwitch from './AiKillSwitch';
import LlmProviderCatalog from './LlmProviderCatalog';
import MonitorConversionAdmin from './MonitorConversionAdmin';
import OrgConnectedAppsPage from './OrgConnectedAppsPage';
import PatchAdvisoriesAdmin from './PatchAdvisoriesAdmin';
import SendingDomainsAdmin from './SendingDomainsAdmin';
import SystemPage from './system/SystemPage';
import ThirdPartyCatalog from './ThirdPartyCatalog';
import TrustActionPage from './TrustActionPage';
import TrustQueue from './TrustQueue';
import WispAdminPage from './WispAdminPage';
import UserDevicesPage from './UserDevicesPage';

const PAGES: Array<[string, ReactElement]> = [
  ['the deletion request', <AccountDeletionRequestDetail requestId="r1" />],
  ['the deletion requests', <AccountDeletionRequestsList />],
  ['the AI kill switch', <AiKillSwitch />],
  ['the provider catalog', <LlmProviderCatalog />],
  ['the connected apps', <OrgConnectedAppsPage />],
  ['the sending domains', <SendingDomainsAdmin />],
  ['the Wisp overview', <WispAdminPage />],
  ['the system page', <SystemPage />],
  ['the package catalog', <ThirdPartyCatalog />],
  ['the patch advisories', <PatchAdvisoriesAdmin />],
  ['the monitor conversion', <MonitorConversionAdmin />],
  ['the trust queue', <TrustQueue />],
  ['the action of a trust mail', <TrustActionPage />],
  ["the user's phones", <UserDevicesPage userId="u1" />],
];

describe('the admin pages on the server', () => {
  it.each(PAGES)('%s renders without a window, an address or storage', (_name, page) => {
    expect(typeof window).toBe('undefined');
    expect(renderToString(page)).not.toBe('');
  });
});
