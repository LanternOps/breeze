import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

// #12601: the owner-scope fieldset depends on JWT claims, which only exist in
// the browser. The first render must therefore match the server's (claims-less)
// output, and the partner-only UI may appear only after mount.
vi.mock('@/lib/authScope', async () => {
  const actual = await vi.importActual<typeof import('@/lib/authScope')>('@/lib/authScope');
  return { ...actual, getJwtClaims: () => ({ scope: 'partner', partnerId: 'p-1', orgId: null }) };
});
vi.mock('../../stores/orgStore', () => {
  const state = {
    currentOrgId: 'org-2',
    allOrgs: false,
    error: null,
    organizationsLoaded: true,
    organizations: [{ id: 'org-2', name: 'Globex' }],
  };
  return { useOrgStore: (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state) };
});
vi.mock('./AutomationForm', () => ({
  default: ({ showOwnerScope }: { showOwnerScope?: boolean }) => (
    <div data-testid="fake-form" data-owner-scope={String(!!showOwnerScope)} />
  ),
}));

import AutomationEditPage from './AutomationEditPage';
import { fetchWithAuth } from '../../stores/auth';

beforeEach(() => {
  vi.mocked(fetchWithAuth).mockImplementation(() =>
    Promise.resolve({ ok: true, status: 200, json: async () => ({ data: [] }) } as unknown as Response),
  );
});

describe('AutomationEditPage create — hydration safety (#12601)', () => {
  it('first render (what the server sends) omits the partner-only owner scope', () => {
    const html = renderToString(<AutomationEditPage isNew />);
    expect(html).toContain('data-owner-scope="false"');
  });

  it('shows the owner scope for a partner-level user once mounted', async () => {
    render(<AutomationEditPage isNew />);
    expect((await screen.findByTestId('fake-form')).getAttribute('data-owner-scope')).toBe('true');
  });
});
