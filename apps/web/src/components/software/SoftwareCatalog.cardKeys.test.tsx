import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SoftwareCatalog from './SoftwareCatalog';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  waitForPendingRefresh: async () => {},
  useAuthStore: Object.assign((selector: (s: unknown) => unknown) => selector({ tokens: null }), { getState: () => ({ tokens: null }), subscribe: () => () => {} }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./DeploymentWizard', () => ({
  default: ({ initialCatalogId }: { initialCatalogId?: string }) => <div data-testid="wizard">{initialCatalogId}</div>,
}));
vi.mock('./SoftwareVersionManager', () => ({ default: () => null }));
vi.mock('../../hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }),
}));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

const ITEM = { id: 'cat-1', orgId: 'org-1', name: 'TestApp', vendor: 'Acme', category: 'utility', description: 'A test package' };
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });

const findCard = () => screen.findByTestId('catalog-card-cat-1');
const packageAddress = () => window.location.hash.includes('package=');

describe('the keys of a software card', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/software');
    useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false } as never);
    vi.mocked(fetchWithAuth).mockImplementation(async (url) =>
      json(String(url).startsWith('/software/catalog?') ? { data: [ITEM], pagination: { total: 1 }, categories: ['utility'] } : { data: null }));
  });

  // Every button of the card, whatever they are: none opens the record as well.
  it.each(['{Enter}', ' '])('a button in the card does its own work only (%j)', async (key) => {
    const user = userEvent.setup();
    const first = render(<SoftwareCatalog />);
    const names = within(await findCard()).getAllByRole('button').map((button) => button.textContent!);
    first.unmount();
    expect(names).toEqual(['Edit', 'Deploy']);

    for (const name of names) {
      const view = render(<SoftwareCatalog />);
      const card = await findCard();
      card.focus();
      for (const _step of names.slice(0, names.indexOf(name) + 1)) await user.tab();
      expect(document.activeElement).toHaveTextContent(name);
      await user.keyboard(key);
      expect(await screen.findByTestId(name === 'Edit' ? 'edit-package-dialog' : 'wizard')).toBeInTheDocument();
      expect(screen.queryByRole('dialog', { name: 'TestApp' })).toBeNull();
      expect(packageAddress()).toBe(false);
      view.unmount();
    }
  });

  it.each(['{Enter}', ' '])('the card itself opens the record (%j)', async (key) => {
    const user = userEvent.setup();
    render(<SoftwareCatalog />);
    (await findCard()).focus();
    await user.keyboard(key);
    expect(await screen.findByRole('dialog', { name: 'TestApp' })).toBeInTheDocument();
    expect(screen.queryByTestId('wizard')).toBeNull();
    expect(packageAddress()).toBe(true);
  });

  it('Space on the card does not scroll the page', async () => {
    render(<SoftwareCatalog />);
    expect(fireEvent.keyDown(await findCard(), { key: ' ' })).toBe(false);
  });
});
