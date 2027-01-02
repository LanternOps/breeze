import { applyLocale } from '@/lib/i18n';
import type { SupportedLocale } from '@breeze/shared';
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceManagementTab from './DeviceManagementTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown): Response =>
  ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const postureResponse = (identity: Record<string, unknown>) => ({
  deviceId: 'dev-1',
  hostname: 'host-1',
  collected: true,
  posture: {
    collectedAt: '2026-09-12T10:00:00.000Z',
    scanDurationMs: 120,
    categories: {},
    identity: {
      joinType: 'none',
      azureAdJoined: false,
      domainJoined: false,
      workplaceJoined: false,
      ...identity,
    },
  },
});

describe('DeviceManagementTab identity card', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not claim "Not Joined" when the platform never checked (#5626)', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse(postureResponse({ source: 'unsupported' })),
    );

    render(<DeviceManagementTab deviceId="dev-1" />);

    await waitFor(() => {
      expect(screen.getByTestId('identity-join-type')).toBeTruthy();
    });

    // The headline must not assert a negative result the agent never checked.
    expect(screen.getByTestId('identity-join-type').textContent).not.toContain(
      'Not Joined',
    );
    expect(screen.getByTestId('identity-detection-unsupported')).toBeTruthy();

    // The three join flags are unknown, not false.
    for (const testId of [
      'identity-flag-azureAdJoined',
      'identity-flag-domainJoined',
      'identity-flag-workplaceJoined',
    ]) {
      expect(screen.getByTestId(testId).textContent).toContain('Unknown');
    }
  });

  it('still reports a genuine negative result as "Not Joined"', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse(postureResponse({ source: 'dsregcmd' })),
    );

    render(<DeviceManagementTab deviceId="dev-1" />);

    await waitFor(() => {
      expect(screen.getByTestId('identity-join-type')).toBeTruthy();
    });

    expect(screen.getByTestId('identity-join-type').textContent).toContain(
      'Not Joined',
    );
    expect(screen.queryByTestId('identity-detection-unsupported')).toBeNull();
    expect(
      screen.getByTestId('identity-flag-azureAdJoined').textContent,
    ).not.toContain('Unknown');
  });

  it('keeps flags Unknown even if a stray true arrives with an unsupported source', async () => {
    // Defence in depth: the stub reports all-false today, but the source
    // sentinel — not the flag values — is what decides the rendering.
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse(
        postureResponse({ source: 'unsupported', azureAdJoined: true }),
      ),
    );

    render(<DeviceManagementTab deviceId="dev-1" />);

    await waitFor(() => {
      expect(screen.getByTestId('identity-flag-azureAdJoined')).toBeTruthy();
    });

    const flag = screen.getByTestId('identity-flag-azureAdJoined');
    expect(flag.textContent).toContain('Unknown');
    // No confirmed-join styling on a value that was never checked.
    expect(flag.querySelector('.text-success-ink')).toBeNull();
  });

  it('falls back to the raw join type when the agent reports an unknown one', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse(
        postureResponse({ joinType: 'some_future_join', source: 'dsregcmd' }),
      ),
    );

    render(<DeviceManagementTab deviceId="dev-1" />);

    await waitFor(() => {
      expect(screen.getByTestId('identity-join-type')).toBeTruthy();
    });

    const headline = screen.getByTestId('identity-join-type').textContent;
    expect(headline).toContain('some_future_join');
    expect(headline).not.toContain('undefined');
  });

  it('renders a real join result unchanged', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse(
        postureResponse({
          joinType: 'azure_ad',
          azureAdJoined: true,
          source: 'dsregcmd',
          tenantId: 'tenant-abc',
        }),
      ),
    );

    render(<DeviceManagementTab deviceId="dev-1" />);

    await waitFor(() => {
      expect(screen.getByTestId('identity-join-type')).toBeTruthy();
    });

    expect(screen.getByTestId('identity-join-type').textContent).toContain(
      'Azure AD',
    );
    expect(screen.queryByTestId('identity-detection-unsupported')).toBeNull();
  });
});

it('names the categories in the language that is applied after they were drawn', async () => {
  const answer = postureResponse({ source: 'unsupported' });
  fetchWithAuthMock.mockResolvedValue(makeJsonResponse({
    ...answer,
    posture: { ...answer.posture, categories: { remoteAccess: [{ name: 'Example Remote', status: 'active' }], backup: [{ name: 'Example Backup', status: 'active' }] } },
  }));
  render(<DeviceManagementTab deviceId="dev-1" />);
  expect(await screen.findByRole('heading', { name: 'Remote Access' })).toBeInTheDocument();
  try {
    await act(async () => { await applyLocale('de-DE'); });
    expect(screen.getByRole('heading', { name: 'Fernzugriff' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Remote Access' })).toBeNull();
  } finally { await act(() => applyLocale('en')); }
});

describe('the sentence about the detected tools (#14905)', () => {
  const tool = (name: string) => ({ name, version: null, status: 'active' });
  const withTools = (categories: Record<string, unknown>) => {
    const answer = postureResponse({ source: 'registry' });
    return { ...answer, posture: { ...answer.posture, categories } };
  };
  const four = { rmm: [tool('A'), tool('B')], mdm: [tool('C')], siem: [tool('D')], remoteAccess: [] };

  it.each<[SupportedLocale, string, string]>([
    ['en', '4 tools detected · Categories: 3', '1 tool detected · Categories: 1'],
    ['de-DE', '4 Werkzeuge erkannt · Kategorien: 3', '1 Werkzeug erkannt · Kategorien: 1'],
    ['es-419', '4 herramientas detectadas · Categorías: 3', '1 herramienta detectada · Categorías: 1'],
    ['fr-FR', '4 outils détectés · Catégories : 3', '1 outil détecté · Catégories : 1'],
    ['fr-CA', '4 outils détectés · Catégories : 3', '1 outil détecté · Catégories : 1'],
    ['it-IT', '4 strumenti rilevati · Categorie: 3', '1 strumento rilevato · Categorie: 1'],
    ['pt-BR', '4 ferramentas detectadas · Categorias: 3', '1 ferramenta detectada · Categorias: 1'],
    ['tr-TR', '4 araç algılandı · Kategoriler: 3', '1 araç algılandı · Kategoriler: 1'],
  ])('is one sentence in %s, for several and for one', async (locale, several, one) => {
    await act(async () => { await applyLocale(locale); });
    try {
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse(withTools(four)));
      const { unmount } = render(<DeviceManagementTab deviceId="dev-1" />);
      expect(await screen.findByTestId('management-tools-summary')).toHaveTextContent(several);
      unmount();
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse(withTools({ rmm: [tool('A')] })));
      render(<DeviceManagementTab deviceId="dev-1" />);
      expect(await screen.findByTestId('management-tools-summary')).toHaveTextContent(one);
    } finally {
      await act(async () => { await applyLocale('en'); });
    }
  });
});
