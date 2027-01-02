import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { i18n } from '../../lib/i18n';

vi.mock('../../lib/authScope', () => ({
  getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: 'partner-1' }),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'partner-1' } }),
}));
// Stands for the item editor, which the tab opens and which reports what is not saved.
vi.mock('./CatalogItemsTab', async () => {
  const { useState } = await import('react');
  const { useUnsavedForm } = await import('./unsavedForms');
  return {
    default: function Stub() {
      const [text, setText] = useState('');
      useUnsavedForm(text !== '');
      return <input data-testid="stub-item-name" value={text} onChange={(e) => setText(e.target.value)} />;
    },
  };
});
const fetchMock = vi.fn();
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth: (...args: unknown[]) => fetchMock(...args),
}));

beforeEachSetup();
function beforeEachSetup() {
  fetchMock.mockResolvedValue({
    ok: true,
    json: async () => ({ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, defaultMarkupPercent: null, autoTaxHardware: true, catalogAiStyle: null }),
  });
}

import CatalogSettingsPage from './CatalogSettingsPage';
import { asksBeforeLeaving } from './unsavedFormsFixture';

function renderPage() {
  return render(<I18nextProvider i18n={i18n}><CatalogSettingsPage /></I18nextProvider>);
}

it('mounts CatalogDefaultsCard above the item list for a partner-scoped user (M4)', async () => {
  renderPage();
  expect(await screen.findByTestId('catalog-defaults-card')).toBeInTheDocument();
  expect(screen.getByTestId('catalog-settings-page')).toBeInTheDocument();
});

it('links to Distributors under Integrations', () => {
  renderPage();
  expect(screen.getByTestId('catalog-distributors-link')).toHaveAttribute('href', '/integrations#distributors');
});

describe('CatalogSettingsPage: leaving the page', () => {
  it('asks while a default is changed, also after a failed save, and not once it is put back or saved', async () => {
    renderPage();
    const style = await screen.findByTestId('catalog-defaults-ai-style');
    expect(asksBeforeLeaving()).toBe(false);
    fireEvent.change(style, { target: { value: 'Short sentences' } });
    expect(asksBeforeLeaving()).toBe(true);
    fireEvent.change(style, { target: { value: '' } });
    expect(asksBeforeLeaving()).toBe(false);

    fireEvent.change(style, { target: { value: 'Short sentences' } });
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: 'x' }) });
    fireEvent.click(screen.getByTestId('catalog-defaults-save'));
    await waitFor(() => expect(screen.getByTestId('catalog-defaults-save')).toBeEnabled());
    expect(asksBeforeLeaving()).toBe(true);

    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) }).mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => ({ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, defaultMarkupPercent: null, autoTaxHardware: true, catalogAiStyle: 'Short sentences' }),
    });
    fireEvent.click(screen.getByTestId('catalog-defaults-save'));
    await waitFor(() => expect(asksBeforeLeaving()).toBe(false));
    expect(await screen.findByTestId('catalog-defaults-ai-style')).toHaveValue('Short sentences');
  });

  it('asks while an item is being edited', async () => {
    renderPage();
    await screen.findByTestId('catalog-defaults-card');
    fireEvent.change(screen.getByTestId('stub-item-name'), { target: { value: 'Laptop' } });
    expect(asksBeforeLeaving()).toBe(true);
  });
});
