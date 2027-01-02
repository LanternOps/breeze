import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makePolicyView } from './portalAccess/viewFixture';
import { asksBeforeLeaving } from './unsavedFormsFixture';

import OrgSettingsPage, { runOrgNameSave } from './OrgSettingsPage';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';

// The portal users table asks for the write grant.
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  waitForPendingRefresh: vi.fn().mockResolvedValue(undefined),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel({ user: null }), { getState: () => ({ user: null }) }),
}));

const storeFetchOrganizations = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const storeSelectOrganization = vi.hoisted(() => vi.fn());
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign(vi.fn(), { getState: () => ({ fetchOrganizations: storeFetchOrganizations, selectOrganization: storeSelectOrganization, recordRecentOrg: vi.fn() }) })
}));

vi.mock('../shared/Toast', () => ({
  showToast: vi.fn()
}));

vi.mock('@/lib/navigation', () => ({
  navigateTo: vi.fn()
}));

// Stub the heavy child editors — they're unrelated to name editing, and several
// pull in their own fetches/effects; stubbing keeps these tests focused and fast.
type BrandingEditorProps = { onSave: () => unknown; legacyLogoUrl?: string; saveBlockedMessage?: string };
const brandingProps: BrandingEditorProps[] = [];
vi.mock('./OrgBrandingEditor', () => ({ default: (props: BrandingEditorProps) => {
  brandingProps.push(props);
  return <div data-testid="branding-editor" />;
} }));
const defaultsEditorProps: Array<Record<string, unknown>> = [];
vi.mock('./OrgDefaultsEditor', () => ({ default: (props: Record<string, unknown>) => {
  defaultsEditorProps.push(props);
  return <div data-testid="defaults-editor" />;
} }));
vi.mock('./OrgNotificationSettings', () => ({ default: () => <div data-testid="notifications" /> }));
// Keeps a draft of its own, as the real cards do, so a remount is visible.
vi.mock('./OrgAiProcessingToggle', async () => {
  const { useState } = await import('react');
  return {
    default: ({ onSaved }: { onSaved: () => void }) => {
      const [draft, setDraft] = useState('');
      return (
        <>
          <input data-testid="card-draft" value={draft} onChange={(e) => setDraft(e.target.value)} />
          <button data-testid="toggle-saved" onClick={onSaved}>saved</button>
        </>
      );
    },
  };
});
vi.mock('../../stores/authenticatorPolicy', () => ({
  getAuthenticatorPolicyState: vi.fn(async () => ({
    policy: { floorOverrides: {}, requireEnrollment: false, enforceFrom: null },
    effective: { source: 'explicit', mode: 'off', requireEnrollment: false, enforceFrom: null, enforcedTiers: [], defaultNotice: null },
    platformDefault: { enforceFrom: null, enforcedTiers: [] },
  })),
  putAuthenticatorPolicy: vi.fn(),
}));
vi.mock('./CallerVerificationPolicyForm', () => ({ default: () => null }));
// Capture the props the Security and Event Logs tabs get: both issue their own
// org-scoped requests, so each must be handed the PAGE's org rather than fall
// back to the header switcher's (pre-release sweep, v0.118.2 → main).
const securityProps: Array<Record<string, unknown>> = [];
vi.mock('./OrgSecuritySettings', () => ({ default: (props: {
  onDirty: () => void; onSave: (value: unknown) => void;
} & Record<string, unknown>) => {
  securityProps.push(props);
  const { onDirty, onSave } = props;
  return <button data-testid="security" onClick={() => {
    onDirty(); onSave({ allowedMethods: { totp: false, sms: false } });
  }}>Save security</button>;
} }));
const eventLogProps: Array<Record<string, unknown>> = [];
vi.mock('./OrgEventLogSettings', () => ({ default: (props: Record<string, unknown>) => {
  eventLogProps.push(props);
  return <div data-testid="event-logs" />;
} }));
// #6004: the AI budget editor. Capture its props — the tab is worthless if it
// is not handed the org it is meant to edit.
const aiBudgetProps: Array<Record<string, unknown>> = [];
vi.mock('./OrgAiBudgetSettings', () => ({
  default: (props: Record<string, unknown>) => {
    aiBudgetProps.push(props);
    return <div data-testid="org-ai-budget" />;
  },
}));
// AI model registry W04 (#7602): the org model-defaults override card self-fetches; stub it and
// capture the org it is handed.
const modelDefaultsProps: Array<Record<string, unknown>> = [];
vi.mock('./aiModels/OrgModelDefaultsCard', () => ({
  default: (props: Record<string, unknown>) => {
    modelDefaultsProps.push(props);
    return <div data-testid="org-model-defaults-card" />;
  },
}));
// #6475: the interactive AI-approval timeout card. Capture its props (the
// resolved `effective` value it's handed) and expose a button that fires
// onSave with a fixed payload, mirroring the 'security' stub above.
const aiApprovalTimeoutProps: Array<Record<string, unknown>> = [];
vi.mock('./OrgAiApprovalTimeoutCard', () => ({
  default: (props: { onSave: (value: unknown) => void }) => {
    aiApprovalTimeoutProps.push(props);
    return (
      <button
        data-testid="ai-approval-timeout"
        onClick={() => props.onSave({ interactiveTimeoutMinutes: 30 })}
      >
        Save AI approval timeout
      </button>
    );
  },
}));
// Capture the props the Remote Access tab is mounted with. #3432: the parent
// used to hand it `onDirty`, which it fired AFTER already persisting a rule —
// leaving the page permanently "unsaved" and firing a bogus beforeunload
// prompt. Nothing on that tab holds draft state, so it must get no onDirty.
const remoteAccessProps: Array<Record<string, unknown>> = [];
vi.mock('./OrgRemoteAccessSettings', () => ({
  default: (props: Record<string, unknown>) => {
    remoteAccessProps.push(props);
    return <div data-testid="remote-access" />;
  },
}));
vi.mock('./OrgTicketSettingsEditor', () => ({ default: () => <div data-testid="org-ticket-settings" /> }));
vi.mock('./ContactsCard', () => ({
  default: ({ orgId }: { orgId: string }) => <div data-testid="contacts-card">{orgId}</div>,
}));
vi.mock('../organizations/Pax8OrgTab', () => ({ default: ({ orgId }: { orgId: string }) => <div data-testid="pax8-org-tab">{orgId}</div> }));
vi.mock('../extensions/ExtensionSlotHost', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../extensions/ExtensionSlotHost')>()),
  default: (props: Record<string, unknown>) => (
    <div data-testid="extension-slot-host-stub" data-props={JSON.stringify(props)} />
  ),
}));

const extensionRegistry = vi.hoisted(() => ({ slots: [] as unknown[], failed: false, asked: 0 }));
vi.mock('@/lib/extensions/registry', () => ({
  getExtensionRegistry: async () => {
    extensionRegistry.asked += 1;
    if (extensionRegistry.failed) throw new Error('registry not read');
    return { extensions: [{ name: 'demo', slots: extensionRegistry.slots }] };
  },
}));
beforeEach(() => {
  extensionRegistry.slots = [{ slot: 'organization.settings.sections', contractVersion: 1, element: 'demo-section' }];
  extensionRegistry.failed = false;
  extensionRegistry.asked = 0;
});

// Organization › Domains (portal registration W5): shown to partner/system callers only.
const jwtState = vi.hoisted(() => ({
  current: { status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'p-1' } } as unknown,
}));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  useJwtClaims: () => jwtState.current,
}));
// The real cards, with buttons that report an edit and a save.
const withReports = vi.hoisted(() => (id: string) => async (importOriginal: () => Promise<unknown>) => {
  const { default: Card } = (await importOriginal()) as { default: React.ComponentType<Record<string, unknown>> };
  return {
    default: (props: { onDirty: () => void; onSave: () => void }) => (
      <>
        <button data-testid={`${id}-dirty`} onClick={props.onDirty}>edit</button>
        <button data-testid={`${id}-save`} onClick={props.onSave}>save</button>
        <Card {...props} />
      </>
    ),
  };
});
vi.mock('./OrgPortalSettingsEditor', (original) => withReports('portal')(original));
vi.mock('./portalAccess/OrgSignInRegistrationCard', (original) => withReports('sign-in')(original));
vi.mock('./OrgPortalUsersEditor', (original) => withReports('portal-users')(original));
vi.mock('./OrgAiDataPolicyCard', (original) => withReports('data-policy')(original));
vi.mock('./orgDomains/OrgDomainsTab', () => ({
  default: ({ orgId }: { orgId: string }) => <div data-testid="org-domains-tab-stub">{orgId}</div>,
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const useOrgStoreMock = vi.mocked(useOrgStore);
const showToastMock = vi.mocked(showToast);
const navigateToMock = vi.mocked(navigateTo);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

describe('runOrgNameSave', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends PATCH to /orgs/organizations/:id with the new name', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ id: 'org-1', name: 'New Name' }));

    await runOrgNameSave('org-1', 'New Name', { onUnauthorized: vi.fn() });

    expect(fetchWithAuthMock).toHaveBeenCalledWith(
      '/orgs/organizations/org-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ name: 'New Name' })
      })
    );
  });

  it('shows a success toast and returns the updated org on 200', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ id: 'org-1', name: 'New Name' }));

    const result = await runOrgNameSave('org-1', 'New Name', { onUnauthorized: vi.fn() });

    expect(result).toMatchObject({ id: 'org-1', name: 'New Name' });
    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success' })
    );
  });

  it('shows an error toast and throws on non-401 failure', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ error: 'name required' }, false, 422));

    await expect(
      runOrgNameSave('org-1', '', { onUnauthorized: vi.fn() })
    ).rejects.toThrow();

    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('calls onUnauthorized and does not toast on 401', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({}, false, 401));
    const onUnauthorized = vi.fn();

    await expect(
      runOrgNameSave('org-1', 'New Name', { onUnauthorized })
    ).rejects.toThrow();

    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(showToastMock).not.toHaveBeenCalled();
  });
});

describe('OrgSettingsPage general tab — name editing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useOrgStoreMock.mockReturnValue({ currentOrgId: 'org-1', organizations: [] } as never);
  });

  const orgDetails = {
    id: 'org-1',
    name: 'Acme Systems',
    slug: 'acme',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    settings: {}
  };

  it('names the status in the language of the page', async () => {
    const { applyLocale } = await import('@/lib/i18n');
    fetchWithAuthMock.mockImplementation((url: string) =>
      Promise.resolve(makeJsonResponse(url.endsWith('/effective-settings') ? { locked: [] } : { ...orgDetails, status: 'churned' })));
    await applyLocale('de-DE');
    try {
      render(<OrgSettingsPage orgId="org-1" />);
      await screen.findByTestId('org-name-input');
      expect(screen.getByText('Abgewandert')).toBeInTheDocument();
      expect(screen.queryByText('churned')).toBeNull();
    } finally {
      await applyLocale('en');
    }
  });

  it('renders the organization name in an editable input', async () => {
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      return Promise.resolve(makeJsonResponse(orgDetails));
    });

    render(<OrgSettingsPage orgId="org-1" />);

    const input = await screen.findByTestId('org-name-input');
    expect((input as HTMLInputElement).value).toBe('Acme Systems');
  });

  it('keeps the tiles of General inside a phone: a long value does not widen their column', async () => {
    fetchWithAuthMock.mockImplementation((url: string) =>
      Promise.resolve(makeJsonResponse(url.endsWith('/effective-settings') ? { locked: [] } : orgDetails)));
    render(<OrgSettingsPage orgId="org-1" />);
    // Without a column of its own a grid is as wide as its widest word.
    expect((await screen.findByTestId('org-name-input')).closest('dl')).toHaveClass('grid-cols-[minmax(0,1fr)]', 'sm:grid-cols-2');
  });

  it('shrinks the name input and type select so their Save buttons stay inside the tile (#7152)', async () => {
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      return Promise.resolve(makeJsonResponse(orgDetails));
    });

    render(<OrgSettingsPage orgId="org-1" />);

    const input = await screen.findByTestId('org-name-input');
    const select = await screen.findByTestId('org-type-select');

    // flex-1 items must be allowed to shrink below their intrinsic width
    // (min-w-0) or they push the sibling Save button out of the tile.
    expect(input.className).toContain('min-w-0');
    expect(select.className).toContain('min-w-0');
  });

  it('PATCHes the new name when the user edits and saves', async () => {
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      if (init?.method === 'PATCH') return Promise.resolve(makeJsonResponse({ ...orgDetails, name: 'Acme IT' }));
      return Promise.resolve(makeJsonResponse(orgDetails));
    });

    render(<OrgSettingsPage orgId="org-1" />);

    const input = (await screen.findByTestId('org-name-input')) as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, 'Acme IT');
    await userEvent.click(screen.getByTestId('org-name-save'));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        '/orgs/organizations/org-1',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ name: 'Acme IT' })
        })
      );
    });
  });

  it('PATCHes the new organization type when the user edits and saves', async () => {
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      if (init?.method === 'PATCH') return Promise.resolve(makeJsonResponse({ ...orgDetails, type: 'internal' }));
      return Promise.resolve(makeJsonResponse({ ...orgDetails, type: 'customer' }));
    });

    render(<OrgSettingsPage orgId="org-1" />);

    const select = (await screen.findByTestId('org-type-select')) as HTMLSelectElement;
    await userEvent.selectOptions(select, 'internal');
    await userEvent.click(screen.getByTestId('org-type-save'));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        '/orgs/organizations/org-1',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ type: 'internal' })
        })
      );
    });
  });

  it('disables save when the name is unchanged, empty, or whitespace-only', async () => {
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      return Promise.resolve(makeJsonResponse(orgDetails));
    });

    render(<OrgSettingsPage orgId="org-1" />);

    const input = (await screen.findByTestId('org-name-input')) as HTMLInputElement;
    const save = screen.getByTestId('org-name-save') as HTMLButtonElement;

    // Unchanged → disabled
    expect(save.disabled).toBe(true);

    // Emptied → still disabled
    await userEvent.clear(input);
    expect(save.disabled).toBe(true);

    // Whitespace-only → still disabled
    await userEvent.type(input, '   ');
    expect(save.disabled).toBe(true);

    // Changed to a real value → enabled
    await userEvent.clear(input);
    await userEvent.type(input, 'Acme IT');
    expect(save.disabled).toBe(false);
  });

  it('trims surrounding whitespace before sending the name', async () => {
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      if (init?.method === 'PATCH') return Promise.resolve(makeJsonResponse({ ...orgDetails, name: 'Acme IT' }));
      return Promise.resolve(makeJsonResponse(orgDetails));
    });

    render(<OrgSettingsPage orgId="org-1" />);

    const input = (await screen.findByTestId('org-name-input')) as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, '  Acme IT  ');
    await userEvent.click(screen.getByTestId('org-name-save'));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        '/orgs/organizations/org-1',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ name: 'Acme IT' }) })
      );
    });
  });

  it('refreshes the global org store (header switcher) after a successful rename (#8371)', async () => {
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      if (init?.method === 'PATCH') return Promise.resolve(makeJsonResponse({ ...orgDetails, name: 'Acme IT' }));
      return Promise.resolve(makeJsonResponse(orgDetails));
    });
    render(<OrgSettingsPage orgId="org-1" />);
    const input = (await screen.findByTestId('org-name-input')) as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, 'Acme IT');
    await userEvent.click(screen.getByTestId('org-name-save'));
    await waitFor(() => expect(storeFetchOrganizations).toHaveBeenCalledTimes(1));
  });

  it('does not refresh the org store when the rename fails (#8371)', async () => {
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      if (init?.method === 'PATCH') return Promise.resolve(makeJsonResponse({ error: 'nope' }, false, 500));
      return Promise.resolve(makeJsonResponse(orgDetails));
    });
    render(<OrgSettingsPage orgId="org-1" />);
    const input = (await screen.findByTestId('org-name-input')) as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, 'Acme IT');
    await userEvent.click(screen.getByTestId('org-name-save'));
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([, i]) => i?.method === 'PATCH')).toBe(true));
    expect(storeFetchOrganizations).not.toHaveBeenCalled();
  });

  it('re-fetches and reflects the server-returned name after a successful save', async () => {
    // Server normalizes the name; the input should reflect the refetched value.
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      if (init?.method === 'PATCH') return Promise.resolve(makeJsonResponse({ ...orgDetails, name: 'Acme IT' }));
      // GET (initial + post-save refetch): first call returns original, later returns normalized
      return Promise.resolve(makeJsonResponse({ ...orgDetails, name: 'Acme IT' }));
    });

    render(<OrgSettingsPage orgId="org-1" />);

    const input = (await screen.findByTestId('org-name-input')) as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, 'acme it');
    await userEvent.click(screen.getByTestId('org-name-save'));

    // After save the page refetches; the org GET fires a second time and the
    // input reflects the persisted/normalized value.
    await waitFor(() => {
      const orgGets = fetchWithAuthMock.mock.calls.filter(
        ([url, init]) => url === '/orgs/organizations/org-1' && (!init || init.method !== 'PATCH')
      );
      expect(orgGets.length).toBeGreaterThanOrEqual(2);
    });
    await waitFor(() => {
      expect((screen.getByTestId('org-name-input') as HTMLInputElement).value).toBe('Acme IT');
    });
  });

  it('submits on Enter when changed, and does nothing on Enter when unchanged', async () => {
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      if (init?.method === 'PATCH') return Promise.resolve(makeJsonResponse({ ...orgDetails, name: 'Acme IT' }));
      return Promise.resolve(makeJsonResponse(orgDetails));
    });

    render(<OrgSettingsPage orgId="org-1" />);

    const input = (await screen.findByTestId('org-name-input')) as HTMLInputElement;

    // Enter on the unchanged value → no PATCH
    input.focus();
    await userEvent.keyboard('{Enter}');
    expect(fetchWithAuthMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);

    // Change then Enter → PATCH fires
    await userEvent.clear(input);
    await userEvent.type(input, 'Acme IT');
    await userEvent.keyboard('{Enter}');

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        '/orgs/organizations/org-1',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ name: 'Acme IT' }) })
      );
    });
  });
});

describe('OrgSettingsPage sidebar nav & save-state honesty', () => {
  const orgDetails = {
    id: 'org-1',
    name: 'Acme Systems',
    slug: 'acme',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    settings: {}
  };

  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    useOrgStoreMock.mockReturnValue({ currentOrgId: 'org-1', organizations: [] } as never);
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      return Promise.resolve(makeJsonResponse(orgDetails));
    });
  });

  it('surfaces the MFA activation rejection and preserves unsaved settings', async () => {
    const message = 'Enroll an allowed MFA method for affected users before changing this policy.';
    window.location.hash = '#security';
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      if (init?.method === 'PATCH') return Promise.resolve(makeJsonResponse({
        code: 'mfa_policy_would_lock_out_users', error: message, count: 1, countCapped: false,
      }, false, 409));
      return Promise.resolve(makeJsonResponse(orgDetails));
    });
    render(<OrgSettingsPage orgId="org-1" />);
    await userEvent.click(await screen.findByTestId('security'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message })));
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(screen.queryByText(/saved at/i)).toBeNull();
    expect(screen.getByText(/^unsaved changes$/i)).not.toBeNull();
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/orgs/organizations/org-1/settings/security', expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ allowedMethods: { totp: false, sms: false } }),
    }));
  });

  it('never shows a fabricated "Saved at" timestamp on load', async () => {
    render(<OrgSettingsPage orgId="org-1" />);

    await screen.findByTestId('org-name-input');
    expect(screen.queryByText(/saved at/i)).toBeNull();
    expect(screen.queryByText(/unsaved changes/i)).toBeNull();
  });

  it('uses the full content width, not a centred max-width column (matches Partner Settings, #9400)', async () => {
    render(<OrgSettingsPage orgId="org-1" />);

    await screen.findByTestId('org-name-input');
    const heading = screen.getByRole('heading', { name: /Organization Settings/i });
    const root = screen.getByTestId('org-settings-header').parentElement!;
    expect(root).toContainElement(heading);
    expect(root.className).not.toMatch(/\bmax-w-/);
    expect(root.className).not.toMatch(/\bmx-auto\b/);
    expect(screen.getByTestId('org-settings-tab-general')).not.toBeNull();
  });

  it('renders the sections as grouped links and marks the active one with aria-current', async () => {
    render(<OrgSettingsPage orgId="org-1" />);

    await screen.findByTestId('org-name-input');
    const general = screen.getByRole('link', { name: /^general$/i });
    expect(general.getAttribute('aria-current')).toBe('page');
    // Approval Security no longer shares Security's icon slot — both links exist.
    expect(screen.getByRole('link', { name: /^approval security$/i })).not.toBeNull();

    await userEvent.click(screen.getByRole('link', { name: /^branding$/i }));
    expect(window.location.hash).toBe('#branding');
    expect(screen.getByRole('link', { name: /^branding$/i }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('branding-editor')).not.toBeNull();
  });

  // #9673: the Branding tab saves through portal-settings. All the page does is
  // retire a legacy organizations.settings.branding blob, once.
  describe('retiring the legacy branding settings', () => {
    const LEGACY_LOGO = 'data:image/png;base64,T0xETE9HTw==';
    const withLegacy = {
      ...orgDetails,
      settings: { ...orgDetails.settings, branding: { logoUrl: LEGACY_LOGO, theme: 'dark', portalSubdomain: 'acme' } },
    };
    const orgPatches = () => fetchWithAuthMock.mock.calls.filter(([, init]) => init?.method === 'PATCH');

    function mockOrg(details: unknown, patchOk = true) {
      fetchWithAuthMock.mockImplementation(async (url, init) => {
        if (url.endsWith('/effective-settings')) return makeJsonResponse({ locked: [] });
        if (init?.method === 'PATCH') return makeJsonResponse(patchOk ? {} : { error: 'Branding rejected' }, patchOk);
        return makeJsonResponse(details);
      });
    }

    it('passes the legacy logo to the editor', async () => {
      window.location.hash = '#branding';
      mockOrg(withLegacy);
      render(<OrgSettingsPage orgId="org-1" />);
      await screen.findByTestId('branding-editor');
      expect(brandingProps.at(-1)!.legacyLogoUrl).toBe(LEGACY_LOGO);
    });

    it('clears the blob when one exists, by naming its fields', async () => {
      window.location.hash = '#branding';
      mockOrg(withLegacy);
      render(<OrgSettingsPage orgId="org-1" />);
      await screen.findByTestId('branding-editor');
      let result: unknown;
      await act(async () => { result = await brandingProps.at(-1)!.onSave(); });
      expect(result).toBe(true);
      const patches = orgPatches();
      expect(patches).toHaveLength(1);
      expect(patches[0]![0]).toBe('/orgs/organizations/org-1/settings/branding');
      expect(JSON.parse(String(patches[0]![1]!.body))).toEqual({ logoUrl: null, theme: null, portalSubdomain: null });
      expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    });

    it('reports a failed clear without an independent success toast', async () => {
      window.location.hash = '#branding';
      mockOrg(withLegacy, false);
      render(<OrgSettingsPage orgId="org-1" />);
      await screen.findByTestId('branding-editor');
      let result: unknown;
      await act(async () => { result = await brandingProps.at(-1)!.onSave(); });
      expect(result).toBe(false);
      expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
      expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });

    it.each([
      ['no branding key', {}],
      ['an already-empty blob', { branding: {} }],
    ])('writes nothing to the org when there is %s', async (_label, settings) => {
      window.location.hash = '#branding';
      mockOrg({ ...orgDetails, settings });
      render(<OrgSettingsPage orgId="org-1" />);
      await screen.findByTestId('branding-editor');
      let result: unknown;
      await act(async () => { result = await brandingProps.at(-1)!.onSave(); });
      expect(result).toBe(true);
      expect(orgPatches()).toHaveLength(0);
    });
  });

  it.each(['#portal', '#portal&portal-users.page=2&portal-users.size=50'])('%s opens the portal tab', async (hash) => {
    window.location.hash = hash;
    render(<OrgSettingsPage orgId="org-1" />);
    const link = await screen.findByRole('link', { name: /portal/i, current: 'page' });
    expect(link).toBeInTheDocument();
    expect(window.location.hash).toBe(hash);
  });

  it('deep-links the hash to the right section on mount', async () => {
    window.location.hash = '#remote-access';

    render(<OrgSettingsPage orgId="org-1" />);

    const link = await screen.findByRole('link', { name: /^remote access$/i });
    expect(link.getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('remote-access')).not.toBeNull();
  });

  it('redirects an old #contracts deep link to the organization record\'s Contracts & Billing tab (#5075 W03)', async () => {
    window.location.hash = '#contracts';

    render(<OrgSettingsPage orgId="org-1" />);

    await waitFor(() => expect(navigateToMock).toHaveBeenCalledWith('/organizations/org-1#billing', { replace: true }));
    // ContractsList is no longer embedded here.
    expect(screen.queryByTestId('org-tab-contracts')).not.toBeInTheDocument();
  });

  it('no longer lists Contracts in the sidebar nav — it moved to the organization record', async () => {
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('org-name-input');
    expect(screen.queryByRole('link', { name: /^contracts$/i })).not.toBeInTheDocument();
  });

  it('registers an AI tab that deep-links on #ai and mounts the budget editor for this org (#6004)', async () => {
    aiBudgetProps.length = 0;
    window.location.hash = '#ai';

    render(<OrgSettingsPage orgId="org-1" />);

    const link = await screen.findByRole('link', { name: /^ai$/i });
    expect(link.getAttribute('aria-current')).toBe('page');
    // Two cards from one editor: the budget card, and approval mode on its own
    // beside the approval timeout (it is not a budget).
    expect(screen.getAllByTestId('org-ai-budget')).toHaveLength(2);
    expect(aiBudgetProps.some((p) => p.orgId === 'org-1' && p.section === undefined)).toBe(true);
    expect(aiBudgetProps.some((p) => p.orgId === 'org-1' && p.section === 'approvals')).toBe(true);
    // W04 (#7602): the model-defaults override card mounts first on this tab, for this org.
    expect(screen.getByTestId('org-model-defaults-card')).not.toBeNull();
    expect(modelDefaultsProps.at(-1)).toMatchObject({ orgId: 'org-1' });
  });

  it('tells the Event Logs tab which partner destination is in force', async () => {
    window.location.hash = '#event-logs';
    const eventLogs = { enabled: true, elasticsearchUrl: 'https://partner.test:9200' };
    fetchWithAuthMock.mockImplementation((url: string) => Promise.resolve(makeJsonResponse(
      url.endsWith('/effective-settings') ? { locked: ['eventLogs.enabled'], effective: { eventLogs } } : orgDetails,
    )));
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('event-logs');
    await waitFor(() => expect(eventLogProps.at(-1)).toMatchObject({ effective: eventLogs, locked: ['eventLogs.enabled'] }));
  });

  it.each([
    ['answers with an error', () => Promise.resolve({ ok: false, status: 500, json: async () => ({}) } as Response)],
    ['gets no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['answers with something unreadable', () => Promise.resolve({ ok: true, status: 200, json: async () => { throw new SyntaxError('no JSON'); } } as unknown as Response)],
  ])('does not show the own destination as the one in use when the read of the partner settings %s', async (_what, answer) => {
    window.location.hash = '#event-logs';
    const good = fetchWithAuthMock.getMockImplementation()!;
    let broken = true;
    fetchWithAuthMock.mockImplementation((url, ...rest) => (broken && String(url).endsWith('/effective-settings')
      ? answer()
      : good(url, ...rest)));
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('event-logs');
    await waitFor(() => expect(eventLogProps.at(-1)).toMatchObject({ partnerUnread: true }));
    broken = false;
    act(() => (eventLogProps.at(-1)!.onRetryPartner as () => void)());
    await waitFor(() => expect(eventLogProps.at(-1)).toMatchObject({ partnerUnread: false, partnerLoading: false }));
  });

  it('shows the partner settings as being read while Retry runs, and as not read when Retry gets no answer at all', async () => {
    window.location.hash = '#event-logs';
    const good = fetchWithAuthMock.getMockImplementation()!;
    let refuse: (reason: Error) => void = () => {};
    let broken: RegExp = /\/effective-settings$/;
    fetchWithAuthMock.mockImplementation((url, ...rest) => (broken.test(String(url))
      ? new Promise<Response>((_ok, no) => { refuse = no; })
      : good(url, ...rest)));
    render(<OrgSettingsPage orgId="org-1" />);
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([url]) => String(url).endsWith('/effective-settings'))).toBe(true));
    await act(async () => refuse(new TypeError('Failed to fetch')));
    await waitFor(() => expect(eventLogProps.at(-1)).toMatchObject({ partnerUnread: true, partnerLoading: false }));
    // Now even the record of the organization is not read.
    broken = /\/orgs\/organizations\/org-1/;
    act(() => (eventLogProps.at(-1)!.onRetryPartner as () => void)());
    await waitFor(() => expect(eventLogProps.at(-1)).toMatchObject({ partnerLoading: true }));
    await act(async () => refuse(new TypeError('Failed to fetch')));
    await waitFor(() => expect(eventLogProps.at(-1)).toMatchObject({ partnerUnread: true, partnerLoading: false }));
  });

  it('the old address #approval-security still opens the rule in force', async () => {
    window.location.hash = '#approval-security';
    render(<OrgSettingsPage orgId="org-1" />);
    expect(await screen.findByTestId('approval-security-tab')).toHaveTextContent('can be changed only in Partner settings');
    expect(screen.queryByTestId('save-approval-security')).toBeNull();
  });

  it.each([
    ['#event-logs', 'event-logs', eventLogProps],
    ['#security', 'security', securityProps],
  ] as const)(
    'hands the %s tab the org in the URL, not the header switcher org',
    async (hash, testId, captured) => {
      captured.length = 0;
      window.location.hash = hash;
      // Switcher on org-1, page on org-2.
      useOrgStoreMock.mockReturnValue({ currentOrgId: 'org-1', organizations: [] } as never);
      fetchWithAuthMock.mockImplementation((url: string) => {
        if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
        return Promise.resolve(makeJsonResponse({ ...orgDetails, id: 'org-2', name: 'Other Customer' }));
      });

      render(<OrgSettingsPage orgId="org-2" />);

      await screen.findByTestId(testId);
      expect(captured.length).toBeGreaterThan(0);
      for (const props of captured) {
        expect(props.orgId).toBe('org-2');
      }
    },
  );

  // The mTLS card and the Event Logs tab write organizations.settings.<key>
  // through their own routes, so a section save never carries their values.
  it.each([
    ['#security', 'mtls', 'onMtlsSaved', securityProps, { certLifetimeDays: 90 }, { certLifetimeDays: 30 }],
    ['#event-logs', 'logForwarding', 'onSaved', eventLogProps, { enabled: false }, { enabled: true, elasticsearchUrl: 'https://es.new:9200' }],
  ] as const)(
    'after a %s self-save, the next section save does not touch the %s value',
    async (hash, key, callback, captured, before, after) => {
      captured.length = 0;
      window.location.hash = hash;
      let current: Record<string, unknown> = before;
      fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
        if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
        if (init?.method === 'PATCH') return Promise.resolve(makeJsonResponse({}));
        return Promise.resolve(makeJsonResponse({ ...orgDetails, settings: { [key]: current } }));
      });

      render(<OrgSettingsPage orgId="org-1" />);
      await screen.findByTestId(hash === '#security' ? 'security' : 'event-logs');

      // The child saved `after` through its own route, then reported it.
      current = after;
      const onSelfSaved = captured.at(-1)![callback] as (() => void) | undefined;
      await act(async () => { onSelfSaved?.(); });
      if (key === 'mtls') await waitFor(() => expect(securityProps.at(-1)!.mtls).toEqual(after));

      if (hash !== '#security') await userEvent.click(screen.getByRole('link', { name: /^security$/i }));
      await userEvent.click(await screen.findByTestId('security'));

      await waitFor(() =>
        expect(fetchWithAuthMock.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === 'PATCH')).toBe(true),
      );
      const patch = fetchWithAuthMock.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'PATCH')!;
      expect(patch[0]).toBe('/orgs/organizations/org-1/settings/security');
      expect(JSON.parse(String((patch[1] as RequestInit).body))).toEqual({ allowedMethods: { totp: false, sms: false } });
    },
  );

  it('places the AI tab beside Approval Security in the nav (#6004)', async () => {
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('org-name-input');

    const links = screen.getAllByRole('link');
    const approvalIdx = links.indexOf(screen.getByRole('link', { name: /^approval security$/i }));
    const aiIdx = links.indexOf(screen.getByRole('link', { name: /^ai$/i }));
    expect(approvalIdx).toBeGreaterThanOrEqual(0);
    expect(aiIdx).toBe(approvalIdx + 1);
  });

  it('mounts the Remote Access tab without an onDirty channel, so it can never strand the page as unsaved (#3432)', async () => {
    remoteAccessProps.length = 0;
    window.location.hash = '#remote-access';

    render(<OrgSettingsPage orgId="org-1" />);

    await screen.findByTestId('remote-access');

    expect(remoteAccessProps.length).toBeGreaterThan(0);
    for (const props of remoteAccessProps) {
      expect(props.onDirty).toBeUndefined();
    }

    // ...and with nothing able to mark it dirty, no unsaved banner appears.
    expect(screen.queryByText(/unsaved changes/i)).toBeNull();
  });

  it('keeps a selected Pax8 order deep link active through hashchange and back navigation', async () => {
    window.location.hash = '#pax8/44444444-4444-4444-8444-444444444444';
    render(<OrgSettingsPage orgId="org-1" />);

    const link = await screen.findByRole('link', { name: /^pax8$/i });
    expect(link.getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('pax8-org-tab')).toHaveTextContent('org-1');

    act(() => {
      window.location.hash = '#general';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await screen.findByTestId('org-name-input');

    act(() => {
      window.location.hash = '#pax8/55555555-5555-4555-8555-555555555555';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByTestId('pax8-org-tab')).toBeInTheDocument();
  });

  it.each([
    '#pax8&subscriptions.q=office&subscriptions.page=2',
    '#pax8/44444444-4444-4444-8444-444444444444&subscriptions.page=2',
  ])('opens the Pax8 tab from a link with the state of its list: %s', async (hash) => {
    window.location.hash = hash;
    render(<OrgSettingsPage orgId="org-1" />);
    expect(await screen.findByTestId('pax8-org-tab')).toHaveTextContent('org-1');
    expect(window.location.hash).toBe(hash);
  });

  it('renders the Extensions tab with ONLY the documented organization context — no full org object leak', async () => {
    window.location.hash = '#extensions';
    render(<OrgSettingsPage orgId="org-1" />);

    const link = await screen.findByRole('link', { name: /^extensions$/i });
    expect(link.getAttribute('aria-current')).toBe('page');

    const stub = screen.getByTestId('extension-slot-host-stub');
    const props = JSON.parse(stub.dataset.props!);
    expect(props.slot).toBe('organization.settings.sections');
    expect(props.contractVersion).toBe(1);
    // EXACT documented shape — no name/slug/status/settings/etc. leak through.
    expect(props.context).toEqual({ contractVersion: 1, organizationId: 'org-1' });
    expect(Object.keys(props.context).sort()).toEqual(['contractVersion', 'organizationId'].sort());
  });

  it('lists Extensions only when one of them adds a section, and says so to a link without one', async () => {
    window.location.hash = '#extensions';
    extensionRegistry.slots = [];
    render(<OrgSettingsPage orgId="org-1" />);
    expect(await screen.findByTestId('org-settings-no-extensions')).toHaveTextContent('No extension adds settings to an organization.');
    expect(screen.queryByRole('link', { name: /^extensions$/i })).toBeNull();
    expect(screen.queryByTestId('extension-slot-host-stub')).toBeNull();
  });

  it('claims nothing about extensions while they are not known', async () => {
    window.location.hash = '#extensions';
    extensionRegistry.failed = true;
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('org-settings-header');
    await waitFor(() => expect(extensionRegistry.asked).toBeGreaterThan(0));
    await act(async () => {});
    expect(screen.getByRole('link', { name: /^extensions/i })).toBeInTheDocument();
    expect(screen.queryByTestId('org-settings-no-extensions')).toBeNull();
  });

  it('deep-links #contacts to the organization record instead of rendering it here (#5075 W02)', async () => {
    window.location.hash = '#contacts';
    render(<OrgSettingsPage orgId="org-1" />);

    // The nav entry is still there...
    expect(await screen.findByRole('link', { name: /^contacts,/i })).toBeInTheDocument();
    // ...but the old address hands off to the record for the org whose
    // settings are open, NOT the globally selected one — the two differ
    // whenever an admin opens one tenant while another is selected in the
    // header — and ContactsCard never mounts on this page anymore.
    await waitFor(() => expect(navigateToMock).toHaveBeenCalledWith('/organizations/org-1#contacts', { replace: true }));
    expect(screen.queryByTestId('contacts-card')).not.toBeInTheDocument();
  });

  it('offers a Cloud tenants entry that switches the workspace to THIS org, then opens the integrations hash (#9318)', async () => {
    render(<OrgSettingsPage orgId="org-9" />);

    await screen.findByTestId('org-name-input');
    await userEvent.click(screen.getByRole('link', { name: /cloud tenants/i }));

    await waitFor(() => expect(navigateToMock).toHaveBeenCalledWith('/integrations#cloud-tenants', { replace: true }));
    expect(storeSelectOrganization).toHaveBeenCalledWith('org-9');
    expect(storeSelectOrganization.mock.invocationCallOrder[0]).toBeLessThan(navigateToMock.mock.invocationCallOrder[0]!);
  });

  it('the phone picker asks once before Contacts drops an edit; Cancel keeps it, Discard leaves', async () => {
    const browserQuestion = vi.spyOn(window, 'confirm');
    window.location.hash = '#security';
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('security');
    act(() => (securityProps.at(-1)!.onDirty as (dirty: boolean) => void)(true));
    const picker = screen.getByLabelText('Settings section');
    fireEvent.change(picker, { target: { value: 'contacts' } });
    await screen.findByTestId('org-settings-leave-tab-dialog');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByTestId('security')).toBeInTheDocument();
    expect(navigateToMock).not.toHaveBeenCalled();

    // The site's own guard must be satisfied when the page leaves: no second question.
    let asksAgain: boolean | null = null;
    navigateToMock.mockImplementation(async () => { asksAgain = asksBeforeLeaving(); return 'soft'; });
    fireEvent.change(picker, { target: { value: 'contacts' } });
    await userEvent.click(await screen.findByTestId('org-settings-leave-tab-confirm'));
    await waitFor(() => expect(navigateToMock).toHaveBeenCalledWith('/organizations/org-1#contacts', { replace: true }));
    expect(asksAgain).toBe(false);
    browserQuestion.mockRestore();
  });

  it('says that Contacts and Cloud tenants leave this page, and that Cloud tenants switches the header', async () => {
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('org-name-input');
    const contacts = screen.getByTestId('org-settings-tab-contacts');
    expect(contacts).toHaveAttribute('href', '/organizations/org-1#contacts');
    expect(contacts).toHaveTextContent('Opens the contacts of this organization');
    expect(contacts.querySelectorAll('svg')).toHaveLength(2); // its own icon and the "leaves this page" one
    const cloud = screen.getByTestId('org-settings-tab-cloud-tenants');
    expect(cloud).toHaveAccessibleName('Cloud tenants, Opens Integrations and switches the header to this organization');
    expect(cloud.querySelectorAll('svg')).toHaveLength(2);
    expect(screen.getByTestId('org-settings-tab-general').querySelectorAll('svg')).toHaveLength(1);
    expect(screen.getByRole('option', { name: /Cloud tenants.*switches the header/ })).toBeInTheDocument();
  });

  it('the contract dates card says whose dates they are and links the contracts', async () => {
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('org-name-input');
    const card = screen.getByTestId('org-contract-dates');
    expect(card).toHaveTextContent('Contract dates in the profile');
    expect(card).toHaveTextContent('None entered');
    expect(card).not.toHaveTextContent('No contract dates set');
    expect(within(card).getByRole('link', { name: 'Open contracts and billing' })).toHaveAttribute('href', '/organizations/org-1#billing');
  });

  it('offers the compact section select for narrow viewports', async () => {
    render(<OrgSettingsPage orgId="org-1" />);

    await screen.findByTestId('org-name-input');
    const select = screen.getByLabelText('Settings section') as HTMLSelectElement;
    expect(select.value).toBe('general');
  });
});

// #9762: `locked` no longer carries `defaults.agentVersionPins` (pins are a
// partner DEFAULT the org may override). The "partner has a pin" signal is
// `partnerDefaults`; the inherited pins are the merged effective value.
describe('OrgSettingsPage — partner agent version pins (#9762)', () => {
  const orgDetails = {
    id: 'org-1',
    name: 'Acme Systems',
    slug: 'acme',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    settings: {},
  };

  beforeEach(() => {
    vi.clearAllMocks();
    defaultsEditorProps.length = 0;
    window.location.hash = '#general';
    useOrgStoreMock.mockReturnValue({ currentOrgId: 'org-1', organizations: [] } as never);
  });

  function serveEffective(body: Record<string, unknown>) {
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse(body));
      return Promise.resolve(makeJsonResponse(orgDetails));
    });
  }

  it('passes the partner pins when partnerDefaults lists defaults.agentVersionPins', async () => {
    serveEffective({
      locked: [],
      partnerDefaults: ['defaults.agentVersionPins'],
      effective: { defaults: { agentVersionPins: { agent: '0.120.0' } } },
    });

    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('defaults-editor');

    await waitFor(() => expect(defaultsEditorProps.at(-1)?.partnerPins).toEqual({ agent: '0.120.0' }));
  });

  it('passes the inherited enrollment values: the partner value, or the Breeze default under the cap', async () => {
    serveEffective({
      locked: ['defaults.maxEnrollmentLinkTtlMinutes'],
      partnerDefaults: ['defaults.defaultEnrollmentDeviceCount'],
      effective: { defaults: { maxEnrollmentLinkTtlMinutes: 10080, defaultEnrollmentDeviceCount: 25, defaultEnrollmentTtlMinutes: 60 } },
    });
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('defaults-editor');
    // 60 minutes is this organization's own value, so it is not the inherited one.
    await waitFor(() => expect(defaultsEditorProps.at(-1)?.inheritedEnrollment).toMatchObject({
      ttlMinutes: 10080, ttlConfigured: false, deviceCount: 25, deviceCountConfigured: true,
    }));
  });

  it("does not present the org's own pins as inherited when the partner has none", async () => {
    serveEffective({
      locked: [],
      partnerDefaults: [],
      effective: { defaults: { agentVersionPins: { agent: '0.121.0' } } },
    });

    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('defaults-editor');

    // Wait for the effective-settings response to have been applied.
    await waitFor(() => expect(defaultsEditorProps.at(-1)?.effectiveDefaults).toBeDefined());
    expect(defaultsEditorProps.at(-1)?.partnerPins).toBeUndefined();
  });
});

// #6475: the interactive AI-approval timeout card saves through the page's
// shared section save, and a failed save must surface an error the same way
// the security tab's does above.
describe('OrgSettingsPage — AI approval timeout (#6475)', () => {
  const orgDetails = {
    id: 'org-1',
    name: 'Acme Systems',
    slug: 'acme',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    settings: {
      // A pre-existing, unrelated settings key — must survive the PATCH.
      notifications: { fromAddress: 'alerts@acme.example' },
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    aiApprovalTimeoutProps.length = 0;
    window.location.hash = '#ai';
    useOrgStoreMock.mockReturnValue({ currentOrgId: 'org-1', organizations: [] } as never);
  });

  it('passes the resolved aiApprovalTimeout through to the card', async () => {
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url.endsWith('/effective-settings')) {
        return Promise.resolve(makeJsonResponse({
          locked: [],
          aiApprovalTimeout: { minutes: 30, source: 'partner', inheritedMinutes: 30, inheritedSource: 'partner' },
        }));
      }
      return Promise.resolve(makeJsonResponse(orgDetails));
    });

    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('ai-approval-timeout');

    expect(aiApprovalTimeoutProps.at(-1)).toMatchObject({
      effective: { minutes: 30, source: 'partner', inheritedMinutes: 30, inheritedSource: 'partner' },
      initialData: undefined,
    });
  });

  it('saving 30 minutes PATCHes the aiApprovals section alone', async () => {
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      if (init?.method === 'PATCH') return Promise.resolve(makeJsonResponse(orgDetails));
      return Promise.resolve(makeJsonResponse(orgDetails));
    });

    render(<OrgSettingsPage orgId="org-1" />);
    await userEvent.click(await screen.findByTestId('ai-approval-timeout'));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith(
      '/orgs/organizations/org-1/settings/aiApprovals',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ interactiveTimeoutMinutes: 30 }) }),
    ));
  });

  it('a failed save surfaces an error toast rather than failing silently', async () => {
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      if (init?.method === 'PATCH') return Promise.resolve(makeJsonResponse({ error: 'save failed' }, false, 500));
      return Promise.resolve(makeJsonResponse(orgDetails));
    });

    render(<OrgSettingsPage orgId="org-1" />);
    await userEvent.click(await screen.findByTestId('ai-approval-timeout'));

    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });
});

describe('OrgSettingsPage — archived organization (2026-08-28 pre-release sweep)', () => {
  // The API's GET returns the full row plus `archived: true` for an archived
  // org (see orgs.ts) — it does NOT 404. The PATCH does 404, via the
  // LIFECYCLE_FROZEN_ORG_STATUSES guard, so the page must go read-only on
  // its own signal rather than let the user hit that 404 on Save.
  const archivedOrgDetails = {
    id: 'org-1',
    name: 'Acme Systems',
    slug: 'acme',
    status: 'archived',
    archived: true,
    purgeAt: '2026-11-24T12:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    settings: {}
  };

  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    useOrgStoreMock.mockReturnValue({ currentOrgId: 'org-1', organizations: [] } as never);
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      return Promise.resolve(makeJsonResponse(archivedOrgDetails));
    });
  });

  it('shows an archived read-only banner with the purge date and a restore link', async () => {
    render(<OrgSettingsPage orgId="org-1" />);

    await screen.findByTestId('org-name-input');

    const banner = screen.getByTestId('org-archived-banner');
    expect(banner.textContent).toMatch(/archived/i);
    // Purge date should be rendered somewhere in the banner.
    expect(banner.textContent).toMatch(/2026/);

    const restoreLink = screen.getByTestId('org-archived-restore-link') as HTMLAnchorElement;
    expect(restoreLink.getAttribute('href')).toBe('/organizations#filter=archived');
  });

  it('blocks the Branding save before the editor writes anything (#9673)', async () => {
    window.location.hash = '#branding';
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('branding-editor');
    expect(brandingProps.at(-1)!.saveBlockedMessage).toMatch(/archived/i);
  });

  it('shows the approval security rule here too, to read only', async () => {
    window.location.hash = '#approval-security';
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('org-archived-banner');
    expect(await screen.findByTestId('approval-security-device')).toHaveTextContent(/^Not required/);
    expect(screen.queryByTestId('save-approval-security')).toBeNull();
  });

  it('disables the name and type Save controls so the page cannot 404 on save', async () => {
    render(<OrgSettingsPage orgId="org-1" />);

    await screen.findByTestId('org-name-input');

    const nameInput = screen.getByTestId('org-name-input') as HTMLInputElement;
    const nameSave = screen.getByTestId('org-name-save') as HTMLButtonElement;
    const typeSelect = screen.getByTestId('org-type-select') as HTMLSelectElement;
    const typeSave = screen.getByTestId('org-type-save') as HTMLButtonElement;

    expect(nameInput.disabled).toBe(true);
    expect(nameSave.disabled).toBe(true);
    expect(typeSelect.disabled).toBe(true);
    expect(typeSave.disabled).toBe(true);

    // No PATCH should ever be issued for an archived org.
    expect(fetchWithAuthMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
  });

  // #4166 — the same GET now also answers for an org mid-ARCHIVE drain
  // (`status: 'offboarding'`, still flagged `archived: true`). That row is
  // outside `accessibleOrgIds` exactly like a settled archived one, so every
  // PATCH from this page 404s — but the read-only gate was keyed on
  // `status === 'archived'`, which would have handed the operator a fully
  // editable form that could only fail on Save.
  describe('org mid-archive-drain', () => {
    const drainingOrgDetails = {
      ...archivedOrgDetails,
      status: 'offboarding',
      offboardingTarget: 'archive',
    };

    beforeEach(() => {
      fetchWithAuthMock.mockImplementation((url: string) => {
        if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
        return Promise.resolve(makeJsonResponse(drainingOrgDetails));
      });
    });

    it('goes read-only for a draining org too', async () => {
      render(<OrgSettingsPage orgId="org-1" />);

      await screen.findByTestId('org-name-input');

      expect((screen.getByTestId('org-name-input') as HTMLInputElement).disabled).toBe(true);
      expect((screen.getByTestId('org-name-save') as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByTestId('org-type-select') as HTMLSelectElement).disabled).toBe(true);
      expect(fetchWithAuthMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
    });

    // The banner is this page's primary explanation of what happened, and the
    // whole point of #4166 is that the operator could not tell. Claiming the
    // org "is archived" while its agents are still being uninstalled would be
    // the same lie in a different place.
    it('says the org is BEING archived, not that it already is', async () => {
      render(<OrgSettingsPage orgId="org-1" />);

      await screen.findByTestId('org-name-input');

      const banner = screen.getByTestId('org-archived-banner');
      expect(banner.textContent).toMatch(/being archived/i);
      expect(banner.textContent).toMatch(/2026/);
      expect(screen.getByTestId('org-archived-restore-link')).toBeInTheDocument();
    });
  });
});

describe('OrgSettingsPage portal tab layout', () => {
  const orgDetails = {
    id: 'org-1', name: 'Acme Systems', slug: 'acme', status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z', settings: {}
  };

  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '#portal';
    useOrgStoreMock.mockReturnValue({ currentOrgId: 'org-1', organizations: [] } as never);
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      if (url === '/orgs/organizations/org-1/portal-settings') return Promise.resolve(makeJsonResponse({ data: {} }));
      if (url === '/orgs/organizations/org-1/portal-access-policy') return Promise.resolve(makeJsonResponse({ data: makePolicyView() }));
      if (url === '/orgs/organizations/org-1/portal-access-requests?status=pending') return Promise.resolve(makeJsonResponse({ data: [], hasMore: false }));
      if (url === '/orgs/organizations/org-1/portal-users') return Promise.resolve(makeJsonResponse({ data: [] }));
      return Promise.resolve(makeJsonResponse(orgDetails));
    });
  });

  afterEach(() => { window.location.hash = ''; });

  it('still says unsaved while another card of the tab holds a draft', async () => {
    const user = userEvent.setup();
    render(<OrgSettingsPage orgId="org-1" />);
    await user.click(await screen.findByTestId('portal-dirty'));
    await user.click(await screen.findByTestId('sign-in-dirty'));
    await user.click(screen.getByTestId('sign-in-save'));
    expect(screen.getAllByText('Unsaved changes').length).toBeGreaterThan(0);
    await user.click(screen.getByTestId('portal-save'));
    expect(screen.queryByText('Unsaved changes')).toBeNull();
  });

  it.each([['#portal', 'portal-users-dirty'], ['#ai', 'data-policy-dirty']])('%s: an edit in %s is unsaved, and leaving asks first', async (hash, edit) => {
    window.location.hash = hash;
    render(<OrgSettingsPage orgId="org-1" />);
    const button = await screen.findByTestId(edit);
    expect(asksBeforeLeaving()).toBe(false);
    await userEvent.click(button);
    expect(screen.getAllByText('Unsaved changes').length).toBeGreaterThan(0);
    expect(asksBeforeLeaving()).toBe(true);
  });

  it('renders the Sign-in & registration card between the portal settings and the portal users list', async () => {
    render(<OrgSettingsPage orgId="org-1" />);
    const settings = await screen.findByTestId('org-portal-settings');
    const card = await screen.findByTestId('org-sign-in-card');
    const users = await screen.findByTestId('portal-users-editor');
    expect(settings.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card.compareDocumentPosition(users) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('OrgSettingsPage — Domains tab (portal registration W5)', () => {
  const orgDetails = {
    id: 'org-1', name: 'Acme Systems', slug: 'acme', status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z', settings: {}
  };
  const partnerClaims = { status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'p-1' } };

  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    jwtState.current = partnerClaims;
    useOrgStoreMock.mockReturnValue({ currentOrgId: 'org-1', organizations: [] } as never);
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url.endsWith('/effective-settings')) return Promise.resolve(makeJsonResponse({ locked: [] }));
      return Promise.resolve(makeJsonResponse(orgDetails));
    });
  });

  afterEach(() => {
    window.location.hash = '';
    jwtState.current = partnerClaims;
  });

  it('#domains selects the tab and mounts the Domains tab for this org', async () => {
    window.location.hash = '#domains';
    render(<OrgSettingsPage orgId="org-1" />);
    const link = await screen.findByRole('link', { name: /^domains$/i });
    expect(link.getAttribute('aria-current')).toBe('page');
    expect(await screen.findByTestId('org-domains-tab-stub')).toHaveTextContent('org-1');
  });

  it('lists Domains in the Organization group after Contacts for a system caller too', async () => {
    jwtState.current = { status: 'resolved', claims: { scope: 'system', orgId: null, partnerId: null } };
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('org-name-input');
    const contacts = screen.getByTestId('org-settings-tab-contacts');
    const domains = screen.getByTestId('org-settings-tab-domains');
    expect(contacts.compareDocumentPosition(domains) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('the tab is hidden for callers without domain governance (organization scope)', async () => {
    jwtState.current = { status: 'resolved', claims: { scope: 'organization', orgId: 'org-1', partnerId: null } };
    window.location.hash = '#domains';
    render(<OrgSettingsPage orgId="org-1" />);
    // An old #domains link lands on a notice, never a blank pane or the tab itself.
    expect(await screen.findByTestId('org-domains-partner-only')).toBeInTheDocument();
    expect(screen.queryByTestId('org-settings-tab-domains')).toBeNull();
    expect(screen.queryByTestId('org-domains-tab-stub')).toBeNull();
  });

  it.each([['partner', true], ['system', true], ['organization', false]])('Event Logs: a session of the scope %s sees the partner destination: %s', async (scope, seen) => {
    jwtState.current = { status: 'resolved', claims: { scope, orgId: 'org-1', partnerId: null } };
    window.location.hash = '#event-logs';
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('event-logs');
    expect(eventLogProps.at(-1)).toMatchObject({ canOpenPartnerSettings: seen });
  });

  it('does not mount the Domains tab while the scope is still unresolved', async () => {
    jwtState.current = { status: 'unresolved' };
    window.location.hash = '#domains';
    render(<OrgSettingsPage orgId="org-1" />);
    expect(await screen.findByTestId('org-domains-pending')).toBeInTheDocument();
    expect(screen.queryByTestId('org-domains-tab-stub')).toBeNull();
    expect(screen.queryByTestId('org-settings-tab-domains')).toBeNull();
  });
});

describe('OrgSettingsPage: saving one card keeps the drafts of the others', () => {
  let settings: Record<string, unknown>;
  let refreshFails: boolean;
  const patches = () => fetchWithAuthMock.mock.calls
    .filter(([, init]) => init?.method === 'PATCH')
    .map(([, init]) => JSON.parse(String(init!.body)));
  const reads = () => fetchWithAuthMock.mock.calls
    .filter(([url, init]) => url === '/orgs/organizations/org-1' && !init?.method).length;

  beforeEach(() => {
    vi.clearAllMocks();
    settings = { notifications: { slackWebhookUrl: 'keep' } };
    refreshFails = false;
    useOrgStoreMock.mockReturnValue({ currentOrgId: 'org-1', organizations: [] } as never);
    fetchWithAuthMock.mockImplementation(async (url, init) => {
      if (init?.method === 'PATCH') {
        // The route merges the fields into the one section it names.
        const section = /\/settings\/(\w+)$/.exec(url)?.[1];
        if (section) settings = { ...settings, [section]: { ...(settings[section] as object), ...JSON.parse(String(init.body)) } };
        return makeJsonResponse({ id: 'org-1', settings });
      }
      if (url === '/orgs/organizations/org-1') {
        if (refreshFails && reads() > 1) return makeJsonResponse({ error: 'x' }, false, 500);
        return makeJsonResponse({ id: 'org-1', name: 'Acme', type: 'customer', status: 'active', settings, createdAt: '2026-01-01' });
      }
      return makeJsonResponse({ locked: [], effective: {} });
    });
  });
  afterEach(() => { window.location.hash = ''; });
  // Long enough for a loading screen, had there been one, to come and go.
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

  it.each([
    ['a section save', 'security', 2],
    ['a card that saves itself', 'toggle-saved', 2],
  ])('%s refreshes the page without a remount', async (_name, button, expectedReads) => {
    window.location.hash = '#security';
    const user = userEvent.setup();
    render(<OrgSettingsPage orgId="org-1" />);
    await user.type(await screen.findByTestId('card-draft'), 'typed');
    await user.click(screen.getByTestId(button));
    await waitFor(() => expect(reads()).toBe(expectedReads));
    await settle();
    expect(screen.getByTestId('card-draft')).toHaveValue('typed');
  });

  it('an edit of the defaults says unsaved until they are saved', async () => {
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByDisplayValue('Acme');
    const card = () => defaultsEditorProps.at(-1) as unknown as { onDirty: () => void; onSave: (data: Record<string, unknown>) => void };
    act(() => card().onDirty());
    expect(screen.getAllByText('Unsaved changes').length).toBeGreaterThan(0);
    await act(async () => { card().onSave({ policyDefaults: {} }); });
    await waitFor(() => expect(screen.queryByText('Unsaved changes')).toBeNull());
    expect(patches()[0]).toEqual({ policyDefaults: {} });
  });

  it('saving the name keeps the chosen, unsaved type, and the other way round', async () => {
    const user = userEvent.setup();
    render(<OrgSettingsPage orgId="org-1" />);
    const name = await screen.findByDisplayValue('Acme');
    const type = screen.getAllByRole('combobox').find((el) => (el as HTMLSelectElement).value === 'customer')! as HTMLSelectElement;
    const other = [...type.options].find((o) => o.value !== 'customer')!.value;
    await user.selectOptions(type, other);
    await user.clear(name);
    await user.type(name, 'Acme Two{Enter}');
    await waitFor(() => expect(reads()).toBe(2));
    await settle();
    expect(screen.getAllByRole('combobox').some((el) => (el as HTMLSelectElement).value === other)).toBe(true);
  });

  const openTab = (tab: string) => act(async () => {
    window.location.hash = `#${tab}`;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  const SECURITY = { allowedMethods: { totp: false, sms: false } };

  const sectionUrls = () => fetchWithAuthMock.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([url]) => url);
  /** Holds the next PATCH until the returned function is called. */
  const holdPatch = () => {
    const base = fetchWithAuthMock.getMockImplementation()!;
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    fetchWithAuthMock.mockImplementation(async (url, init) => {
      if (init?.method === 'PATCH' && patches().length === 1) await held;
      return base(url, init);
    });
    return () => release();
  };
  const unsaved = () => screen.queryAllByText('Unsaved changes').length > 0;

  it('shows the stored section after a save, also when the refresh after it failed', async () => {
    window.location.hash = '#security';
    const user = userEvent.setup();
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('security');
    // Stored by another person since the page was opened.
    settings = { ...settings, security: { minLength: 20 } };
    refreshFails = true;
    await user.click(screen.getByTestId('security'));
    await waitFor(() => expect(securityProps.at(-1)!.security).toEqual({ minLength: 20, ...SECURITY }));
    expect(patches()).toEqual([SECURITY]);
  });

  it('a second section save waits for the first, and each sends its own section', async () => {
    window.location.hash = '#security';
    const user = userEvent.setup();
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('security');
    const release = holdPatch();
    await user.click(screen.getByTestId('security'));
    await waitFor(() => expect(patches()).toHaveLength(1));
    await openTab('ai');
    await user.click(screen.getByTestId('org-settings-leave-tab-confirm'));
    await user.click(await screen.findByTestId('ai-approval-timeout'));
    await settle();
    expect(patches()).toHaveLength(1);
    release();
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect(sectionUrls()).toEqual(['/orgs/organizations/org-1/settings/security', '/orgs/organizations/org-1/settings/aiApprovals']);
    expect(patches()).toEqual([SECURITY, { interactiveTimeoutMinutes: 30 }]);
  });

  it('the AI feature switches go through the same save', async () => {
    window.location.hash = '#ai';
    settings = { ml: { anomalies: { enabled: false, create_alerts: true } } };
    const user = userEvent.setup();
    render(<OrgSettingsPage orgId="org-1" />);
    await user.selectOptions(await screen.findByTestId('org-ml-anomalies-enabled'), 'on');
    await waitFor(() => expect(patches()).toEqual([{ anomalies: { enabled: true } }]));
    expect(sectionUrls()).toEqual(['/orgs/organizations/org-1/settings/ml']);
  });

  it('an edit typed while a section save runs stays unsaved', async () => {
    window.location.hash = '#security';
    const user = userEvent.setup();
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('security');
    const release = holdPatch();
    await user.click(screen.getByTestId('security'));
    await waitFor(() => expect(patches()).toHaveLength(1));
    act(() => (securityProps.at(-1)!.onDirty as () => void)());
    release();
    await waitFor(() => expect(reads()).toBe(2));
    await settle();
    expect(unsaved()).toBe(true);

    await user.click(screen.getByTestId('security'));
    await waitFor(() => expect(unsaved()).toBe(false));
  });

  it('an edit typed while a card saves itself stays unsaved', async () => {
    window.location.hash = '#event-logs';
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('event-logs');
    const card = () => eventLogProps.at(-1) as unknown as Record<'onDirty' | 'onSaving' | 'onSaved', () => void>;
    act(() => { card().onDirty(); card().onSaving(); card().onDirty(); });
    await act(async () => { card().onSaved(); });
    await settle();
    expect(unsaved()).toBe(true);
    act(() => card().onSaving());
    await act(async () => { card().onSaved(); });
    await waitFor(() => expect(unsaved()).toBe(false));
  });

  it('the certificate policy and the rest of the security tab are unsaved each by itself', async () => {
    window.location.hash = '#security';
    const user = userEvent.setup();
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('security');
    const card = () => securityProps.at(-1) as unknown as Record<'onMtlsDirty' | 'onMtlsSaving' | 'onMtlsSaved', () => void>;
    act(() => card().onMtlsDirty());
    await user.click(screen.getByTestId('security'));
    await waitFor(() => expect(reads()).toBe(2));
    await settle();
    expect(unsaved()).toBe(true);
    act(() => card().onMtlsSaving());
    await act(async () => { card().onMtlsSaved(); });
    await waitFor(() => expect(unsaved()).toBe(false));
  });

  it('a save in which nothing is left to send makes no request and leaves nothing unsaved', async () => {
    window.location.hash = '#security';
    render(<OrgSettingsPage orgId="org-1" />);
    await screen.findByTestId('security');
    const card = () => securityProps.at(-1) as unknown as { onDirty: () => void; onSave: (changes: object) => Promise<boolean> };
    act(() => card().onDirty());
    expect(unsaved()).toBe(true);
    let stored: boolean | undefined;
    await act(async () => { stored = await card().onSave({}); });
    expect(stored).toBe(true);
    expect(patches()).toEqual([]);
    expect(unsaved()).toBe(false);
  });

  describe('leaving with unsaved edits', () => {
    const confirm = vi.fn(() => false);
    beforeEach(() => {
      confirm.mockReset().mockReturnValue(false);
      vi.spyOn(window, 'confirm').mockImplementation(confirm);
    });
    afterEach(() => { vi.mocked(window.confirm).mockRestore(); });
    const leave = () => {
      const nav = new Event('astro:before-preparation', { cancelable: true });
      act(() => { document.dispatchEvent(nav); });
      return nav;
    };
    const security = () => securityProps.at(-1) as unknown as { onDirty: (dirty?: boolean) => void; onSave: (changes: object) => Promise<boolean> };
    const openSecurity = async () => {
      window.location.hash = '#security';
      render(<OrgSettingsPage orgId="org-1" />);
      await screen.findByTestId('security');
    };

    it('asks before another page while a card is unsaved, and stays when refused', async () => {
      await openSecurity();
      leave();
      expect(confirm).not.toHaveBeenCalled();
      act(() => security().onDirty());
      expect(leave().defaultPrevented).toBe(true);
      expect(confirm).toHaveBeenCalledTimes(1);
    });

    it('does not ask once the card reports that its values are the stored ones again', async () => {
      await openSecurity();
      act(() => { security().onDirty(); security().onDirty(true); });
      expect(unsaved()).toBe(true);
      act(() => { security().onDirty(); security().onDirty(false); });
      expect(unsaved()).toBe(false);
      expect(leave().defaultPrevented).toBe(false);
      expect(confirm).not.toHaveBeenCalled();
    });

    it('a save does not clear a card that still reports unsaved values', async () => {
      await openSecurity();
      act(() => security().onDirty(true));
      await act(async () => { await security().onSave({ minLength: 16 }); });
      expect(unsaved()).toBe(true);
      act(() => security().onDirty(false));
      expect(unsaved()).toBe(false);
    });

    it('asks for a typed name, not for one that was put back', async () => {
      render(<OrgSettingsPage orgId="org-1" />);
      const name = await screen.findByDisplayValue('Acme');
      fireEvent.change(name, { target: { value: 'Acme Two' } });
      expect(leave().defaultPrevented).toBe(true);
      fireEvent.change(name, { target: { value: 'Acme' } });
      expect(leave().defaultPrevented).toBe(false);
      expect(confirm).toHaveBeenCalledTimes(1);
    });

    it('asks in the page when the hash changes the tab, and keeps tab and address until confirmed', async () => {
      const user = userEvent.setup();
      await openSecurity();
      act(() => security().onDirty(true));
      await openTab('ai');
      expect(confirm).not.toHaveBeenCalled();
      expect(screen.getByTestId('org-settings-leave-tab-dialog')).toHaveTextContent('unsaved changes');
      expect(window.location.hash).toBe('#security');
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.getByTestId('security')).toBeInTheDocument();
      expect(unsaved()).toBe(true);
      await openTab('ai');
      await user.click(screen.getByTestId('org-settings-leave-tab-confirm'));
      expect(await screen.findByTestId('ai-approval-timeout')).toBeInTheDocument();
      await settle();
      expect(window.location.hash).toBe('#ai');
      expect(unsaved()).toBe(false);
      expect(screen.queryByTestId('org-settings-leave-tab-dialog')).not.toBeInTheDocument();
    });
  });
});
