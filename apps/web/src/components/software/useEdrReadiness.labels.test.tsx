import { applyLocale } from '@/lib/i18n';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEdrReadiness } from './useEdrReadiness';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: null }) }));
const fetchMock = vi.mocked(fetchWithAuth);

const jsonResponse = (payload: unknown): Response =>
  ({ ok: true, status: 200, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

function LabelProbe({ versions }: { versions: number }) {
  const r = useEdrReadiness(['sentinelone'], { s1VersionCount: versions }).sentinelone;
  return (
    <span data-testid="label">
      {r.checks.find((c) => c.key === 'installerUploaded')?.label}
    </span>
  );
}

describe('SentinelOne installer readiness check label', () => {
  beforeEach(() => fetchMock.mockReset());

  it('words the pending step as a to-do, not as done', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: { isActive: true } }));
    render(<LabelProbe versions={0} />);
    await waitFor(() =>
      expect(screen.getByTestId('label')).toHaveTextContent('Upload the installer'),
    );
  });

  it('keeps "Installer uploaded" once a version exists', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: { isActive: true } }));
    render(<LabelProbe versions={1} />);
    await waitFor(() =>
      expect(screen.getByTestId('label')).toHaveTextContent('Installer uploaded'),
    );
  });
});

describe('the steps in another language', () => {
  const Steps = ({ provider }: { provider: 'huntress' | 'sentinelone' }) => (
    <ul data-testid="steps">{useEdrReadiness([provider])[provider].checks.map((c) => <li key={c.key}>{c.label}: {c.detail ?? '-'}</li>)}</ul>
  );
  const huntress = (mapped: number) => fetchMock.mockImplementation(async (url) => jsonResponse(
    String(url).includes('organizations')
      ? { data: Array.from({ length: mapped }, (_, i) => ({ mappedOrgId: `org-${i}` })) }
      : { data: { isActive: true, hasAccountKey: false } },
  ));
  beforeEach(() => fetchMock.mockReset());
  afterEach(async () => { await act(() => applyLocale('en')); });

  it('follow a language that is applied after the answer came, without a second request', async () => {
    huntress(2);
    render(<Steps provider="huntress" />);
    await waitFor(() => expect(screen.getByTestId('steps')).toHaveTextContent('Organizations mapped: 2 orgs mapped'));
    const asked = fetchMock.mock.calls.length;
    await act(async () => { await applyLocale('de-DE'); });
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Integration verbunden: -',
      'Kontoschlüssel konfiguriert: Fügen Sie Ihren Huntress-Kontoschlüssel unter „Integrationen“ hinzu',
      'Organisationen zugeordnet: 2 Organisationen zugeordnet',
    ]);
    expect(fetchMock.mock.calls).toHaveLength(asked);
  });

  it.each([[0, '0 orgs mapped'], [1, '1 org mapped']])('count %i as "%s"', async (mapped, text) => {
    huntress(mapped);
    render(<Steps provider="huntress" />);
    await waitFor(() => expect(screen.getByTestId('steps')).toHaveTextContent(text));
  });

  it('name the installer and the site token of SentinelOne', async () => {
    await applyLocale('de-DE');
    fetchMock.mockResolvedValue(jsonResponse({ data: { isActive: true, hasSiteToken: false } }));
    render(<Steps provider="sentinelone" />);
    await waitFor(() => expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Integration verbunden: -',
      'Installationsprogramm hochladen: Laden Sie das SentinelOne-Installationsprogramm hoch (Registerkarte „Versionen“)',
      'Site-Token konfiguriert: Verbinden Sie SentinelOne, damit das Site-Token synchronisiert wird',
    ]));
  });
});
