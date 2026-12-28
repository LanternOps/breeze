import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const { ruleLock, deleteWhere, systemContext } = vi.hoisted(() => ({
  // `SELECT org_scoped ... FOR UPDATE` on the rule row.
  ruleLock: vi.fn(async () => [] as Array<{ orgScoped: boolean }>),
  deleteWhere: vi.fn(async (_condition?: unknown) => undefined),
  systemContext: vi.fn(),
}));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => ({ from: () => ({ where: () => ({ for: ruleLock }) }) })),
    delete: vi.fn(() => ({ where: deleteWhere })),
  },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => {
    systemContext();
    return fn();
  },
}));

import { deleteLinksAsSystem } from './repository';

describe('deleteLinksAsSystem (hidden links of a cleared rule, removed after the clear commits)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('removes the links while the rule is still unlimited', async () => {
    ruleLock.mockResolvedValueOnce([{ orgScoped: false }]);
    await deleteLinksAsSystem('rule-1', ['o-suspended']);
    expect(systemContext).toHaveBeenCalledTimes(1);
    expect(ruleLock).toHaveBeenCalledWith('update');
    expect(deleteWhere).toHaveBeenCalledTimes(1);
  });

  it('still removes exactly the captured link rows once the rule has been limited to organizations again', async () => {
    // A save that limited the rule again between the clear's commit and this
    // cleanup cannot see (or delete) the hidden link itself; a link it added
    // is a new row, which this delete, by link row id, leaves in place.
    ruleLock.mockResolvedValueOnce([{ orgScoped: true }]);
    await deleteLinksAsSystem('rule-1', ['link-hidden']);
    expect(deleteWhere).toHaveBeenCalledTimes(1);
    const { sql: text, params } = new PgDialect().sqlToQuery(deleteWhere.mock.calls[0]![0] as never);
    expect(text).toContain('"ticket_routing_rule_org_links"."id" in');
    expect(params).toEqual(['rule-1', 'link-hidden']);
  });

  it('does nothing when the rule is gone', async () => {
    ruleLock.mockResolvedValueOnce([]);
    await deleteLinksAsSystem('rule-1', ['o-suspended']);
    expect(deleteWhere).not.toHaveBeenCalled();
  });

  it('does nothing with no links to remove', async () => {
    await deleteLinksAsSystem('rule-1', []);
    expect(systemContext).not.toHaveBeenCalled();
    expect(deleteWhere).not.toHaveBeenCalled();
  });
});
