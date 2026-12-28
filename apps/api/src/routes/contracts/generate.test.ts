import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../services/contractService', () => ({ getContract: vi.fn() }));
vi.mock('../../services/contractAutoIssue', () => ({
  generateDueInvoiceAndOweIssue: vi.fn(), settleContractAutoIssue: vi.fn(),
}));
vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('../../middleware/auth', () => ({
  requireScope: () => async (_c: any, next: any) => next(),
  requirePermission: () => async (_c: any, next: any) => next(),
  withAuthDbAccessContext: (_auth: any, fn: any) => fn(),
}));
vi.mock('./contracts', () => ({
  contractActorFrom: vi.fn(() => ({ userId: 'u1', partnerId: 'p1', accessibleOrgIds: null })),
  handleContractError: vi.fn((c: any) => c.json({ error: 'boom' }, 500)),
}));

import { contractGenerateRoutes } from './generate';
import { getContract } from '../../services/contractService';
import { generateDueInvoiceAndOweIssue, settleContractAutoIssue } from '../../services/contractAutoIssue';

const ID = '11111111-1111-1111-1111-111111111111';
const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['o1'] };

function generate() {
  return contractGenerateRoutes.request(`/${ID}/generate`, { method: 'POST' });
}

describe('POST /contracts/:id/generate response', () => {
  beforeEach(() => { vi.clearAllMocks(); (getContract as any).mockResolvedValue({ id: ID }); });

  it('does not leak the internal actor object', async () => {
    (generateDueInvoiceAndOweIssue as any).mockResolvedValue({ generated: true, invoiceId: 'inv-1', autoIssue: false, actor });
    const res = await generate();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ generated: true, invoiceId: 'inv-1' });
    expect(body.data).not.toHaveProperty('actor');
    expect(JSON.stringify(body)).not.toContain('accessibleOrgIds');
  });

  it.each([
    ['done', true], ['not_emailed', false], ['retry', false], ['failed', false], ['left', false],
  ] as const)('makes the first try at issue and mail after the commit: %s reads emailSent=%s', async (outcome, emailSent) => {
    (generateDueInvoiceAndOweIssue as any).mockResolvedValue({
      generated: true, invoiceId: 'inv-1', autoIssue: true, actor, autoIssuePeriodId: 'period-1',
    });
    (settleContractAutoIssue as any).mockResolvedValue(outcome);
    const res = await generate();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(settleContractAutoIssue).toHaveBeenCalledWith('period-1', { first: true });
    expect(body.data).toMatchObject({ generated: true, invoiceId: 'inv-1', emailSent });
    expect(body.data).not.toHaveProperty('actor');
    expect(body.data).not.toHaveProperty('autoIssuePeriodId');
  });

  it('says nothing about an email when the contract does not issue automatically', async () => {
    (generateDueInvoiceAndOweIssue as any).mockResolvedValue({ generated: true, invoiceId: 'inv-1', autoIssue: false, actor });
    const body = await (await generate()).json();
    expect(settleContractAutoIssue).not.toHaveBeenCalled();
    expect(body.data).not.toHaveProperty('emailSent');
  });
});
