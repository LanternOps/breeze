import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({ db: {} }));

import type { AuthContext } from '../../middleware/auth';
import { resolveRemovalScope } from './scope';

const ORG = '00000000-0000-4000-8000-00000000000a';

function auth(over: Partial<AuthContext>): AuthContext {
  return {
    scope: 'organization',
    orgId: ORG,
    canAccessOrg: (id: string) => id === ORG,
    orgCondition: () => undefined,
    ...over,
  } as unknown as AuthContext;
}

describe('resolveRemovalScope: orgWideGovernance', () => {
  it('is true for a caller with neither a site nor an exact-device ceiling', () => {
    const scope = resolveRemovalScope(auth({}), undefined, ORG);
    expect(scope).toMatchObject({ allowedSiteIds: null, orgWideGovernance: true });
  });

  it('is false for a caller limited to exact devices, whom /keep-removing refuses', () => {
    const scope = resolveRemovalScope(auth({ allowedDeviceIds: ['00000000-0000-4000-9000-000000000001'] }), undefined, ORG);
    expect(scope).toMatchObject({ allowedSiteIds: null, orgWideGovernance: false });
  });

  it('is false for a caller limited to some sites', () => {
    const scope = resolveRemovalScope(auth({ allowedSiteIds: ['site-1'] }), { allowedSiteIds: ['site-1'] }, ORG);
    expect(scope).toMatchObject({ allowedSiteIds: ['site-1'], orgWideGovernance: false });
  });
});
