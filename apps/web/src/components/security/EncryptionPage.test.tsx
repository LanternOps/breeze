import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListSecurityStatusProjection, DeviceSummary } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

// The Encryption page on the shared device list (#13868, W6b item 3).

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('./RecoveryKeysPanel', () => ({
  default: ({ deviceId }: { deviceId: string }) => <div data-testid="recovery-keys-stub">{deviceId}</div>,
}));

import EncryptionPage from './EncryptionPage';
import { securityStatusFixture } from './securityTestFixtures';

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'encryption-list';
const ORG_A = 'org-a';

const SUMMARY = {
  total: 7, fullyEncrypted: 4, partial: 1, unencrypted: 2, recoveryKeysEscrowed: 3,
  methodCounts: { bitlocker: 4, filevault: 1, luks: 0, none: 2, unknown: 0 },
};

const device = (n: number, p: Partial<DeviceListSecurityStatusProjection>, over: Partial<DeviceSummary> = {}) =>
  summary(n, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: securityStatusFixture(p) }, ...over });

const ROWS = () => [
  device(1, { encryptionStatus: 'encrypted', encryptionMethod: 'bitlocker', recoveryKeyEscrowed: true }),
  device(2, { encryptionStatus: 'partial', encryptionMethod: 'bitlocker', recoveryKeyEscrowed: false }),
  device(3, { encryptionStatus: 'unencrypted', encryptionMethod: 'none', recoveryKeyEscrowed: false }),
  device(4, { encryptionStatus: 'encrypted', encryptionMethod: 'luks', recoveryKeyEscrowed: false }, { os: 'linux' }),
];

type Answer = (url: string, body: unknown) => Response | undefined;

function serve(opts: { rows?: DeviceSummary[]; list?: Response; other?: Answer } = {}) {
  const rows = opts.rows ?? ROWS();
  return serveDeviceList(fetchMock, () => opts.list ?? { rows, total: rows.length }, (url, body) => {
    const own = opts.other?.(url, body);
    if (own) return own;
    if (url.startsWith('/security/encryption')) return json({ data: [], summary: SUMMARY });
    return json({ data: [] });
  });
}

const table = () => screen.findByTestId(`${LIST}-table`);
const lastQuery = (server: ReturnType<typeof serve>) => server.queries[server.queries.length - 1];

beforeEach(() => {
  fetchMock.mockReset();
  window.history.replaceState(null, '', '/security/encryption');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: ORG_A, name: 'Alpha Org' }] } as never);
});

describe('EncryptionPage on the shared device list', () => {
  it('reads the securityStatus projection, one row per device, for every organization', async () => {
    const server = serve();
    render(<EncryptionPage />);
    await table();
    expect(server.queries[0]).toMatchObject({ scope: {}, class: 'agent', include: [{ name: 'securityStatus', args: {} }] });
    expect(server.queries[0].filter).toBeUndefined();
    expect(server.queries[0].sort).toBeUndefined();
    expect(screen.queryByTestId('encryption-table')).toBeNull();
  });

  it('pins the list to the organization in the switcher', async () => {
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
    const server = serve();
    render(<EncryptionPage />);
    await table();
    expect(server.queries[0].scope).toEqual({ orgIds: [ORG_A] });
  });

  it('draws the method, status and recovery key columns, each sorting on the server', async () => {
    const server = serve();
    render(<EncryptionPage />);
    const t = await table();
    const headers = within(t).getAllByRole('columnheader').map((h) => h.textContent?.trim()).join('|');
    for (const name of ['Device', 'Method', 'Status', 'Recovery Key']) expect(headers).toContain(name);
    expect(within(t).getByTestId(`encryption-method-${uuid(1)}`)).toHaveTextContent('BitLocker');
    expect(within(t).getByTestId(`encryption-status-${uuid(2)}`)).toHaveTextContent('Partial');
    expect(within(t).getByTestId(`encryption-status-${uuid(3)}`)).toHaveTextContent('Unencrypted');

    for (const [name, key] of [
      ['Method', 'securityStatus.encryptionMethod'],
      ['Status', 'securityStatus.encryptionStatus'],
      ['Recovery Key', 'securityStatus.recoveryKeyEscrowed'],
    ]) {
      const header = within(await table()).getByRole('columnheader', { name: new RegExp(`^${name}`) });
      fireEvent.click(within(header).getByRole('button'));
      await waitFor(() => expect(lastQuery(server).sort?.key).toBe(key));
    }
  });

  it('marks a key missing only where an escrowed key is expected', async () => {
    serve();
    render(<EncryptionPage />);
    const t = await table();
    expect(within(t).getByTestId(`encryption-escrow-${uuid(1)}`)).toHaveTextContent('Escrowed');
    expect(within(t).getByTestId(`encryption-escrow-${uuid(2)}`)).toHaveTextContent('Missing');
    // Unencrypted, or Linux: no key is expected.
    expect(within(t).getByTestId(`encryption-escrow-${uuid(3)}`)).toHaveTextContent(/^-$/);
    expect(within(t).getByTestId(`encryption-escrow-${uuid(4)}`)).toHaveTextContent(/^-$/);
  });

  it.each([
    ['Encrypted', { field: 'securityStatus.encryptionStatus', operator: 'equals', value: 'encrypted' }],
    ['Partial', { field: 'securityStatus.encryptionStatus', operator: 'equals', value: 'partial' }],
    ['Unencrypted', { field: 'securityStatus.encryptionStatus', operator: 'equals', value: 'unencrypted' }],
    ['Windows', { field: 'osType', operator: 'equals', value: 'windows' }],
    ['macOS', { field: 'osType', operator: 'equals', value: 'macos' }],
    ['Linux', { field: 'osType', operator: 'equals', value: 'linux' }],
    ['Key escrowed', { field: 'securityStatus.recoveryKeyEscrowed', operator: 'equals', value: true }],
  ])('the %s quick filter asks the server for the matching devices', async (label, condition) => {
    const server = serve();
    render(<EncryptionPage />);
    await table();
    fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: label }));
    await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: [condition] }));
  });

  describe('Key missing lists exactly the rows whose Recovery Key reads Missing (#13852)', () => {
    const KEY_MISSING = [
      { field: 'securityStatus.recoveryKeyEscrowed', operator: 'equals', value: false },
      { field: 'securityStatus.encryptionStatus', operator: 'notEquals', value: 'unencrypted' },
      { field: 'osType', operator: 'notEquals', value: 'linux' },
    ];

    // The server's reading of an equals / notEquals condition on one row.
    const fieldOf = (row: DeviceSummary, field: string): unknown =>
      field === 'osType'
        ? row.os
        : (row.projections?.securityStatus as Record<string, unknown> | undefined)?.[field.replace('securityStatus.', '')];
    const holds = (row: DeviceSummary, c: { field: string; operator: string; value: unknown }) =>
      c.operator === 'equals' ? fieldOf(row, c.field) === c.value : fieldOf(row, c.field) !== c.value;

    it('matches the cell: an encrypted Linux device with no key is neither', async () => {
      const server = serve();
      render(<EncryptionPage />);
      const t = await table();
      const rows = ROWS();
      const missing = rows.filter((r) => within(t).getByTestId(`encryption-escrow-${r.id}`).textContent === 'Missing').map((r) => r.id);
      // The fixture's Linux device is encrypted with no escrowed key.
      expect(rows.find((r) => r.os === 'linux')).toMatchObject({ projections: { securityStatus: { encryptionStatus: 'encrypted', recoveryKeyEscrowed: false } } });

      fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: 'Key missing' }));
      await waitFor(() => expect(lastQuery(server).filter).toBeDefined());
      const conditions = lastQuery(server).filter!.conditions as Array<{ field: string; operator: string; value: unknown }>;
      expect(rows.filter((r) => conditions.every((c) => holds(r, c))).map((r) => r.id)).toEqual(missing);
      expect(missing).toEqual([uuid(2)]);
    });
    const chip = (name: string) => within(screen.getByTestId('quick-add-chips')).getByRole('button', { name });

    it('asks the server for no escrowed key on an encrypted or partial device, and clears both', async () => {
      const server = serve();
      render(<EncryptionPage />);
      await table();
      fireEvent.click(chip('Key missing'));
      await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: KEY_MISSING }));
      expect(chip('Key missing')).toHaveAttribute('aria-pressed', 'true');

      fireEvent.click(chip('Key missing'));
      await waitFor(() => expect(lastQuery(server).filter).toBeUndefined());
      expect(chip('Key missing')).toHaveAttribute('aria-pressed', 'false');
    });

    it('leaves the status chips to their own choice, and keeps it when turned off', async () => {
      const server = serve();
      render(<EncryptionPage />);
      await table();
      fireEvent.click(chip('Key missing'));
      await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: KEY_MISSING }));
      expect(chip('Encrypted')).toHaveAttribute('aria-pressed', 'false');
      expect(chip('Partial')).toHaveAttribute('aria-pressed', 'false');

      fireEvent.click(chip('Encrypted'));
      const ENCRYPTED = { field: 'securityStatus.encryptionStatus', operator: 'equals', value: 'encrypted' };
      await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: [...KEY_MISSING, ENCRYPTED] }));
      expect(chip('Key missing')).toHaveAttribute('aria-pressed', 'true');

      fireEvent.click(chip('Key missing'));
      await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: [ENCRYPTED] }));
      expect(chip('Encrypted')).toHaveAttribute('aria-pressed', 'true');
    });

    it('keeps an OS chip picked with it when turned off', async () => {
      const server = serve();
      render(<EncryptionPage />);
      await table();
      fireEvent.click(chip('Key missing'));
      fireEvent.click(chip('Windows'));
      const WINDOWS = { field: 'osType', operator: 'equals', value: 'windows' };
      await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: [...KEY_MISSING, WINDOWS] }));
      expect(chip('Key missing')).toHaveAttribute('aria-pressed', 'true');
      expect(chip('Linux')).toHaveAttribute('aria-pressed', 'false');

      fireEvent.click(chip('Key missing'));
      await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: [WINDOWS] }));
      expect(chip('Windows')).toHaveAttribute('aria-pressed', 'true');
    });

    it('is off once one of its conditions is changed, and Key escrowed replaces it', async () => {
      const server = serve();
      render(<EncryptionPage />);
      await table();
      fireEvent.click(chip('Key missing'));
      await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: KEY_MISSING }));

      fireEvent.click(chip('Key escrowed'));
      await waitFor(() => expect(lastQuery(server).filter).toEqual({
        operator: 'AND',
        conditions: [
          { field: 'securityStatus.recoveryKeyEscrowed', operator: 'equals', value: true },
          KEY_MISSING[1],
          KEY_MISSING[2],
        ],
      }));
      expect(chip('Key missing')).toHaveAttribute('aria-pressed', 'false');
      expect(chip('Key escrowed')).toHaveAttribute('aria-pressed', 'true');
    });
  });

  it('searches on the server with the list search', async () => {
    const server = serve();
    render(<EncryptionPage />);
    await table();
    fireEvent.change(screen.getByTestId('device-filter-search'), { target: { value: 'host-2' } });
    await waitFor(() => expect(lastQuery(server).search).toBe('host-2'), { timeout: 3_000 });
  });

  it('keeps the summary tiles from the encryption endpoint, method counts included', async () => {
    const server = serve();
    render(<EncryptionPage />);
    expect(await screen.findByTestId('encryption-page')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('encryption-state-total')).toHaveTextContent('7'));
    expect(screen.getByTestId('encryption-state-encrypted')).toHaveTextContent('4');
    expect(screen.getByTestId('encryption-state-partial')).toHaveTextContent('1');
    expect(screen.getByTestId('encryption-state-unencrypted')).toHaveTextContent('2');
    expect(screen.getByTestId('encryption-method-bitlocker')).toHaveTextContent('4');
    expect(screen.getByTestId('encryption-method-unknown')).toHaveTextContent('Unknown');
    // Only the summary is read from it: the rows come from the device list.
    expect(server.calls.filter((c) => c.url.startsWith('/security/encryption')).map((c) => c.url)).toEqual(['/security/encryption?limit=1']);
  });

  it('a summary answer without the summary is a failure, not an empty fleet; the list stays up', async () => {
    serve({ other: (url) => (url.startsWith('/security/encryption') ? json({ data: [] }) : undefined) });
    render(<EncryptionPage />);
    await table();
    await waitFor(() => expect(screen.getByTestId('encryption-summary-error')).toBeInTheDocument());
    expect(screen.getByTestId('encryption-state-total')).toHaveTextContent('—');
  });

  it('a list the user may not read is the access-denied state, with no tiles', async () => {
    serve({ list: json({ error: 'Forbidden' }, 403) });
    render(<EncryptionPage />);
    expect(await screen.findByTestId('security-encryption-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('encryption-state-total')).toBeNull();
  });

  it('Details shows the volumes and the recovery keys of the device', async () => {
    serve({ rows: [device(1, {
      encryptionStatus: 'partial',
      encryptionMethod: 'bitlocker',
      encryptionVolumes: [
        { drive: 'C:', encrypted: true, method: 'BitLocker', status: 'encrypted', percentEncrypted: 100 },
        { drive: 'D:', encrypted: false, method: 'None', status: null, percentEncrypted: null },
      ],
    })] });
    render(<EncryptionPage />);
    await table();
    fireEvent.click(screen.getAllByTestId(`${LIST}-inline-security-details-agent:${uuid(1)}`)[0]!);
    const drawer = await screen.findByTestId('encryption-details');
    expect(within(drawer).getByText('host-1')).toBeInTheDocument();
    const rows = within(drawer).getAllByTestId(/^encryption-volume-/);
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringMatching(/^C:YesBitLockerEncrypted \(100%\)$/),
      expect.stringMatching(/^D:NoNone-$/),
    ]);
    expect(within(drawer).getByTestId('recovery-keys-stub')).toHaveTextContent(uuid(1));
  });

  it('Details draws each volume once, two volumes with no mount point included (#13852)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    serve({ rows: [device(1, {
      encryptionStatus: 'partial',
      encryptionMethod: 'bitlocker',
      encryptionVolumes: [
        { drive: '', encrypted: true, method: 'BitLocker', status: 'encrypted', percentEncrypted: 100 },
        { drive: '', encrypted: false, method: 'None', status: null, percentEncrypted: null },
      ],
    })] });
    render(<EncryptionPage />);
    await table();
    fireEvent.click(screen.getAllByTestId(`${LIST}-inline-security-details-agent:${uuid(1)}`)[0]!);
    const drawer = await screen.findByTestId('encryption-details');
    expect(within(drawer).getAllByTestId(/^encryption-volume-/).map((r) => r.textContent)).toEqual([
      expect.stringMatching(/^YesBitLockerEncrypted \(100%\)$/),
      expect.stringMatching(/^NoNone-$/),
    ]);
    expect(error.mock.calls.filter(([msg]) => String(msg).includes('same key'))).toEqual([]);
    error.mockRestore();
  });

  it('Refresh reads the summary and the list again', async () => {
    const server = serve();
    render(<EncryptionPage />);
    await table();
    await waitFor(() => expect(screen.getByTestId('encryption-state-total')).toHaveTextContent('7'));
    const before = server.queries.length;
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(server.queries.length).toBeGreaterThan(before));
    await waitFor(() => expect(server.calls.filter((c) => c.url.startsWith('/security/encryption'))).toHaveLength(2));
  });
  it('a summary the user may not read is the access-denied state, before the list answers', async () => {
    serve({ other: (url) => (url.startsWith('/security/encryption') ? json({ error: 'Forbidden' }, 403) : undefined) });
    render(<EncryptionPage />);
    expect(await screen.findByTestId('security-encryption-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('encryption-state-total')).toBeNull();
    expect(screen.queryByTestId(`${LIST}-table`)).toBeNull();
  });

  // Every device-level method the server can store (#13852): the agent's
  // encryption collectors report `bitlocker` (Windows), `filevault` (macOS)
  // and, per protected volume, `luks` or `zfs` (Linux, linux_encryption.go);
  // the server stores `none` for an unencrypted device and `unknown` when no
  // method can be read (deriveEncryptionMethod, securityStatusValues.ts).
  const AGENT_REPORTED_METHODS = ['bitlocker', 'filevault', 'luks', 'zfs', 'none', 'unknown'];

  it('offers the method filter as every method an agent reports, as the server compares them', async () => {
    const { encryptionFilterFields } = await import('./EncryptionPage');
    const { i18n } = await import('@/lib/i18n');
    const method = encryptionFilterFields(i18n.getFixedT('en', 'security')).find((f) => f.key === 'securityStatus.encryptionMethod');
    expect(method).toMatchObject({ type: 'enum' });
    expect([...method!.enumValues!].sort()).toEqual([...AGENT_REPORTED_METHODS].sort());
    expect(method!.enumLabels).toEqual({
      bitlocker: 'BitLocker', filevault: 'FileVault', luks: 'LUKS', zfs: 'ZFS', none: 'None', unknown: 'Unknown',
    });
  });

  it('labels ZFS as "ZFS" in the method filter in every locale', async () => {
    const { encryptionFilterFields } = await import('./EncryptionPage');
    const { i18n, loadLocale } = await import('@/lib/i18n');
    for (const locale of ['en', 'pt-BR', 'es-419', 'fr-FR', 'fr-CA', 'de-DE', 'it-IT', 'tr-TR'] as const) {
      await loadLocale(locale);
      // The locale's own catalog carries it, not an English fallback.
      expect(i18n.getResource(locale, 'security', 'securityEncryptionPage.zfs'), locale).toBe('ZFS');
      const method = encryptionFilterFields(i18n.getFixedT(locale, 'security')).find((f) => f.key === 'securityStatus.encryptionMethod');
      expect(method!.enumLabels!.zfs, locale).toBe('ZFS');
    }
  });

  it('labels a ZFS device "ZFS" in the Method column', async () => {
    serve({ rows: [device(5, { encryptionStatus: 'encrypted', encryptionMethod: 'zfs', recoveryKeyEscrowed: false }, { os: 'linux' })] });
    render(<EncryptionPage />);
    expect(within(await table()).getByTestId(`encryption-method-${uuid(5)}`)).toHaveTextContent(/^ZFS$/);
  });
});
