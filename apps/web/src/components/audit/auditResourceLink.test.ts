import { beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ scope: 'partner' }));
vi.mock('@/lib/authScope', () => ({ getJwtClaims: () => ({ scope: auth.scope, orgId: null, partnerId: 'p1' }) }));

import { auditResourceLink } from './auditResourceLink';

const ID = '11111111-2222-4333-8444-555555555555';
const link = (action: string, resourceType = 'organization') => auditResourceLink({ action, resourceType, resourceId: ID }, () => true);

beforeEach(() => { auth.scope = 'partner'; });

describe('auditResourceLink for an organization', () => {
  it.each([
    'org.merge.requested',
    'org.merge.completed',
    'org.merge.erasure_enqueued',
    'org.merge.stamped_by_sweeper',
    'org.merge.shell_stamp_failed',
    'tenant.erasure.completed',
    'tenant.erasure.deferred_evidence_hold',
    'organization.delete',
  ])('%s: none, the organization was merged away or deleted', (action) => {
    expect(link(action)).toBeNull();
  });

  // After these the organization is still there.
  it.each(['org.merge.failed', 'org.merge.unfenced_by_sweeper', 'org.archive.requested', 'org.archive.restored', 'organization.update'])(
    '%s: its record',
    (action) => {
      expect(link(action)).toEqual({ kind: 'org', id: ID });
    },
  );

  it('only organizations are meant: the source of a ticket merge keeps its link', () => {
    expect(link('ticket.merge.source', 'ticket')).toEqual({ kind: 'ticket', id: ID });
  });
});
