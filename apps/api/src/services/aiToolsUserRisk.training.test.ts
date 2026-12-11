// assign_security_training answers as the training route does: a member whose
// account is not active gets the route's "not found" answer, not a generic
// tool failure.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn() },
}));
vi.mock('./reliabilityScoring', () => ({ listReliabilityDevices: vi.fn(), summarizeReliabilityDevices: vi.fn() }));
vi.mock('./userRiskScoring', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./userRiskScoring')>()),
  assignSecurityTraining: vi.fn(),
  getUserRiskOrgMembership: vi.fn(),
}));

import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { registerUserRiskTools } from './aiToolsUserRisk';
import { assignSecurityTraining, getUserRiskOrgMembership, UserRiskSubjectNotMemberError } from './userRiskScoring';

const USER_ID = '33333333-3333-4333-8333-333333333333';
const auth = () => ({
  user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false },
  // A signed-in session that completed MFA: the tool's own gate passes.
  token: { mfa: true }, partnerId: null, orgId: 'org-1', scope: 'organization', accessibleOrgIds: ['org-1'],
  orgCondition: () => undefined, canAccessOrg: () => true,
}) as unknown as AuthContext;

function trainingTool(): AiTool {
  const reg = new Map<string, AiTool>();
  registerUserRiskTools(reg);
  return reg.get('assign_security_training')!;
}

describe('assign_security_training for a member whose account is not active', () => {
  beforeEach(() => {
    vi.mocked(getUserRiskOrgMembership).mockReset().mockResolvedValue(true as never);
    vi.mocked(assignSecurityTraining).mockReset();
  });

  it('answers "User not found in this organization", as the route does, and logs no error', async () => {
    vi.mocked(assignSecurityTraining).mockRejectedValue(new UserRiskSubjectNotMemberError());
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const out = JSON.parse(await trainingTool().handler({ userId: USER_ID, orgId: 'org-1' }, auth()));
      expect(out).toEqual({ error: 'User not found in this organization' });
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it('any other failure keeps the generic tool error', async () => {
    vi.mocked(assignSecurityTraining).mockRejectedValue(new Error('connection reset'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const out = JSON.parse(await trainingTool().handler({ userId: USER_ID, orgId: 'org-1' }, auth()));
      expect(out.error).toBeTruthy();
      expect(out.error).not.toBe('User not found in this organization');
      expect(JSON.stringify(out)).not.toContain('connection reset');
    } finally {
      error.mockRestore();
    }
  });

  it('honest path: an active member is assigned the training', async () => {
    vi.mocked(assignSecurityTraining).mockResolvedValue({ assignmentId: 'a-1', deduplicated: false } as never);
    const out = JSON.parse(await trainingTool().handler({ userId: USER_ID, orgId: 'org-1' }, auth()));
    expect(out).toMatchObject({ success: true, assignmentId: 'a-1' });
  });
});
