import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./fleetFindings/query', () => ({ applyFleetFindingLifecycle: vi.fn() }));
vi.mock('./aiToolMfaGate', () => ({ mfaGatedToolError: () => null }));
vi.mock('./aiToolsSoftwareShared', () => ({
  auditToolWrite: vi.fn(),
  clip: (value: string) => value,
  json: JSON.stringify,
  jsonError: (error: string) => JSON.stringify({ error }),
  notFound: (what: string) => JSON.stringify({ error: `${what} not found` }),
  thrown: (_tool: string, error: unknown) => { throw error; },
  verifiedUserIdOrNull: async () => 'user-1',
}));

import type { AiTool } from './aiTools';
import { registerFleetFindingTools } from './aiToolsFleetFindings';
import { auditToolWrite } from './aiToolsSoftwareShared';
import { applyFleetFindingLifecycle } from './fleetFindings/query';

const tools = new Map<string, AiTool>();
registerFleetFindingTools(tools);
const manage = (input: Record<string, unknown>) => tools.get('manage_fleet_findings')!.handler(input, {} as never);

beforeEach(() => {
  vi.mocked(auditToolWrite).mockClear();
  vi.mocked(applyFleetFindingLifecycle).mockReset().mockResolvedValue({
    ok: true, finding: { id: 'finding-1', orgId: 'org-1', status: 'dismissed', title: 'on HIDDEN-HOST' },
  } as never);
});

describe('manage_fleet_findings audit', () => {
  it.each([
    ['on HIDDEN-HOST only', true],
    ['', false],
    [undefined, false],
  ])('records for note %j whether one was given, not its text', async (notes, noteProvided) => {
    await manage({ action: 'dismiss', findingId: 'finding-1', ...(notes === undefined ? {} : { notes }) });

    expect(vi.mocked(applyFleetFindingLifecycle).mock.calls[0]![3]).toBe(notes);
    const event = vi.mocked(auditToolWrite).mock.calls[0]![1];
    expect(event.details).toEqual({ noteProvided, newStatus: 'dismissed' });
    expect(JSON.stringify(event)).not.toContain('HIDDEN-HOST');
  });
});
