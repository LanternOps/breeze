import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import BackupTab, { buildInlineSettings, inflateSettings } from './BackupTab';
import { FeatureDirtyReporterContext, FeatureReadOnlyContext } from './featureEditing';
import { fetchWithAuth } from '../../../stores/auth';
import { resetHypervCheckpointAvailabilityCache } from '../../../hooks/useHypervCheckpointAvailability';
import { BACKUP_APP_CACHE_EXCLUSIONS, BACKUP_APP_CACHE_EXCLUSION_GROUPS } from '@breeze/shared';
import { i18n, loadLocale } from '@/lib/i18n';

const saveMock = vi.fn();
const removeMock = vi.fn();
const clearErrorMock = vi.fn();

vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));

vi.mock('./useFeatureLink', () => ({
  useFeatureLink: () => ({
    save: saveMock,
    remove: removeMock,
    saving: false,
    error: undefined,
    clearError: clearErrorMock,
  }),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const baseConfig = {
  id: 'config-1',
  name: 'Primary S3',
  provider: 's3',
  enabled: true,
  details: {
    bucket: 'backups',
    region: 'us-east-1',
  },
  providerCapabilities: null,
  createdAt: '2026-03-31T00:00:00Z',
  updatedAt: '2026-03-31T00:00:00Z',
};

const baseLink = {
  id: 'link-1',
  featureType: 'backup' as const,
  featurePolicyId: 'config-1',
  inlineSettings: {
    backupMode: 'file',
    targets: { paths: ['C:/Data'], excludes: [] },
    schedule: {
      frequency: 'daily',
      time: '03:00',
    },
    retention: {
      preset: 'standard',
      retentionDays: 30,
      maxVersions: 5,
      keepDaily: 7,
      keepWeekly: 4,
      keepMonthly: 12,
      keepYearly: 3,
      weeklyDay: 0,
    },
    paths: ['C:/Data'],
  },
};

describe('BackupTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetHypervCheckpointAvailabilityCache();
    saveMock.mockResolvedValue({
      id: 'link-1',
      featureType: 'backup',
      featurePolicyId: 'config-1',
      inlineSettings: {},
    });
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';

      if (url === '/backup/configs' && method === 'GET') {
        return makeJsonResponse({
          data: [baseConfig],
        });
      }

      if (url === '/backup/profiles' && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }

      if (url === '/backup/configs/config-1/test' && method === 'POST') {
        return makeJsonResponse({
          id: 'config-1',
          provider: 's3',
          status: 'success',
          checkedAt: '2026-03-31T01:00:00Z',
          providerCapabilities: {
            objectLock: {
              supported: true,
              checkedAt: '2026-03-31T01:00:00Z',
              error: null,
            },
          },
          config: {
            ...baseConfig,
            providerCapabilities: {
              objectLock: {
                supported: true,
                checkedAt: '2026-03-31T01:00:00Z',
                error: null,
              },
            },
          },
        });
      }

      return makeJsonResponse({}, false, 404);
    });
  });

  it("lists destinations and profiles for the policy's org, not the header org", async () => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={baseLink}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
        orgId="policy-org-1"
      />
    );

    await screen.findByText(/Primary S3/i);
    for (const url of ['/backup/configs', '/backup/profiles']) {
      const call = fetchMock.mock.calls.find(([u]) => String(u) === url);
      expect(call, url).toBeDefined();
      expect(call![1]).toMatchObject({ orgIdOverride: 'policy-org-1' });
    }
  });

  it('leaves the ambient org in place for a partner-wide policy (no orgId)', async () => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={baseLink}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
        orgId={null}
      />
    );

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([u]) => String(u) === '/backup/configs')).toBe(true),
    );
    const call = fetchMock.mock.calls.find(([u]) => String(u) === '/backup/configs');
    expect((call![1] as { orgIdOverride?: unknown } | undefined)?.orgIdOverride).toBeUndefined();
  });

  it('disables provider immutability when capability is unknown', async () => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={baseLink}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText(/Primary S3/i);
    const providerOption = screen.getByRole('option', { name: /Provider-enforced WORM/i }) as HTMLOptionElement;
    expect(providerOption.disabled).toBe(true);
  });

  it('warns when GFS daily retention is shorter than the configured retention floor (#5400)', async () => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={baseLink}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText(/Primary S3/i);
    fireEvent.click(screen.getByRole('button', { name: /Advanced retention & timing/i }));

    // baseLink: keepDaily: 7, preset 'standard' -> 30-day floor. 7 < 30, so
    // the effective retention is 30 days, not 7 -- warn instead of silently
    // shortening snapshot expiry.
    await screen.findByText(/7 days.*30-day retention floor/i);
    screen.getByText(/expiry is set to 30 days, not 7/i);
  });

  it('warns using the custom retentionDays value, not the preset days, on the custom preset path (#5400)', async () => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={{
          ...baseLink,
          inlineSettings: {
            ...baseLink.inlineSettings,
            retention: {
              ...baseLink.inlineSettings.retention,
              preset: 'custom',
              retentionDays: 20,
              keepDaily: 10,
            },
          },
        }}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText(/Primary S3/i);
    // keepDaily: 10 differs from the default (7), so hasAdvancedValues
    // auto-opens the disclosure -- only click it if still collapsed.
    const advancedToggle = screen.getByRole('button', { name: /Advanced retention & timing/i });
    if (advancedToggle.getAttribute('aria-expanded') === 'false') {
      fireEvent.click(advancedToggle);
    }

    // custom preset -> effectiveRetentionDays reads settings.retentionDays
    // (20) directly, not a preset's fixed days value.
    await screen.findByText(/10 days.*20-day retention floor/i);
  });

  it('does not warn when GFS daily retention already meets the retention floor', async () => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={{
          ...baseLink,
          inlineSettings: {
            ...baseLink.inlineSettings,
            retention: { ...baseLink.inlineSettings.retention, keepDaily: 30 },
          },
        }}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText(/Primary S3/i);
    fireEvent.click(screen.getByRole('button', { name: /Advanced retention & timing/i }));

    expect(screen.queryByText(/retention floor/i)).not.toBeInTheDocument();
  });

  // The button, the messages that send a person to it, and the documentation.
  it.each([
    ['en', 'Test connection', 'Local Path'],
    ['de-DE', 'Verbindung testen', 'Lokaler Pfad'],
    ['es-419', 'Probar conexión', 'Ruta local'],
    ['fr-FR', 'Tester la connexion', 'Chemin local'],
    ['fr-CA', 'Tester la connexion', 'Chemin local'],
    ['it-IT', 'Testa connessione', 'Percorso locale'],
    ['pt-BR', 'Testar conexão', 'Caminho local'],
    ['tr-TR', 'Bağlantıyı test et', 'Yerel Yol'],
  ])('%s: the button has the name that the messages use', async (locale, button, path) => {
    const policies = (await import(`../../../locales/${locale}/policies.json`)).default;
    const backup = (await import(`../../../locales/${locale}/backup.json`)).default;
    const tab = policies.configurationPolicies.featureTabs.backupTab;
    expect(tab.test).toBe(button);
    expect(tab.backupPath).toBe(path);
    for (const message of [
      tab.capabilityRunTest,
      backup.failureCategory.storage.hint,
      backup.failureCause.storage_access_denied.hint,
      backup.failureCause.destination.refusing,
    ]) expect(message).toContain(button);
  });

  describe('a scheduled time outside the backup window', () => {
    const renderWith = (schedule: Record<string, unknown>) =>
      render(
        <BackupTab
          policyId="policy-1"
          existingLink={{ ...baseLink, inlineSettings: { ...baseLink.inlineSettings, schedule: { frequency: 'daily', ...schedule } } }}
          linkedPolicyId={null}
          onLinkChanged={vi.fn()}
        />
      );
    const sentence = /Scheduled backups do not start: 03:00 is not in the backup window from 22:00 to 02:00/;

    it('is said at the time and at the window, with both times, as soon as the two do not fit', async () => {
      renderWith({ time: '23:00', windowStart: '22:00', windowEnd: '02:00' });
      await screen.findByText(/Primary S3/i);
      const time = screen.getByLabelText('Time');
      expect(screen.getByTestId('backup-window-status')).toBeEmptyDOMElement();
      fireEvent.change(time, { target: { value: '03:00' } });
      expect(screen.getByTestId('backup-window-status')).toHaveTextContent(sentence);
      expect(screen.getByTestId('backup-window-status')).toHaveAttribute('role', 'status');
      for (const label of ['Time', 'Start time', 'End time']) {
        expect(screen.getByLabelText(label)).toHaveAccessibleDescription(expect.stringMatching(sentence));
      }
      fireEvent.change(screen.getByLabelText('End time'), { target: { value: '04:00' } });
      expect(screen.queryByText(sentence)).toBeNull();
      expect(time).not.toHaveAccessibleDescription(expect.stringMatching(sentence));
    });

    it('is said at the time while the window is folded away, and saving stays possible', async () => {
      renderWith({ time: '03:00', windowStart: '22:00', windowEnd: '02:00' });
      await screen.findByText(/Primary S3/i);
      const toggle = screen.getByRole('button', { name: /Advanced retention & timing/i });
      if (toggle.getAttribute('aria-expanded') === 'true') fireEvent.click(toggle);
      expect(screen.getAllByText(sentence)).toHaveLength(1);
      expect(screen.getByRole('button', { name: /^save$/i })).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
    });
  });

  it('enables provider immutability after a successful capability retest', async () => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={baseLink}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText(/Primary S3/i);
    fireEvent.click(screen.getByRole('button', { name: /^Test connection$/i }));

    await screen.findByText(/object lock support was verified/i);
    const providerOption = screen.getByRole('option', { name: /Provider-enforced WORM/i }) as HTMLOptionElement;
    expect(providerOption.disabled).toBe(false);
  });

  it.each([
    [{ status: 'success', providerCapabilities: { objectLock: { supported: true } } }, 'Die Verbindung steht, und die Unterstützung für Objektsperren wurde bestätigt.'],
    [{ status: 'success' }, 'Der Verbindungstest ist abgeschlossen.'],
    [{ status: 'success', providerCapabilities: { objectLock: { supported: false, error: 'Bucket object lock is not enabled' } } }, 'Der Verbindungstest ist abgeschlossen.'],
    [{ status: 'unsupported' }, 'Dieses Ziel wird vom Server nicht getestet.'],
    [{ status: 'unsupported', error: 'Connection testing is not implemented for provider azure_blob' }, 'Dieses Ziel wird vom Server nicht getestet.'],
    [{ status: 'unsupported', provider: 'local', error: 'Local destinations are not tested from this server' }, /^Lokale Ziele werden von diesem Server nicht getestet.*BACKUP_LOCAL_ROOT/],
  ] as [object, string | RegExp][])('says the result of a test in the language of the person (%j)', async (answer, text) => {
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input) === '/backup/configs/config-1/test' ? makeJsonResponse(answer) : fallback(input, init));
    render(<BackupTab policyId="policy-1" existingLink={baseLink} linkedPolicyId={null} onLinkChanged={vi.fn()} />);
    await screen.findByText(/Primary S3/i);
    const test = screen.getByRole('button', { name: /^Test connection$/i });
    await act(async () => { await loadLocale('de-DE'); await i18n.changeLanguage('de-DE'); });
    try {
      fireEvent.click(test);
      expect(await screen.findByText(text)).toBeInTheDocument();
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  it('shows a local destination that this server does not test as not tested, not failed', async () => {
    const unsupportedMessage = 'Local destinations are not tested from this server: BACKUP_LOCAL_ROOT is not set.';
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (String(input) === '/backup/configs/config-1/test' && method === 'POST') {
        return makeJsonResponse({
          id: 'config-1',
          provider: 'local',
          status: 'unsupported',
          checkedAt: '2026-03-31T01:00:00Z',
          error: unsupportedMessage,
          providerCapabilities: {
            objectLock: { supported: false, checkedAt: '2026-03-31T01:00:00Z', error: 'Object lock is only supported for S3 providers' },
          },
        });
      }
      return fallback(input, init);
    });
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={baseLink}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText(/Primary S3/i);
    fireEvent.click(screen.getByRole('button', { name: /^Test connection$/i }));

    const said = await screen.findByText(/^Local destinations are not tested from this server.*BACKUP_LOCAL_ROOT/);
    expect(screen.getByTestId('backup-destination-test-result')).toHaveTextContent(/^Not tested here$/);
    expect(screen.getByRole('button', { name: /^Test connection$/i })).toBeInTheDocument();
    // Not tested is not a success: no green box.
    expect(said.className).not.toMatch(/success|emerald/);
  });

  it('the result of a test stands under the row of the buttons, so that they do not move', async () => {
    render(<BackupTab policyId="policy-1" existingLink={baseLink} linkedPolicyId={null} onLinkChanged={vi.fn()} />);
    await screen.findByText(/Primary S3/i);
    const press = screen.getByRole('button', { name: /^Test connection$/i });
    const result = screen.getByTestId('backup-destination-test-result');
    const row = press.parentElement!.parentElement!;
    expect(row).not.toContainElement(result);
    expect(row.compareDocumentPosition(result) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // There before its text, or it is not read out everywhere.
    expect(result).toHaveAttribute('role', 'status');
    expect(result).toBeEmptyDOMElement();
    fireEvent.click(press);
    await waitFor(() => expect(result).toHaveTextContent('Connected'));
    expect(screen.getByTestId('backup-destination-test-result')).toBe(result);
  });

  it('no switch is squeezed beside a long text', async () => {
    render(<BackupTab policyId="policy-1" existingLink={baseLink} linkedPolicyId={null} onLinkChanged={vi.fn()} />);
    await screen.findByText(/Primary S3/i);
    for (const control of screen.getAllByRole('switch')) expect(control).toHaveClass('shrink-0');
  });

  it.each(['passes', 'fails to arrive'])('ignores a test of the older details that %s after they were changed', async (end) => {
    const fallback = fetchMock.getMockImplementation()!;
    let answer!: () => Promise<void>;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method;
      if (url === '/backup/configs/config-1/test' && method === 'POST') {
        return new Promise((resolve, reject) => {
          answer = async () => (end === 'passes' ? resolve(await fallback(input, init)) : reject(new Error('offline')));
        });
      }
      if (url === '/backup/configs/config-1' && method === 'PATCH') {
        return makeJsonResponse({ ...baseConfig, name: 'Second S3', details: { ...baseConfig.details, bucket: 'other' } });
      }
      return fallback(input, init);
    });
    render(<BackupTab policyId="policy-1" existingLink={baseLink} linkedPolicyId={null} onLinkChanged={vi.fn()} />);
    await screen.findByText(/Primary S3/i);
    fireEvent.click(screen.getByRole('button', { name: /^Test connection$/i }));
    await waitFor(() => expect(answer).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: /Edit/i }));
    fireEvent.change(screen.getByDisplayValue('backups'), { target: { value: 'other' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await screen.findByText(/Second S3/i);
    await act(async () => { await answer(); });
    expect(screen.getByTestId('backup-destination-test-result')).toBeEmptyDOMElement();
    expect(screen.queryByText(/Connection succeeded|test failed/i)).toBeNull();
    // The list keeps the details that were saved.
    expect(screen.getByText(/Second S3/i)).toBeInTheDocument();
    expect(screen.queryByText(/Primary S3/i)).toBeNull();
  });

  it('a destination whose details were changed after a passed test is not shown as tested', async () => {
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input) === '/backup/configs/config-1' && (init as RequestInit | undefined)?.method === 'PATCH'
        ? makeJsonResponse({ ...baseConfig, details: { ...baseConfig.details, bucket: 'other' } })
        : fallback(input, init),
    );
    render(<BackupTab policyId="policy-1" existingLink={baseLink} linkedPolicyId={null} onLinkChanged={vi.fn()} />);
    await screen.findByText(/Primary S3/i);
    fireEvent.click(screen.getByRole('button', { name: /^Test connection$/i }));
    await screen.findByText(/Connection succeeded/i);
    fireEvent.click(screen.getByRole('button', { name: /Edit/i }));
    fireEvent.change(screen.getByDisplayValue('backups'), { target: { value: 'other' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    expect(await screen.findByTestId('backup-destination-test-result')).toBeEmptyDOMElement();
    expect(screen.queryByText(/Connection succeeded/i)).toBeNull();
  });

  it.each([
    ['hyperv', 'VM-Dev-01, VM-Test-02', 'excludeVms', ['VM-A', 'VM-B']],
    ['mssql', 'tempdb, model', 'excludeDatabases', ['VM-A', 'VM-B']],
  ])('%s: a second name can be typed after a comma', async (mode, placeholder, key, names) => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={{ ...baseLink, inlineSettings: { ...baseLink.inlineSettings, backupMode: mode, targets: {} } }}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );
    await screen.findByText(/Primary S3/i);
    const field = screen.getByPlaceholderText(placeholder) as HTMLInputElement;
    for (const text of ['VM-A', 'VM-A,', 'VM-A, ', 'VM-A, VM-B']) {
      fireEvent.change(field, { target: { value: text } });
      expect(field.value).toBe(text);
    }
    fireEvent.blur(field);
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(JSON.stringify(saveMock.mock.calls[0])).toContain(JSON.stringify({ [key]: names }).slice(1, -1));
  });

  it('blocks raw save for invalid provider mode and allows downgrade save', async () => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={{
          ...baseLink,
          inlineSettings: {
            ...baseLink.inlineSettings,
            retention: {
              ...((baseLink.inlineSettings?.retention as Record<string, unknown>) ?? {}),
              immutabilityMode: 'provider',
              immutableDays: 30,
            },
          },
        }}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText(/Provider immutability is configured/i);
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    expect(saveMock).not.toHaveBeenCalled();
    expect(await screen.findByText(/Provider immutability cannot be saved until object lock support is verified/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Save with application protection/i }));

    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(saveMock).toHaveBeenCalledWith(
      'link-1',
      expect.objectContaining({
        inlineSettings: expect.objectContaining({
          retention: expect.objectContaining({
            immutabilityMode: 'application',
          }),
        }),
      }),
    );
  });

  describe('provider lock while the destinations are not known', () => {
    const lockLink = (over: Record<string, unknown> = {}) => ({
      ...baseLink,
      inlineSettings: {
        ...baseLink.inlineSettings,
        ...over,
        retention: { ...baseLink.inlineSettings.retention, immutabilityMode: 'provider', immutableDays: 30 },
      },
    });
    const lockedConfig = {
      ...baseConfig,
      providerCapabilities: { objectLock: { supported: true, checkedAt: '2026-03-31T01:00:00Z', error: null } },
    };
    /** Answers the destination list with `answer`; everything else as before. */
    const serveConfigs = (answer: () => Response | Promise<Response>) => {
      const fallback = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) =>
        String(input) === '/backup/configs' ? answer() : fallback(input, init));
    };
    const open = (link = lockLink(), orgId?: string | null) =>
      render(<BackupTab policyId="policy-1" existingLink={link} linkedPolicyId={null} onLinkChanged={vi.fn()} orgId={orgId} />);
    const expectNoClaim = () => {
      expect(screen.queryByText(/Provider immutability is configured/i)).toBeNull();
      expect(screen.queryByRole('button', { name: /Save with application protection/i })).toBeNull();
      expect(screen.queryByRole('button', { name: /Test connection now/i })).toBeNull();
    };
    const save = () => fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    const refused = /the backup destinations were not read when you pressed Save/i;

    it('says that they are being read, and claims nothing about the provider', async () => {
      let answer!: (r: Response) => void;
      serveConfigs(() => new Promise<Response>((resolve) => { answer = resolve; }));
      open();
      expectNoClaim();
      expect(screen.getByTestId('backup-lock-destinations-loading')).toHaveTextContent(/reading the backup destinations/i);

      save();
      expect((await screen.findAllByText(refused)).length).toBeGreaterThan(0);
      expect(saveMock).not.toHaveBeenCalled();

      await act(async () => answer(makeJsonResponse({ data: [lockedConfig] })));
      await waitFor(() => expect(screen.queryByTestId('backup-lock-destinations-loading')).toBeNull());
      expectNoClaim();
      save();
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(saveMock.mock.calls[0]![1].inlineSettings.retention.immutabilityMode).toBe('provider');
    });

    it('says that they could not be read, and Retry reads them again', async () => {
      let failing = true;
      serveConfigs(() => (failing ? makeJsonResponse({}, false, 500) : makeJsonResponse({ data: [baseConfig] })));
      open();
      const error = await screen.findByTestId('backup-lock-destinations-error');
      expect(error).toHaveTextContent(/not known whether the provider supports the chosen lock/i);
      expectNoClaim();

      failing = false;
      fireEvent.click(screen.getByTestId('backup-lock-destinations-error-retry'));
      // Now known, and this destination really has no verified lock.
      expect(await screen.findByText(/Provider immutability is configured/i)).toBeInTheDocument();
      expect(screen.queryByTestId('backup-lock-destinations-error')).toBeNull();
      expect(screen.getByRole('button', { name: /Save with application protection/i })).toBeInTheDocument();
    });

    // Its destinations are each organization's own default: the list read here
    // (of the organization in the header, or none) says nothing about them.
    it.each([
      ['cannot be read', () => makeJsonResponse({ error: 'orgId is required for this scope' }, false, 400)],
      ['is of one organization', () => makeJsonResponse({ data: [baseConfig] })],
    ])('a partner-wide policy leaves it to each organization when the list %s, and keeps its lock', async (_why, answer) => {
      serveConfigs(answer);
      open(lockLink(), null);
      await act(async () => {});
      expect(screen.getByTestId('backup-lock-per-organization')).toHaveTextContent(/default destination of each organization/i);
      expect(screen.queryByTestId('backup-lock-destinations-error')).toBeNull();
      expectNoClaim();
      save();
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(saveMock.mock.calls[0]![1].inlineSettings.retention.immutabilityMode).toBe('provider');
    });

    it('keeps saying that nothing was saved after they are read, until an edit or a save', async () => {
      let failing = true;
      serveConfigs(() => (failing ? makeJsonResponse({}, false, 500) : makeJsonResponse({ data: [lockedConfig] })));
      open();
      const retry = await screen.findByTestId('backup-lock-destinations-error-retry');
      save();
      expect((await screen.findAllByText(refused)).length).toBeGreaterThan(0);
      failing = false;
      fireEvent.click(retry);
      await waitFor(() => expect(screen.queryByTestId('backup-lock-destinations-error')).toBeNull());
      expect(screen.getByTestId('feature-tab-error')).toHaveTextContent(refused);
      expect(screen.getByTestId('save-blocked-hint')).toHaveTextContent(refused);
      expect(saveMock).not.toHaveBeenCalled();

      fireEvent.change(document.querySelector('option[value="provider"]')!.closest('select')!, { target: { value: 'application' } });
      await waitFor(() => expect(screen.queryByText(refused)).toBeNull());
    });

    it('says "Not saved" once beside Save', async () => {
      serveConfigs(() => makeJsonResponse({}, false, 500));
      open();
      await screen.findByTestId('backup-lock-destinations-error');
      save();
      const hint = await screen.findByTestId('save-blocked-hint');
      expect(hint.textContent!.match(/not saved/gi)).toHaveLength(1);
    });

    it('refuses the organization default without a lock while they are not read, and saves nothing', async () => {
      serveConfigs(() => makeJsonResponse({}, false, 500));
      open({ ...baseLink, inlineSettings: { ...baseLink.inlineSettings, backupProfileId: 'profile-1' }, featurePolicyId: 'profile-1' } as never);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/backup/configs', expect.anything()));
      await act(async () => {});
      save();
      expect((await screen.findAllByText(refused)).length).toBeGreaterThan(0);
      expect(screen.queryByText(/Pick a destination or set an org default/i)).toBeNull();
      expect(saveMock).not.toHaveBeenCalled();
    });

    it('lets a stored provider lock be left and chosen back while they are not read', async () => {
      serveConfigs(() => makeJsonResponse({}, false, 500));
      open();
      await screen.findByTestId('backup-lock-destinations-error');
      const option = () => document.querySelector<HTMLOptionElement>('option[value="provider"]')!;
      const select = option().closest('select')!;
      expect(select).toHaveValue('provider');
      fireEvent.change(select, { target: { value: 'application' } });
      expect(option()).toBeEnabled();
      fireEvent.change(select, { target: { value: 'provider' } });
      expect(select).toHaveValue('provider');
    });

    it('offers no Retry when the user may not read them', async () => {
      serveConfigs(() => makeJsonResponse({}, false, 403));
      open();
      expect(await screen.findByTestId('backup-lock-destinations-denied')).toHaveTextContent(/not known whether/i);
      expect(screen.queryByTestId('backup-lock-destinations-error-retry')).toBeNull();
      expectNoClaim();
    });

    it('does not call the organization default missing while the list is not read', async () => {
      serveConfigs(() => makeJsonResponse({}, false, 500));
      open({ ...lockLink({ backupProfileId: undefined }), featurePolicyId: null as never });
      await screen.findByTestId('backup-lock-destinations-error');
      save();
      expect((await screen.findAllByText(refused)).length).toBeGreaterThan(0);
      expect(screen.queryByText(/Pick a destination or set an org default/i)).toBeNull();
    });

    it('says why the provider lock cannot be chosen yet', async () => {
      serveConfigs(() => makeJsonResponse({}, false, 500));
      open(baseLink as never);
      expect(await screen.findByText(/known once the backup destinations are read/i)).toBeInTheDocument();
    });

    it('does not promise that to a user who may not read them', async () => {
      serveConfigs(() => makeJsonResponse({}, false, 403));
      open(baseLink as never);
      await screen.findByTestId('backup-destinations-denied');
      expect(screen.queryByText(/known once the backup destinations are read/i)).toBeNull();
    });
  });

  it('blocks file-mode save with no backup paths and shows a friendly error', async () => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={{
          ...baseLink,
          inlineSettings: {
            ...baseLink.inlineSettings,
            targets: { paths: [], excludes: [] },
            paths: [],
          },
        }}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText('Primary S3');
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    expect(await screen.findByText(/Add at least one backup path/i)).toBeTruthy();
    expect(saveMock).not.toHaveBeenCalled();
  });

  it('names the fields that add to its lists and the bin of each entry (#14905)', async () => {
    render(<BackupTab policyId="policy-1" existingLink={baseLink} linkedPolicyId={null} onLinkChanged={vi.fn()} />);
    await screen.findByText(/Primary S3/i);
    expect(screen.getByRole('textbox', { name: 'Backup Paths' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove: C:/Data' }));
    expect(screen.queryByRole('button', { name: 'Remove: C:/Data' })).toBeNull();
    const patterns = screen.getByRole('textbox', { name: 'Exclusion Patterns' });
    fireEvent.change(patterns, { target: { value: '*.iso' } });
    fireEvent.keyDown(patterns, { key: 'Enter' });
    expect(screen.getByRole('button', { name: 'Remove: *.iso' })).toBeInTheDocument();
  });

  it('moves focus to the path field and explains next to Save when paths are missing (#11554)', async () => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={{
          ...baseLink,
          inlineSettings: {
            ...baseLink.inlineSettings,
            targets: { paths: [], excludes: [] },
            paths: [],
          },
        }}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText('Primary S3');
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    const err = await screen.findByText(/Add at least one backup path/i);
    expect(err.hasAttribute('data-field-error')).toBe(true);
    await waitFor(() => expect(document.activeElement?.tagName).toBe('INPUT'));
    // The focused input is the one belonging to the path list (right above the message).
    expect(
      document.activeElement!.compareDocumentPosition(err) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByTestId('save-blocked-hint')).toBeTruthy();
  });

  it('says when a backup folder lies inside another one, and never for exclusions (#13809)', async () => {
    const file = { paths: ['C:\\Users', 'C:\\'], excludes: ['/a/b', '/a'] };
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={{
          ...baseLink,
          inlineSettings: { ...baseLink.inlineSettings, targets: file, paths: file.paths },
        }}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText('Primary S3');
    const notes = screen.getAllByTestId('backup-path-covered');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toHaveTextContent('C:\\Users lies inside C:\\,');
  });

  it('flushes a typed-but-not-added backup path on save', async () => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={{
          ...baseLink,
          inlineSettings: {
            ...baseLink.inlineSettings,
            targets: { paths: [], excludes: [] },
            paths: [],
          },
        }}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText('Primary S3');
    const pathInput = screen.getByPlaceholderText(/C:\\Users/i);
    fireEvent.change(pathInput, { target: { value: '/Users' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(saveMock).toHaveBeenCalledWith(
      'link-1',
      expect.objectContaining({
        inlineSettings: expect.objectContaining({
          paths: ['/Users'],
          targets: expect.objectContaining({ paths: ['/Users'] }),
        }),
      }),
    );
  });

  it('edits an existing storage config via PATCH with masked secrets preserved', async () => {
    const configWithRedactedSecrets = {
      ...baseConfig,
      details: {
        bucket: 'backups',
        region: '',
        endpoint: 's3.us-west-004.backblazeb2.com',
        accessKey: { redacted: true, hasSecret: true, masked: '********' },
        secretKey: { redacted: true, hasSecret: true, masked: '********' },
      },
    };
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url === '/backup/configs' && method === 'GET') {
        return makeJsonResponse({ data: [configWithRedactedSecrets] });
      }
      if (url === '/backup/configs/config-1' && method === 'PATCH') {
        return makeJsonResponse({
          ...configWithRedactedSecrets,
          details: { ...configWithRedactedSecrets.details, region: 'us-west-004' },
        });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(
      <BackupTab
        policyId="policy-1"
        existingLink={baseLink}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText('Primary S3');
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/i }));
    expect(await screen.findByText(/Editing storage configuration/i)).toBeTruthy();
    // The picker grid must be swapped out while editing so selection and the
    // edit target cannot desync.
    expect(screen.queryByRole('radio', { name: 'Primary S3' })).toBeNull();

    const regionInput = screen.getByPlaceholderText(/us-east-1/i);
    fireEvent.change(regionInput, { target: { value: 'us-west-004' } });
    fireEvent.click(screen.getByRole('switch', { name: /Server-side encryption/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/backup/configs/config-1',
        expect.objectContaining({ method: 'PATCH' }),
      );
    });
    const patchCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/backup/configs/config-1' && (init as RequestInit)?.method === 'PATCH',
    );
    const patchBody = JSON.parse(String((patchCall?.[1] as RequestInit).body));
    expect(patchBody.encryption).toBe(true);
    expect(patchBody.details).toMatchObject({
      bucket: 'backups',
      region: 'us-west-004',
      endpoint: 's3.us-west-004.backblazeb2.com',
      accessKey: '********',
      secretKey: '********',
      // Enabling encryption without a stored algorithm defaults to SSE-S3 so
      // the API's assertBackupStorageEncryptionSupported accepts the config.
      serverSideEncryption: 'AES256',
    });
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
  });

  it('preserves stored SSE settings through an unrelated edit', async () => {
    const encryptedConfig = {
      ...baseConfig,
      encryption: { enabled: true, status: 'enforced', mode: 's3-sse-kms' },
      details: {
        bucket: 'backups',
        region: 'us-east-1',
        serverSideEncryption: 'aws:kms',
        kmsKeyId: 'key-1',
        accessKey: { redacted: true, hasSecret: true, masked: '********' },
        secretKey: { redacted: true, hasSecret: true, masked: '********' },
      },
    };
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url === '/backup/configs' && method === 'GET') {
        return makeJsonResponse({ data: [encryptedConfig] });
      }
      if (url === '/backup/configs/config-1' && method === 'PATCH') {
        return makeJsonResponse(encryptedConfig);
      }
      return makeJsonResponse({}, false, 404);
    });

    render(
      <BackupTab
        policyId="policy-1"
        existingLink={baseLink}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText('Primary S3');
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/i }));
    const nameInput = await screen.findByPlaceholderText(/Production S3 Backups/i);
    fireEvent.change(nameInput, { target: { value: 'Renamed S3' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/backup/configs/config-1',
        expect.objectContaining({ method: 'PATCH' }),
      );
    });
    const patchCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/backup/configs/config-1' && (init as RequestInit)?.method === 'PATCH',
    );
    const patchBody = JSON.parse(String((patchCall?.[1] as RequestInit).body));
    // A rename must not strip SSE settings — the API's encryption re-check
    // rejects an encrypted config whose algorithm/key went missing.
    expect(patchBody.details).toMatchObject({
      serverSideEncryption: 'aws:kms',
      kmsKeyId: 'key-1',
    });
    expect(patchBody.encryption).toBe(true);
  });

  it('blocks s3 create when region is empty and not derivable from the endpoint', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url === '/backup/configs' && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(
      <BackupTab
        policyId="policy-1"
        existingLink={undefined}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    // With no configs the tab drops into create mode automatically
    const nameInput = await screen.findByPlaceholderText(/Production S3 Backups/i);
    fireEvent.change(nameInput, { target: { value: 'My B2' } });
    fireEvent.change(screen.getByPlaceholderText(/my-backup-bucket/i), {
      target: { value: 'bucket' },
    });
    // Satisfy the backup-path requirement so the region check is what fires
    fireEvent.change(screen.getByPlaceholderText(/C:\\Users/i), {
      target: { value: '/data' },
    });
    const regionInput = screen.getByPlaceholderText(/us-east-1/i);
    fireEvent.change(regionInput, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    expect(await screen.findByText(/S3 region is required/i)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalledWith(
      '/backup/configs',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('disables Save while the destination key prefix is invalid, and re-enables it once fixed (#7081)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url === '/backup/configs' && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(
      <BackupTab
        policyId="policy-1"
        existingLink={undefined}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByPlaceholderText(/Production S3 Backups/i);
    const save = screen.getByRole('button', { name: /^Save$/i });
    expect(save).not.toBeDisabled();

    const prefixInput = screen.getByPlaceholderText('backups/breeze/');
    fireEvent.change(prefixInput, { target: { value: 'a//b' } });
    expect(screen.getByText('Invalid key prefix: it must not contain empty, "." or ".." segments.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Save$/i })).toBeDisabled();

    fireEvent.change(prefixInput, { target: { value: 'msp/acme' } });
    expect(screen.queryByText(/Invalid key prefix/)).toBeNull();
    expect(screen.getByRole('button', { name: /^Save$/i })).not.toBeDisabled();
  });

  it('auto-fills the region from an S3-compatible endpoint', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url === '/backup/configs' && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(
      <BackupTab
        policyId="policy-1"
        existingLink={undefined}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByPlaceholderText(/Production S3 Backups/i);
    const endpointInput = screen.getByPlaceholderText(/backblazeb2/i);
    fireEvent.change(endpointInput, {
      target: { value: 's3.us-west-004.backblazeb2.com' },
    });

    const regionInput = screen.getByPlaceholderText(/us-east-1/i) as HTMLInputElement;
    expect(regionInput.value).toBe('us-west-004');
  });

  it('seeds paths and exclusions from an OS preset and saves them', async () => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={{
          ...baseLink,
          inlineSettings: {
            ...baseLink.inlineSettings,
            targets: { paths: [], excludes: [] },
            paths: [],
          },
        }}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText('Primary S3');
    fireEvent.click(screen.getByRole('button', { name: /Windows user data/i }));

    // Preset lands as ordinary editable chips
    expect(screen.getByText('C:\\Users')).toBeTruthy();
    expect(screen.getByText('$RECYCLE.BIN/**')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(saveMock).toHaveBeenCalledWith(
      'link-1',
      expect.objectContaining({
        inlineSettings: expect.objectContaining({
          paths: ['C:\\Users'],
          targets: expect.objectContaining({
            paths: ['C:\\Users'],
            excludes: expect.arrayContaining([
              '**/AppData/Local/Temp/**',
              '$RECYCLE.BIN/**',
            ]),
          }),
        }),
      }),
    );
  });

  it('asks before discarding type-specific targets on a backup type switch', async () => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={{
          ...baseLink,
          inlineSettings: {
            ...baseLink.inlineSettings,
            backupMode: 'hyperv',
            targets: { consistencyType: 'crash' },
          },
        }}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText('Primary S3');
    expect(screen.getByText(/Consistency Type/i)).toBeTruthy();

    // Keep current cancels the switch
    fireEvent.click(screen.getByRole('button', { name: /File Backup/i }));
    expect(await screen.findByText(/Switch backup type\?/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Keep current/i }));
    expect(screen.queryByText(/Switch backup type\?/i)).toBeNull();
    expect(screen.getByText(/Consistency Type/i)).toBeTruthy();

    // Switch and clear applies it
    fireEvent.click(screen.getByRole('button', { name: /File Backup/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Switch and clear/i }));
    expect(screen.queryByText(/Consistency Type/i)).toBeNull();
    expect(screen.getByText('Exclusion Patterns')).toBeTruthy();
  });

  it('hides GFS and backup window behind the advanced disclosure by default', async () => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={baseLink}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText('Primary S3');
    expect(screen.queryByText('GFS Retention')).toBeNull();
    expect(screen.queryByText('Backup Window')).toBeNull();

    fireEvent.click(
      screen.getByRole('button', { name: /Advanced retention & timing/i }),
    );
    expect(screen.getByText('GFS Retention')).toBeTruthy();
    expect(screen.getByText('Backup Window')).toBeTruthy();
  });

  it('keeps runMissedBackupsOnConnect through a save of the form (#11013)', () => {
    const inflated = inflateSettings({
      schedule: { frequency: 'daily', time: '05:00', runMissedBackupsOnConnect: false },
    });

    expect(buildInlineSettings(inflated, 'file', {}).schedule).toMatchObject({ runMissedBackupsOnConnect: false });
  });

  it('adds no runMissedBackupsOnConnect to a policy that never set it (#11013)', () => {
    const inflated = inflateSettings({ schedule: { frequency: 'daily', time: '05:00' } });

    expect(buildInlineSettings(inflated, 'file', {}).schedule).not.toHaveProperty('runMissedBackupsOnConnect');
  });

  it('auto-opens the advanced disclosure when saved settings use it', async () => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={{
          ...baseLink,
          inlineSettings: {
            ...baseLink.inlineSettings,
            schedule: {
              ...(baseLink.inlineSettings.schedule as Record<string, unknown>),
              windowStart: '01:00',
              windowEnd: '05:00',
            },
          },
        }}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText('Primary S3');
    expect(screen.getByText('Backup Window')).toBeTruthy();
  });

  it('profile mode: save links the profile and sends schedule/retention/destination inline', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url === '/backup/configs' && method === 'GET') {
        return makeJsonResponse({ data: [baseConfig] });
      }
      if (url === '/backup/profiles' && method === 'GET') {
        return makeJsonResponse({
          data: [
            {
              id: 'prof-1',
              name: 'Server',
              partnerId: null,
              selections: { file: { enabled: true, paths: ['C:\\Users'] } },
              isActive: true,
            },
          ],
        });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(
      <BackupTab
        policyId="policy-1"
        existingLink={undefined}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    // Profiles exist and there's no link yet → profile mode is the default
    const profileCard = await screen.findByRole('radio', { name: 'Server' });
    fireEvent.click(profileCard);
    fireEvent.click(screen.getByRole('radio', { name: 'Primary S3' }));
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    const [linkId, payload] = saveMock.mock.calls[0]!;
    expect(linkId).toBeNull();
    expect(payload.featurePolicyId).toBe('prof-1');
    expect(payload.inlineSettings.destinationConfigId).toBe('config-1');
    expect(payload.inlineSettings.schedule).toBeTruthy();
    expect(payload.inlineSettings.retention).toBeTruthy();
    // "What to protect" lives on the profile, not the link
    expect(payload.inlineSettings.backupMode).toBeUndefined();
    expect(payload.inlineSettings.targets).toBeUndefined();
  });

  it('custom mode: save clears featurePolicyId and carries the destination inline', async () => {
    render(
      <BackupTab
        policyId="policy-1"
        existingLink={baseLink}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText('Primary S3');
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(saveMock).toHaveBeenCalledWith(
      'link-1',
      expect.objectContaining({
        // Legacy featurePolicyId-as-destination is migrated on save
        featurePolicyId: null,
        inlineSettings: expect.objectContaining({
          destinationConfigId: 'config-1',
          backupMode: 'file',
        }),
      }),
    );
  });
  // A failed /backup/profiles fetch used to render as "no profiles yet". A user
  // looking at that false-empty picker can reasonably switch to "custom" and
  // save — permanently converting a profile link on the basis of data that
  // never arrived. Surface the failure and refuse the save instead.
  it('profile fetch failure: shows an error instead of the empty picker, and blocks converting an existing profile link', async () => {
    const profileLink = {
      id: 'link-1',
      featureType: 'backup',
      featurePolicyId: 'prof-1',
      inlineSettings: { backupProfileId: 'prof-1', schedule: { frequency: 'daily', time: '02:00' } },
    };
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url === '/backup/configs' && method === 'GET') {
        return makeJsonResponse({ data: [baseConfig] });
      }
      // The profile list is down.
      if (url === '/backup/profiles' && method === 'GET') {
        return makeJsonResponse({ error: 'boom' }, false, 500);
      }
      return makeJsonResponse({}, false, 404);
    });

    render(
      <BackupTab
        policyId="policy-1"
        existingLink={profileLink as never}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    // The picker must NOT claim the org has no profiles.
    expect(await screen.findByTestId('backup-profiles-load-error')).toBeTruthy();
    expect(screen.queryByText(/No backup profiles yet/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

    // The link is never rewritten from a list we failed to load.
    await waitFor(() => expect(screen.getByTestId('backup-profiles-load-error')).toBeTruthy());
    expect(saveMock).not.toHaveBeenCalled();
  });

  // #8152: a link that pre-selects a destination (here a profile link, which
  // selects the org-default sentinel) suppresses the zero-destinations
  // auto-create, leaving the "Backups need a destination first" empty state.
  // It must still offer a way to create the org's first destination.
  it('zero destinations with a pre-selected destination: the empty state opens the create form (#8152)', async () => {
    const profileLink = {
      id: 'link-1',
      featureType: 'backup',
      featurePolicyId: 'prof-1',
      inlineSettings: { backupProfileId: 'prof-1', schedule: { frequency: 'daily', time: '02:00' } },
    };
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url.startsWith('/backup/configs') && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }
      if (url.startsWith('/backup/profiles') && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(
      <BackupTab
        policyId="policy-1"
        existingLink={profileLink as never}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    await screen.findByText(/Backups need a destination first/i);
    expect(screen.queryByPlaceholderText('AKIA...')).toBeNull();

    fireEvent.click(screen.getByTestId('backup-destination-empty-create'));

    expect(await screen.findByPlaceholderText('AKIA...')).toBeTruthy();
    expect(screen.queryByTestId('backup-destination-empty-create')).toBeNull();
  });

  it('destination fetch failure: shows an error instead of the create-first-destination form', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      // The destination list is down — the org may well have destinations.
      if (url === '/backup/configs' && method === 'GET') {
        return makeJsonResponse({ error: 'boom' }, false, 500);
      }
      if (url === '/backup/profiles' && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(
      <BackupTab
        policyId="policy-1"
        existingLink={undefined}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    expect(await screen.findByTestId('backup-destinations-load-error')).toBeTruthy();
    // The create form must not auto-open over a load failure.
    expect(screen.queryByText(/Editing storage configuration/i)).toBeNull();
  });

  it('destination 403: shows a permissions panel with NO retry, not the load-error banner (#2429)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? 'GET';
      if (url === '/backup/configs' && method === 'GET') {
        return makeJsonResponse({ error: 'forbidden' }, false, 403);
      }
      if (url === '/backup/profiles' && method === 'GET') {
        return makeJsonResponse({ data: [] });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(
      <BackupTab
        policyId="policy-1"
        existingLink={undefined}
        linkedPolicyId={null}
        onLinkChanged={vi.fn()}
      />
    );

    // A 403 is terminal for this user: the retryable banner (and its Retry
    // button, which could only 403 again) must not be what they see.
    expect(await screen.findByTestId('backup-destinations-denied')).toBeTruthy();
    expect(screen.queryByTestId('backup-destinations-load-error')).toBeNull();
    // Still never the create-first-destination form.
    expect(screen.queryByText(/Editing storage configuration/i)).toBeNull();
  });

  // #11278: a retention written through the API or the AI tools can match no
  // UI preset and leave fields out. Server-side an absent field means "no
  // constraint" (no retentionDays floor, no maxVersions cap, no GFS tier), so
  // filling the gaps with the Standard preset on save silently changes how
  // long snapshots are kept.
  describe('retention that matches no preset (#11278)', () => {
    const linkWithRetention = (retention: Record<string, unknown>) => ({
      ...baseLink,
      inlineSettings: { ...baseLink.inlineSettings, retention },
    });

    const renderWithRetention = (retention: Record<string, unknown>) =>
      render(
        <BackupTab
          policyId="policy-1"
          existingLink={linkWithRetention(retention)}
          linkedPolicyId={null}
          onLinkChanged={vi.fn()}
        />
      );

    it('saves a schedule change without replacing the stored retention', async () => {
      renderWithRetention({ keepDaily: 7 });

      await screen.findByText('Primary S3');
      fireEvent.change(screen.getByDisplayValue('03:00'), { target: { value: '05:00' } });
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      const [, payload] = saveMock.mock.calls[0]!;
      expect(payload.inlineSettings.schedule.time).toBe('05:00');
      expect(payload.inlineSettings.retention).toEqual({ keepDaily: 7 });
    });

    it('shows it as Custom with unset fields marked "Not set", not as the Standard preset', async () => {
      renderWithRetention({ keepDaily: 7 });

      await screen.findByText('Primary S3');
      expect((screen.getByRole('radio', { name: /^Custom/ }) as HTMLInputElement).checked).toBe(true);
      expect((screen.getByRole('radio', { name: /^Standard/ }) as HTMLInputElement).checked).toBe(false);
      // Retention days, max versions, and the weekly/monthly/yearly GFS tiers
      // are absent; the advanced disclosure auto-opens so none is hidden.
      const retentionInputs = screen.getAllByPlaceholderText('Not set') as HTMLInputElement[];
      expect(retentionInputs.map((input) => input.value)).toEqual(['', '', '7', '', '', '']);
      // No retentionDays floor, so no "below the floor" warning either.
      expect(screen.queryByText(/retention floor/i)).toBeNull();
    });

    it('shows a preset label whose numbers do not match as Custom with the stored numbers', async () => {
      renderWithRetention({ preset: 'standard', retentionDays: 14, maxVersions: 5 });

      await screen.findByText('Primary S3');
      expect((screen.getByRole('radio', { name: /^Custom/ }) as HTMLInputElement).checked).toBe(true);
      expect(screen.getByDisplayValue('14')).toBeTruthy();
    });

    it('saves a stored empty retention as empty, shown as Custom with every field unset', async () => {
      renderWithRetention({});

      await screen.findByText('Primary S3');
      expect((screen.getByRole('radio', { name: /^Custom/ }) as HTMLInputElement).checked).toBe(true);
      const retentionInputs = screen.getAllByPlaceholderText('Not set') as HTMLInputElement[];
      expect(retentionInputs.map((input) => input.value)).toEqual(['', '', '', '', '', '']);

      fireEvent.change(screen.getByDisplayValue('03:00'), { target: { value: '05:00' } });
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(saveMock.mock.calls[0]![1].inlineSettings.retention).toEqual({});
    });

    it('shows a preset label whose numbers match as that preset, and adds no GFS fields on save', async () => {
      renderWithRetention({ preset: 'extended', retentionDays: 90, maxVersions: 10 });

      await screen.findByText('Primary S3');
      expect((screen.getByRole('radio', { name: /^Extended/ }) as HTMLInputElement).checked).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(saveMock.mock.calls[0]![1].inlineSettings.retention).toEqual({
        preset: 'extended',
        retentionDays: 90,
        maxVersions: 10,
      });
    });

    it('does not warn about the retention floor when keepDaily is unset', async () => {
      renderWithRetention({ preset: 'custom', retentionDays: 14 });

      await screen.findByText('Primary S3');
      // Unset GFS tiers auto-open the advanced disclosure.
      expect(screen.getByText('GFS Retention')).toBeTruthy();
      expect(screen.queryByText(/retention floor/i)).toBeNull();
    });

    it('re-reads the retention when the link changes after mount', async () => {
      const { rerender } = renderWithRetention({ keepDaily: 7 });
      await screen.findByText('Primary S3');

      rerender(
        <BackupTab
          policyId="policy-1"
          existingLink={linkWithRetention({ retentionDays: 14, maxVersions: 5 })}
          linkedPolicyId={null}
          onLinkChanged={vi.fn()}
        />
      );
      await screen.findByDisplayValue('14');
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(saveMock.mock.calls[0]![1].inlineSettings.retention).toEqual({
        retentionDays: 14,
        maxVersions: 5,
      });
    });

    it('changing an inherited link for this policy copies its retention unchanged', async () => {
      render(
        <BackupTab
          policyId="policy-1"
          existingLink={undefined}
          parentLink={linkWithRetention({ keepDaily: 7 })}
          linkedPolicyId={null}
          onLinkChanged={vi.fn()}
        />
      );

      await screen.findByText('Primary S3');
      fireEvent.click(screen.getByTestId('feature-tab-change-for-policy'));
      expect(saveMock).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      const [linkId, payload] = saveMock.mock.calls[0]!;
      expect(linkId).toBeNull();
      expect(payload.inlineSettings.retention).toEqual({ keepDaily: 7 });
    });

    it("writes the picked preset's days and versions, keeps the stored GFS values, and adds none", async () => {
      renderWithRetention({ keepDaily: 7 });

      await screen.findByText('Primary S3');
      fireEvent.click(screen.getByRole('radio', { name: /^Extended/ }));
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      const [, payload] = saveMock.mock.calls[0]!;
      expect(payload.inlineSettings.retention).toEqual({
        preset: 'extended',
        retentionDays: 90,
        maxVersions: 10,
        keepDaily: 7,
      });
    });

    it('marks an edited custom value as a custom retention', async () => {
      renderWithRetention({ preset: 'standard', retentionDays: 14, maxVersions: 5 });

      await screen.findByText('Primary S3');
      fireEvent.change(screen.getByDisplayValue('14'), { target: { value: '21' } });
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      const [, payload] = saveMock.mock.calls[0]!;
      expect(payload.inlineSettings.retention).toEqual({
        preset: 'custom',
        retentionDays: 21,
        maxVersions: 5,
      });
    });

    it('round-trips a full UI-written retention unchanged', () => {
      const retention = baseLink.inlineSettings.retention;
      const inflated = inflateSettings(linkWithRetention(retention).inlineSettings);
      expect(buildInlineSettings(inflated, 'file', {}).retention).toEqual(retention);
    });

    it('still starts a new link on the Standard preset with the GFS defaults', () => {
      expect(buildInlineSettings(inflateSettings(undefined), 'file', {}).retention).toEqual({
        preset: 'standard',
        retentionDays: 30,
        maxVersions: 5,
        keepDaily: 7,
        keepWeekly: 4,
        keepMonthly: 12,
        keepYearly: 3,
        weeklyDay: 0,
      });
    });
  });

  it('a read-only viewer gets no retest or downgrade-save controls (#12469)', async () => {
    const link = {
      ...baseLink,
      inlineSettings: {
        ...baseLink.inlineSettings,
        retention: {
          ...((baseLink.inlineSettings?.retention as Record<string, unknown>) ?? {}),
          immutabilityMode: 'provider',
          immutableDays: 30,
        },
      },
    };
    const props = { policyId: 'policy-1', existingLink: link, linkedPolicyId: null, onLinkChanged: vi.fn() } as any;

    const editable = render(<BackupTab {...props} />);
    await screen.findByText(/Provider immutability is configured/i);
    expect(screen.getByRole('button', { name: /Save with application protection/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Test connection now/i })).toBeInTheDocument();
    editable.unmount();

    render(
      <FeatureReadOnlyContext.Provider value={true}>
        <BackupTab {...props} />
      </FeatureReadOnlyContext.Provider>,
    );
    await screen.findByText(/Provider immutability is configured/i);
    expect(screen.queryByRole('button', { name: /Save with application protection/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Test connection now/i })).toBeNull();
  });

  it('a read-only viewer can read the advanced retention section (#12469)', async () => {
    render(
      <FeatureReadOnlyContext.Provider value={true}>
        <BackupTab policyId="policy-1" existingLink={baseLink} linkedPolicyId={null} onLinkChanged={vi.fn()} />
      </FeatureReadOnlyContext.Provider>,
    );
    await screen.findByText('Primary S3');
    // The disclosure toggle is disabled for a read-only viewer; its content is already shown.
    expect(screen.getByText('GFS Retention')).toBeTruthy();
    expect(screen.getByText('Backup Window')).toBeTruthy();
  });

  it('testing or opening a destination does not mark the feature dirty (#12469)', async () => {
    const reporter = vi.fn();
    render(
      <FeatureDirtyReporterContext.Provider value={reporter}>
        <BackupTab policyId="policy-1" existingLink={baseLink} linkedPolicyId={null} onLinkChanged={vi.fn()} />
      </FeatureDirtyReporterContext.Provider>,
    );
    await screen.findByText('Primary S3');

    fireEvent.click(screen.getByRole('button', { name: /^Test connection$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/backup/configs/config-1/test', expect.anything()));
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/i }));
    expect(reporter).not.toHaveBeenCalledWith(true);

    // Typing into the opened form is a real edit.
    fireEvent.change(screen.getByDisplayValue('Primary S3'), { target: { value: 'Renamed' } });
    expect(reporter).toHaveBeenCalledWith(true);
  });

  describe('Skip application caches (#14580)', () => {
    const renderTab = (link: unknown) =>
      render(
        <BackupTab
          policyId="policy-1"
          existingLink={link as never}
          linkedPolicyId={null}
          onLinkChanged={vi.fn()}
        />,
      );
    const toggle = () => screen.getByRole('switch', { name: 'Skip application caches' });

    it('renders on a file backup and is on for a policy saved before the setting existed', async () => {
      renderTab(baseLink);
      await screen.findByText('Primary S3');
      expect(toggle().getAttribute('aria-checked')).toBe('true');
    });

    it('saves on, top level, when left untouched', async () => {
      renderTab(baseLink);
      await screen.findByText('Primary S3');
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      const [, payload] = saveMock.mock.calls[0]!;
      expect(payload.inlineSettings.skipAppCaches).toBe(true);
      expect(payload.inlineSettings.targets).not.toHaveProperty('skipAppCaches');
    });

    it('saves off after the user turns it off, and leaves their own patterns as they are', async () => {
      renderTab({
        ...baseLink,
        inlineSettings: { ...baseLink.inlineSettings, targets: { paths: ['C:/Data'], excludes: ['*.log'] } },
      });
      await screen.findByText('Primary S3');
      fireEvent.click(toggle());
      expect(toggle().getAttribute('aria-checked')).toBe('false');
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      const [, payload] = saveMock.mock.calls[0]!;
      expect(payload.inlineSettings.skipAppCaches).toBe(false);
      expect(payload.inlineSettings.targets.excludes).toEqual(['*.log']);
    });

    it('shows a stored off as off', async () => {
      renderTab({ ...baseLink, inlineSettings: { ...baseLink.inlineSettings, skipAppCaches: false } });
      await screen.findByText('Primary S3');
      expect(toggle().getAttribute('aria-checked')).toBe('false');
    });

    it('lists exactly the shared built-in patterns, grouped, behind a disclosure', async () => {
      renderTab(baseLink);
      await screen.findByText('Primary S3');
      expect(screen.queryByTestId('backup-app-cache-list')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /what is skipped/i }));
      const list = screen.getByTestId('backup-app-cache-list');
      const shown = Array.from(list.querySelectorAll('[data-pattern]')).map((el) => el.getAttribute('data-pattern'));
      expect(shown).toEqual([...BACKUP_APP_CACHE_EXCLUSIONS]);
      expect(list.querySelectorAll('[data-group]').length).toBe(BACKUP_APP_CACHE_EXCLUSION_GROUPS.length);
      expect(list.textContent).toContain('Google Chrome');
      // Every shared group has its own translated label (the component falls
      // back to the English one from the constant only as a safety net).
      for (const group of BACKUP_APP_CACHE_EXCLUSION_GROUPS) {
        expect(
          i18n.exists(`policies:configurationPolicies.featureTabs.backupTab.appCacheGroups.${group.id}`),
          group.id,
        ).toBe(true);
      }
    });

    it('a read-only viewer sees the list without opening it (#12469)', async () => {
      render(
        <FeatureReadOnlyContext.Provider value={true}>
          <BackupTab policyId="policy-1" existingLink={baseLink} linkedPolicyId={null} onLinkChanged={vi.fn()} />
        </FeatureReadOnlyContext.Provider>,
      );
      await screen.findByText('Primary S3');
      expect(screen.getByTestId('backup-app-cache-list')).toBeTruthy();
    });

    it('is not shown for a Hyper-V or SQL Server backup', async () => {
      for (const mode of ['hyperv', 'mssql']) {
        const { unmount } = renderTab({
          ...baseLink,
          inlineSettings: { ...baseLink.inlineSettings, backupMode: mode, targets: {} },
        });
        await screen.findByText('Primary S3');
        expect(screen.queryByRole('switch', { name: 'Skip application caches' }), mode).toBeNull();
        unmount();
      }
    });

    it('profile mode: shown when the profile backs up files, and saved on the link', async () => {
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        const method = (init as RequestInit | undefined)?.method ?? 'GET';
        if (url === '/backup/configs' && method === 'GET') {
          return makeJsonResponse({ data: [baseConfig] });
        }
        if (url === '/backup/profiles' && method === 'GET') {
          return makeJsonResponse({
            data: [
              { id: 'prof-files', name: 'Files', partnerId: null, selections: { file: { enabled: true, paths: ['C:\\Users'] } }, isActive: true },
              { id: 'prof-sql', name: 'SQL', partnerId: null, selections: { mssql: { enabled: true } }, isActive: true },
            ],
          });
        }
        return makeJsonResponse({}, false, 404);
      });
      renderTab(undefined);

      fireEvent.click(await screen.findByRole('radio', { name: 'SQL' }));
      expect(screen.queryByRole('switch', { name: 'Skip application caches' })).toBeNull();

      fireEvent.click(screen.getByRole('radio', { name: 'Files' }));
      expect(toggle().getAttribute('aria-checked')).toBe('true');
      fireEvent.click(toggle());
      fireEvent.click(screen.getByRole('radio', { name: 'Primary S3' }));
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      const [, payload] = saveMock.mock.calls[0]!;
      expect(payload.featurePolicyId).toBe('prof-files');
      expect(payload.inlineSettings.skipAppCaches).toBe(false);
    });

    it('inflateSettings / buildInlineSettings carry it top level; absent reads as on', () => {
      expect(inflateSettings(null).skipAppCaches).toBe(true);
      expect(inflateSettings({}).skipAppCaches).toBe(true);
      expect(inflateSettings({ skipAppCaches: false }).skipAppCaches).toBe(false);
      const off = buildInlineSettings({ ...inflateSettings({}), skipAppCaches: false }, 'file', {});
      expect(off.skipAppCaches).toBe(false);
      expect(off.targets).not.toHaveProperty('skipAppCaches');
    });
  });

  describe('Hyper-V staging location (#13128)', () => {
    const hypervLink = (extra: Record<string, unknown> = {}) => ({
      ...baseLink,
      inlineSettings: {
        ...baseLink.inlineSettings,
        backupMode: 'hyperv',
        targets: { consistencyType: 'application' },
        ...extra,
      },
    });

    const renderTab = (link: unknown) =>
      render(
        <BackupTab
          policyId="policy-1"
          existingLink={link as never}
          linkedPolicyId={null}
          onLinkChanged={vi.fn()}
        />,
      );

    it('renders the staging location only in Hyper-V mode', async () => {
      for (const mode of ['file', 'mssql']) {
        const { unmount } = renderTab({
          ...baseLink,
          inlineSettings: { ...baseLink.inlineSettings, backupMode: mode },
        });
        await screen.findByText('Primary S3');
        expect(screen.queryByTestId('backup-hyperv-staging-dir'), mode).toBeNull();
        unmount();
      }

      renderTab(hypervLink());
      await screen.findByText('Primary S3');
      const input = screen.getByTestId('backup-hyperv-staging-dir') as HTMLInputElement;
      expect(input.maxLength).toBe(260);
      expect(screen.getByText('Staging location')).toBeTruthy();
    });

    it('round-trips stagingDir on a custom selection', async () => {
      renderTab(hypervLink({ stagingDir: 'D:\\S' }));
      await screen.findByText('Primary S3');
      const input = screen.getByTestId('backup-hyperv-staging-dir') as HTMLInputElement;
      expect(input.value).toBe('D:\\S');

      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      const [, payload] = saveMock.mock.calls[0]!;
      expect(payload.inlineSettings.stagingDir).toBe('D:\\S');
      expect(payload.inlineSettings.backupMode).toBe('hyperv');
      expect(payload.inlineSettings.targets).not.toHaveProperty('stagingDir');
    });

    it('clearing the field omits it from the save', async () => {
      renderTab(hypervLink({ stagingDir: 'D:\\S' }));
      await screen.findByText('Primary S3');
      fireEvent.change(screen.getByTestId('backup-hyperv-staging-dir'), {
        target: { value: '   ' },
      });

      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      const [, payload] = saveMock.mock.calls[0]!;
      expect(payload.inlineSettings).not.toHaveProperty('stagingDir');
      expect(payload.inlineSettings.backupMode).toBe('hyperv');
    });

    it('profile-linked: shown only when the profile backs up Hyper-V, and saved', async () => {
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        const method = (init as RequestInit | undefined)?.method ?? 'GET';
        if (url === '/backup/configs' && method === 'GET') {
          return makeJsonResponse({ data: [baseConfig] });
        }
        if (url === '/backup/profiles' && method === 'GET') {
          return makeJsonResponse({
            data: [
              {
                id: 'prof-hv',
                name: 'Hosts',
                partnerId: null,
                selections: { hyperv: { enabled: true } },
                isActive: true,
              },
              {
                id: 'prof-files',
                name: 'Files',
                partnerId: null,
                selections: { file: { enabled: true, paths: ['C:\\Users'] } },
                isActive: true,
              },
            ],
          });
        }
        return makeJsonResponse({}, false, 404);
      });

      renderTab(undefined);

      fireEvent.click(await screen.findByRole('radio', { name: 'Hosts' }));
      fireEvent.click(screen.getByRole('radio', { name: 'Primary S3' }));
      const input = await screen.findByTestId('backup-hyperv-staging-dir');
      fireEvent.change(input, { target: { value: 'D:\\Stage' } });
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
      const [, hvPayload] = saveMock.mock.calls[0]!;
      expect(hvPayload.featurePolicyId).toBe('prof-hv');
      expect(hvPayload.inlineSettings.stagingDir).toBe('D:\\Stage');

      fireEvent.click(screen.getByRole('radio', { name: 'Files' }));
      expect(screen.queryByTestId('backup-hyperv-staging-dir')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2));
      const [, filePayload] = saveMock.mock.calls[1]!;
      expect(filePayload.featurePolicyId).toBe('prof-files');
      expect(filePayload.inlineSettings).not.toHaveProperty('stagingDir');
    });

    it('profile-linked: keeps a stored staging location when the linked profile is not in the list', async () => {
      // The list hides inactive profiles, and it may still be loading: the
      // tab cannot tell whether the profile backs up Hyper-V, so a save must
      // not clear the stored value behind the operator's back.
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        const method = (init as RequestInit | undefined)?.method ?? 'GET';
        if (url === '/backup/configs' && method === 'GET') {
          return makeJsonResponse({ data: [baseConfig] });
        }
        if (url === '/backup/profiles' && method === 'GET') {
          return makeJsonResponse({
            data: [{ id: 'prof-other', name: 'Other', partnerId: null, selections: {}, isActive: true }],
          });
        }
        return makeJsonResponse({}, false, 404);
      });

      renderTab({
        id: 'link-1',
        featureType: 'backup',
        featurePolicyId: 'prof-hidden',
        inlineSettings: {
          backupProfileId: 'prof-hidden',
          schedule: { frequency: 'daily', time: '02:00' },
          stagingDir: 'D:\\S',
        },
      });
      await screen.findByRole('radio', { name: 'Other' });
      fireEvent.click(await screen.findByRole('radio', { name: 'Primary S3' }));
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
      const [, payload] = saveMock.mock.calls[0]!;
      expect(payload.inlineSettings.stagingDir).toBe('D:\\S');
    });

    it('refuses a UNC path without saving', async () => {
      renderTab(hypervLink());
      await screen.findByText('Primary S3');
      fireEvent.change(screen.getByTestId('backup-hyperv-staging-dir'), {
        target: { value: '\\\\server\\share' },
      });
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

      const error = await screen.findByTestId('backup-hyperv-staging-dir-error');
      expect(error.textContent).toBe(
        'Enter a local Windows path such as D:\\BackupStaging. Network (UNC) paths are not supported, and the path can be at most 260 characters.',
      );
      expect(saveMock).not.toHaveBeenCalled();
    });
  });

  describe('Hyper-V backup method (#13125 W07b)', () => {
    const AVAILABILITY = '/backup/hyperv/checkpoint-availability';
    const answers = (byOrg: Record<string, boolean>) => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.startsWith(AVAILABILITY)) {
          const org = new URL(url, 'http://x').searchParams.get('orgId') ?? '__none__';
          return makeJsonResponse({ data: { available: byOrg[org] === true } });
        }
        return base(input, init);
      });
    };
    const hypervLink = (targets: Record<string, unknown> = { consistencyType: 'application' }) => ({
      ...baseLink,
      inlineSettings: { ...baseLink.inlineSettings, backupMode: 'hyperv', targets },
    });
    const renderTab = (link: unknown, orgId: string | null = 'org-1') =>
      render(
        <BackupTab
          policyId="policy-1"
          existingLink={link as never}
          linkedPolicyId={null}
          onLinkChanged={vi.fn()}
          orgId={orgId}
        />,
      );
    const savedTargets = async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      await waitFor(() => expect(saveMock).toHaveBeenCalled());
      return saveMock.mock.calls[0]![1].inlineSettings.targets as Record<string, unknown>;
    };

    it("asks availability for the policy's org", async () => {
      answers({ 'org-in': true, 'org-out': false });
      const a = renderTab(hypervLink(), 'org-in');
      expect(await screen.findByTestId('backup-hyperv-method')).toBeTruthy();
      expect(fetchMock).toHaveBeenCalledWith(`${AVAILABILITY}?orgId=org-in`);
      a.unmount();

      // A stored checkpoint makes the settled "not available" state visible.
      renderTab(hypervLink({ consistencyType: 'application', method: 'checkpoint' }), 'org-out');
      expect(await screen.findByTestId('backup-hyperv-method-off-note')).toBeTruthy();
      expect(fetchMock).toHaveBeenCalledWith(`${AVAILABILITY}?orgId=org-out`);
      expect(screen.queryByTestId('backup-hyperv-method')).toBeNull();
    });

    it('asks without an org for a partner-level policy', async () => {
      answers({});
      renderTab(hypervLink(), null);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(AVAILABILITY));
    });

    const settled = async () => {
      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining(AVAILABILITY)),
      );
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    };

    it('hides the method select while the method is unavailable, with no note for export', async () => {
      answers({ 'org-1': false });
      renderTab(hypervLink());
      await settled();
      expect(screen.queryByTestId('backup-hyperv-method')).toBeNull();
      expect(screen.queryByTestId('backup-hyperv-method-off-note')).toBeNull();
    });

    it('says the check failed, not that the method is off, when the availability call fails', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) =>
        String(input).startsWith(AVAILABILITY)
          ? makeJsonResponse({}, false, 500)
          : base(input, init),
      );
      renderTab(hypervLink({ consistencyType: 'application', method: 'checkpoint' }));
      expect(await screen.findByTestId('backup-hyperv-method-check-failed-note')).toBeTruthy();
      expect(screen.queryByTestId('backup-hyperv-method-off-note')).toBeNull();
      expect(screen.queryByTestId('backup-hyperv-method')).toBeNull();
      expect((await savedTargets()).method).toBe('checkpoint');
    });

    it('makes no availability request outside Hyper-V mode', async () => {
      answers({ 'org-1': true });
      renderTab({
        ...baseLink,
        inlineSettings: { ...baseLink.inlineSettings, backupMode: 'mssql' },
      });
      await screen.findByText('Primary S3');
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining(AVAILABILITY));
    });

    it('shows it in Hyper-V mode when available, default Export, and only in Hyper-V mode', async () => {
      answers({ 'org-1': true });
      const { unmount } = renderTab({
        ...baseLink,
        inlineSettings: { ...baseLink.inlineSettings, backupMode: 'mssql' },
      });
      await screen.findByText('Primary S3');
      expect(screen.queryByTestId('backup-hyperv-method')).toBeNull();
      unmount();

      renderTab(hypervLink());
      const select = (await screen.findByTestId('backup-hyperv-method')) as HTMLSelectElement;
      expect(select.value).toBe('export');
      // Untouched: the save does not invent a method.
      expect(await savedTargets()).not.toHaveProperty('method');
    });

    it('saves targets.method checkpoint', async () => {
      answers({ 'org-1': true });
      renderTab(hypervLink());
      const select = await screen.findByTestId('backup-hyperv-method');
      fireEvent.change(select, { target: { value: 'checkpoint' } });
      expect((await savedTargets()).method).toBe('checkpoint');
    });

    it('keeps a stored checkpoint method when the method is unavailable', async () => {
      answers({ 'org-1': false });
      renderTab(hypervLink({ consistencyType: 'application', method: 'checkpoint' }));
      await screen.findByText('Primary S3');
      expect(screen.queryByTestId('backup-hyperv-method')).toBeNull();
      expect(await screen.findByTestId('backup-hyperv-method-off-note')).toBeTruthy();
      expect((await savedTargets()).method).toBe('checkpoint');
    });

    it('does not show the off note for a stored export method', async () => {
      answers({ 'org-1': false });
      renderTab(hypervLink({ consistencyType: 'application', method: 'export' }));
      await settled();
      expect(screen.queryByTestId('backup-hyperv-method-off-note')).toBeNull();
    });

    it('disables the consistency select with the checkpoint method', async () => {
      answers({ 'org-1': true });
      renderTab(hypervLink({ consistencyType: 'crash', method: 'checkpoint' }));
      const consistency = (await screen.findByTestId('backup-hyperv-consistency')) as HTMLSelectElement;
      await screen.findByTestId('backup-hyperv-method');
      expect(consistency.disabled).toBe(true);
      expect(screen.getByTestId('backup-hyperv-consistency-checkpoint-note')).toBeTruthy();
      // The stored consistency value is not rewritten.
      expect((await savedTargets()).consistencyType).toBe('crash');
    });

    it('keeps the consistency select enabled with the export method', async () => {
      answers({ 'org-1': true });
      renderTab(hypervLink());
      await screen.findByTestId('backup-hyperv-method');
      expect((screen.getByTestId('backup-hyperv-consistency') as HTMLSelectElement).disabled).toBe(false);
      expect(screen.queryByTestId('backup-hyperv-consistency-checkpoint-note')).toBeNull();
      // #13218: the export method says what application-consistent means and
      // that it fails rather than falling back.
      const help = screen.getByTestId('backup-hyperv-consistency-export-help');
      expect(help.textContent).toMatch(/without its memory/);
      expect(help.textContent).toMatch(/fails/);
    });

    it('hides the export consistency help with the checkpoint method', async () => {
      answers({ 'org-1': true });
      renderTab(hypervLink({ consistencyType: 'application', method: 'checkpoint' }));
      await screen.findByTestId('backup-hyperv-method');
      expect(screen.queryByTestId('backup-hyperv-consistency-export-help')).toBeNull();
    });

    it('keeps a stored crashConsistentFallback untouched and renders no control for it', async () => {
      answers({ 'org-1': true });
      renderTab(
        hypervLink({
          consistencyType: 'application',
          method: 'checkpoint',
          crashConsistentFallback: true,
        }),
      );
      await screen.findByTestId('backup-hyperv-method');
      expect(screen.queryByTestId('backup-hyperv-crash-fallback')).toBeNull();
      expect(screen.queryByText(/crash-consistent backup instead/i)).toBeNull();
      expect((await savedTargets()).crashConsistentFallback).toBe(true);
    });

    it('never adds crashConsistentFallback to a policy that did not have it', async () => {
      answers({ 'org-1': true });
      renderTab(hypervLink({ consistencyType: 'application', method: 'checkpoint' }));
      await screen.findByTestId('backup-hyperv-method');
      expect(await savedTargets()).not.toHaveProperty('crashConsistentFallback');
    });

    it('drops method when the type switch is confirmed (same as consistencyType)', async () => {
      answers({ 'org-1': true });
      renderTab(hypervLink({ consistencyType: 'application', method: 'checkpoint' }));
      await screen.findByTestId('backup-hyperv-method');
      fireEvent.click(screen.getByRole('button', { name: 'SQL Server' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Switch and clear' }));
      expect(screen.queryByTestId('backup-hyperv-method')).toBeNull();
      const targets = await savedTargets();
      expect(targets).not.toHaveProperty('method');
      expect(saveMock.mock.calls[0]![1].inlineSettings.backupMode).toBe('mssql');
    });

    it('round-trips method across a mode switch', async () => {
      answers({ 'org-1': true });
      renderTab(hypervLink({ consistencyType: 'application', method: 'checkpoint' }));
      const select = (await screen.findByTestId('backup-hyperv-method')) as HTMLSelectElement;
      expect(select.value).toBe('checkpoint');

      // Same rule as consistencyType: a switch asks first; keeping the current
      // type leaves the field intact.
      fireEvent.click(screen.getByRole('button', { name: 'SQL Server' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Keep current' }));
      expect((screen.getByTestId('backup-hyperv-method') as HTMLSelectElement).value).toBe('checkpoint');
      expect((await savedTargets()).method).toBe('checkpoint');
    });
  });
});
