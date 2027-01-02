import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PamAuditTab, { buildAuditCsv } from './PamAuditTab';
import { fetchWithAuth } from '../../stores/auth';
import type { ElevationRequest } from './types';
import { onDesktop } from './desktopTestKit';

onDesktop();

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

vi.mock('@/lib/navigation', () => ({
  navigateTo: vi.fn(),
}));

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

function makeJsonResponse(payload: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

const decided: ElevationRequest = {
  id: 'aud-1',
  orgId: 'org-1',
  deviceId: 'dev-1',
  deviceHostname: 'WS-CHARLIE',
  flowType: 'ai_tool_action',
  toolName: 'run_script',
  riskTier: 2,
  subjectUsername: 'device-user',
  reason: 'Restart spooler, "quoted"',
  status: 'denied',
  denialReason: 'Out of window',
  deniedByUserId: 'deadbeef-0000-4000-8000-000000000001',
  deniedByName: 'Jane Admin',
  requestedAt: '2026-06-10T12:00:00.000Z',
};

describe('PamAuditTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders history rows with filters', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        success: true,
        requests: [decided],
        pagination: { page: 1, limit: 50, total: 1 },
      }),
    );
    render(<PamAuditTab liveTick={0} />);
    await waitFor(() => {
      expect(screen.getByTestId('pam-audit-row-aud-1')).toBeInTheDocument();
    });
    expect(screen.getByText('Run a script')).toBeInTheDocument();
    // ai_tool_action rows carry a risk tier badge next to the target.
    expect(screen.getByTestId('pam-audit-risk-tier-aud-1')).toHaveTextContent('T2');
  });

  it('shows the decider display name, falling back to a truncated user id', async () => {
    const revokedNoName: ElevationRequest = {
      ...decided,
      id: 'aud-2',
      status: 'revoked',
      deniedByUserId: null,
      deniedByName: null,
      revokedByUserId: 'deadbeef-0000-4000-8000-000000000001',
    };
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        success: true,
        requests: [decided, revokedNoName],
        pagination: { page: 1, limit: 50, total: 2 },
      }),
    );
    render(<PamAuditTab liveTick={0} />);
    await waitFor(() => screen.getByTestId('pam-audit-row-aud-1'));
    expect(screen.getByTestId('pam-audit-decided-by-aud-1')).toHaveTextContent('by Jane Admin');
    expect(screen.getByTestId('pam-audit-decided-by-aud-1')).not.toHaveTextContent('deadbeef');
    expect(screen.getByTestId('pam-audit-decided-by-aud-2')).toHaveTextContent('by deadbeef…');
  });

  it('shows the status before the flow', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ requests: [decided], pagination: { page: 1, limit: 50, total: 1 } }));
    render(<PamAuditTab liveTick={0} />);
    const cells = within(await screen.findByTestId('pam-audit-row-aud-1')).getAllByRole('cell');
    const heads = screen.getAllByRole('columnheader').map((head) => head.textContent);
    expect(heads.slice(-2)).toEqual(['Status', 'Flow']);
    expect(cells.at(-2)).toHaveTextContent('Denied');
    expect(cells.at(-1)).toHaveTextContent('AI tool action');
  });

  it('refetches on a liveTick bump without clearing rendered rows', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        success: true,
        requests: [decided],
        pagination: { page: 1, limit: 50, total: 1 },
      }),
    );
    const { rerender } = render(<PamAuditTab liveTick={0} />);
    await waitFor(() => screen.getByTestId('pam-audit-row-aud-1'));
    const callsBefore = fetchWithAuthMock.mock.calls.length;

    // The refresh fetch never resolves so we can observe the mid-refresh state.
    fetchWithAuthMock.mockImplementation(() => new Promise(() => {}) as Promise<Response>);
    rerender(<PamAuditTab liveTick={1} />);

    await waitFor(() => {
      expect(fetchWithAuthMock.mock.calls.length).toBe(callsBefore + 1);
    });
    // Rows stay rendered — no loading spinner replaces the table.
    expect(screen.getByTestId('pam-audit-row-aud-1')).toBeInTheDocument();
    expect(screen.queryByText(/Loading audit history/)).toBeNull();
  });

  it('refetches with a status filter applied', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        success: true,
        requests: [],
        pagination: { page: 1, limit: 50, total: 0 },
      }),
    );
    render(<PamAuditTab liveTick={0} />);
    await waitFor(() => screen.getByTestId('pam-audit-filter-status'));
    // #8971: auditors can filter to requests the device user withdrew.
    const statusFilter = screen.getByTestId('pam-audit-filter-status') as HTMLSelectElement;
    expect(Array.from(statusFilter.options).map((o) => o.value)).toContain('withdrawn');
    fireEvent.change(screen.getByTestId('pam-audit-filter-status'), {
      target: { value: 'denied' },
    });
    await waitFor(() => {
      expect(
        fetchWithAuthMock.mock.calls.some((c) => String(c[0]).includes('status=denied')),
      ).toBe(true);
    });
  });

  it('disables export when there are no rows', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        success: true,
        requests: [],
        pagination: { page: 1, limit: 50, total: 0 },
      }),
    );
    render(<PamAuditTab liveTick={0} />);
    await waitFor(() => {
      expect(screen.getByTestId('pam-audit-export-btn')).toBeDisabled();
    });
  });
});

describe('buildAuditCsv', () => {
  it('escapes quotes, commas, and newlines per RFC 4180', () => {
    const csv = buildAuditCsv([decided]);
    const lines = csv.split('\n');
    expect(lines[0]).toContain('"id","requestedAt","status"');
    expect(lines[1]).toContain('"Restart spooler, ""quoted"""');
    expect(lines[1]).toContain('run_script');
    expect(lines[1]).toContain('WS-CHARLIE');
  });

  it('falls back to deviceId when hostname is missing', () => {
    const csv = buildAuditCsv([{ ...decided, deviceHostname: null }]);
    expect(csv.split('\n')[1]).toContain('dev-1');
  });

  it('exports decider columns, preferring display names over user ids', () => {
    const csv = buildAuditCsv([decided]);
    const lines = csv.split('\n');
    expect(lines[0]).toContain('"approvedBy","deniedBy","revokedBy"');
    expect(lines[1]).toContain('Jane Admin');
    expect(lines[1]).not.toContain('deadbeef');

    // Without the join, the full user id is exported (audit-grade fallback).
    const fallbackCsv = buildAuditCsv([{ ...decided, deniedByName: null }]);
    expect(fallbackCsv.split('\n')[1]).toContain('deadbeef-0000-4000-8000-000000000001');
  });

  it('exports decision provenance columns (source + matched policy/rule names)', () => {
    const csv = buildAuditCsv([
      {
        ...decided,
        decisionSource: 'pam_rule',
        pamRuleName: 'Allow run_script',
        matchedPolicyName: null,
      },
    ]);
    const lines = csv.split('\n');
    expect(lines[0]).toContain('decisionSource');
    expect(lines[0]).toContain('matchedPolicyName');
    expect(lines[0]).toContain('pamRuleName');
    expect(lines[1]).toContain('pam_rule');
    expect(lines[1]).toContain('Allow run_script');
  });

  it('emits empty (quoted) provenance cells when null', () => {
    // Use a comma-free reason so a naive split lines up with the header.
    const csv = buildAuditCsv([{ ...decided, reason: 'Restart spooler' }]);
    // Header cells are RFC-4180 quoted by the shared serializer too, so match
    // the quoted column name.
    const header = csv.split('\n')[0].split(',');
    const row = csv.split('\n')[1].split(',');
    for (const col of ['decisionSource', 'matchedPolicyName', 'pamRuleName']) {
      const idx = header.indexOf(`"${col}"`);
      expect(idx, `column ${col} missing from header`).toBeGreaterThanOrEqual(0);
      expect(row[idx]).toBe('""');
    }
  });

  // #8971: a withdrawn row carries its cause into the export, and every
  // other row exports empty cells for the two new trailing columns.
  it('exports withdrawnAt and withdrawnReason as trailing columns', () => {
    const at = '2026-06-10T12:00:05.000Z';
    const csv = buildAuditCsv([
      { ...decided, reason: 'Restart spooler', status: 'withdrawn', withdrawnAt: at, withdrawnReason: 'user_denied' },
      { ...decided, reason: 'Restart spooler' },
    ]);
    const [headerLine, withdrawnLine, otherLine] = csv.split('\n');
    const header = headerLine.split(',');
    expect(header.slice(-4, -2)).toEqual(['"withdrawnAt"', '"withdrawnReason"']);
    expect(withdrawnLine.split(',').slice(-4, -2)).toEqual([`"${at}"`, '"user_denied"']);
    expect(otherLine.split(',').slice(-4, -2)).toEqual(['""', '""']);
  });

  // #14760: the column a consumer already reads keeps the hostname; the name
  // shown on screen is a later column.
  it('keeps every earlier column in place and appends the device name', () => {
    const csv = buildAuditCsv([
      { ...decided, reason: 'r', deviceDisplayName: 'Front Desk PC' },
      { ...decided, reason: 'r', deviceHostname: 'SNAPSHOT-HOST', deviceDisplayName: null },
      { ...decided, reason: 'r', deviceHostname: null, deviceDisplayName: null },
    ]);
    const cells = csv.split('\n').map((line) => line.split(',').map((cell) => cell.slice(1, -1)));
    expect(cells[0]).toEqual([
      'id', 'requestedAt', 'status', 'flowType', 'device', 'site', 'user', 'target', 'signer', 'hash',
      'toolName', 'riskTier', 'reason', 'denialReason', 'revokedReason', 'approvedBy', 'deniedBy', 'revokedBy',
      'approvedAt', 'expiresAt', 'decisionSource', 'matchedPolicyName', 'pamRuleName', 'withdrawnAt',
      'withdrawnReason', 'deviceName', 'Organization',
    ]);
    expect(cells.slice(1).map((row) => [row[4], row.at(-2)])).toEqual([
      ['WS-CHARLIE', 'Front Desk PC'],
      ['SNAPSHOT-HOST', 'SNAPSHOT-HOST'],
      ['dev-1', 'dev-1'],
    ]);
  });

  it('says last whose an entry is, and leaves that empty where the name is not known', () => {
    const csv = buildAuditCsv([decided, { ...decided, orgId: 'org-2' }], [{ id: 'org-1', name: 'Acme, Inc.' }]);
    const [header, known, unknown] = csv.split('\n');
    expect(header).toMatch(/,"deviceName","Organization"$/);
    expect(known).toMatch(/,"WS-CHARLIE","Acme, Inc\."$/);
    expect(unknown).toMatch(/,"WS-CHARLIE",""$/);
  });

  it('an organization name that starts with = is text in a spreadsheet, not a formula', () => {
    const csv = buildAuditCsv([decided], [{ id: 'org-1', name: '=1+1' }]);
    expect(csv).toMatch(/,"'=1\+1"$/);
  });

  it('neutralizes spreadsheet-formula injection in agent-supplied fields', () => {
    const malicious: ElevationRequest = {
      ...decided,
      deviceHostname: '=cmd()|/C calc',
      subjectUsername: '+HYPERLINK("http://evil","click")',
      reason: '@SUM(1+1)',
    };
    const line = buildAuditCsv([malicious]).split('\n')[1];
    // Leading formula chars are prefixed with a single quote inside the quoted cell.
    expect(line).toContain('"\'=cmd()|/C calc"');
    expect(line).toContain('"\'+HYPERLINK(');
    expect(line).toContain('"\'@SUM(1+1)"');
  });
});

describe('PamAuditTab device cell', () => {
  it('links the device by hostname, or by id when the row has no hostname', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        success: true,
        requests: [decided, { ...decided, id: 'aud-2', deviceId: 'dev-2', deviceHostname: null }],
        pagination: { page: 1, limit: 50, total: 2 },
      }),
    );
    render(<PamAuditTab liveTick={0} />);

    expect(await screen.findByRole('link', { name: 'WS-CHARLIE' })).toHaveAttribute('href', '/devices/dev-1');
    expect(screen.getByRole('link', { name: 'dev-2' })).toHaveAttribute('href', '/devices/dev-2');
  });

  it('names the device by its display name, keeping the hostname when there is none (#14589)', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        success: true,
        requests: [
          { ...decided, deviceDisplayName: 'Front Desk PC' },
          { ...decided, id: 'aud-2', deviceId: 'dev-2', deviceHostname: 'SNAPSHOT-HOST', deviceDisplayName: null },
        ],
        pagination: { page: 1, limit: 50, total: 2 },
      }),
    );
    render(<PamAuditTab liveTick={0} />);

    expect(await screen.findByRole('link', { name: 'Front Desk PC' })).toHaveAttribute('href', '/devices/dev-1');
    expect(screen.getByRole('link', { name: 'SNAPSHOT-HOST' })).toHaveAttribute('href', '/devices/dev-2');
    expect(screen.getByText('WS-CHARLIE')).toHaveAttribute('title', 'WS-CHARLIE');
    expect(screen.getAllByText('SNAPSHOT-HOST')).toHaveLength(1);
  });
});

describe('PamAuditTab date range (F2)', () => {
  const tz = process.env.TZ;
  beforeEach(() => {
    vi.clearAllMocks();
    // West of UTC: midnight UTC is still the evening of the day before.
    process.env.TZ = 'America/New_York';
  });
  afterEach(() => {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  });

  it('covers the whole of both chosen days, in the user\'s own time', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({ success: true, requests: [], pagination: { page: 1, limit: 50, total: 0 } }),
    );
    render(<PamAuditTab liveTick={0} />);
    fireEvent.change(await screen.findByTestId('pam-audit-filter-from'), { target: { value: '2026-06-10' } });
    fireEvent.change(screen.getByTestId('pam-audit-filter-to'), { target: { value: '2026-06-10' } });
    await waitFor(() => {
      const last = new URL(String(fetchWithAuthMock.mock.calls.at(-1)![0]), 'http://x').searchParams;
      expect(last.get('from')).toBe('2026-06-10T04:00:00.000Z');
      expect(last.get('to')).toBe('2026-06-11T03:59:59.999Z');
    });
  });
});

describe('PamAuditTab export limit (F3)', () => {
  let download = '';
  const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  beforeEach(() => {
    vi.clearAllMocks();
    download = '';
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      download = this.download;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    URL.createObjectURL = original.create;
    URL.revokeObjectURL = original.revoke;
  });

  function serve(total: number) {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      const params = new URL(url, 'http://x').searchParams;
      const [page, limit] = [Number(params.get('page')), Number(params.get('limit'))];
      const count = Math.max(0, Math.min(limit, total - (page - 1) * limit));
      return makeJsonResponse({
        success: true,
        requests: Array.from({ length: count }, (_, i) => ({ ...decided, id: `r-${page}-${i}` })),
        pagination: { page, limit, total },
      });
    });
  }

  it('says before and after that only the newest 1,000 of the matching rows are in the file', async () => {
    serve(1234);
    render(<PamAuditTab liveTick={0} />);
    expect(await screen.findByTestId('pam-audit-export-limit')).toHaveTextContent(
      'An export holds the newest 1,000 of these 1,234 requests. Narrow the filters to export the rest.',
    );
    fireEvent.click(screen.getByTestId('pam-audit-export-btn'));
    await waitFor(() => expect(download).toMatch(/^pam-audit-\d{4}-\d{2}-\d{2}-newest-1000\.csv$/));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({
      type: 'warning',
      message: 'Exported 1,000 of 1,234 requests. The older ones are not in the file.',
    });
  });

  it("names the file after the person's own day, like the filters", async () => {
    const tz = process.env.TZ;
    process.env.TZ = 'America/New_York';
    // 9 March in the evening there, already 10 March in UTC.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-10T02:00:00Z') });
    try {
      serve(1);
      render(<PamAuditTab liveTick={0} />);
      await screen.findByTestId('pam-audit-row-r-1-0');
      fireEvent.click(screen.getByTestId('pam-audit-export-btn'));
      await waitFor(() => expect(download).toBe('pam-audit-2026-03-09.csv'));
    } finally {
      vi.useRealTimers();
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  it('says nothing about a limit when every matching row fits', async () => {
    serve(1000);
    render(<PamAuditTab liveTick={0} />);
    await screen.findByTestId('pam-audit-row-r-1-0');
    expect(screen.queryByTestId('pam-audit-export-limit')).toBeNull();
    fireEvent.click(screen.getByTestId('pam-audit-export-btn'));
    await waitFor(() => expect(download).toMatch(/^pam-audit-\d{4}-\d{2}-\d{2}\.csv$/));
    expect(showToast).not.toHaveBeenCalled();
  });
});
