import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_FACTS, type DeviceListSecurityStatusProjection, type DeviceSummary, type FilterCondition } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { forgetDeviceFacts } from '../devices/facts/useDeviceFacts';
import { decodeListFilter } from '../shared/list/listFilterCodec';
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

import EncryptionPage, { ENCRYPTION_TILES } from './EncryptionPage';
import { encryptionStatusLabel } from './encryptionLabels';
import { i18n } from '@/lib/i18n';
import {
  COUNTS_URL, FACTS_URL, countsAnswer, countsCalls, factsNamed, factsNotFound, filterHash, listRequest, notReportedFixture, securityStatusFixture,
} from './securityTestFixtures';

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'encryption-list';
const ORG_A = 'org-a';

// The tiles' counts: the states and Not reported are the whole list (12). The
// two devices whose state is unknown have an unknown method.
const TILES = { encrypted: 4, partial: 1, unencrypted: 2, stateUnknown: 2, notReported: 3, bitlocker: 3, filevault: 1, luks: 0, unknown: 2 };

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
    return countsAnswer(TILES)(url, body) ?? json({ data: [] });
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
    for (const name of ['Device', 'Encryption method', 'Encryption', 'Recovery key']) expect(headers).toContain(name);
    expect(within(t).getByTestId(`encryption-method-${uuid(1)}`)).toHaveTextContent('BitLocker');
    expect(within(t).getByTestId(`encryption-status-${uuid(2)}`)).toHaveTextContent('Partial');
    expect(within(t).getByTestId(`encryption-status-${uuid(3)}`)).toHaveTextContent('Unencrypted');

    for (const [name, key] of [
      ['Encryption method', 'securityStatus.encryptionMethod'],
      ['Encryption(?! method)', 'securityStatus.encryptionStatus'],
      ['Recovery key', 'securityStatus.recoveryKeyEscrowed'],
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
    // Unencrypted, or Linux: no key is expected, so none is missing.
    expect(within(t).getByTestId(`encryption-escrow-${uuid(3)}`)).toHaveTextContent(/^No$/);
    expect(within(t).getByTestId(`encryption-escrow-${uuid(4)}`)).toHaveTextContent(/^No$/);
  });

  it.each([
    ['Encrypted', { field: 'securityStatus.encryptionStatus', operator: 'equals', value: 'encrypted' }],
    ['Partial', { field: 'securityStatus.encryptionStatus', operator: 'equals', value: 'partial' }],
    ['Unencrypted', { field: 'securityStatus.encryptionStatus', operator: 'equals', value: 'unencrypted' }],
    ['Unknown', { field: 'securityStatus.encryptionStatus', operator: 'equals', value: 'unknown' }],
    ['Windows', { field: 'osType', operator: 'equals', value: 'windows' }],
    ['macOS', { field: 'osType', operator: 'equals', value: 'macos' }],
    ['Linux', { field: 'osType', operator: 'equals', value: 'linux' }],
    ['Key escrowed', { field: 'securityStatus.recoveryKeyEscrowed', operator: 'equals', value: true }],
    ['Not reported', { field: 'securityStatus.reported', operator: 'equals', value: false }],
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
      { field: 'securityStatus.encryptionStatus', operator: 'notEquals', value: 'unknown' },
      { field: 'osType', operator: 'notEquals', value: 'linux' },
    ];

    // The server's reading of an equals / notEquals condition on one row.
    const fieldOf = (row: DeviceSummary, field: string): unknown =>
      field === 'osType'
        ? row.os
        : (row.projections?.securityStatus as Record<string, unknown> | undefined)?.[field.replace('securityStatus.', '')];
    // A report value's condition never holds on a device with no report, on
    // either side (#13852); recoveryKeyEscrowed is the key table's, not the report's.
    const holds = (row: DeviceSummary, c: { field: string; operator: string; value: unknown }) => {
      const status = row.projections?.securityStatus as { reported?: boolean } | undefined;
      const fromReport = c.field.startsWith('securityStatus.') && c.field !== 'securityStatus.recoveryKeyEscrowed';
      if (fromReport && status?.reported === false) return false;
      return c.operator === 'equals' ? fieldOf(row, c.field) === c.value : fieldOf(row, c.field) !== c.value;
    };

    it('lists no device without a security report, as its cell reads no Missing (#13852)', async () => {
      const rows = [
        ...ROWS(),
        summary(5, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: notReportedFixture() } }),
        device(6, { encryptionStatus: 'unknown', encryptionMethod: 'unknown', recoveryKeyEscrowed: false }),
      ];
      const server = serve({ rows });
      render(<EncryptionPage />);
      const t = await table();
      expect(within(t).getByTestId(`encryption-escrow-${uuid(5)}`)).toHaveTextContent(/^No$/);
      // Nor one whose state is unknown: it is not known to be encrypted.
      expect(within(t).getByTestId(`encryption-escrow-${uuid(6)}`)).toHaveTextContent(/^No$/);
      fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: 'Key missing' }));
      await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: KEY_MISSING }));
      // The chip's own condition alone would take the device (no key escrowed); its
      // requirement on the encryption status leaves it out.
      expect(holds(rows[4]!, KEY_MISSING[0]!)).toBe(true);
      expect(rows.filter((r) => KEY_MISSING.every((c) => holds(r, c))).map((r) => r.id)).toEqual([uuid(2)]);
    });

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

    it('is off once one of its conditions is changed, and Key escrowed replaces it with the extra conditions it added (#14446)', async () => {
      const server = serve();
      render(<EncryptionPage />);
      await table();
      fireEvent.click(chip('Key missing'));
      await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: KEY_MISSING }));

      fireEvent.click(chip('Key escrowed'));
      await waitFor(() => expect(lastQuery(server).filter).toEqual({
        operator: 'AND',
        conditions: [{ field: 'securityStatus.recoveryKeyEscrowed', operator: 'equals', value: true }],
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

  it('reads the tiles as counts over the list\'s own query, each the condition of its quick filter (#13852)', async () => {
    const server = serve();
    render(<EncryptionPage />);
    await table();
    await waitFor(() => expect(screen.getByTestId('encryption-state-total')).toHaveTextContent('12'));
    // Six tiles beside each other are too narrow for their labels below 1280 px.
    expect(screen.getByTestId('encryption-state-total').parentElement!.className).not.toContain('lg:grid-cols-6');
    expect(screen.getByTestId('encryption-state-encrypted')).toHaveTextContent('4');
    expect(screen.getByTestId('encryption-state-partial')).toHaveTextContent('1');
    expect(screen.getByTestId('encryption-state-unencrypted')).toHaveTextContent('2');
    expect(screen.getByTestId('encryption-state-unknown')).toHaveTextContent('Unknown2');
    expect(screen.getByTestId('encryption-state-not-reported')).toHaveTextContent('Not reported3');
    expect(screen.getByTestId('encryption-method-bitlocker')).toHaveTextContent('3');
    // Method none is exactly an unencrypted device.
    expect(screen.getByTestId('encryption-method-none')).toHaveTextContent('2');
    expect(screen.getByTestId('encryption-method-unknown')).toHaveTextContent('Unknown2');
    // Other is what the named methods and Unknown leave of the devices that are not unencrypted: 4 + 1 + 2 - 3 - 1 - 0 - 2.
    expect(screen.getByTestId('encryption-method-other')).toHaveTextContent('Other1');
    // The endpoint's summary is not read: counts requests over the list's query, at most 8 counts each.
    expect(server.calls.filter((c) => c.url.startsWith('/security/'))).toEqual([]);
    const requests = countsCalls(server);
    for (const request of requests) {
      expect(request.query).toMatchObject({ scope: {}, class: 'agent', include: [{ name: 'securityStatus', args: {} }] });
      expect(request.query.filter).toBeUndefined();
      expect(request.query.search).toBeUndefined();
      expect(request.counts.length).toBeLessThanOrEqual(8);
    }
    const counts = requests.flatMap((request) => request.counts);
    expect(counts.map((c) => c.key)).toEqual(['encrypted', 'partial', 'unencrypted', 'stateUnknown', 'notReported', 'bitlocker', 'filevault', 'luks', 'unknown']);
    // Each state tile is its quick filter's condition: clicking the chip lists the tile's devices.
    for (const [key, label] of [['encrypted', 'Encrypted'], ['partial', 'Partial'], ['unencrypted', 'Unencrypted'], ['stateUnknown', 'Unknown'], ['notReported', 'Not reported']]) {
      fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByText(label));
      const chip = counts.find((c) => c.key === key)!.filter;
      await waitFor(() => expect(lastQuery(server).filter).toEqual(chip));
      fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByText(label));
      await waitFor(() => expect(lastQuery(server).filter).toBeUndefined());
    }
  }, 15_000);

  it('switching organization asks for that organization\'s tiles', async () => {
    const server = serve();
    render(<EncryptionPage />);
    await waitFor(() => expect(screen.getByTestId('encryption-state-total')).toHaveTextContent('12'));
    act(() => useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never));
    await waitFor(() => expect(countsCalls(server).at(-1)!.query.scope).toEqual({ orgIds: [ORG_A] }));
  });

  it('a counts answer without every tile is a failure, not an empty fleet; the list stays up', async () => {
    serve({ other: (url) => (url === COUNTS_URL ? json({ counts: { encrypted: 1 }, evaluatedAt: new Date(0).toISOString() }) : undefined) });
    render(<EncryptionPage />);
    await table();
    await waitFor(() => expect(screen.getByTestId('encryption-summary-error')).toBeInTheDocument());
    expect(screen.getByTestId('encryption-state-total')).toHaveTextContent('—');
    expect(screen.getByTestId('encryption-state-not-reported')).toHaveTextContent('—');
  });

  it('a report whose state could not be read is Unknown, never Unencrypted', async () => {
    serve({ rows: [device(9, { encryptionStatus: 'unknown', encryptionMethod: 'unknown', recoveryKeyEscrowed: false })] });
    render(<EncryptionPage />);
    const t = await table();
    expect(within(t).getByTestId(`encryption-status-${uuid(9)}`)).toHaveTextContent(/^Unknown$/);
    expect(within(t).getByTestId(`encryption-method-${uuid(9)}`)).toHaveTextContent(/^Unknown$/);
  });

  it('a device with no security report says so, never Unencrypted or None (#13852)', async () => {
    serve({ rows: [
      summary(7, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: notReportedFixture() } }),
      summary(8, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: notReportedFixture(true) } }),
    ] });
    render(<EncryptionPage />);
    const t = await table();
    expect(within(t).getByTestId(`encryption-method-${uuid(7)}`)).toHaveTextContent(/^Not reported$/);
    expect(within(t).getByTestId(`encryption-status-${uuid(7)}`)).toHaveTextContent(/^Not reported$/);
    // Not "Missing": the device is not known to be encrypted.
    expect(within(t).getByTestId(`encryption-escrow-${uuid(7)}`)).toHaveTextContent(/^No$/);
    // The escrow value is the keys', not the report's.
    expect(within(t).getByTestId(`encryption-escrow-${uuid(8)}`)).toHaveTextContent('Escrowed');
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
        { drive: 'E:', encrypted: null, method: 'unknown', status: null, percentEncrypted: null },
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
      expect.stringMatching(/^D:NoNoneNot reported$/),
      expect.stringMatching(/^E:UnknownUnknownNot reported$/),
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
      expect.stringMatching(/^NoNoneNot reported$/),
    ]);
    expect(error.mock.calls.filter(([msg]) => String(msg).includes('same key'))).toEqual([]);
    error.mockRestore();
  });

  it('Details of a device that sent no volumes name none', async () => {
    // The row the API puts in for a report without volumes.
    serve({ rows: [device(1, {
      encryptionStatus: 'encrypted',
      encryptionMethod: 'bitlocker',
      encryptionVolumes: [{ drive: 'C:', encrypted: true, method: 'BitLocker', status: null, percentEncrypted: null }],
    })] });
    render(<EncryptionPage />);
    await table();
    fireEvent.click(screen.getAllByTestId(`${LIST}-inline-security-details-agent:${uuid(1)}`)[0]!);
    const drawer = await screen.findByTestId('encryption-details');
    expect(drawer).toHaveTextContent('This device did not report its volumes.');
    expect(drawer).not.toHaveTextContent('C:');
  });

  it('BitLocker\'s volume states are words, not its codes', () => {
    const t = i18n.getFixedT('en', 'security');
    expect(['FullyDecrypted', 'FullyEncrypted', 'EncryptionInProgress', 'DecryptionInProgress', 'EncryptionSuspended', 'DecryptionSuspended',
      'FullyEncryptedWipeInProgress', 'FullyEncryptedWipeSuspended', 'Unknown'].map((status) => encryptionStatusLabel(status, t))).toEqual([
      'Fully decrypted', 'Fully Encrypted', 'Encryption in progress', 'Decryption in progress', 'Encryption paused', 'Decryption paused',
      'Fully encrypted, free space being wiped', 'Fully encrypted, free space wipe paused', 'Unknown',
    ]);
  });

  describe('the details in the address', () => {
    const open = () => fireEvent.click(screen.getAllByTestId(`${LIST}-inline-security-details-agent:${uuid(1)}`)[0]!);

    it('name the open device beside the list\'s own keys, and leave when it closes', async () => {
      window.history.replaceState(null, '', '/security/encryption#q=host');
      serve();
      render(<EncryptionPage />);
      await table();
      open();
      await screen.findByTestId('encryption-details');
      expect(window.location.hash).toMatch(/^#q=host(&|$)/);
      expect(new URLSearchParams(window.location.hash.slice(1)).get('details')).toBe(uuid(1));
      fireEvent.click(within(screen.getByTestId('encryption-details')).getByRole('button', { name: /close/i }));
      await waitFor(() => expect(screen.queryByTestId('encryption-details')).toBeNull());
      await waitFor(() => expect(window.location.hash).not.toContain('details'));
      expect(window.location.hash).toMatch(/^#q=host/);
      expect(window.location.hash).not.toContain('details');
    });

    it('close with Back, and closing them takes their step with it: the next Back leaves the page', async () => {
      window.history.replaceState(null, '', '/before');
      window.history.pushState(null, '', '/security/encryption');
      serve();
      render(<EncryptionPage />);
      await table();
      const details = () => screen.queryByTestId('encryption-details');

      open();
      await waitFor(() => expect(details()).not.toBeNull());
      act(() => window.history.back());
      await waitFor(() => expect(details()).toBeNull());
      expect(window.location.hash).not.toContain('details');

      open();
      await waitFor(() => expect(details()).not.toBeNull());
      fireEvent.click(within(details()!).getByRole('button', { name: /close/i }));
      await waitFor(() => expect(window.location.hash).not.toContain('details'));
      expect(details()).toBeNull();
      expect(window.location.pathname).toBe('/security/encryption');
      act(() => window.history.back());
      await waitFor(() => expect(window.location.pathname).toBe('/before'));
    });

    it('step back once when they are closed twice', async () => {
      window.history.replaceState(null, '', '/before');
      window.history.pushState(null, '', '/security/encryption');
      serve();
      render(<EncryptionPage />);
      await table();
      open();
      const drawer = await screen.findByTestId('encryption-details');
      const back = vi.spyOn(window.history, 'back');
      const close = within(drawer).getByRole('button', { name: /close/i });
      act(() => { close.click(); close.click(); });
      expect(back).toHaveBeenCalledTimes(1);
      back.mockRestore();
      await waitFor(() => expect(window.location.hash).not.toContain('details'));
      expect(window.location.pathname).toBe('/security/encryption');
      // And they open and close again.
      open();
      fireEvent.click(within(await screen.findByTestId('encryption-details')).getByRole('button', { name: /close/i }));
      await waitFor(() => expect(window.location.hash).not.toContain('details'));
      expect(window.location.pathname).toBe('/security/encryption');
    });

    it('stay on the page when details opened by a link are closed', async () => {
      window.history.replaceState(null, '', '/before');
      window.history.pushState(null, '', `/security/encryption#details=${uuid(1)}`);
      serve();
      render(<EncryptionPage />);
      const drawer = await screen.findByTestId('encryption-details');
      fireEvent.click(within(drawer).getByRole('button', { name: /close/i }));
      await waitFor(() => expect(window.location.hash).not.toContain('details'));
      expect(window.location.pathname).toBe('/security/encryption');
    });

    it('ignore an address that names no device', async () => {
      window.history.replaceState(null, '', '/security/encryption#details=..%2F..%2Fusers');
      serve();
      render(<EncryptionPage />);
      await table();
      expect(screen.queryByTestId('security-details-not-listed')).toBeNull();
    });

    it('open that device again from a copied link, its name leading to the device', async () => {
      window.history.replaceState(null, '', `/security/encryption#details=${uuid(1)}`);
      serve();
      render(<EncryptionPage />);
      const drawer = await screen.findByTestId('encryption-details');
      expect(within(drawer).getByRole('link', { name: 'host-1' })).toHaveAttribute('href', `/devices/${uuid(1)}`);
    });

    it('say so when the list of the link does not hold the device', async () => {
      window.history.replaceState(null, '', `/security/encryption#details=${uuid(99)}`);
      serve();
      render(<EncryptionPage />);
      const drawer = await screen.findByTestId('security-details-not-listed');
      expect(drawer).toHaveTextContent('This device is not on the page of the list that this link opens.');
      expect(within(drawer).getByRole('link', { name: 'Open the device' })).toHaveAttribute('href', `/devices/${uuid(99)}`);
    });
  });

  it('each tile opens the devices it counts, in the list below', async () => {
    const server = serve();
    render(<EncryptionPage />);
    await table();
    await waitFor(() => expect(screen.getByTestId('encryption-state-total')).toHaveTextContent('12'));
    for (const [testId, key] of [
      ['encryption-state-encrypted', 'encrypted'], ['encryption-state-partial', 'partial'], ['encryption-state-unencrypted', 'unencrypted'],
      ['encryption-state-unknown', 'stateUnknown'], ['encryption-state-not-reported', 'notReported'], ['encryption-method-bitlocker', 'bitlocker'],
      ['encryption-method-filevault', 'filevault'], ['encryption-method-luks', 'luks'], ['encryption-method-none', 'unencrypted'], ['encryption-method-unknown', 'unknown'],
    ]) {
      const link = screen.getByTestId(testId).closest('a')!;
      fireEvent.click(link);
      const condition = ENCRYPTION_TILES[key as keyof typeof ENCRYPTION_TILES];
      await waitFor(() => expect(lastQuery(server).filter).toEqual(condition ? { operator: 'AND', conditions: [condition] } : undefined));
    }
    // Other is no filter of the list; the total is the list without one.
    expect(screen.getByTestId('encryption-method-other').closest('a')).toBeNull();
    fireEvent.click(screen.getByTestId('encryption-state-total').closest('a')!);
    await waitFor(() => expect(lastQuery(server).filter).toBeUndefined());
  }, 15_000);

  it('Refresh reads the tiles and the list again', async () => {
    const server = serve();
    render(<EncryptionPage />);
    await table();
    await waitFor(() => expect(screen.getByTestId('encryption-state-total')).toHaveTextContent('12'));
    const before = server.queries.length;
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(server.queries.length).toBeGreaterThan(before));
    // Two counts requests a read.
    await waitFor(() => expect(countsCalls(server)).toHaveLength(4));
  });
  it('tiles the user may not read are the access-denied state, before the list answers', async () => {
    serve({ other: (url) => (url === COUNTS_URL ? json({ error: 'Forbidden' }, 403) : undefined) });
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

  it('labels a ZFS device "ZFS" in the Encryption method column', async () => {
    serve({ rows: [device(5, { encryptionStatus: 'encrypted', encryptionMethod: 'zfs', recoveryKeyEscrowed: false }, { os: 'linux' })] });
    render(<EncryptionPage />);
    expect(within(await table()).getByTestId(`encryption-method-${uuid(5)}`)).toHaveTextContent(/^ZFS$/);
  });
});

describe('EncryptionPage: links, "Open in Devices" and older servers (#15690)', () => {
  beforeEach(() => forgetDeviceFacts());
  const open = async (hash: string, facts = factsNotFound) => {
    window.history.replaceState(null, '', `/security/encryption${hash}`);
    const server = serve({ other: facts });
    render(<EncryptionPage />);
    await table();
    return server;
  };
  const only = (...conditions: FilterCondition[]) => ({ filter: { operator: 'AND', conditions } });
  const LINKS: Array<[string, Record<string, unknown>]> = [
    ['', {}],
    ['#class=agent', {}],
    ...Object.values(ENCRYPTION_TILES as Record<string, FilterCondition | null>).flatMap((tile): Array<[string, Record<string, unknown>]> => (tile ? [[filterHash(tile), only(tile)]] : [])),
    ...([
      { field: 'securityStatus.encryptionStatus', operator: 'notIn', value: ['encrypted', 'unknown'] },
      { field: 'securityStatus.encryptionMethod', operator: 'notEquals', value: 'zfs' },
      { field: 'securityStatus.recoveryKeyEscrowed', operator: 'equals', value: false },
      { field: 'osType', operator: 'notEquals', value: 'linux' },
    ] as FilterCondition[]).map((condition): [string, Record<string, unknown>] => [filterHash(condition), only(condition)]),
    ['#q=host&sort=securityStatus.encryptionMethod.desc', { search: 'host', sort: { key: 'securityStatus.encryptionMethod', dir: 'desc' } }],
    [`#details=${uuid(2)}`, {}],
  ];

  it.each([['an older server', factsNotFound], ['a server that names the facts', factsNamed]])('an old link gives the same request: %s', async (_name, facts) => {
    for (const [hash, request] of LINKS) {
      const server = await open(hash, facts);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      // One request, and exactly this one: no other devices, order or data.
      expect(server.queries, hash).toEqual([listRequest(request)]);
      cleanup();
      forgetDeviceFacts();
    }
  }, 15_000);

  it('saved columns, order and sort survive', async () => {
    window.localStorage.setItem('breeze.list.u1.security.encryption', JSON.stringify({
      v: 1, pageSize: 100, sort: { key: 'securityStatus.recoveryKeyEscrowed', dir: 'desc' },
      columns: ['recoveryKeyEscrowed', 'encryptionStatus', 'encryptionMethod', 'hostname'].map((id) => ({ id, visible: true })).concat({ id: 'os', visible: false }),
    }));
    const server = await open('');
    expect(server.queries).toEqual([listRequest({ pageSize: 100, sort: { key: 'securityStatus.recoveryKeyEscrowed', dir: 'desc' } })]);
    const headers = within(await table()).getAllByRole('columnheader').map((h) => h.textContent?.trim()).filter(Boolean);
    expect(headers.slice(0, -1)).toEqual(['Recovery key', 'Encryption', 'Encryption method', 'Device']);
  });

  it('Open in Devices carries filters and show=security', async () => {
    const condition: FilterCondition = { field: 'securityStatus.encryptionMethod', operator: 'in', value: ['bitlocker', 'luks'] };
    await open(`${filterHash(condition)}&q=web`, factsNamed);
    const link = await screen.findByTestId(`${LIST}-open-in-devices`);
    const [path, hash] = link.getAttribute('href')!.split('#');
    const params = new URLSearchParams(hash);
    expect(path).toBe('/devices');
    expect([params.get('class'), params.get('show'), params.get('q')]).toEqual(['agent', 'security', 'web']);
    expect(decodeListFilter(params.get('filters')!)).toEqual({ operator: 'AND', conditions: [condition] });
  });

  it('without the answer the page still works: its columns, filters and tiles, and no link to a list that does not know them', async () => {
    const server = await open('');
    await waitFor(() => expect(server.calls.some((c) => c.url === FACTS_URL)).toBe(true));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(within(await table()).getAllByTestId(/^encryption-status-/)).toHaveLength(4);
    expect(screen.queryByTestId(`${LIST}-open-in-devices`)).toBeNull();
    fireEvent.click(screen.getByTestId('filter-more-button'));
    for (const fact of DEVICE_FACTS.security.fields) expect(screen.getByTestId(`filter-add-field-${fact.key}`)).toBeInTheDocument();
  });

  it('the method is picked from a list, as the server compares its values, and never typed', async () => {
    await open('', factsNamed);
    fireEvent.click(screen.getByTestId('filter-more-button'));
    expect(screen.getAllByTestId('filter-add-field-securityStatus.encryptionMethod').map((item) => item.textContent)).toEqual(['Encryption method']);
    fireEvent.click(screen.getByTestId('filter-add-field-securityStatus.encryptionMethod'));
    fireEvent.click(await screen.findByTestId('filter-chip-securityStatus.encryptionMethod'));
    const select = await screen.findByTestId('value-enum-select');
    expect([...select.querySelectorAll('option:not([disabled])')].map((option) => option.textContent)).toEqual(['BitLocker', 'FileVault', 'LUKS', 'ZFS', 'None', 'Unknown']);
  });
});
