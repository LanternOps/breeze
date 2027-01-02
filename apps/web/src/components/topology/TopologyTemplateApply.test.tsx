import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import TopologyTemplateApply from './TopologyTemplateApply';
import { NODE, SITE } from './topologyFixtures';
import { useOrgStore } from '../../stores/orgStore';
import { topologyTemplateApplicationSchema } from '@breeze/shared/validators/topologyConfiguration';
import { i18n, loadLocale } from '../../lib/i18n';
vi.mock('../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
beforeEach(() => { vi.mocked(fetchWithAuth).mockReset(); useOrgStore.setState({ sites: [] }); });
afterEach(cleanup);
const request = { partnerVersionId: null, orgVersionId: null, sites: [{ siteId: SITE, expectedBindingRevision: '1', enableRecurring: false }] };
it('preview is review-only and does not enable monitoring or apply a template', async () => {
  vi.mocked(fetchWithAuth).mockResolvedValue(new Response(JSON.stringify({ token: 'opaque', expiresAt: new Date(Date.now() + 600000).toISOString(), sites: [{ siteId: SITE, expectedBindingRevision: '1', effects: [], errors: [] }] })));
  render(<TopologyTemplateApply request={request} canApply onComplete={() => {}} />);
  fireEvent.click(screen.getByTestId('topology-template-preview'));
  expect(await screen.findByTestId('topology-template-diff')).toBeVisible();
  expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  expect(vi.mocked(fetchWithAuth).mock.calls[0][0]).toBe('/topology/template-applications/preview');
  expect(screen.getByTestId('topology-enable-recurring')).toBeDisabled();
});
it('recurring monitoring available: no "not available" copy and no disabled enable button', () => {
  render(<TopologyTemplateApply request={request} canApply recurringAvailable onComplete={() => {}} />);
  expect(screen.getByTestId('topology-recurring-capability')).toHaveTextContent(/available for this site/i);
  expect(screen.getByTestId('topology-recurring-capability')).not.toHaveTextContent(/not available/i);
  expect(screen.queryByTestId('topology-enable-recurring')).toBeNull();
});
it('recurring monitoring unavailable: says so and shows the disabled button', () => {
  render(<TopologyTemplateApply request={request} canApply onComplete={() => {}} />);
  expect(screen.getByTestId('topology-recurring-capability')).toHaveTextContent(/not available/i);
  expect(screen.getByTestId('topology-enable-recurring')).toBeDisabled();
});
it('an expired preview disables apply', async () => {
  vi.mocked(fetchWithAuth).mockResolvedValue(new Response(JSON.stringify({ token: 'opaque', expiresAt: '2020-01-01T00:00:00Z', sites: [] })));
  render(<TopologyTemplateApply request={request} canApply onComplete={() => {}} />);
  fireEvent.click(screen.getByTestId('topology-template-preview'));
  expect(await screen.findByTestId('topology-template-apply')).toBeDisabled();
});
it('the preview and the result name each site, and one without a name by its short id', async () => {
  useOrgStore.setState({ sites: [{ id: SITE, name: 'Head office' }] as never });
  const site = (siteId: string, expectedBindingRevision: string) => ({ siteId, expectedBindingRevision, effects: [], errors: [] });
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => new Response(JSON.stringify(String(url).endsWith('/preview')
    ? { token: 'opaque', expiresAt: new Date(Date.now() + 600000).toISOString(), sites: [site(SITE, '4'), site(NODE, '7')] }
    : { id: NODE, state: 'completed', sites: [{ siteId: SITE, state: 'applied', code: null, settingsRevision: '5' }, { siteId: NODE, state: 'failed', code: 'conflict', settingsRevision: null }] })));
  render(<TopologyTemplateApply request={request} canApply onComplete={() => {}} />);
  fireEvent.click(screen.getByTestId('topology-template-preview'));
  const diff = await screen.findByTestId('topology-template-diff');
  expect(diff).toHaveTextContent('Site: Head office · Revision: 4');
  expect(diff).toHaveTextContent('Site 22222222 · Revision: 7');
  fireEvent.click(screen.getByTestId('topology-template-apply'));
  const result = await screen.findByTestId('topology-template-status');
  expect(result).toHaveTextContent('Head office: Applied');
  expect(result).toHaveTextContent('Site 22222222: Failed · conflict');
  for (const part of [diff, result]) expect(part).not.toHaveTextContent(/-1111-|-2222-/);
});
const applied = async (state: string, siteState: string) => {
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => new Response(JSON.stringify(String(url).endsWith('/preview')
    ? { token: 'opaque', expiresAt: new Date(Date.now() + 600000).toISOString(), sites: [] }
    : { id: NODE, state, sites: [{ siteId: SITE, state: siteState, code: null, settingsRevision: null }] })));
  render(<TopologyTemplateApply request={request} canApply onComplete={() => {}} />);
  fireEvent.click(screen.getByTestId('topology-template-preview'));
  fireEvent.click(await screen.findByTestId('topology-template-apply'));
  return [...(await screen.findByTestId('topology-template-status')).children].map((line) => line.textContent);
};
it.each(['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'])('says every state in words of the language: %s', async (locale) => {
  await loadLocale(locale as never); await i18n.changeLanguage(locale);
  try {
    const states = topologyTemplateApplicationSchema.shape.state.options, siteStates = topologyTemplateApplicationSchema.shape.sites.element.shape.state.options;
    for (const [state, siteState] of [...states.map((s) => [s, 'applied'] as const), ...siteStates.map((s) => ['completed', s] as const)]) {
      const [line, siteLine] = await applied(state, siteState);
      expect(line).toMatch(/^\p{Lu}/u); expect(line).not.toContain('pplicationState');
      expect(siteLine).toMatch(/: \p{Lu}[^.]*$/u);
      cleanup();
    }
    if (locale === 'de-DE') expect(await applied('completed', 'applied')).toEqual(['Abgeschlossen', expect.stringMatching(/: Angewendet$/)]);
  } finally { await i18n.changeLanguage('en'); }
});
it('shows a state that it does not know as it is', async () => {
  const parse = vi.spyOn(topologyTemplateApplicationSchema, 'parse').mockImplementation((value) => value as never);
  try { expect(await applied('paused_by_server', 'deferred')).toEqual(['paused_by_server', expect.stringMatching(/: deferred$/)]); } finally { parse.mockRestore(); }
});
