import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The viewer's permissions come from the auth store (UX only). Default: a
// user with devices.write; read-only cases override authUser.
const { authState } = vi.hoisted(() => ({
  authState: { user: { permissions: [{ resource: 'devices', action: 'write' }] } as Record<string, unknown> | null },
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  // The page reads the org store, which registers with auth on import.
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: typeof authState) => unknown) => selector(authState),
}));

// Every case in this file describes an already-WARM page: the scope is known
// before the detail page renders, so `useJwtClaims` reports it as resolved
// immediately (pattern: PatchApprovalModal.test.tsx). Default to organization
// scope; individual tests override for the partner-scope banner-link cases.
vi.mock('../../lib/authScope', () => {
  const getJwtClaims = vi.fn(() => ({ scope: 'organization' as const, orgId: 'org-1', partnerId: null }));
  return {
    getJwtClaims,
    useJwtClaims: () => ({ status: 'resolved' as const, claims: getJwtClaims() }),
  };
});
import { getJwtClaims } from '../../lib/authScope';
const getJwtClaimsMock = vi.mocked(getJwtClaims);

// Stand in for the real tab editors so this suite stays focused on the
// page-level gating decision (which tab renders an editor vs. a read-only
// hint) rather than each tab's own fetch/save internals — those are covered
// by the tabs' own test files.
// The Patches stand-in uses the real FeatureTabShell, so the unsaved-changes
// guard is exercised through the shell's own dirty detection.
vi.mock('./featureTabs/PatchTab', async () => {
  const { useFeatureReadOnly } = await import('./featureTabs/featureEditing');
  const { default: FeatureTabShell } = await import('./featureTabs/FeatureTabShell');
  const { useState } = await import('react');
  function PatchStandIn() {
    const [saving, setSaving] = useState(false);
    return (
      <div data-testid="patch-tab-editor" data-read-only={String(useFeatureReadOnly())}>
        <FeatureTabShell
          title="Patch editor"
          description="d"
          icon={<span />}
          isConfigured={false}
          saving={saving}
          onSave={async () => {
            setSaving(true);
            await Promise.resolve();
            setSaving(false);
          }}
        >
          <input data-testid="patch-field" aria-label="Patch field" />
        </FeatureTabShell>
      </div>
    );
  }
  return { default: PatchStandIn };
});
vi.mock('./featureTabs/OneDriveHelperTab', () => ({
  default: () => <div data-testid="onedrive-tab-editor">OneDrive editor</div>,
}));
vi.mock('./featureTabs/BackupTab', async () => {
  const { default: FeatureTabShell } = await import('./featureTabs/FeatureTabShell');
  return {
    default: () => (
      <div data-testid="backup-tab-editor">
        <FeatureTabShell title="Backup editor" description="d" icon={<span />} isConfigured={false} saving={false} onSave={vi.fn()}>
          <input data-testid="backup-field" aria-label="Backup field" />
        </FeatureTabShell>
      </div>
    ),
  };
});
vi.mock('./featureTabs/MonitorsTab', () => ({
  default: (props: { siblingLinks?: Array<{ featureType: string }> }) => (
    <div data-testid="monitors-tab-editor" data-sibling-types={(props.siblingLinks ?? []).map((l) => l.featureType).join(',')} />
  ),
}));
vi.mock('./appliesTo/AppliesToPanel', () => ({
  default: ({ onDirtyChange }: { onDirtyChange: (dirty: boolean) => void }) => (
    <div data-testid="applies-to-panel">
      <button type="button" data-testid="stub-change-targets" onClick={() => onDirtyChange(true)} />
    </div>
  ),
}));

import ConfigPolicyDetailPage from './ConfigPolicyDetailPage';
import { fetchWithAuth } from '../../stores/auth';
import * as navigation from '../../lib/navigation';
import { confirmLeave } from '../../lib/unsavedWork';
import * as Toast from '../shared/Toast';
import { i18n, loadLocale } from '../../lib/i18n';

const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, ok = true): Response =>
  ({ ok, status: ok ? 200 : 400, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

type MockLink = {
  id: string;
  featureType: string;
  featurePolicyId: string | null;
  inlineSettings: Record<string, unknown> | null;
};

function mockPolicy(
  owner: { orgId: string | null; partnerId: string | null },
  featureLinks: MockLink[] = [],
  extra: Record<string, unknown> = {},
  catalog: Record<string, unknown>[] = []
) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const method = (init as RequestInit | undefined)?.method ?? 'GET';
    if (url === '/monitor-definitions' && method === 'GET') return json({ data: catalog });
    if (url === '/configuration-policies/pol-1' && method === 'GET') {
      return json({
        id: 'pol-1',
        name: 'Test Policy',
        status: 'active',
        featureLinks,
        parentPolicyId: null,
        parentPolicy: null,
        childPolicies: [],
        ...owner,
        ...extra,
      });
    }
    if (url === '/configuration-policies/pol-1/features' && method === 'GET') {
      return json({ data: featureLinks });
    }
    if (url.startsWith('/configuration-policies/pol-1/features/') && method === 'DELETE') {
      return json({ success: true });
    }
    return json({ error: 'not found' }, false);
  });
}

// Select a feature the way a user does: its rail item.
function openFeature(featureType: string) {
  fireEvent.click(screen.getByTestId(`config-policy-rail-tab-${featureType}`));
}


const setUser = (user: Record<string, unknown> | null) => {
  authState.user = user;
};
const WRITER = { permissions: [{ resource: 'devices', action: 'write' }] };

beforeEach(() => {
  setUser(WRITER);
  getJwtClaimsMock.mockReturnValue({ scope: 'organization', orgId: 'org-1', partnerId: null });
});

describe('ConfigPolicyDetailPage — a11y (#7158)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
    window.location.hash = '';
  });
  afterEach(() => {
    window.location.hash = '';
  });

  it('the breadcrumb is the named link back to the list', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.getByRole('link', { name: 'Configuration Policies' })).toHaveAttribute(
      'href',
      '/configuration-policies'
    );
  });

  it('links the Name and Description fields of the details form to their labels (#7156)', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    fireEvent.click(screen.getByTestId('config-policy-edit-details'));
    expect(screen.getByLabelText('Name')).toBeInTheDocument();
    expect(screen.getByLabelText('Description')).toBeInTheDocument();
  });
});

describe('ConfigPolicyDetailPage — page shell (#12469)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
    window.location.hash = '';
  });
  afterEach(() => {
    window.location.hash = '';
  });

  it('the tab strip is gone: a feature rail and one feature beside it', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByRole('tabpanel')).toBeNull();
    expect(screen.queryByText('More')).toBeNull();
    expect(screen.queryByText('Overview')).toBeNull();
    expect(screen.getByRole('navigation', { name: 'Policy features' })).toBeInTheDocument();
    // With no hash the page opens the rail's first feature.
    expect(screen.getByTestId('patch-tab-editor')).toBeInTheDocument();
    expect(screen.getByTestId('config-policy-rail-tab-patch')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('region', { name: 'Patches' })).toContainElement(screen.getByTestId('patch-tab-editor'));
    // The details form stays closed until asked for.
    expect(screen.queryByTestId('config-policy-details-form')).toBeNull();
  });

  it('#overview lands on a feature, with the details form open', async () => {
    window.location.hash = '#overview';
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.getByTestId('patch-tab-editor')).toBeInTheDocument();
    expect(screen.getByTestId('config-policy-details-form')).toBeInTheDocument();
    expect(window.location.hash).toBe('#patch');
  });

  it('#overview arriving after mount opens the details form over the first feature', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    openFeature('backup');
    act(() => {
      window.location.hash = '#overview';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByTestId('config-policy-details-form')).toBeInTheDocument();
    expect(screen.getByTestId('patch-tab-editor')).toBeInTheDocument();
    expect(window.location.hash).toBe('#patch');
  });

  it('the header shows Based on, Parent of and Managed by facts', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null }, [], {
      orgName: 'Acme',
      parentPolicyId: 'parent-1',
      parentPolicy: { id: 'parent-1', name: 'Baseline', status: 'active', orgId: 'org-1', featureLinks: [] },
      childPolicies: [{ id: 'child-1', name: 'Child A' }],
    });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.getByTestId('config-policy-based-on')).toHaveTextContent('Based on Baseline');
    expect(screen.getByTestId('config-policy-parent-of')).toHaveTextContent('Parent of 1 policy');
    expect(screen.getByTestId('config-policy-managed-by')).toHaveTextContent('Managed by Acme');
  });
});

describe('ConfigPolicyDetailPage — read-only viewer (#12469)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
    window.location.hash = '';
  });
  afterEach(() => {
    window.location.hash = '';
  });

  const mutationRequests = () =>
    fetchMock.mock.calls.filter((c) => ((c[1] as RequestInit | undefined)?.method ?? 'GET') !== 'GET');

  it('a read-only viewer sees the reason before any click', async () => {
    // An org user on an MSP-managed policy, against an API without `access`:
    // the page derives the reason and fails closed.
    mockPolicy({ orgId: null, partnerId: 'partner-1' }, [], { appliesTo: { assignmentCount: 0, allOrganizations: false, targets: [], childPolicyCount: 0 } });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.getByTestId('config-policy-read-only')).toHaveTextContent('Your MSP manages this policy');
    // No mutation control is rendered: details, applies-to, and every feature
    // gets the read-only context.
    expect(screen.queryByTestId('config-policy-edit-details')).toBeNull();
    expect(screen.queryByTestId('config-policy-applies-to-edit')).toBeNull();
    expect(screen.queryByTestId('config-policy-applies-to-assign')).toBeNull();
    expect(screen.getByTestId('patch-tab-editor')).toHaveAttribute('data-read-only', 'true');
    // Through the real FeatureTabShell: no footer control, a disabled form.
    expect(within(screen.getByTestId('patch-tab-editor')).queryAllByRole('button')).toEqual([]);
    expect(screen.getByTestId('patch-field')).toBeDisabled();
    expect(mutationRequests()).toEqual([]);
  });

  it('#assignments and #overview open nothing for a read-only viewer', async () => {
    window.location.hash = '#assignments';
    mockPolicy({ orgId: 'org-1', partnerId: null });
    setUser({ permissions: [{ resource: 'devices', action: 'read' }] });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.getByTestId('config-policy-read-only')).toHaveTextContent(
      'Your role can view configuration policies but not change them.',
    );
    expect(screen.queryByTestId('config-policy-applies-to-drawer')).toBeNull();
    expect(screen.queryByTestId('applies-to-panel')).toBeNull();
    act(() => {
      window.location.hash = '#overview';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(window.location.hash).toBe('#patch'));
    expect(screen.queryByTestId('config-policy-details-form')).toBeNull();
  });

  it("the API's access decides when it is sent", async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null }, [], { access: { canEdit: false, reason: 'site_restricted' } });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.getByTestId('config-policy-read-only')).toHaveTextContent('Your access is limited to some sites');
    expect(screen.queryByTestId('config-policy-edit-details')).toBeNull();
  });

  it.each([
    ['the MSP manages it', { canEdit: false, reason: 'msp_managed_org_user' }, WRITER, true],
    ['the role cannot write', undefined, { permissions: [{ resource: 'devices', action: 'read' }] }, false],
    ['access is limited to some sites', { canEdit: false, reason: 'site_restricted' }, WRITER, false],
  ])('read-only because %s: Copy is offered only with the right to copy', async (_why, access, user, offered) => {
    setUser(user);
    mockPolicy({ orgId: 'org-1', partnerId: null }, [], { access });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    const more = screen.queryByTestId('config-policy-record-more');
    if (more) fireEvent.click(more);
    expect(screen.queryAllByTestId('config-policy-copy')).toHaveLength(offered ? 1 : 0);
  });

  it('an editor gets the controls and an editable feature', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.queryByTestId('config-policy-read-only')).toBeNull();
    expect(screen.getByTestId('config-policy-edit-details')).toBeInTheDocument();
    expect(screen.getByTestId('config-policy-applies-to-edit')).toBeInTheDocument();
    expect(screen.getByTestId('patch-tab-editor')).toHaveAttribute('data-read-only', 'false');
  });
});

describe('ConfigPolicyDetailPage — org-only feature gating on MSP-managed policies (#2101)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getJwtClaimsMock.mockReturnValue({ scope: 'partner', orgId: null, partnerId: 'partner-1' });
    await i18n.changeLanguage('en');
    window.location.hash = '';
  });
  afterEach(() => {
    window.location.hash = '';
  });

  it('keeps the breadcrumb route literal while translating its label in pt-BR', async () => {
    await loadLocale('pt-BR');
    await i18n.changeLanguage('pt-BR');
    mockPolicy({ orgId: 'org-1', partnerId: null });

    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.getByRole('link', { name: 'Políticas de configuração' })).toHaveAttribute(
      'href',
      '/configuration-policies'
    );
  });

  it('OneDrive Helper on an MSP-managed policy says why it is unavailable', async () => {
    mockPolicy({ orgId: null, partnerId: 'partner-1' });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.getByTestId('config-policy-rail-tab-onedrive_helper')).toHaveAccessibleName(
      'OneDrive Helper, Unavailable on this policy',
    );
    openFeature('onedrive_helper');

    expect(screen.queryByTestId('onedrive-tab-editor')).not.toBeInTheDocument();
    const panel = screen.getByTestId('config-policy-feature-unavailable');
    expect(panel).toHaveTextContent('OneDrive Helper is unavailable on this policy');
    expect(panel).toHaveTextContent('only a policy managed by that organization can set it');
    expect(panel).toHaveTextContent('This policy is managed by your MSP.');
    // W05b (plan D17): the reason, and Copy to one organization as the way out.
    fireEvent.click(within(panel).getByRole('button', { name: 'Copy to one organization' }));
    expect(await screen.findByTestId('config-policy-copy-dialog')).toBeInTheDocument();
  });

  it('renders Backup as fully editable on an MSP-managed policy (profiles, spec 2026-07-13)', async () => {
    // backup left ORG_SCOPED_ONLY_FEATURE_TYPES: MSP-managed policies link a
    // dual-ownership backup profile and resolve each org's default destination.
    mockPolicy({ orgId: null, partnerId: 'partner-1' });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    openFeature('backup');

    expect(screen.getByTestId('backup-tab-editor')).toBeInTheDocument();
    expect(screen.queryByTestId('config-policy-feature-unavailable')).not.toBeInTheDocument();
    expect(screen.getByTestId('config-policy-rail-tab-backup')).toHaveAccessibleName('Backup, Not set');
  });

  it('renders Patches (partner-linkable) as fully editable on an MSP-managed policy', async () => {
    mockPolicy({ orgId: null, partnerId: 'partner-1' });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    openFeature('patch');

    expect(screen.getByTestId('patch-tab-editor')).toBeInTheDocument();
    expect(screen.queryByTestId('config-policy-feature-unavailable')).not.toBeInTheDocument();
  });

  it('renders OneDrive Helper as editable on an org-owned policy', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    openFeature('onedrive_helper');

    expect(screen.getByTestId('onedrive-tab-editor')).toBeInTheDocument();
    expect(screen.queryByTestId('config-policy-feature-unavailable')).not.toBeInTheDocument();
  });

  it('still gates OneDrive Helper when the MSP-managed policy carries an EXISTING link, and offers removal', async () => {
    // A gated link on an MSP-managed policy shouldn't be creatable today, but
    // may pre-date the restriction. The editor must NOT leak back in — and the
    // leftover link needs a removal path, or it would be permanently stuck.
    const leftover: MockLink = {
      id: 'link-9',
      featureType: 'onedrive_helper',
      featurePolicyId: null,
      inlineSettings: null,
    };
    mockPolicy({ orgId: null, partnerId: 'partner-1' }, [leftover]);
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    openFeature('onedrive_helper');

    expect(screen.queryByTestId('onedrive-tab-editor')).not.toBeInTheDocument();
    expect(screen.getByText(/existing onedrive helper configuration/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Remove configuration/i }));

    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          (c) =>
            c[0] === '/configuration-policies/pol-1/features/link-9' &&
            (c[1] as RequestInit)?.method === 'DELETE'
        )
      ).toBe(true)
    );
    // Once removed, the leftover-link warning disappears (the reason stays).
    await waitFor(() =>
      expect(screen.queryByText(/existing onedrive helper configuration/i)).not.toBeInTheDocument()
    );
    expect(screen.getByTestId('config-policy-feature-unavailable')).toBeInTheDocument();
  });

  it('a read-only viewer gets no removal control for the leftover link', async () => {
    getJwtClaimsMock.mockReturnValue({ scope: 'organization', orgId: 'org-1', partnerId: null });
    mockPolicy({ orgId: null, partnerId: 'partner-1' }, [
      { id: 'link-9', featureType: 'onedrive_helper', featurePolicyId: null, inlineSettings: null },
    ]);
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    openFeature('onedrive_helper');
    expect(screen.getByText(/existing onedrive helper configuration/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove configuration/i })).toBeNull();
  });

  it('does not show the leftover-link removal affordance when the gated feature has no existing link', async () => {
    mockPolicy({ orgId: null, partnerId: 'partner-1' });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    openFeature('onedrive_helper');

    expect(screen.queryByRole('button', { name: /Remove configuration/i })).not.toBeInTheDocument();
  });
});

// Features are deep-linkable via the URL hash (id === FeatureType key), so a
// shared link / the contextual help button lands on the right feature.
describe('ConfigPolicyDetailPage — URL hash deep-linking', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
    window.location.hash = '';
  });
  afterEach(() => {
    window.location.hash = '';
  });

  it.each(['#alert_rule', '#monitoring'])('redirects legacy deep link %s to Monitors', async (hash) => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    window.history.replaceState(null, '', `/configuration-policies/pol-1?keep=value${hash}`);
    const replace = vi.spyOn(window.history, 'replaceState');
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    expect(await screen.findByTestId('monitors-tab-editor')).toBeInTheDocument();
    expect(screen.getByTestId('config-policy-rail-tab-monitors')).toHaveAttribute('aria-current', 'page');
    expect(replace).toHaveBeenCalledWith(null, '', '/configuration-policies/pol-1?keep=value#monitors');
    expect(window.location.hash).toBe('#monitors');
    replace.mockRestore();
  });

  it.each(['#alert_rule', '#monitoring'])('redirects %s after the page has mounted', async (hash) => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    window.location.hash = hash;
    expect(await screen.findByTestId('monitors-tab-editor')).toBeInTheDocument();
    expect(window.location.hash).toBe('#monitors');
  });

  it('passes every feature link on the policy to the Monitors editor as siblingLinks', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null }, [
      { id: 'l-mon', featureType: 'monitors', featurePolicyId: null, inlineSettings: { items: [] } },
      { id: 'l-svc', featureType: 'patch', featurePolicyId: null, inlineSettings: {} },
    ]);
    window.location.hash = '#monitors';
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    const tab = await screen.findByTestId('monitors-tab-editor');
    expect(tab.getAttribute('data-sibling-types')).toBe('monitors,patch');
  });

  it('selects a feature from the initial hash (#onedrive_helper)', async () => {
    window.location.hash = '#onedrive_helper';
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.getByTestId('onedrive-tab-editor')).toBeInTheDocument();
    expect(screen.getByTestId('config-policy-rail-tab-onedrive_helper')).toHaveAttribute('aria-current', 'page');
  });

  it('selecting a feature writes the hash', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    openFeature('backup');
    expect(window.location.hash).toBe('#backup');
    expect(screen.getByTestId('backup-tab-editor')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('config-policy-rail-tab-compliance_status'));
    expect(window.location.hash).toBe('#compliance_status');
    expect(screen.getByTestId('compliance-status-tab')).toBeInTheDocument();
  });

  it('opens Compliance Status of an MSP-managed policy with the filter of the link', async () => {
    window.location.hash = '#compliance_status&status=error';
    mockPolicy({ orgId: null, partnerId: 'partner-1' });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    expect(await screen.findByTestId('compliance-status-tab')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/policies/pol-1/compliance?page=1&limit=50&status=error', expect.anything(),
    ));
    expect(window.location.hash).toBe('#compliance_status&status=error');
    // The header's organization switch keeps the place, but not the page of the list.
    window.history.replaceState(null, '', '#compliance_status&status=error&page=3');
    expect(orgSwitchKeptHash()).toBe('compliance_status&status=error');
    openFeature('backup');
    expect(orgSwitchKeptHash()).toBe('backup');
  });

  it('the rail states each feature from this policy and its parent', async () => {
    mockPolicy(
      { orgId: 'org-1', partnerId: null },
      [{ id: 'l-p', featureType: 'patch', featurePolicyId: null, inlineSettings: {} }],
      {
        parentPolicyId: 'parent-1',
        parentPolicy: {
          id: 'parent-1',
          name: 'Baseline',
          status: 'active',
          orgId: 'org-1',
          featureLinks: [{ id: 'l-b', featureType: 'backup', featurePolicyId: null, inlineSettings: {} }],
        },
      },
    );
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.getByTestId('config-policy-rail-tab-patch')).toHaveAccessibleName('Patches, Set here');
    expect(screen.getByTestId('config-policy-rail-tab-backup')).toHaveAccessibleName('Backup, From parent');
    expect(screen.getByTestId('config-policy-rail-tab-pam')).toHaveAccessibleName('Privileged Access (Beta), Not set');
  });
});

// #5080: inheritance state is derived entirely from the GET
// /configuration-policies/:id response — no `?linked=` query param, no second
// direct fetch of the parent. It reads in the header, on every feature.
describe('ConfigPolicyDetailPage — inheritance from the API (#5080)', () => {
  const parentPolicy = {
    id: 'parent-1',
    name: 'Baseline',
    status: 'active',
    orgId: 'org-1',
    featureLinks: [
      { id: 'link-p1', featureType: 'backup', featurePolicyId: null, inlineSettings: { retentionDays: 30 } },
    ],
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    getJwtClaimsMock.mockReturnValue({ scope: 'organization', orgId: 'org-1', partnerId: null });
    await i18n.changeLanguage('en');
    window.location.hash = '';
  });
  afterEach(() => {
    window.location.hash = '';
  });

  it('shows Based on from policy.parentPolicy with no URL param and no second fetch', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null }, [], { parentPolicyId: 'parent-1', parentPolicy });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    openFeature('backup');

    expect(screen.getByTestId('config-policy-based-on')).toHaveTextContent('Based on Baseline');
    expect(fetchMock.mock.calls.some((c) => c[0] === '/configuration-policies/parent-1')).toBe(false);
  });

  it('links to the parent when it is same-org for an org-scoped caller', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null }, [], { parentPolicyId: 'parent-1', parentPolicy });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.getByRole('link', { name: 'Baseline' })).toHaveAttribute(
      'href',
      '/configuration-policies/parent-1'
    );
  });

  it('names an MSP-managed parent without a link for an org-scoped caller', async () => {
    getJwtClaimsMock.mockReturnValue({ scope: 'organization', orgId: 'org-1', partnerId: 'p-1' });
    mockPolicy(
      { orgId: 'org-1', partnerId: null },
      [],
      { parentPolicyId: 'parent-1', parentPolicy: { ...parentPolicy, orgId: null } }
    );
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.queryByRole('link', { name: 'Baseline' })).not.toBeInTheDocument();
    expect(screen.getByTestId('config-policy-based-on')).toHaveTextContent('Baseline');
    expect(screen.getByTestId('config-policy-based-on')).toHaveTextContent(/managed by your MSP/i);
  });

  it('links to an MSP-managed parent when the caller is partner-scoped', async () => {
    getJwtClaimsMock.mockReturnValue({ scope: 'partner', orgId: null, partnerId: 'p-1' });
    mockPolicy(
      { orgId: 'org-1', partnerId: null },
      [],
      { parentPolicyId: 'parent-1', parentPolicy: { ...parentPolicy, orgId: null } }
    );
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.getByRole('link', { name: 'Baseline' })).toHaveAttribute(
      'href',
      '/configuration-policies/parent-1'
    );
  });

  it('the header lists the child policies, with links', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null }, [], {
      childPolicies: [
        { id: 'child-1', name: 'Child A' },
        { id: 'child-2', name: 'Child B' },
      ],
    });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    fireEvent.click(screen.getByText(/Parent of 2 polic/i));
    expect(screen.getByRole('link', { name: 'Child A' })).toHaveAttribute('href', '/configuration-policies/child-1');
    expect(screen.getByRole('link', { name: 'Child B' })).toHaveAttribute('href', '/configuration-policies/child-2');
  });

  it('a policy with parentPolicyId null shows no Based on and no Parent of', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);

    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.queryByText(/Parent of/i)).not.toBeInTheDocument();
    // The Based-on line, not the fixed-at-first-save note (#12471).
    expect(screen.queryByTestId('config-policy-based-on')).not.toBeInTheDocument();
  });

  // Regression guard for #5023: the pre-persistence flow set inheritance state
  // from a `?linked=` query param, which a reload/bookmark/list-page visit lost
  // entirely. That param is no longer read at all — only policy.parentPolicy
  // matters — so a leftover `?linked=` from an old bookmark must be inert.
  it('ignores a leftover ?linked= query param — only policy.parentPolicy drives Based on', async () => {
    const originalSearch = window.location.search;
    window.history.replaceState(null, '', '?linked=some-other-policy-id');
    try {
      mockPolicy({ orgId: 'org-1', partnerId: null }); // parentPolicyId: null (mockPolicy default)
      render(<ConfigPolicyDetailPage policyId="pol-1" />);

      await screen.findByRole('heading', { name: 'Test Policy' });
      // The Based-on line, not the fixed-at-first-save note (#12471).
    expect(screen.queryByTestId('config-policy-based-on')).not.toBeInTheDocument();
      expect(
        fetchMock.mock.calls.some((c) => c[0] === '/configuration-policies/some-other-policy-id')
      ).toBe(false);
    } finally {
      window.history.replaceState(null, '', originalSearch);
    }
  });
});

describe('ConfigPolicyDetailPage — unsaved-changes guard (#12469)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
    window.location.hash = '';
  });
  afterEach(() => {
    window.location.hash = '';
  });

  const typeInPatch = () => fireEvent.input(screen.getByTestId('patch-field'), { target: { value: 'edited' } });

  it('the rail item of a dirty feature shows the unsaved dot', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.getByTestId('config-policy-rail-tab-patch')).toHaveAccessibleName('Patches, Not set');
    typeInPatch();
    expect(screen.getByTestId('config-policy-rail-tab-patch')).toHaveAccessibleName('Patches (unsaved changes), Not set');
  });

  it('leaving a dirty feature asks first: Stay keeps the edits, Discard switches', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    const editor = screen.getByTestId('patch-tab-editor');
    typeInPatch();

    openFeature('backup');
    expect(await screen.findByText('Discard unsaved changes?')).toBeInTheDocument();
    expect(screen.getByTestId('patch-tab-editor')).toBe(editor);
    expect(screen.queryByTestId('backup-tab-editor')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.queryByText('Discard unsaved changes?')).toBeNull());
    expect(screen.getByTestId('patch-tab-editor')).toBe(editor);
    expect((screen.getByTestId('patch-field') as HTMLInputElement).value).toBe('edited');

    openFeature('backup');
    fireEvent.click(await screen.findByTestId('config-policy-discard-confirm'));
    expect(await screen.findByTestId('backup-tab-editor')).toBeInTheDocument();
    expect(window.location.hash).toBe('#backup');
  });

  it('a hash change away from a dirty feature asks first, and Stay restores the hash', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    const editor = screen.getByTestId('patch-tab-editor');
    typeInPatch();

    act(() => {
      window.location.hash = '#backup';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByText('Discard unsaved changes?')).toBeInTheDocument();
    expect(window.location.hash).toBe('#patch');
    expect(screen.getByTestId('patch-tab-editor')).toBe(editor);
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.queryByText('Discard unsaved changes?')).toBeNull());
    expect(screen.getByTestId('patch-tab-editor')).toBe(editor);
  });

  it('#assignments on a dirty feature opens the drawer without asking and keeps the edits', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    const editor = screen.getByTestId('patch-tab-editor');
    typeInPatch();
    act(() => {
      window.location.hash = '#assignments';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByTestId('config-policy-applies-to-drawer')).toBeInTheDocument();
    expect(screen.queryByText('Discard unsaved changes?')).toBeNull();
    expect(screen.getByTestId('patch-tab-editor')).toBe(editor);
    expect((screen.getByTestId('patch-field') as HTMLInputElement).value).toBe('edited');
  });

  it('a retired tab id (#monitoring) on a dirty feature asks first; Discard resolves it to Monitors', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    typeInPatch();
    act(() => {
      window.location.hash = '#monitoring';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByText('Discard unsaved changes?')).toBeInTheDocument();
    expect(window.location.hash).toBe('#patch');
    fireEvent.click(screen.getByTestId('config-policy-discard-confirm'));
    expect(await screen.findByTestId('monitors-tab-editor')).toBeInTheDocument();
    expect(window.location.hash).toBe('#monitors');
  });

  it('#overview from a dirty feature asks first; Discard lands on the first feature with the details form open', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    openFeature('backup');
    fireEvent.input(screen.getByTestId('backup-field'), { target: { value: 'edited' } });
    act(() => {
      window.location.hash = '#overview';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByText('Discard unsaved changes?')).toBeInTheDocument();
    expect(screen.queryByTestId('config-policy-details-form')).toBeNull();
    expect(window.location.hash).toBe('#backup');
    fireEvent.click(screen.getByTestId('config-policy-discard-confirm'));
    expect(await screen.findByTestId('config-policy-details-form')).toBeInTheDocument();
    expect(screen.getByTestId('patch-tab-editor')).toBeInTheDocument();
    expect(window.location.hash).toBe('#patch');
  });

  it('#overview on the dirty first feature opens the details form without asking', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    const editor = screen.getByTestId('patch-tab-editor');
    typeInPatch();
    act(() => {
      window.location.hash = '#overview';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByTestId('config-policy-details-form')).toBeInTheDocument();
    expect(screen.queryByText('Discard unsaved changes?')).toBeNull();
    expect(screen.getByTestId('patch-tab-editor')).toBe(editor);
  });

  it('a clean feature switches without asking', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    openFeature('backup');
    expect(screen.getByTestId('backup-tab-editor')).toBeInTheDocument();
    expect(screen.queryByText('Discard unsaved changes?')).toBeNull();
  });

  it('a saved feature leaves without asking', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    typeInPatch();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(screen.getByTestId('config-policy-rail-tab-patch')).toHaveAccessibleName('Patches, Not set'),
    );
    openFeature('backup');
    expect(screen.getByTestId('backup-tab-editor')).toBeInTheDocument();
  });

  it('leaving the page with unsaved changes is guarded (browser unload and in-app navigation)', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });

    const unload = () => {
      const e = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(unload()).toBe(false);
    typeInPatch();
    expect(unload()).toBe(true);

    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const nav = new Event('astro:before-preparation', { cancelable: true });
    document.dispatchEvent(nav);
    expect(confirm).toHaveBeenCalledWith('You have unsaved changes on this policy. Leave and discard them?');
    expect(nav.defaultPrevented).toBe(true);
    confirm.mockRestore();
  });

  it('a change of the targets that is not applied yet also guards leaving the page', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    fireEvent.click(screen.getByTestId('config-policy-applies-to-edit'));
    fireEvent.click(await screen.findByTestId('stub-change-targets'));
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
  });

  it('cancelling the activation drawer throws its targets away: leaving asks nothing any more', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null }, [], { status: 'inactive', appliesTo: { assignmentCount: 0, allOrganizations: false, targets: [], childPolicyCount: 0 } });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    fireEvent.click(screen.getByTestId('config-policy-activate'));
    fireEvent.click(await screen.findByTestId('stub-change-targets'));
    const leaves = () => {
      const e = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(e);
      return !e.defaultPrevented;
    };
    expect(leaves()).toBe(false);
    fireEvent.click(screen.getByTestId('config-policy-applies-to-drawer-close'));
    await waitFor(() => expect(screen.queryByTestId('stub-change-targets')).toBeNull());
    expect(leaves()).toBe(true);
  });

  it('unsaved details also guard leaving the page', async () => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    fireEvent.click(screen.getByTestId('config-policy-edit-details'));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed' } });
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
  });
});

describe('ConfigPolicyDetailPage — state actions and reach (#12470)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
    window.location.hash = '';
  });
  afterEach(() => {
    window.location.hash = '';
  });

  // The policy, plus its reach read and the status PATCH.
  const withReach = (status: string, reach: Record<string, unknown>) => {
    let current = status;
    mockPolicy({ orgId: 'org-1', partnerId: null });
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url === '/configuration-policies/pol-1/reach' && method === 'GET') return json(reach);
      if (url === '/configuration-policies/pol-1' && method === 'PATCH') {
        const body = JSON.parse(String((init as RequestInit).body));
        if (body.status) current = body.status;
        return json({ id: 'pol-1', ...body });
      }
      if (url === '/configuration-policies/pol-1' && method === 'GET') {
        const policy = await (await base(input, init)).json();
        return json({ ...policy, status: current });
      }
      return base(input, init);
    });
  };
  const patches = () =>
    fetchMock.mock.calls
      .filter(([url, init]) => url === '/configuration-policies/pol-1' && (init as RequestInit | undefined)?.method === 'PATCH')
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));

  it('status is no longer in the details form: Activate and Deactivate are its one home', async () => {
    withReach('inactive', { direct: 5, throughChildren: 0, organizations: 1 });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    fireEvent.click(screen.getByTestId('config-policy-edit-details'));
    expect(screen.queryByRole('combobox', { name: 'Status' })).toBeNull();
    expect(screen.getByTestId('config-policy-activate')).toBeInTheDocument();
  });

  it("the open feature's Save states the reach", async () => {
    withReach('active', { direct: 200, throughChildren: 12, organizations: 2 });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    const editor = screen.getByTestId('patch-tab-editor');
    await waitFor(() =>
      expect(within(editor).getByRole('button', { name: /^save/i })).toHaveTextContent('Save · reaches 212 devices'),
    );
  });

  it.each([
    ['500', () => json({ error: 'Internal Server Error' }, false)],
    ['no JSON', () => ({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('<')) }) as unknown as Response],
  ])('a reach that could not be read (%s) is said beside Save, and Retry brings it', async (_name, fault) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    withReach('active', { direct: 200, throughChildren: 12, organizations: 2 });
    const good = fetchMock.getMockImplementation()!;
    let broken = true;
    fetchMock.mockImplementation(async (input, init) =>
      broken && String(input) === '/configuration-policies/pol-1/reach' ? fault() : good(input, init));
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    const footer = within(await screen.findByTestId('feature-tab-footer'));
    const notice = await footer.findByTestId('feature-tab-reach-failed');
    expect(notice).toHaveTextContent('How many devices this reaches could not be read.');
    expect(footer.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    const retry = within(notice).getByRole('button', { name: 'Retry' });
    retry.focus();
    broken = false;
    fireEvent.click(retry);
    await waitFor(() => expect(footer.getByRole('button', { name: /^save/i })).toHaveTextContent('Save · reaches 212 devices'));
    expect(screen.queryByTestId('feature-tab-reach-failed')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('feature-tab-footer')).toContainElement(document.activeElement as HTMLElement));
  });

  it('Activate patches status and the header follows', async () => {
    withReach('inactive', { direct: 5, throughChildren: 0, organizations: 1 });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    const activate = await screen.findByTestId('config-policy-activate');
    await waitFor(() => expect(activate).toHaveTextContent('Activate · reaches 5 devices'));
    fireEvent.click(activate);
    await waitFor(() => expect(screen.getByTestId('config-policy-status-pill')).toHaveTextContent('Active'));
    expect(patches()).toEqual([{ status: 'active' }]);
    fireEvent.click(screen.getByTestId('config-policy-record-more'));
    expect(screen.getByTestId('config-policy-deactivate')).toBeInTheDocument();
  });

  it('Deactivate asks its question on the page, and confirming it sends the PATCH', async () => {
    withReach('active', { direct: 5, throughChildren: 0, organizations: 1 });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    fireEvent.click(screen.getByTestId('config-policy-record-more'));
    fireEvent.click(screen.getByTestId('config-policy-deactivate'));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Deactivate this policy?');
    expect(patches()).toEqual([]);
    fireEvent.click(screen.getByTestId('config-policy-deactivate-confirm'));
    await waitFor(() => expect(screen.getByTestId('config-policy-status-pill')).toHaveTextContent('Inactive'));
    expect(patches()).toEqual([{ status: 'inactive' }]);
  });

  it('Delete asks with the number of devices, then leads back to the policies', async () => {
    let heldBack: boolean | undefined;
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const navigate = vi.spyOn(navigation, 'navigateTo').mockImplementation(async () => {
      // What the real one asks first: nothing may hold the user on the page.
      heldBack = !confirmLeave();
      return 'soft';
    });
    withReach('active', { direct: 5, throughChildren: 0, organizations: 1 });
    const base = fetchMock.getMockImplementation()!;
    const deletes: string[] = [];
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).startsWith('/configuration-policies/reach')) return json({ data: { 'pol-1': { direct: 5, throughChildren: 0, organizations: 1 } } });
      if ((init as RequestInit | undefined)?.method !== 'DELETE') return base(input, init);
      deletes.push(String(input));
      return json({ success: true });
    });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    // Typed and not saved: it belongs to the policy that goes.
    fireEvent.change(screen.getByTestId('patch-field'), { target: { value: 'x' } });
    fireEvent.click(screen.getByTestId('config-policy-record-more'));
    fireEvent.click(screen.getByTestId('config-policy-delete'));
    expect(await screen.findByTestId('config-policy-delete-impact')).toHaveTextContent('5 devices');
    expect(deletes).toEqual([]);
    fireEvent.click(screen.getByTestId('config-policy-delete-confirm'));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/configuration-policies', { replace: true }));
    expect(heldBack).toBe(false);
    expect(deletes).toEqual(['/configuration-policies/pol-1']);
    navigate.mockRestore();
  });

  it('a refused Activate leaves its reason on the page', async () => {
    withReach('inactive', { direct: 5, throughChildren: 0, organizations: 1 });
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      (init as RequestInit | undefined)?.method === 'PATCH'
        ? ({ ...json({ error: 'Not allowed to activate' }, false), status: 403 } as Response)
        : base(input, init),
    );
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    fireEvent.click(screen.getByTestId('config-policy-activate'));
    expect(await screen.findByTestId('config-policy-state-error')).toHaveTextContent('Not allowed to activate');
    expect(screen.getByTestId('config-policy-status-pill')).toHaveTextContent('Inactive');
  });

  it('a read-only viewer gets no state actions', async () => {
    setUser({ permissions: [{ resource: 'devices', action: 'read' }] });
    withReach('active', { direct: 5, throughChildren: 0, organizations: 1 });
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    expect(screen.queryByTestId('config-policy-state-actions')).toBeNull();
    expect(screen.queryByTestId('config-policy-deactivate')).toBeNull();
    expect(screen.queryByTestId('config-policy-record-more')).toBeNull();
  });
});

// #14904: the page draws the server's own answer about the policy.
describe('ConfigPolicyDetailPage — record states (#14904)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
    window.location.hash = '';
  });
  afterEach(() => {
    window.location.hash = '';
  });

  const answer = (status: number, body: unknown = {}): Response =>
    ({ ok: status < 400, status, statusText: 'x', json: vi.fn().mockResolvedValue(body) }) as unknown as Response;
  /** The policy's own read gives `next()`; every other read is as in `mockPolicy`. */
  const policyReads = (next: () => Response | Promise<Response>) => {
    mockPolicy({ orgId: 'org-1', partnerId: null });
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input) === '/configuration-policies/pol-1' && !(init as RequestInit | undefined)?.method ? next() : base(input, init),
    );
  };
  const good = () =>
    answer(200, {
      id: 'pol-1', name: 'Test Policy', status: 'active', orgId: 'org-1', partnerId: null,
      featureLinks: [], parentPolicyId: null, parentPolicy: null, childPolicies: [],
    });

  it('the first load is a record skeleton, not a spinner', async () => {
    policyReads(() => new Promise<Response>(() => {}));
    const { container } = render(<ConfigPolicyDetailPage policyId="pol-1" />);
    expect(screen.getByTestId('config-policy-record-loading')).toHaveAttribute('aria-busy', 'true');
    expect(await screen.findByTestId('config-policy-record-skeleton')).toBeInTheDocument();
    expect(container.querySelector('.animate-spin')).toBeNull();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it.each([
    [403, 'config-policy-record-forbidden', 'config-policy-record-forbidden-action'],
    [404, 'config-policy-record-not-found', null],
    [400, 'config-policy-record-error', 'config-policy-record-error-home'],
  ])('a %i shows its own state and a way to the list, and Retry only when it was refused', async (status, testId, home) => {
    policyReads(() => answer(status, { error: 'Server says no' }));
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    expect(await screen.findByTestId(testId)).toBeInTheDocument();
    expect(screen.queryByTestId('config-policy-record-error-action')).toBeNull();
    expect(screen.queryAllByRole('button', { name: 'Retry' })).toHaveLength(status === 403 ? 1 : 0);
    expect(screen.queryByTestId('config-policy-feature-panel')).toBeNull();
    const link = home ? screen.getByTestId(home) : screen.getByRole('link', { name: 'Back to list' });
    expect(link).toHaveAttribute('href', '/configuration-policies');
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('Retry on a refused policy reads it again', async () => {
    let reads = 0;
    policyReads(() => (reads++ === 0 ? answer(403, { error: 'Server says no' }) : good()));
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    fireEvent.click(await screen.findByTestId('config-policy-record-forbidden-retry'));
    expect(await screen.findByRole('heading', { level: 1, name: 'Test Policy' })).toBeInTheDocument();
    expect(reads).toBe(2);
  });

  it("a 500 shows the server's message, and Retry opens the policy", async () => {
    let reads = 0;
    policyReads(() => (reads++ === 0 ? answer(500, { error: 'Database is away' }) : good()));
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    expect(await screen.findByTestId('config-policy-record-error')).toHaveTextContent('Database is away');
    const before = fetchMock.mock.calls.filter(([url]) => url === '/configuration-policies/pol-1/reach').length;
    fireEvent.click(screen.getByTestId('config-policy-record-error-action'));
    expect(await screen.findByRole('heading', { name: 'Test Policy' })).toBeInTheDocument();
    expect(screen.queryByTestId('config-policy-record-error')).toBeNull();
    // What the first try could not count is counted again.
    expect(fetchMock.mock.calls.filter(([url]) => url === '/configuration-policies/pol-1/reach').length).toBeGreaterThan(before);
  });

  const guarded = () => {
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    return unload.defaultPrevented;
  };
  const closeDrawer = async () => {
    fireEvent.click(screen.getByTestId('config-policy-applies-to-edit'));
    fireEvent.click(await screen.findByTestId('config-policy-applies-to-drawer-close'));
  };
  const deactivate = async () => {
    fireEvent.click(screen.getByTestId('config-policy-record-more'));
    fireEvent.click(screen.getByTestId('config-policy-deactivate'));
    fireEvent.click(await screen.findByTestId('config-policy-deactivate-confirm'));
  };
  /** The policy's reads answer in turn, the last one again and again; the status PATCH succeeds, or waits for `patch`. */
  const readsInTurn = (reads: (() => Response | Promise<Response>)[], patch: () => Response | Promise<Response> = () => answer(200, {})) => {
    let n = 0;
    policyReads(() => reads[Math.min(n++, reads.length - 1)]());
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input) === '/configuration-policies/pol-1' && (init as RequestInit | undefined)?.method === 'PATCH' ? patch() : base(input, init),
    );
  };
  const held = () => {
    let resolve!: (r: Response) => void;
    const promise = new Promise<Response>((r) => { resolve = r; });
    return { promise, resolve };
  };
  const open = async () => {
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
  };
  const edit = () => fireEvent.input(screen.getByTestId('patch-field'), { target: { value: 'edited' } });

  it.each([
    [404, 'config-policy-record-not-found'],
    [403, 'config-policy-record-forbidden'],
  ])('with nothing unsaved, a re-read answered %i shows that answer', async (status, testId) => {
    document.title = 'Policy | Breeze RMM';
    readsInTurn([good, () => answer(status)]);
    await open();
    // The title is set after the page is drawn, so a slow machine can see the page first.
    await waitFor(() => expect(document.title).toBe('Test Policy · Policy | Breeze RMM'));
    await closeDrawer();
    expect(await screen.findByTestId(testId)).toBeInTheDocument();
    expect(screen.queryByTestId('patch-tab-editor')).toBeNull();
    expect(screen.queryByTestId('config-policy-reread-refused')).toBeNull();
    expect(guarded()).toBe(false);
    // The browser tab no longer names a policy that is not shown.
    await waitFor(() => expect(document.title).toBe('Policy | Breeze RMM'));
  });

  it.each([
    ['closing Applies to', 403, closeDrawer],
    ['closing Applies to', 404, closeDrawer],
    ['Deactivate', 403, deactivate],
    ['Deactivate', 404, deactivate],
  ] as const)('%s: a re-read answered %i keeps an unsaved edit, says so and offers Retry', async (_how, status, act_) => {
    const second = held();
    readsInTurn([good, () => answer(status, { error: 'Not from this address' }), () => second.promise]);
    await open();
    const editor = screen.getByTestId('patch-tab-editor');
    edit();
    await act_();
    const notice = await screen.findByTestId('config-policy-reread-refused');
    expect(notice).toHaveAttribute('role', 'alert');
    expect(notice).toHaveTextContent(status === 403 ? 'Access denied' : 'This configuration policy was not found');
    expect(notice).toHaveTextContent('Not from this address');
    expect(notice).toHaveTextContent('Your unsaved changes are kept.');
    expect(screen.getByTestId('patch-tab-editor')).toBe(editor);
    expect((screen.getByTestId('patch-field') as HTMLInputElement).value).toBe('edited');
    expect(guarded()).toBe(true);

    // Retry reads again; a good answer takes the notice away and leaves the edit.
    const retry = screen.getByTestId('config-policy-reread-refused-retry');
    fireEvent.click(retry);
    await waitFor(() => expect(retry).toHaveAttribute('aria-disabled', 'true'));
    second.resolve(good());
    await waitFor(() => expect(screen.queryByTestId('config-policy-reread-refused')).toBeNull());
    expect(screen.getByTestId('patch-tab-editor')).toBe(editor);
    expect(guarded()).toBe(true);
  });

  it('unsaved details are kept too', async () => {
    readsInTurn([good, () => answer(403)]);
    await open();
    fireEvent.click(screen.getByTestId('config-policy-edit-details'));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed' } });
    await deactivate();
    // Without a message from the server the notice says it in its own words.
    expect(await screen.findByTestId('config-policy-reread-refused')).toHaveTextContent("You don't have permission to view this.");
    expect(screen.getByLabelText('Name')).toHaveValue('Renamed');
    expect(guarded()).toBe(true);
  });

  it('what is unsaved counts when the answer arrives: an edit made while the re-read ran is kept', async () => {
    const read = held();
    readsInTurn([good, () => read.promise]);
    await open();
    await closeDrawer();
    edit();
    read.resolve(answer(403));
    expect(await screen.findByTestId('config-policy-reread-refused')).toBeInTheDocument();
    expect((screen.getByTestId('patch-field') as HTMLInputElement).value).toBe('edited');
  });

  it('what is unsaved counts when the answer arrives: a form cancelled meanwhile keeps nothing', async () => {
    const read = held();
    readsInTurn([good, () => read.promise]);
    await open();
    fireEvent.click(screen.getByTestId('config-policy-edit-details'));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed' } });
    await closeDrawer();
    fireEvent.click(within(screen.getByTestId('config-policy-details-form')).getByRole('button', { name: 'Cancel' }));
    read.resolve(answer(403));
    expect(await screen.findByTestId('config-policy-record-forbidden')).toBeInTheDocument();
  });

  it('a good answer after a refused one brings the page back', async () => {
    const patch = held();
    readsInTurn([good, () => answer(403), good], () => patch.promise);
    await open();
    await deactivate();
    await closeDrawer();
    expect(await screen.findByTestId('config-policy-record-forbidden')).toBeInTheDocument();
    // The state change ends now, and its own re-read is answered.
    patch.resolve(answer(200, {}));
    expect(await screen.findByRole('heading', { name: 'Test Policy' })).toBeInTheDocument();
    expect(screen.queryByTestId('config-policy-record-forbidden')).toBeNull();
    expect(screen.getByTestId('patch-tab-editor')).toBeInTheDocument();
  });

  it('a refused answer that lands after a newer good one does not replace the page', async () => {
    const slow = held();
    readsInTurn([good, () => slow.promise, good]);
    await open();
    await closeDrawer();
    await closeDrawer();
    await act(async () => {
      slow.resolve(answer(403));
    });
    expect(screen.queryByTestId('config-policy-record-forbidden')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Test Policy' })).toBeInTheDocument();
  });

  it('a re-read that fails without an answer keeps the policy and its unsaved edit', async () => {
    const toast = vi.spyOn(Toast, 'showToast');
    let reads = 0;
    policyReads(() => (reads++ === 0 ? good() : answer(500)));
    render(<ConfigPolicyDetailPage policyId="pol-1" />);
    await screen.findByRole('heading', { name: 'Test Policy' });
    const editor = screen.getByTestId('patch-tab-editor');
    fireEvent.input(screen.getByTestId('patch-field'), { target: { value: 'edited' } });
    fireEvent.click(screen.getByTestId('config-policy-applies-to-edit'));
    fireEvent.click(await screen.findByTestId('config-policy-applies-to-drawer-close'));
    // The read has failed once the page says it no longer knows where the policy applies.
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'warning',
          message: i18n.t('policies:configurationPolicies.configPolicyDetailPage.refreshAppliesToFailed'),
        }),
      ),
    );
    expect(reads).toBe(2);
    expect(screen.getByTestId('patch-tab-editor')).toBe(editor);
    expect((screen.getByTestId('patch-field') as HTMLInputElement).value).toBe('edited');
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    toast.mockRestore();
  });
});
