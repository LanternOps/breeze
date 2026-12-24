import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// The gates themselves: only who the caller is and what their role grants are
// replaced, `requireScope` and `requirePermission` are the real ones.
const caller = vi.hoisted(() => ({ grants: [] as { resource: string; action: string }[] }));
vi.mock('../../services/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/permissions')>()),
  getUserPermissions: vi.fn(async () => ({
    permissions: caller.grants,
    partnerId: null,
    orgId: 'org-1',
    roleId: 'role-1',
    scope: 'organization',
  })),
}));
vi.mock('../../services/contractTemplateService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/contractTemplateService')>()),
  archiveTemplate: vi.fn(),
  restoreTemplate: vi.fn(),
}));

import { contractTemplateRoutes } from './templates';
import { archiveTemplate, restoreTemplate } from '../../services/contractTemplateService';

const ID = '11111111-1111-4111-8111-111111111111';
const app = new Hono();
app.use('*', async (c, next) => {
  c.set('auth' as never, { user: { id: 'u1' }, partnerId: null, orgId: 'org-1', scope: 'organization' } as never);
  await next();
});
app.route('/', contractTemplateRoutes);

describe.each([
  ['archive', archiveTemplate],
  ['restore', restoreTemplate],
] as const)('POST /:id/%s', (action, service) => {
  beforeEach(() => vi.clearAllMocks());

  it('is refused with the permission to read agreements only', async () => {
    caller.grants = [{ resource: 'agreements', action: 'read' }];
    expect((await app.request(`/${ID}/${action}`, { method: 'POST' })).status).toBe(403);
    expect(service).not.toHaveBeenCalled();
  });

  it('is accepted with the permission to write agreements', async () => {
    caller.grants = [{ resource: 'agreements', action: 'write' }];
    expect((await app.request(`/${ID}/${action}`, { method: 'POST' })).status).toBe(200);
    expect(service).toHaveBeenCalledWith(expect.anything(), ID);
  });
});
