import '@/lib/i18n';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What the Integrations tabs offer a person whose role may not use the route
 * behind a button. Each tab is drawn with the grant, without it, and for a
 * person who works with only some of the organizations.
 */

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
}));
const claims = vi.hoisted(() => ({ scope: 'partner', orgId: null, partnerId: 'p-1' }));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  useJwtClaims: () => ({ status: 'resolved', claims }),
  getJwtClaims: () => claims,
}));
const orgState = vi.hoisted(() => ({ currentOrgId: 'org-1', organizations: [{ id: 'org-1', name: 'Acme' }], fetchOrganizations: () => Promise.resolve() }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign((select?: (s: unknown) => unknown) => (select ? select(orgState) : orgState), { getState: () => orgState, subscribe: () => () => {} }),
}));

import { useAuthStore } from '../../stores/auth';
import TdSynnexCatalogPanel from '../settings/TdSynnexCatalogPanel';
import TdSynnexEcExpressPanel from '../settings/TdSynnexEcExpressPanel';
import TdSynnexSftpPanel from '../settings/TdSynnexSftpPanel';
import PsaAlertTicketingCard from '../psa/PsaAlertTicketingCard';
import { DiscoveredToolsTable } from '../toolSources/DiscoveredToolsTable';
import ToolSourcesPage from '../toolSources/ToolSourcesPage';
import BackupProvidersIntegration from './BackupProvidersIntegration';
import EdrProvidersIntegration from './EdrProvidersIntegration';
import GoogleWorkspaceIntegration from './GoogleWorkspaceIntegration';
import HuntressIntegration from './HuntressIntegration';
import LinkSubscriptionPicker from './LinkSubscriptionPicker';
import M365Integration from './M365Integration';
import SecurityIntegration from './SecurityIntegration';
import ConnectionChooser from './unifi/ConnectionChooser';

const signIn = (grants: string[], canManagePartnerWide = true) => useAuthStore.setState({
  user: { id: 'u-1', canManagePartnerWide, permissions: grants.map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) } as never,
});
afterEach(() => useAuthStore.setState({ user: null }));

let answers: Array<[part: string, body: unknown]>;
beforeEach(() => {
  window.history.replaceState({}, '', '/integrations');
  answers = [];
  fetchWithAuth.mockReset().mockImplementation(async (url: string) =>
    new Response(JSON.stringify(answers.find(([part]) => url.includes(part))?.[1] ?? { data: [] }), { status: 200 }));
});

/** Draws it for three people: a reader, one with the grant but not every organization, and one with both. */
const forEachPerson = async (draw: () => void, grant: string, partnerWide: boolean, check: (mayChange: boolean) => Promise<void> | void) => {
  for (const [grants, wide] of [[[], true], [[grant], false], [[grant], true]] as const) {
    cleanup();
    signIn(['organizations:read', ...grants], wide);
    draw();
    await check(grants.length > 0 && (wide || !partnerWide));
  }
};
const expectUsable = (el: HTMLElement, usable: boolean) => {
  if (usable) expect(el).toBeEnabled(); else expect(el).toBeDisabled();
};
const expectOffered = (testId: string, offered: boolean) => expect(screen.queryAllByTestId(testId)).toHaveLength(offered ? 1 : 0);

describe('partner connections', () => {
  const stamp = '2026-01-01T00:00:00Z';

  it('Pax8: a new contract line needs contracts:write, the link billing:manage for the whole partner', async () => {
    answers = [
      ['/contracts/c-1', { data: { contract: { id: 'c-1' }, lines: [{ id: 'line-1', lineType: 'manual', description: 'Seats' }] } }],
      ['/contracts', { data: [{ id: 'c-1', orgId: 'org-1', name: 'Acme monthly', status: 'active' }] }],
    ];
    for (const [grants, wide, mayLink, mayAddLine] of [
      [['billing:manage'], true, true, false],
      [['billing:manage', 'contracts:write'], true, true, true],
      [['billing:manage', 'contracts:write'], false, false, true],
      [['contracts:write'], true, false, true],
    ] as const) {
      cleanup();
      signIn([...grants], wide);
      render(<LinkSubscriptionPicker integrationId="int-1" onDone={vi.fn()} onCancel={vi.fn()}
        subscription={{ id: 'sub-1', orgId: 'org-1', productName: 'Mail', quantity: 1, unitPrice: '3.00' }} />);
      await screen.findByRole('option', { name: 'Acme monthly' });
      fireEvent.change(screen.getByTestId('pax8-link-contract'), { target: { value: 'c-1' } });
      await screen.findByRole('option', { name: 'Seats' });
      const line = screen.getByTestId('pax8-link-line');
      expect(within(line).queryAllByRole('option', { name: /new manual line/i }), grants.join()).toHaveLength(mayAddLine ? 1 : 0);
      fireEvent.change(line, { target: { value: 'line-1' } });
      expectUsable(screen.getByTestId('pax8-link-submit'), mayLink);
    }
  });

  it('SentinelOne: the connection, the sync and the site mapping', async () => {
    answers = [
      ['/s1/integration', { data: { id: 's1', name: 'S1', managementUrl: 'https://s1.example.com', isActive: true, lastSyncAt: null, lastSyncStatus: 'success', lastSyncError: null, createdAt: stamp, updatedAt: stamp } }],
      ['/s1/status', { summary: null, mapped: true }],
      ['/s1/sites', { data: [{ s1SiteId: 'a', s1SiteName: 'A', agentsCount: 1, mappedOrgId: null, mappedOrgName: null }] }],
    ];
    await forEachPerson(() => render(<SecurityIntegration />), 'organizations:write', true, async (may) => {
      expectUsable(await screen.findByTestId('s1-site-map-a'), may);
      for (const id of ['s1-name', 's1-sync', 's1-disconnect']) expectUsable(screen.getByTestId(id), may);
    });
  });

  it('Huntress: the connection, the sync and the organization mapping', async () => {
    answers = [
      ['/huntress/integration', { data: { id: 'h', partnerId: 'p-1', name: 'H', accountId: null, apiBaseUrl: '', isActive: true, lastSyncAt: null, lastSyncStatus: 'success', lastSyncError: null, hasWebhookSecret: true, createdAt: stamp, updatedAt: stamp } }],
      ['/huntress/status', { coverage: { totalAgents: 0, mappedAgents: 0, unmappedAgents: 0, offlineAgents: 0 }, incidents: { open: 0, bySeverity: [], byStatus: [] } }],
      ['/huntress/organizations', { data: [{ huntressOrgId: 'a', huntressOrgName: 'A', huntressOrgKey: 'a', huntressAccountId: 'x', agentsCount: 1, incidentsCount: 0, mappedOrgId: null, mappedOrgName: null, lastSeenAt: null }] }],
    ];
    await forEachPerson(() => render(<HuntressIntegration />), 'organizations:write', true, async (may) => {
      expectUsable(await screen.findByTestId('huntress-disconnect'), may);
      expectUsable(screen.getByRole('button', { name: /sync now/i }), may);
      expectUsable((await screen.findAllByRole('combobox')).at(-1)!, may);
    });
  });

  it('backup providers: no Add, and a connection is only read', async () => {
    answers = [['/customers', { data: [] }], ['/backup/providers/connections', { data: [{ id: 'c-1', provider: 'cove', name: 'Cove', isActive: true, showProviderNameInPortal: false, status: 'reauth_required', lastSyncAt: null, lastSyncStatus: null, lastSyncError: null }] }]];
    await forEachPerson(() => render(<BackupProvidersIntegration />), 'organizations:write', true, async (may) => {
      await screen.findByTestId('backup-connection-c-1');
      expectOffered('backup-providers-add', may);
      for (const id of ['backup-connection-name', 'backup-connection-test', 'backup-connection-sync', 'backup-connection-delete', 'backup-connection-reauth']) expectUsable(screen.getByTestId(id), may);
    });
  });

  it('EDR providers: Add', async () => {
    await forEachPerson(() => render(<EdrProvidersIntegration />), 'organizations:write', true, async (may) => {
      await screen.findByTestId('edr-providers-empty');
      expectOffered('edr-providers-add', may);
      expectOffered('edr-providers-readonly', !may);
    });
  });

  it('UniFi: connecting needs billing:manage', async () => {
    const draw = () => render(<ConnectionChooser connectMode="cloud" setConnectMode={vi.fn()} apiKey="k" setApiKey={vi.fn()} accountLabel="" setAccountLabel={vi.fn()} connecting={false} onConnect={vi.fn()} onConnectSelfHosted={vi.fn()} />);
    await forEachPerson(draw, 'billing:manage', true, (may) => {
      expectUsable(screen.getByTestId('unifi-connect'), may);
      expect(screen.getByTestId('unifi-connect-mode-self-hosted')).toBeEnabled();
    });
  });
});

describe('connections of one organization', () => {
  it('Google Workspace', async () => {
    await forEachPerson(() => render(<GoogleWorkspaceIntegration />), 'organizations:write', false, async (may) => {
      const fields = await screen.findAllByRole('textbox');
      expectUsable(fields[0]!, may);
      expectOffered('settings-read-only', !may);
    });
  });

  it('Microsoft 365', async () => {
    await forEachPerson(() => render(<M365Integration />), 'organizations:write', false, async (may) => {
      const fields = await screen.findAllByRole('textbox');
      expectUsable(fields[0]!, may);
      expectOffered('settings-read-only', !may);
    });
  });

  it('PSA alert tickets: the settings are read without organizations:write', async () => {
    answers = [
      ['/options', { data: { boards: { options: [], truncated: false }, priorities: { options: [], truncated: false }, statuses: null } }],
      ['/alert-ticketing', { data: { connectionId: 'c1', provider: 'connectwise', capable: true, rev: 1, config: null, configInvalid: false, enabledAt: null, paused: null, status: { active: false, reason: 'disabled' }, bound: true, serviceManagementMode: 'external', companyLinksConfirmed: false, canManage: true } }],
    ];
    await forEachPerson(() => render(<PsaAlertTicketingCard connectionId="c1" connectionName="CW" />), 'organizations:write', false, async (may) => {
      await screen.findByTestId('psa-alert-ticketing-status');
      expectOffered('psa-alert-ticketing-readonly', !may);
      expectOffered('psa-alert-ticketing-save', may);
    });
  });
});

describe('distributors', () => {
  const panels = [
    ['TD SYNNEX catalog', () => render(<TdSynnexCatalogPanel />), 'td-synnex-enabled', 'td-synnex-search-query'],
    ['TD SYNNEX pricing', () => render(<TdSynnexEcExpressPanel />), 'td-synnex-ec-save', 'td-synnex-ec-lookup-query'],
    ['TD SYNNEX price file', () => render(<TdSynnexSftpPanel />), 'td-synnex-sftp-save', 'td-synnex-sftp-search'],
  ] as const;
  it.each(panels)('%s: the connection needs catalog:write for every organization, the search does not', async (_name, draw, save, search) => {
    answers = [['/status', { data: { configured: true, enabled: true, config: {}, credentials: {} } }]];
    await forEachPerson(draw, 'catalog:write', true, async (may) => {
      expectUsable(await screen.findByTestId(save), may);
      expect(screen.getByTestId(search)).toBeEnabled();
    });
  });
});

describe('tool sources', () => {
  const tool = { id: 't-1', sourceId: 's', qualifiedName: 'x__read', name: 'read', description: '', inputSchema: {}, tier: 1, proposedTier: 1, enabled: true, reviewNeeded: false, removedAt: null, lastError: null } as never;
  const draw = (canChange: boolean) => render(<DiscoveredToolsTable sourceId="s" tools={[tool]} canChange={canChange} onChanged={vi.fn()} onTest={vi.fn()} />);

  it('without the right to change a source its tools are only read', () => {
    signIn(['tool_sources:read']);
    draw(false);
    for (const id of ['tools-enable-reads', 'tools-disable-all', 'tool-row-t-1-test']) expectOffered(id, false);
    expectUsable(screen.getByTestId('tool-row-t-1-tier'), false);
    expectUsable(screen.getByTestId('tool-row-t-1-enabled'), false);
  });

  it('Test is offered to a person who may use external tools, also without the right to change the source', () => {
    signIn(['tool_sources:read', 'external_tools:use']);
    draw(false);
    expectOffered('tool-row-t-1-test', true);
    cleanup();
    signIn(['tool_sources:read', 'tool_sources:write']);
    draw(true);
    expectOffered('tool-row-t-1-test', false);
    for (const id of ['tools-enable-reads', 'tools-disable-all']) expectOffered(id, true);
  });

  it('a source is added only with tool_sources:write', async () => {
    await forEachPerson(() => render(<ToolSourcesPage />), 'tool_sources:write', false, async (may) => {
      await screen.findByTestId('tool-sources-empty');
      expectOffered('tool-sources-add', may);
    });
  });
});
