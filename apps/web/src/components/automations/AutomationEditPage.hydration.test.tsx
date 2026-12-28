import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

// #12601: the owner-scope fieldset depends on JWT claims, which only exist in
// the browser. The first render must therefore match the server's (claims-less)
// output, and the partner-only UI may appear only after mount.
const { claims, orgState } = vi.hoisted(() => ({
  claims: {
    current: { scope: 'partner', partnerId: 'p-1', orgId: null } as {
      scope: 'partner' | 'organization';
      partnerId: string | null;
      orgId: string | null;
    },
  },
  orgState: {
    current: {
      currentOrgId: null as string | null,
      allOrgs: true,
      error: null,
      organizationsLoaded: true,
      organizations: [{ id: 'org-2', name: 'Globex' }],
    },
  },
}));
vi.mock('@/lib/authScope', async () => {
  const actual = await vi.importActual<typeof import('@/lib/authScope')>('@/lib/authScope');
  return { ...actual, getJwtClaims: () => claims.current, useJwtClaims: () => ({ status: 'resolved', claims: claims.current }) };
});
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector?: (s: typeof orgState.current) => unknown) =>
    selector ? selector(orgState.current) : orgState.current,
}));
vi.mock('./AutomationForm', () => ({
  default: ({
    showOwnerScope,
    defaultValues,
  }: {
    showOwnerScope?: boolean;
    defaultValues?: { ownerScope?: string };
  }) => (
    <div
      data-testid="fake-form"
      data-owner-scope={String(!!showOwnerScope)}
      data-default-owner={defaultValues?.ownerScope}
    />
  ),
}));

import AutomationEditPage from './AutomationEditPage';
import { fetchWithAuth } from '../../stores/auth';

beforeEach(() => {
  claims.current = { scope: 'partner', partnerId: 'p-1', orgId: null };
  vi.mocked(fetchWithAuth).mockImplementation(() =>
    Promise.resolve({ ok: true, status: 200, json: async () => ({ data: [] }) } as unknown as Response),
  );
});

describe('AutomationEditPage create — hydration safety (#12601)', () => {
  it('first render (what the server sends) omits the partner-only owner scope', () => {
    const html = renderToString(<AutomationEditPage isNew />);
    expect(html).toContain('data-owner-scope="false"');
    // partner-wide default narrows the target modes in the real form, so it must
    // also match the server's (organization) value on first render.
    expect(html).toContain('data-default-owner="organization"');
  });

  it('shows the owner scope for a partner-level user once mounted', async () => {
    render(<AutomationEditPage isNew />);
    const form = await screen.findByTestId('fake-form');
    expect(form.getAttribute('data-owner-scope')).toBe('true');
    expect(form.getAttribute('data-default-owner')).toBe('partner');
  });

  it('never shows the owner scope to an org-scope user', async () => {
    claims.current = { scope: 'organization', partnerId: null, orgId: 'org-2' };
    render(<AutomationEditPage isNew />);
    const form = await screen.findByTestId('fake-form');
    expect(form.getAttribute('data-owner-scope')).toBe('false');
    expect(form.getAttribute('data-default-owner')).toBe('organization');
  });
});
