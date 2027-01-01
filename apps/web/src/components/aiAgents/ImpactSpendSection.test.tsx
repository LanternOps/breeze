import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiAgentImpactSpendDto } from '@breeze/shared';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: Object.assign((pick: (s: unknown) => unknown) => pick({ currentOrgId: 'org-1' }), { getState: () => ({ currentOrgId: 'org-1' }), subscribe: () => () => {} }) }));
let mockScope = 'partner';
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'resolved', claims: { scope: mockScope } }) }));

const { fetchWithAuth } = await import('../../stores/auth');
const { default: ImpactSpendSection, impactSpendPdfRows, useImpactSpend } = await import('./ImpactSpendSection');
const fetchMock = vi.mocked(fetchWithAuth);

function dto(over: Partial<AiAgentImpactSpendDto> = {}): AiAgentImpactSpendDto {
  return {
    schemaVersion: 1, window: 90, from: '2026-10-02', through: '2026-12-30', omitted: null,
    rows: [
      { work: 'assessment', runs: 4000, costCents: 30000, noResultRuns: 1000, noResultCostCents: 12345 },
      { work: 'alert_investigation', runs: 100, costCents: 10000, noResultRuns: null, noResultCostCents: null },
    ],
    wisp: { concernsRaised: 274, nudgesSent: 71, unchangedSkips: 1714 },
    ...over,
  };
}

function Harness({ version = 'a' as string | null }) {
  return <ImpactSpendSection read={useImpactSpend(90, 'org-1', version)} />;
}
const answer = (body: unknown, status = 200) =>
  fetchMock.mockResolvedValue({ ok: status < 400, status, json: () => Promise.resolve(body) } as unknown as Response);

beforeEach(() => { fetchMock.mockReset(); mockScope = 'partner'; });

describe('ImpactSpendSection', () => {
  it('names each kind of work with its runs, cost and share of the total', async () => {
    answer({ data: dto() });
    render(<Harness />);
    const table = await screen.findByTestId('ai-impact-spend-table');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(/Wisp assessments.*4,000.*\$300\.00.*75%/);
    expect(rows[1]).toHaveTextContent(/Alert investigations.*100.*\$100\.00.*25%/);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/ai/agents/impact/spend?window=90');
  });

  it('never shows a real cost as 0% of the spend', async () => {
    answer({ data: dto({ rows: [dto().rows[0]!, { ...dto().rows[1]!, costCents: 90 }] }) });
    render(<Harness />);
    expect(within(await screen.findByTestId('ai-impact-spend-table')).getAllByRole('row')[2]).toHaveTextContent('0.3%');
  });

  it('says what the Wisp assessments led to, what recorded nothing, and where to pause them', async () => {
    answer({ data: dto() });
    render(<Harness />);
    const wisp = await screen.findByTestId('ai-impact-spend-wisp');
    expect(wisp).toHaveTextContent('274');
    expect(wisp).toHaveTextContent('71');
    expect(wisp).toHaveTextContent('1,714');
    expect(screen.getByTestId('ai-impact-spend-no-result')).toHaveTextContent(/1,000.*4,000.*25%.*\$123\.45/);
    expect(within(wisp).getByRole('link')).toHaveAttribute('href', '/wisp');
  });

  it('leaves the Wisp part out when no assessment ran', async () => {
    answer({ data: dto({ rows: [dto().rows[1]!], wisp: { concernsRaised: 0, nudgesSent: 0, unchangedSkips: 0 } }) });
    render(<Harness />);
    await screen.findByTestId('ai-impact-spend-table');
    expect(screen.queryByTestId('ai-impact-spend-wisp')).not.toBeInTheDocument();
  });

  it('says that conversations are not included, and links AI Usage for a partner session only', async () => {
    answer({ data: dto() });
    const view = render(<Harness />);
    const note = await screen.findByTestId('ai-impact-spend-scope');
    expect(note).toHaveTextContent(/conversations/);
    expect(within(note).getByRole('link')).toHaveAttribute('href', '/settings/ai-usage#usage-by-surface');
    view.unmount();

    mockScope = 'organization';
    render(<Harness />);
    expect(within(await screen.findByTestId('ai-impact-spend-scope')).queryByRole('link')).toBeNull();
  });

  it('shows an unknown kind of work by its own id, never as another kind', async () => {
    answer({ data: dto({ rows: [{ ...dto().rows[1]!, work: 'brand_new' as never }] }) });
    render(<Harness />);
    expect(await screen.findByTestId('ai-impact-spend-table')).toHaveTextContent('brand_new');
  });

  it('a failed read is an error, a site limit is said, and no runs is said', async () => {
    answer({}, 500);
    const failed = render(<Harness />);
    expect(await screen.findByTestId('ai-impact-spend-error')).toBeInTheDocument();
    failed.unmount();

    answer({ data: dto({ omitted: 'site_restricted', rows: [] }) });
    const limited = render(<Harness />);
    expect(await screen.findByTestId('ai-impact-spend-omitted')).toBeInTheDocument();
    limited.unmount();

    answer({ data: dto({ rows: [] }) });
    render(<Harness />);
    expect(await screen.findByTestId('ai-impact-spend-empty')).toBeInTheDocument();
  });

  it('reads again when the figures of the page were rebuilt, and not before they are known', async () => {
    answer({ data: dto() });
    const view = render(<Harness version={null} />);
    expect(fetchMock).not.toHaveBeenCalled();
    view.rerender(<Harness version="a" />);
    await screen.findByTestId('ai-impact-spend-table');
    view.rerender(<Harness version="b" />);
    await screen.findByTestId('ai-impact-spend-table');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('impactSpendPdfRows', () => {
  const t = (key: string, opts?: Record<string, unknown>) => (opts ? `${key} ${JSON.stringify(opts)}` : key);

  it('gives every kind of work and the Wisp results as metric/value rows', () => {
    const rows = impactSpendPdfRows(dto(), t);
    // 2 kinds of work + concerns + nudges + recorded nothing
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(['metric', 'value']);
    expect(rows.map((r) => r.value)).toEqual(expect.arrayContaining(['$300.00', '$100.00', '274', '71']));
  });

  it('adds nothing when the read is missing or withheld', () => {
    expect(impactSpendPdfRows(null, t)).toEqual([]);
    expect(impactSpendPdfRows(dto({ omitted: 'site_restricted', rows: [] }), t)).toEqual([]);
  });
});
