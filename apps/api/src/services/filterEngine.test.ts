import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared/types/filters';

// Capture SQL run inside the filter executors' bounded transaction. Hoisted so
// the vi.mock factory and the tests share the same array.
const dbMock = vi.hoisted(() => ({
  executed: [] as unknown[],
  events: [] as Array<'execute' | 'query'>,
  queryError: undefined as Error | undefined,
  /** Rejects the nth `execute` (1-based) of the next call. */
  executeError: undefined as { at: number; error: Error } | undefined,
  /** What every `execute` resolves to; the prior limit read when unset. */
  executeRows: undefined as unknown[] | undefined,
  wheres: [] as unknown[],
}));
vi.mock('../db', () => {
  // A chainable, awaitable stub for the drizzle query builder. Every builder
  // step returns the same object; awaiting it resolves to an empty row set.
  const chain: Record<string, unknown> = {};
  for (const m of ['from', 'limit', 'leftJoin', 'orderBy']) chain[m] = () => chain;
  chain.where = (clause: unknown) => {
    dbMock.wheres.push(clause);
    return chain;
  };
  (chain as { then: unknown }).then = (
    resolve: (rows: unknown[]) => unknown,
    reject: (error: Error) => unknown,
  ) => {
    const error = dbMock.queryError;
    dbMock.queryError = undefined;
    return error ? reject(error) : resolve([]);
  };
  const tx: Record<string, unknown> = {
    execute: async (q: unknown) => {
      dbMock.executed.push(q);
      dbMock.events.push('execute');
      if (dbMock.executeError?.at === dbMock.executed.length) throw dbMock.executeError.error;
      return dbMock.executeRows ?? [{ prior_ms: '2000' }];
    },
    select: () => {
      dbMock.events.push('query');
      return chain;
    },
  };
  tx.transaction = async (cb: (t: typeof tx) => unknown) => cb(tx);
  return { db: { transaction: async (cb: (t: typeof tx) => unknown) => cb(tx) } };
});

import {
  buildConditionSQL,
  validateFilter,
  getFieldDefinition,
  escapeLikePattern,
  evaluateFilter,
  evaluateFilterInOrgs,
  evaluateFilterWithPreview,
  deviceMatchesFilter,
  FilterQueryTimeoutError,
  FilterValueError,
  isAgentReportedFilterField,
  getAgentReportedFieldsUsed,
  isExecutionRefusedFilterField,
  getExecutionRefusedFieldsUsed,
  extractFieldsFromFilter,
} from './filterEngine';

describe('filterEngine input hardening (#1044)', () => {
  it('escapeLikePattern escapes backslash, percent, and underscore', () => {
    expect(escapeLikePattern('100%')).toBe('100\\%');
    expect(escapeLikePattern('a_b')).toBe('a\\_b');
    expect(escapeLikePattern('a\\b')).toBe('a\\\\b');
    expect(escapeLikePattern('%_\\')).toBe('\\%\\_\\\\');
    expect(escapeLikePattern('plain')).toBe('plain');
  });

  it('validateFilter rejects a matches pattern longer than 250 characters', () => {
    const long = 'a'.repeat(251);
    const res = validateFilter({ field: 'hostname', operator: 'matches', value: long } as FilterCondition);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes('Regex pattern too long'))).toBe(true);
  });

  it('validateFilter accepts a matches pattern at the 250-character limit', () => {
    const ok = 'a'.repeat(250);
    expect(validateFilter({ field: 'hostname', operator: 'matches', value: ok } as FilterCondition).valid).toBe(true);
  });

  it('validateFilter rejects an unknown field', () => {
    const res = validateFilter({ field: 'totally_made_up', operator: 'equals', value: 'x' } as FilterCondition);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes('Unknown field'))).toBe(true);
  });
});

const dialect = new PgDialect();
const render = (cond: FilterCondition): string => dialect.sqlToQuery(buildConditionSQL(cond)).sql;

describe('software version and vendor predicates (#10539)', () => {
  it.each([['below', '<'], ['atLeast', '>='], ['equals', '=']] as const)(
    'compiles software.version %s as a parameterized numeric-array EXISTS', (operator, comparison) => {
      const value = { name: "Example's App", version: '10.0.5 (x64)' };
      const query = dialect.sqlToQuery(buildConditionSQL({ field: 'software.version', operator, value }));
      expect(query.sql).toMatch(/EXISTS \(SELECT 1 FROM "software_inventory"/i);
      expect(query.sql).toContain('"software_inventory"."device_id" = "devices"."id"');
      expect(query.sql).toMatch(/lower\("software_inventory"\."name"\) = lower\(\$\d+\)/i);
      expect(query.sql).toContain(`::numeric[] ${comparison} `);
      expect(query.sql).toContain('substring(');
      expect(query.params).toEqual([value.name, value.version]);
      expect(query.sql).not.toContain(value.name);
      expect(query.sql).not.toContain(value.version);
      expect(validateFilter({ field: 'software.version', operator, value }).valid).toBe(true);
    },
  );

  it.each(['contains', 'equals'] as const)('compiles software.vendor %s without inlining input', (operator) => {
    const value = "Vendor's 100%_\\";
    const query = dialect.sqlToQuery(buildConditionSQL({ field: 'software.vendor', operator, value }));
    expect(query.sql).toMatch(/EXISTS \(SELECT 1 FROM "software_inventory"/i);
    expect(query.sql).toContain('"software_inventory"."device_id" = "devices"."id"');
    expect(query.sql).not.toContain(value);
    if (operator === 'contains') {
      expect(query.sql).toContain('"software_inventory"."vendor" ILIKE $1');
      expect(query.params).toEqual(['%' + escapeLikePattern(value) + '%']);
    } else {
      expect(query.sql).toMatch(/lower\("software_inventory"\."vendor"\) = lower\(\$1\)/i);
      expect(query.params).toEqual([value]);
    }
    expect(validateFilter({ field: 'software.vendor', operator, value }).valid).toBe(true);
  });

  it.each([
    { field: 'hostname', operator: 'below', value: '1' },
    { field: 'hostname', operator: 'atLeast', value: '1' },
    { field: 'software.version', operator: 'contains', value: { name: 'App', version: '1' } },
    { field: 'software.version', operator: 'below', value: { name: 'App' } },
    { field: 'software.version', operator: 'equals', value: { version: '1' } },
    { field: 'software.version', operator: 'atLeast', value: { name: ' ', version: '1' } },
    { field: 'software.version', operator: 'below', value: { name: 'App', version: '' } },
    { field: 'software.version', operator: 'below', value: { name: 'App', version: 'latest' } },
    { field: 'software.version', operator: 'atLeast', value: { name: 'App', version: 'beta-2' } },
    { field: 'software.vendor', operator: 'equals', value: { name: 'App', version: '1' } },
  ])('rejects invalid software rule %j', (condition) => {
    expect(validateFilter(condition as FilterCondition).valid).toBe(false);
  });

  // Saved rows can bypass validateFilter (route body is z.any(), legacy/imported
  // rows): the compiler must refuse, never fall back to match-nothing/match-all.
  it.each([
    { field: 'software.version', operator: 'below', value: 'Chrome' },
    { field: 'software.version', operator: 'contains', value: { name: 'A', version: '1' } },
    { field: 'software.vendor', operator: 'equals', value: { name: 'A', version: '1' } },
    { field: 'software.vendor', operator: 'below', value: 'x' },
    // No numeric prefix: would compile to `version < NULL` and match nothing silently.
    { field: 'software.version', operator: 'below', value: { name: 'A', version: 'latest' } },
  ])('buildConditionSQL refuses malformed software rule %j', (condition) => {
    expect(() => buildConditionSQL(condition as FilterCondition)).toThrow(FilterValueError);
  });

  it('extracts new keys for filter_fields_used, including nested conditions, and refuses execution targeting', () => {
    expect(extractFieldsFromFilter({ operator: 'AND', conditions: [
      { field: 'software.version', operator: 'below', value: { name: 'App', version: '2' } },
      { operator: 'OR', conditions: [
        { field: 'software.vendor', operator: 'equals', value: 'Vendor' },
        { field: 'software.version', operator: 'equals', value: { name: 'App', version: '1' } },
      ] },
    ] })).toEqual(['software.version', 'software.vendor']);
    expect(isExecutionRefusedFilterField('software.version')).toBe(true);
    expect(isExecutionRefusedFilterField('software.vendor')).toBe(true);
  });
});

describe('filterEngine deviceFunction field (Fleet Designer W02, #5652)', () => {
  it('validates deviceFunction as a core enum field over the shared SSOT keys', () => {
    const res = validateFilter({ field: 'deviceFunction', operator: 'equals', value: 'file_server' } as FilterCondition);
    expect(res.valid).toBe(true);
  });

  it('resolves to the devices.device_function projection column', () => {
    const sql = render({ field: 'deviceFunction', operator: 'equals', value: 'file_server' });
    expect(sql).toMatch(/"device_function" = /);
  });

  it('accepts a custom:<slug> key through the in operator', () => {
    const sql = render({ field: 'deviceFunction', operator: 'in', value: ['custom:pos', 'kiosk'] });
    expect(sql).toMatch(/"device_function"/);
  });
});

describe('filterEngine helperVersion field (#6751)', () => {
  it('validates helperVersion as a core string field', () => {
    const res = validateFilter({ field: 'helperVersion', operator: 'notEquals', value: '0.70.0' } as FilterCondition);
    expect(res.valid).toBe(true);
  });

  it('resolves to the devices.helper_version column', () => {
    const sql = render({ field: 'helperVersion', operator: 'equals', value: '0.70.0' });
    expect(sql).toMatch(/"helper_version" = /);
  });
});

describe('filterEngine virtual EXISTS fields (#968)', () => {
  describe('boolean predicates', () => {
    it('patches.pending equals yes → EXISTS against device_patches WHERE status pending', () => {
      const sql = render({ field: 'patches.pending', operator: 'equals', value: 'yes' });
      expect(sql).toMatch(/exists \(select 1 from device_patches/i);
      expect(sql).toMatch(/status = 'pending'/i);
      expect(sql).not.toMatch(/^not /i);
    });

    it('patches.pending equals no → negated', () => {
      expect(render({ field: 'patches.pending', operator: 'equals', value: 'no' })).toMatch(/^not \(/i);
    });

    it('patches.pending notEquals yes → negated', () => {
      expect(render({ field: 'patches.pending', operator: 'notEquals', value: 'yes' })).toMatch(/^not \(/i);
    });

    it('patches.pending notEquals no → double negative resolves positive', () => {
      expect(render({ field: 'patches.pending', operator: 'notEquals', value: 'no' })).not.toMatch(/^not /i);
    });

    it('boolean false value is treated as the negative', () => {
      expect(render({ field: 'patches.pending', operator: 'equals', value: false })).toMatch(/^not \(/i);
    });

    it('alerts.critical → active + critical against alerts', () => {
      const sql = render({ field: 'alerts.critical', operator: 'equals', value: 'yes' });
      expect(sql).toMatch(/from alerts where device_id/i);
      expect(sql).toMatch(/status = 'active'/i);
      expect(sql).toMatch(/severity = 'critical'/i);
    });

    it('system.rebootRequired → devices.pending_reboot column', () => {
      const sql = render({ field: 'system.rebootRequired', operator: 'equals', value: 'yes' });
      expect(sql).toMatch(/pending_reboot/i);
      expect(sql).not.toMatch(/patch_job_results/i);
    });
  });

  describe('software predicates resolve against software_inventory (not the dead device_software)', () => {
    it('software.installed contains → ILIKE EXISTS against software_inventory', () => {
      const sql = render({ field: 'software.installed', operator: 'contains', value: 'Chrome' });
      expect(sql).toMatch(/exists \(select 1 from "software_inventory"/i);
      expect(sql).toMatch(/ilike/i);
      expect(sql).not.toMatch(/device_software/i);
    });

    it('software.notInstalled contains → negated EXISTS', () => {
      const sql = render({ field: 'software.notInstalled', operator: 'contains', value: 'Chrome' });
      expect(sql).toMatch(/^not \(/i);
      expect(sql).toMatch(/software_inventory/i);
    });

    it('software.installed in [..] → IN list, no array-bind', () => {
      const sql = render({ field: 'software.installed', operator: 'in', value: ['A', 'B'] });
      expect(sql).toMatch(/ in \(/i);
      expect(sql).not.toMatch(/= any\(/i);
    });

    it('software.installed hasAll → AND of two EXISTS', () => {
      const sql = render({ field: 'software.installed', operator: 'hasAll', value: ['A', 'B'] });
      expect((sql.match(/exists/gi) ?? []).length).toBeGreaterThanOrEqual(2);
      expect(sql).toMatch(/ and /i);
    });

    it('software.installed in [] → no-op TRUE (no constraint)', () => {
      expect(render({ field: 'software.installed', operator: 'in', value: [] })).toMatch(/true/i);
    });
  });
});

// #3166: the Architecture filter advertised x64/x86/arm64 while the agent stores
// Go's runtime.GOARCH verbatim (amd64/386/arm64), so x64 and x86 matched nothing.
// arm64 worked only by coincidence of spelling. These pin the projection, not the
// enum list — asserting the enum values alone would have passed while the filter
// stayed broken, which is how this shipped.
describe('filterEngine architecture normalization (#3166)', () => {
  const renderWithParams = (cond: FilterCondition) => {
    const q = dialect.sqlToQuery(buildConditionSQL(cond));
    return { sql: q.sql, params: q.params };
  };

  it('projects the stored GOARCH column into the advertised vocabulary', () => {
    const { sql } = renderWithParams({ field: 'architecture', operator: 'equals', value: 'x64' });

    // The comparison must not hit the raw column directly.
    expect(sql).toMatch(/case lower\("devices"\."architecture"\)/i);
    expect(sql).toMatch(/when 'amd64' then 'x64'/i);
    expect(sql).toMatch(/when '386' then 'x86'/i);
    expect(sql).toMatch(/when 'aarch64' then 'arm64'/i);
  });

  it('compares the caller value unchanged, so x64 is what reaches the predicate', () => {
    const { params } = renderWithParams({ field: 'architecture', operator: 'equals', value: 'x64' });
    expect(params).toContain('x64');
  });

  it('applies to every operator, not just equals', () => {
    for (const operator of ['equals', 'notEquals', 'in', 'notIn'] as const) {
      const value = operator === 'in' || operator === 'notIn' ? ['x64', 'arm64'] : 'x64';
      const { sql } = renderWithParams({ field: 'architecture', operator, value });
      expect.soft(sql, `operator ${operator}`).toMatch(/case lower\("devices"\."architecture"\)/i);
    }
  });

  it('leaves an unrecognised architecture filterable by its raw name', () => {
    // Anything not in the map falls through lower-cased rather than being
    // swallowed, so a future arch is still reachable instead of matching nothing.
    const { sql } = renderWithParams({ field: 'architecture', operator: 'equals', value: 'riscv64' });
    expect(sql).toMatch(/else lower\("devices"\."architecture"\)/i);
  });

  it('still advertises the enum the projection targets', () => {
    const def = getFieldDefinition('architecture');
    expect(def?.enumValues).toEqual(['x64', 'x86', 'arm64']);
  });
});

describe('filterEngine field provenance (server-controlled vs. agent-reported)', () => {
  it('treats hierarchy and server-timestamp fields as server-controlled', () => {
    for (const key of ['orgId', 'siteId', 'groupId', 'enrolledAt', 'lastSeenAt', 'quarantinedAt', 'daysSinceEnrolled', 'daysSinceLastSeen']) {
      expect(isAgentReportedFilterField(key), key).toBe(false);
    }
  });

  it('treats every agent-reported device attribute as agent-reported, default-deny', () => {
    for (const key of ['hostname', 'displayName', 'agentVersion', 'helperVersion', 'tags', 'deviceRole', 'deviceFunction', 'lastUser', 'isHeadless', 'hostsWorkloads', 'workloadRuntimes', 'osType', 'osVersion', 'osBuild', 'architecture', 'hardware.model', 'network.ipAddress', 'metrics.cpuPercent', 'software.installed']) {
      expect(isAgentReportedFilterField(key), key).toBe(true);
    }
  });

  it('treats every custom field as agent-reported (default-deny for an unrecognized key too)', () => {
    expect(isAgentReportedFilterField('custom.anything')).toBe(true);
    expect(isAgentReportedFilterField('some.unrecognized.field')).toBe(true);
  });

  it('getAgentReportedFieldsUsed filters a mixed field list down to only the agent-reported ones', () => {
    expect(getAgentReportedFieldsUsed(['orgId', 'hostname', 'siteId', 'custom.foo'])).toEqual(['hostname', 'custom.foo']);
  });

  it('getAgentReportedFieldsUsed returns an empty array when every field is server-controlled', () => {
    expect(getAgentReportedFieldsUsed(['orgId', 'siteId'])).toEqual([]);
  });
});

describe('filterEngine execution-target field tiering (denylist option)', () => {
  it('refuses high-targeting-value agent-reported fields', () => {
    for (const key of ['hostname', 'displayName', 'tags', 'deviceRole', 'lastUser', 'helperVersion', 'agentVersion']) {
      expect(isExecutionRefusedFilterField(key), key).toBe(true);
    }
  });

  it('refuses workload inventory fields — agent-reported container-host claims', () => {
    for (const key of ['hostsWorkloads', 'workloadRuntimes']) {
      expect(isExecutionRefusedFilterField(key), key).toBe(true);
    }
  });

  it('refuses every custom.* key regardless of name', () => {
    expect(isExecutionRefusedFilterField('custom.anything')).toBe(true);
    expect(isExecutionRefusedFilterField('custom.approved_for_scripts')).toBe(true);
  });

  // software.installed/notInstalled is a self-reported
  // inventory scan whose entries the device itself supplies (same shape as
  // custom.*), unlike an OS/hardware fact the device cannot simply choose to
  // misreport. Refused.
  it('refuses software.installed/notInstalled — self-reported inventory, trivially fabricable', () => {
    expect(isExecutionRefusedFilterField('software.installed')).toBe(true);
    expect(isExecutionRefusedFilterField('software.notInstalled')).toBe(true);
  });

  it('allows low-targeting-value agent-reported OS/hardware/network/metrics facts', () => {
    for (const key of [
      'osType', 'osVersion', 'osBuild', 'architecture',
      'hardware.model', 'hardware.manufacturer', 'hardware.serialNumber',
      'network.ipAddress', 'network.macAddress',
      'metrics.cpuPercent', 'metrics.diskPercent',
      'status', 'watchdogStatus', 'isHeadless', 'uptimeSeconds', 'lastSeenIp',
      'patches.pending', 'alerts.critical', 'system.rebootRequired',
    ]) {
      expect(isExecutionRefusedFilterField(key), key).toBe(false);
    }
  });

  it('allows deviceFunction — verified as admin-apply-gated, not agent-set', () => {
    expect(isExecutionRefusedFilterField('deviceFunction')).toBe(false);
  });

  it('allows server-controlled fields (never agent-reported at all)', () => {
    for (const key of ['orgId', 'siteId', 'groupId', 'enrolledAt', 'lastSeenAt', 'quarantinedAt', 'daysSinceEnrolled', 'daysSinceLastSeen']) {
      expect(isExecutionRefusedFilterField(key), key).toBe(false);
    }
  });

  it('keeps the documented canonical example ("Windows Servers with >90% disk") usable as an execution target', () => {
    expect(getExecutionRefusedFieldsUsed(['osType', 'metrics.diskPercent'])).toEqual([]);
  });

  it('getExecutionRefusedFieldsUsed filters a mixed field list down to only the refused ones', () => {
    expect(getExecutionRefusedFieldsUsed(['orgId', 'hostname', 'osType', 'custom.foo', 'metrics.diskPercent', 'tags']))
      .toEqual(['hostname', 'custom.foo', 'tags']);
  });
});

// #6854: hardware health rollup lives in device_hardware_health, not
// device_hardware. The `hardware.` prefix would otherwise route it to a
// non-existent device_hardware.health column.
describe('filterEngine hardware.health', () => {
  const renderWithParams = (cond: FilterCondition) => {
    const q = dialect.sqlToQuery(buildConditionSQL(cond));
    return { sql: q.sql, params: q.params };
  };

  it('registers an enum over the rollup values', () => {
    const def = getFieldDefinition('hardware.health');
    expect(def?.type).toBe('enum');
    expect(def?.enumValues).toEqual(['ok', 'warning', 'critical', 'unknown']);
  });

  it('reads the rollup from device_hardware_health, not device_hardware', () => {
    const { sql, params } = renderWithParams({ field: 'hardware.health', operator: 'equals', value: 'critical' });
    expect(sql).toMatch(/from "device_hardware_health"/i);
    expect(sql).not.toMatch(/"device_hardware"\./i);
    // Correlated per device (a bare subquery returns every device's row), and
    // compared as text: `health` is a Postgres enum and validateFilter does not
    // check enumValues, so an uncast bogus value would 500 with 22P02.
    expect(sql).toMatch(/"device_hardware_health"\."device_id" = "devices"\."id"/i);
    expect(sql).toMatch(/"device_hardware_health"\."health"::text/i);
    expect(params).toContain('critical');
  });

  it('supports in / notIn', () => {
    const inSql = renderWithParams({ field: 'hardware.health', operator: 'in', value: ['warning', 'critical'] }).sql;
    expect(inSql).toMatch(/device_hardware_health/i);
    expect(inSql).toMatch(/\) in \(/i);
    const notInSql = renderWithParams({ field: 'hardware.health', operator: 'notIn', value: ['warning', 'critical'] }).sql;
    expect(notInSql).toMatch(/device_hardware_health/i);
    expect(notInSql).toMatch(/not in \(/i);
  });
});

// #9863: warranty status lives in device_warranty (1:1 per device subject).
// A device with no warranty row is 'unknown', the same word the Warranty card
// and the list column use for "no coverage data".
describe('filterEngine warranty.status', () => {
  const renderWithParams = (cond: FilterCondition) => {
    const q = dialect.sqlToQuery(buildConditionSQL(cond));
    return { sql: q.sql, params: q.params };
  };

  it('registers an enum over the stored warranty statuses', () => {
    const def = getFieldDefinition('warranty.status');
    expect(def?.type).toBe('enum');
    expect(def?.enumValues).toEqual(['active', 'expiring', 'expired', 'unknown', 'subscription_active']);
    expect(def?.operators).toEqual(expect.arrayContaining(['equals', 'notEquals', 'in', 'notIn']));
  });

  it('reads the status from device_warranty correlated on the device subject', () => {
    const { sql, params } = renderWithParams({ field: 'warranty.status', operator: 'equals', value: 'expired' });
    expect(sql).toMatch(/from "device_warranty"/i);
    expect(sql).toMatch(/"device_warranty"\."device_id" = "devices"\."id"/i);
    // Compared as text so a bogus value cannot 500 with 22P02 on the pg enum.
    expect(sql).toMatch(/"device_warranty"\."status"::text/i);
    // No warranty row reads as 'unknown'.
    expect(sql).toMatch(/coalesce\(/i);
    expect(params).toEqual(expect.arrayContaining(['unknown', 'expired']));
  });

  it('supports in / notIn', () => {
    const inSql = renderWithParams({ field: 'warranty.status', operator: 'in', value: ['expiring', 'expired'] }).sql;
    expect(inSql).toMatch(/device_warranty/i);
    expect(inSql).toMatch(/\) in \(/i);
    const notInSql = renderWithParams({ field: 'warranty.status', operator: 'notIn', value: ['active'] }).sql;
    expect(notInSql).toMatch(/not in \(/i);
  });

  // A case slip in `notEquals` must not compile to match-everything (#8773).
  it('refuses an unknown warranty status in validateFilter and at build time', () => {
    const result = validateFilter({ operator: 'AND', conditions: [{ field: 'warranty.status', operator: 'notEquals', value: 'Expired' }] });
    expect(result.valid).toBe(false);
    expect(() => buildConditionSQL({ field: 'warranty.status', operator: 'notEquals', value: 'Expired' })).toThrow(FilterValueError);
  });
});

describe('filterEngine field registration (#968)', () => {
  it('registers the three boolean fields', () => {
    for (const key of ['patches.pending', 'alerts.critical', 'system.rebootRequired']) {
      const def = getFieldDefinition(key);
      expect(def, key).toBeDefined();
      expect(def?.type).toBe('boolean');
      expect(def?.operators).toContain('equals');
    }
  });

  it('validateFilter accepts the boolean fields with equals/notEquals', () => {
    expect(validateFilter({ field: 'patches.pending', operator: 'equals', value: 'yes' } as FilterCondition).valid).toBe(true);
    expect(validateFilter({ field: 'alerts.critical', operator: 'notEquals', value: 'no' } as FilterCondition).valid).toBe(true);
  });

  it('validateFilter rejects an unsupported operator on a boolean field', () => {
    expect(validateFilter({ field: 'patches.pending', operator: 'contains', value: 'x' } as FilterCondition).valid).toBe(false);
  });

  it('validateFilter accepts the expanded software multi-select operators', () => {
    for (const operator of ['in', 'hasAny', 'hasAll', 'equals'] as const) {
      expect(validateFilter({ field: 'software.installed', operator, value: ['A'] } as FilterCondition).valid, operator).toBe(true);
    }
    expect(validateFilter({ field: 'software.notInstalled', operator: 'in', value: ['A'] } as FilterCondition).valid).toBe(true);
  });
});

describe('filterEngine related-table fields via correlated subqueries (no joins)', () => {
  it('hardware.* → EXISTS against device_hardware (1:1)', () => {
    const sql = render({ field: 'hardware.cpuCores', operator: 'greaterThan', value: 4 });
    expect(sql).toMatch(/exists \(select 1 from "device_hardware"/i);
    expect(sql).toMatch(/"device_id" = "devices"\."id"/i);
    expect(sql).toMatch(/> \$\d/);
  });

  it('network.* → EXISTS against device_network (1:many, any interface)', () => {
    const sql = render({ field: 'network.ipAddress', operator: 'contains', value: '10.0' });
    expect(sql).toMatch(/exists \(select 1 from "device_network"/i);
    expect(sql).toMatch(/ilike/i);
  });

  it('metrics.* → latest-sample scalar subquery ordered by timestamp', () => {
    const sql = render({ field: 'metrics.diskPercent', operator: 'greaterThan', value: 90 });
    expect(sql).toMatch(/from "device_metrics"/i);
    expect(sql).toMatch(/"device_metrics"\."disk_percent"/i);
    expect(sql).toMatch(/order by "device_metrics"\."timestamp" desc limit 1/i);
    expect(sql).toMatch(/> \$\d/);
  });

  const G1 = '4d68e998-1048-48d6-a267-e1aacf2f556e';
  const G2 = '0b2f6c1e-5d7a-4c3b-9e8f-1a2b3c4d5e6f';

  it('groupId equals → EXISTS membership', () => {
    const sql = render({ field: 'groupId', operator: 'equals', value: G1 });
    expect(sql).toMatch(/exists \(select 1 from "device_group_memberships"/i);
    expect(sql).toMatch(/"group_id" in \(\$\d\)/i);
  });

  // #8760: `= ANY(${array})` bound a one-element list as a bare string and
  // Postgres 500'd with "malformed array literal". Explicit IN list instead.
  it('groupId in → EXISTS membership with an explicit IN list, never = ANY(array)', () => {
    const sql = render({ field: 'groupId', operator: 'in', value: [G1, G2] });
    expect(sql).toMatch(/"group_id" in \(\$\d, \$\d\)/i);
    expect(sql).not.toMatch(/any\s*\(/i);
  });

  // #9179: group exclusion. A device in no group must match "not equal".
  it('groupId notEquals → NOT EXISTS membership', () => {
    const sql = render({ field: 'groupId', operator: 'notEquals', value: G1 });
    expect(sql).toMatch(/not exists \(select 1 from "device_group_memberships"/i);
    expect(sql).toMatch(/"group_id" in \(\$\d\)/i);
  });

  it('groupId notIn → NOT EXISTS membership with an explicit IN list', () => {
    const sql = render({ field: 'groupId', operator: 'notIn', value: [G1, G2] });
    expect(sql).toMatch(/not exists \(select 1 from "device_group_memberships"/i);
    expect(sql).toMatch(/"group_id" in \(\$\d, \$\d\)/i);
    expect(sql).not.toMatch(/any\s*\(/i);
  });

  it('groupId negative operators with only non-UUID values match every device', () => {
    expect(render({ field: 'groupId', operator: 'notEquals', value: 'Cash Registers' })).toMatch(/true/i);
    expect(render({ field: 'groupId', operator: 'notIn', value: ['Cash Registers'] })).toMatch(/true/i);
  });

  it('validateFilter accepts notEquals/notIn on groupId and siteId among hierarchy fields', () => {
    expect(validateFilter({ field: 'groupId', operator: 'notEquals', value: G1 }).valid).toBe(true);
    expect(validateFilter({ field: 'groupId', operator: 'notIn', value: [G1] }).valid).toBe(true);
    expect(validateFilter({ field: 'siteId', operator: 'notEquals', value: G1 }).valid).toBe(true);
    expect(validateFilter({ field: 'siteId', operator: 'notIn', value: [G1] }).valid).toBe(true);
    expect(validateFilter({ field: 'orgId', operator: 'notEquals', value: G1 }).valid).toBe(false);
  });

  // #8957: `siteId notIn []` compiles to TRUE, so a rule holding it would
  // match every device its owner can see. Refused on every path that runs
  // validateFilter, stored rules included.
  it('validateFilter refuses siteId notIn with an empty list', () => {
    for (const options of [{}, { storedRule: true }]) {
      const result = validateFilter({ field: 'siteId', operator: 'notIn', value: [] }, options);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Choose at least one site to exclude');
    }
  });

  it('siteId notIn [] nested in an OR group is refused too', () => {
    const result = validateFilter({
      operator: 'AND',
      conditions: [
        { field: 'osType', operator: 'equals', value: 'windows' },
        { operator: 'OR', conditions: [
          { field: 'hostname', operator: 'contains', value: 'pos' },
          { field: 'siteId', operator: 'notIn', value: [] },
        ] },
      ],
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('Choose at least one site to exclude');
  });

  // A non-list value would pass the catalog and fail at compile with a plain
  // Error (a 500), so it is refused here as a 400.
  it('validateFilter refuses siteId notIn with a value that is not a list', () => {
    for (const value of [G1, '', null]) {
      const result = validateFilter({ field: 'siteId', operator: 'notIn', value } as FilterCondition);
      expect(result.valid, JSON.stringify(value)).toBe(false);
      expect(result.errors).toContain('siteId notIn takes a list of site ids');
    }
  });

  it('siteId in [] is still accepted (it matches nothing)', () => {
    expect(validateFilter({ field: 'siteId', operator: 'in', value: [] }).valid).toBe(true);
    expect(render({ field: 'siteId', operator: 'in', value: [] })).toMatch(/false/i);
  });

  it('siteId notEquals compiles to site_id <> the id', () => {
    const q = dialect.sqlToQuery(buildConditionSQL({ field: 'siteId', operator: 'notEquals', value: G1 }));
    expect(q.sql).toMatch(/"devices"\."site_id" != \$1/i);
    expect(q.params).toEqual([G1]);
  });

  it('siteId notIn compiles to NOT IN with one bound parameter per id', () => {
    const q = dialect.sqlToQuery(buildConditionSQL({ field: 'siteId', operator: 'notIn', value: [G1, G2] }));
    expect(q.sql).toMatch(/"devices"\."site_id" not in \(\$1, \$2\)/i);
    expect(q.sql).not.toMatch(/any\s*\(/i);
    expect(q.params).toEqual([G1, G2]);
  });

  // #8760: a group NAME where an id belongs raised 22P02 and failed the whole
  // filter. A non-UUID value can match no membership, so it is dropped.
  it('groupId drops non-UUID values instead of sending them to a uuid column', () => {
    expect(render({ field: 'groupId', operator: 'equals', value: 'Cash Registers' })).toMatch(/false/i);
    expect(render({ field: 'groupId', operator: 'in', value: ['Cash Registers'] })).toMatch(/false/i);
    const mixed = dialect.sqlToQuery(buildConditionSQL({ field: 'groupId', operator: 'in', value: ['Cash Registers', G1] }));
    expect(mixed.params).toEqual([G1]);
  });

  // #8773 sweep: an enum-typed column rejects a value outside the enum with
  // 22P02 ("invalid input value for enum os_type"), failing the whole filter as
  // an opaque 500. Unlike the non-UUID group id above, an unknown enum value is
  // NOT dropped: dropping it would turn `osType notEquals "Windows"` (a case
  // slip) into match-everything and silently widen a script/deployment target.
  // It is refused instead — a clean 400 from validateFilter on the write and
  // preview paths, and a typed FilterValueError (never a pg 22P02) on paths
  // that evaluate without validating (group membership → engine_error).
  describe('unknown enum values are refused, never dropped', () => {
    const params = (c: FilterCondition) => dialect.sqlToQuery(buildConditionSQL(c)).params;

    it.each([
      ['osType', 'equals', '2026'],
      ['osType', 'in', ['2026']],
      ['status', 'notEquals', 'Online'],
      ['watchdogStatus', 'notIn', ['gone']],
      ['osType', 'notEquals', 'Windows'],
    ] as const)('%s %s %j throws FilterValueError naming the value and the allowed set', (field, operator, value) => {
      expect(() => buildConditionSQL({ field, operator, value } as FilterCondition)).toThrow(FilterValueError);
    });

    it('a mixed list is refused whole rather than narrowed to its known values', () => {
      expect(() => buildConditionSQL({ field: 'osType', operator: 'notIn', value: ['Windows', 'linux'] } as FilterCondition))
        .toThrow(/Unknown value "Windows" for osType.*windows, macos, linux/);
    });

    // Deployment targets (deploymentTargetResolver) and dynamic-group membership
    // evaluate saved filters WITHOUT validateFilter in front, so the refusal
    // must happen in the engine itself, before any query runs — otherwise a
    // `notEquals "Windows"` target would resolve to every device.
    it.each([
      ['evaluateFilter', () => evaluateFilter({ operator: 'AND', conditions: [{ field: 'osType', operator: 'notEquals', value: 'Windows' }] } as FilterConditionGroup, { orgId: 'org-1' })],
      ['deviceMatchesFilter', () => deviceMatchesFilter('device-1', { operator: 'AND', conditions: [{ field: 'osType', operator: 'notEquals', value: 'Windows' }] } as FilterConditionGroup)],
    ] as const)('%s rejects with FilterValueError before querying', async (_name, run) => {
      dbMock.events.length = 0;
      await expect(run()).rejects.toThrow(FilterValueError);
      expect(dbMock.events).not.toContain('query');
    });

    it('validateFilter reports the unknown value so routes answer 400', () => {
      const res = validateFilter({ field: 'osType', operator: 'notEquals', value: 'Windows' } as FilterCondition);
      expect(res.valid).toBe(false);
      expect(res.errors.join(' ')).toMatch(/Unknown value "Windows" for osType/);
      const nested = validateFilter({ operator: 'AND', conditions: [{ field: 'status', operator: 'in', value: ['online', 'Online'] }] } as FilterConditionGroup);
      expect(nested.valid).toBe(false);
    });

    it('known enum values are untouched', () => {
      expect(params({ field: 'osType', operator: 'equals', value: 'linux' })).toEqual(['linux']);
      expect(params({ field: 'osType', operator: 'notIn', value: ['linux', 'macos'] })).toEqual(['linux', 'macos']);
      expect(render({ field: 'osType', operator: 'notEquals', value: 'linux' })).toMatch(/!=/);
      expect(validateFilter({ field: 'osType', operator: 'in', value: ['windows', 'linux'] } as FilterCondition).valid).toBe(true);
    });

    it('non-enum varchar columns still pass any value through', () => {
      expect(params({ field: 'deviceRole', operator: 'equals', value: 'whatever' })).toEqual(['whatever']);
      expect(validateFilter({ field: 'deviceRole', operator: 'equals', value: 'whatever' } as FilterCondition).valid).toBe(true);
    });
  });

  it('device-column fields still compare directly (no subquery)', () => {
    const sql = render({ field: 'hostname', operator: 'contains', value: 'web' });
    expect(sql).not.toMatch(/exists/i);
    expect(sql).toMatch(/ilike/i);
  });

  // Regression: a scalar enum `in` (e.g. Status is any of online/offline, which
  // the unified chip bar emits when two status presets are selected) must build
  // an explicit IN list. The old `= ANY($1)` bound the JS array as a row tuple
  // `($1, $2)` and Postgres 500'd with "op ANY/ALL (array) requires array".
  it('scalar in → explicit IN list, never = ANY(array)', () => {
    const sql = render({ field: 'status', operator: 'in', value: ['online', 'offline'] });
    expect(sql).toMatch(/ in \(/i);
    expect(sql).not.toMatch(/any\s*\(/i);
  });
  it('scalar notIn → explicit NOT IN list', () => {
    const sql = render({ field: 'status', operator: 'notIn', value: ['online', 'offline'] });
    expect(sql).toMatch(/not in \(/i);
    expect(sql).not.toMatch(/all\s*\(/i);
  });
  it('scalar in [] → FALSE (matches nothing)', () => {
    expect(render({ field: 'status', operator: 'in', value: [] })).toMatch(/false/i);
  });
  it('scalar notIn [] → TRUE (matches everything)', () => {
    expect(render({ field: 'status', operator: 'notIn', value: [] })).toMatch(/true/i);
  });
});

describe('filterEngine device-row catalog completion', () => {
  it('registers the new device-column fields', () => {
    for (const key of ['lastUser', 'isHeadless', 'uptimeSeconds', 'watchdogStatus', 'quarantinedAt', 'lastSeenIp']) {
      expect(getFieldDefinition(key), key).toBeDefined();
    }
  });

  it('status enum offers all seven device statuses', () => {
    const def = getFieldDefinition('status');
    expect(def?.enumValues).toEqual(['online', 'offline', 'maintenance', 'decommissioned', 'quarantined', 'updating', 'pending']);
  });

  it('new device-column fields compile as direct comparisons (no subquery)', () => {
    expect(render({ field: 'lastUser', operator: 'equals', value: 'bdunn' })).toMatch(/"last_user" = \$/i);
    expect(render({ field: 'watchdogStatus', operator: 'equals', value: 'failover' })).toMatch(/"watchdog_status" = \$/i);
    expect(render({ field: 'quarantinedAt', operator: 'isNotNull', value: '' })).toMatch(/"quarantined_at" is not null/i);
    expect(render({ field: 'lastUser', operator: 'equals', value: 'x' })).not.toMatch(/exists/i);
  });
});

describe('filterEngine matches validation recurses into nested groups (#1044)', () => {
  it('rejects an over-length matches pattern nested inside groups', () => {
    const nested: FilterConditionGroup = {
      operator: 'AND',
      conditions: [
        { field: 'status', operator: 'equals', value: 'offline' },
        { operator: 'OR', conditions: [
          { field: 'hostname', operator: 'matches', value: 'a'.repeat(251) },
        ] },
      ],
    };
    const res = validateFilter(nested);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes('Regex pattern too long'))).toBe(true);
  });

  it('accepts a within-limit matches pattern nested inside groups', () => {
    const nested: FilterConditionGroup = {
      operator: 'OR',
      conditions: [
        { operator: 'AND', conditions: [
          { field: 'hostname', operator: 'matches', value: 'web-[0-9]+' },
        ] },
      ],
    };
    expect(validateFilter(nested).valid).toBe(true);
  });
});

describe('filterEngine bounds filter-query execution time (#1044 ReDoS)', () => {
  const dialect = new PgDialect();
  const renderedExecutions = () => dbMock.executed.map((q) => dialect.sqlToQuery(q as never));

  beforeEach(() => {
    dbMock.executed.length = 0;
    dbMock.events.length = 0;
    dbMock.queryError = undefined;
    dbMock.executeError = undefined;
    dbMock.executeRows = undefined;
  });

  const matchesFilter: FilterConditionGroup = {
    operator: 'AND',
    conditions: [{ field: 'hostname', operator: 'matches', value: '(a+)+$' }],
  };

  const expectTimeoutWrappedQuery = () => {
    const executions = renderedExecutions();
    expect(executions[0]?.sql).toMatch(/from pg_catalog\.pg_settings where name = 'statement_timeout'/i);
    expect(executions[1]?.sql).toMatch(/set_config\('statement_timeout'/i);
    expect(executions[1]?.params).toEqual(['500ms']);

    const firstQueryIndex = dbMock.events.indexOf('query');
    const restoreIndex = dbMock.events.lastIndexOf('execute');
    expect(firstQueryIndex).toBeGreaterThan(1);
    expect(restoreIndex).toBeGreaterThan(firstQueryIndex);
    // #12715: one statement, no parameters and no function call. postgres.js
    // sends an unprepared statement with parameters as Parse/Describe/Flush,
    // then waits for the reply before Bind/Execute, and the server's statement
    // timer runs across that wait. Without parameters it is one
    // simple-protocol Query message.
    expect(executions.at(-1)?.sql).toBe('SET LOCAL statement_timeout = 2000');
    expect(executions.at(-1)?.params).toEqual([]);
  };

  it('restores a prior limit of 0 (none) as 0', async () => {
    dbMock.executeRows = [{ prior_ms: '0' }];

    await evaluateFilter(matchesFilter, { orgId: 'org-1' });

    const last = renderedExecutions().at(-1);
    expect(last?.sql).toBe('SET LOCAL statement_timeout = 0');
    expect(last?.params).toEqual([]);
  });

  it.each([
    ['no row', []],
    ['a value that is not whole milliseconds', [{ prior_ms: '2s' }]],
    ['a negative value', [{ prior_ms: '-1' }]],
  ])('reads nothing when the limit to restore is unreadable (%s)', async (_name, rows) => {
    dbMock.executeRows = rows;

    await expect(evaluateFilter(matchesFilter, { orgId: 'org-1' })).rejects.toThrow(/statement_timeout/);

    expect(dbMock.events).toEqual(['execute']);
  });

  it('evaluateFilterWithPreview sets a statement_timeout before querying', async () => {
    await evaluateFilterWithPreview(matchesFilter, { orgId: 'org-1', previewLimit: 5 });
    expectTimeoutWrappedQuery();
  });

  it('evaluateFilter sets a statement_timeout before querying', async () => {
    await evaluateFilter(matchesFilter, { orgId: 'org-1' });
    expectTimeoutWrappedQuery();
  });

  it('evaluateFilterInOrgs sets a statement_timeout before its one query', async () => {
    await evaluateFilterInOrgs(matchesFilter, { orgIds: ['org-1', 'org-2'] });
    expectTimeoutWrappedQuery();
    expect(dbMock.events.filter((e) => e === 'query')).toHaveLength(1);
  });

  it('evaluateFilterInOrgs with no orgs matches nothing and never queries', async () => {
    await expect(evaluateFilterInOrgs(matchesFilter, { orgIds: [] })).resolves.toMatchObject({ deviceIds: [], totalCount: 0 });
    expect(dbMock.events).toHaveLength(0);
  });

  it('deviceMatchesFilter sets a statement_timeout before querying', async () => {
    await deviceMatchesFilter('device-1', matchesFilter);
    expectTimeoutWrappedQuery();
  });

  // #12656. A throw rolls `tx` back, and that reverts the limit (held
  // against real Postgres in aiToolsFleetDeviceStatsFilter.integration.test.ts).
  // A restore statement there could itself fail and replace the real error.
  it('sends nothing more after a query error, so the error is the one reported', async () => {
    dbMock.queryError = new Error('query failed');
    dbMock.executeError = { at: 3, error: new Error('restore failed') };

    await expect(evaluateFilter(matchesFilter, { orgId: 'org-1' })).rejects.toThrow('query failed');

    expect(dbMock.events.at(-1)).toBe('query');
  });

  it('a cancelled restore is a timeout, keeping the cause', async () => {
    const canceled = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    dbMock.executeError = { at: 3, error: canceled };

    const thrown = await evaluateFilter(matchesFilter, { orgId: 'org-1' }).then(() => undefined, (error: unknown) => error);

    expect(thrown).toBeInstanceOf(FilterQueryTimeoutError);
    expect((thrown as Error).cause).toBe(canceled);
  });

  it('a restore that fails for any other reason keeps its own error', async () => {
    const fault = Object.assign(new Error('connection lost'), { code: '08006' });
    dbMock.executeError = { at: 3, error: fault };

    await expect(evaluateFilter(matchesFilter, { orgId: 'org-1' })).rejects.toBe(fault);
  });

  /**
   * #5181 / BREEZE-2C. The bound firing is the guard working, but it reached
   * Sentry as an anonymous error-level `PostgresError` and the caller as a 500.
   * Converting it here (rather than in each route) is what lets the two preview
   * routes answer 422 without either of them re-deriving "is 57014 ours?".
   */
  it.each([
    ['evaluateFilter', () => evaluateFilter(matchesFilter, { orgId: 'org-1' })],
    ['evaluateFilterWithPreview', () => evaluateFilterWithPreview(matchesFilter, { orgId: 'org-1', previewLimit: 5 })],
    ['deviceMatchesFilter', () => deviceMatchesFilter('device-1', matchesFilter)],
  ] as const)('%s converts a 57014 cancellation into FilterQueryTimeoutError, keeping the cause', async (_name, run) => {
    const canceled = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    dbMock.queryError = canceled;

    const thrown = await run().then(() => undefined, (error: unknown) => error);

    expect(thrown).toBeInstanceOf(FilterQueryTimeoutError);
    expect((thrown as FilterQueryTimeoutError).errorCode).toBe('filter_query_timeout');
    // Must NOT be `code`: that field is duck-typed by `pgErrorCode`, which reads
    // the outer error before the cause, and would mislabel the pg_code tag.
    expect((thrown as { code?: unknown }).code).toBeUndefined();
    expect((thrown as Error).cause).toBe(canceled);
  });

  it('leaves any other SQLSTATE untranslated so it keeps its existing 500 path', async () => {
    const undefinedTable = Object.assign(new Error('relation does not exist'), { code: '42P01' });
    dbMock.queryError = undefinedTable;

    const thrown = await evaluateFilter(matchesFilter, { orgId: 'org-1' })
      .then(() => undefined, (error: unknown) => error);

    expect(thrown).toBe(undefinedTable);
    expect(thrown).not.toBeInstanceOf(FilterQueryTimeoutError);
  });
});

describe('filterEngine datetime binding (#3369)', () => {
  const dialect = new PgDialect();
  const FROM = new Date('2026-01-01T00:00:00.000Z');
  const TO = new Date('2026-02-01T12:30:45.678Z');

  const render = (condition: FilterCondition) => dialect.sqlToQuery(buildConditionSQL(condition));

  /**
   * The bug: `applyOperator` interpolated the filter value bare into a `sql`
   * template. `columnRef` there is an arbitrary `SQL` expression rather than a
   * `Column`, so Drizzle had no encoder to consult and wrapped the value in a
   * `Param` with the NOOP encoder — handing postgres.js a live `Date`, whose
   * Bind step throws ERR_INVALID_ARG_TYPE. Because the request runs inside
   * `withDbAccessContext` (a `begin()` transaction that re-throws at commit),
   * it escaped as an HTTP 500 for the whole request.
   *
   * This is not hypothetical for `between`: `filterValueSchema` parses a range
   * through `z.coerce.date()`, so the advanced filter builder's date-range
   * picker produces real `Date`s on every `POST /devices/filters/preview`.
   */
  it.each([
    ['equals', new Date(FROM)],
    ['notEquals', new Date(FROM)],
    ['before', new Date(FROM)],
    ['after', new Date(FROM)],
    ['lessThan', new Date(FROM)],
    ['lessThanOrEquals', new Date(FROM)],
    ['greaterThan', new Date(FROM)],
    ['greaterThanOrEquals', new Date(FROM)],
  ] as const)('binds no raw Date for a datetime %s condition', (operator, value) => {
    const { params } = render({ field: 'lastSeenAt', operator, value });

    expect(params.length).toBeGreaterThan(0);
    for (const param of params) expect(param).not.toBeInstanceOf(Date);
    expect(params).toContain(FROM.toISOString());
  });

  it('binds no raw Date for a between range and keeps both bounds distinct', () => {
    const { sql: text, params } = render({
      field: 'lastSeenAt',
      operator: 'between',
      value: { from: FROM, to: TO },
    });

    for (const param of params) expect(param).not.toBeInstanceOf(Date);
    expect(params).toEqual([FROM.toISOString(), TO.toISOString()]);
    expect(text).toContain('BETWEEN');
  });

  it('emits no timestamptz cast — the target columns are naive timestamps', () => {
    // `devices.last_seen_at` / `enrolled_at` / `quarantined_at` are all
    // `timestamp` WITHOUT time zone. Casting the bound parameter to
    // `timestamptz` would make Postgres reinterpret the column in the session
    // time zone, shifting every result on any non-UTC deployment — a worse bug
    // than the one being fixed here.
    const { sql: text } = render({
      field: 'lastSeenAt',
      operator: 'between',
      value: { from: FROM, to: TO },
    });

    expect(text).not.toContain('timestamptz');
  });

  it('routes a Date through the related-table and computed-field paths too', () => {
    // These recurse into applyOperator with a correlated subquery / CASE
    // expression as columnRef, which is precisely where a typed helper is
    // unavailable and the bare interpolation used to survive.
    for (const field of ['enrolledAt', 'quarantinedAt']) {
      const { params } = render({ field, operator: 'before', value: new Date(FROM) });
      for (const param of params) expect(param).not.toBeInstanceOf(Date);
    }
  });

  it('routes matches, in/notIn and the group membership path through sqlValue too', () => {
    // `OPERATORS_BY_TYPE` never pairs these operators with a datetime field, and
    // the public route runs `validateFilter` first — but `FilterCondition` types
    // `operator` as any `FilterOperator`, and the internal callers
    // (aiToolsFleet, groupMembership, deploymentTargetResolver) build conditions
    // by hand and call `evaluateFilter` directly without that gate. Defense in
    // depth: a Date reaching these branches must still serialize.
    const at = new Date('2026-01-01T00:00:00.000Z');
    const cases: FilterCondition[] = [
      { field: 'hostname', operator: 'matches', value: at as unknown as string },
      { field: 'lastSeenAt', operator: 'in', value: [at] as unknown as string[] },
      { field: 'lastSeenAt', operator: 'notIn', value: [at] as unknown as string[] },
    ];

    for (const condition of cases) {
      const { params } = render(condition);
      for (const param of params) {
        expect(param, `${condition.field}/${condition.operator}`).not.toBeInstanceOf(Date);
      }
      expect(params).toContain(at.toISOString());
    }
  });

  it('a Date on the group membership path never reaches the driver (#8760)', () => {
    // group_id is a uuid column; a non-UUID value (here a Date) is dropped and
    // the condition matches nothing, so no param is bound at all.
    const at = new Date('2026-01-01T00:00:00.000Z');
    const { sql, params } = render({ field: 'groupId', operator: 'equals', value: at });
    expect(sql).toMatch(/false/i);
    expect(params.some((p) => p instanceof Date)).toBe(false);
  });

  it('still binds ordinary scalars unchanged', () => {
    expect(render({ field: 'hostname', operator: 'equals', value: 'web-01' }).params).toEqual(['web-01']);
    expect(render({ field: 'status', operator: 'in', value: ['online', 'offline'] }).params)
      .toEqual(['online', 'offline']);
  });

  it('binds a numeric between as numbers, not epoch-millisecond timestamps', () => {
    // Companion to the validator fix: `z.coerce.date()` accepted a plain number
    // as epoch-ms, so `{ from: 10, to: 90 }` became 1970-01-01T00:00:00.010Z.
    // Here we assert the engine's own half — numbers stay numbers.
    const { params } = render({
      field: 'metrics.cpuPercent',
      operator: 'between',
      value: { from: 10, to: 90 },
    });

    expect(params).toEqual([10, 90]);
  });
});

describe('filterEngine workload inventory fields (W04)', () => {
  it('registers hostsWorkloads as boolean and workloadRuntimes as array', () => {
    expect(getFieldDefinition('hostsWorkloads')?.type).toBe('boolean');
    expect(getFieldDefinition('workloadRuntimes')?.type).toBe('array');
    expect(getFieldDefinition('workloadRuntimes')?.operators).toEqual(expect.arrayContaining(['hasAny', 'hasAll', 'isEmpty', 'isNotEmpty']));
  });

  it('hostsWorkloads compiles to a direct boolean column comparison', () => {
    const q = dialect.sqlToQuery(buildConditionSQL({ field: 'hostsWorkloads', operator: 'equals', value: true }));
    expect(q.sql).toMatch(/"hosts_workloads" = \$/i);
    expect(q.sql).not.toMatch(/exists/i);
  });

  // #8760 review: a bare `${value}` bound the JS array as a row tuple and
  // Postgres 500'd with "text[] && record". Bind a real text[] instead.
  it('tags hasAny/hasAll bind an ARRAY[...]::text[] of one param per element', () => {
    const any = dialect.sqlToQuery(buildConditionSQL({ field: 'tags', operator: 'hasAny', value: ['a', 'b'] }));
    expect(any.sql).toMatch(/"tags" && ARRAY\[\$\d::text, \$\d::text\]::text\[\]/);
    expect(any.params).toEqual(['a', 'b']);
    const all = dialect.sqlToQuery(buildConditionSQL({ field: 'tags', operator: 'hasAll', value: ['a'] }));
    expect(all.sql).toMatch(/"tags" @> ARRAY\[\$\d::text\]::text\[\]/);
  });

  it('workloadRuntimes hasAny/hasAll compile to array overlap/containment on the column', () => {
    const any = dialect.sqlToQuery(buildConditionSQL({ field: 'workloadRuntimes', operator: 'hasAny', value: ['docker', 'podman'] }));
    expect(any.sql).toMatch(/"workload_runtimes"(::text\[\])? && /i);
    expect(any.params).toEqual(expect.arrayContaining(['docker', 'podman']));
    const all = dialect.sqlToQuery(buildConditionSQL({ field: 'workloadRuntimes', operator: 'hasAll', value: ['docker'] }));
    expect(all.sql).toMatch(/"workload_runtimes"(::text\[\])? @> /i);
  });

  it('workloadRuntimes contains matches a single runtime by array containment (not ILIKE)', () => {
    const q = dialect.sqlToQuery(buildConditionSQL({ field: 'workloadRuntimes', operator: 'contains', value: 'docker' }));
    expect(q.sql).toMatch(/"workload_runtimes"(::text\[\])? @> /i);
    expect(q.sql).not.toMatch(/ilike/i);
    expect(q.params).toContain('docker');
  });

  it('workloadRuntimes with an empty selection is no constraint (matches the software.installed hasAny convention)', () => {
    // A freshly added "has any of" chip has no values yet; it must not hide the whole fleet.
    for (const operator of ['hasAny', 'hasAll'] as const) {
      const q = dialect.sqlToQuery(buildConditionSQL({ field: 'workloadRuntimes', operator, value: [] }));
      expect(q.sql).toBe('TRUE');
    }
  });

  it('workloadRuntimes isEmpty/isNotEmpty use cardinality, not a text[] literal compare', () => {
    // varchar[] = '{}'::text[] has no operator in Postgres (42883) — found by
    // running the filter preview against a real database.
    const empty = dialect.sqlToQuery(buildConditionSQL({ field: 'workloadRuntimes', operator: 'isEmpty', value: [] }));
    expect(empty.sql).toMatch(/cardinality\("devices"\."workload_runtimes"\) = 0/i);
    expect(empty.sql).not.toMatch(/text\[\]/i);
    const nonEmpty = dialect.sqlToQuery(buildConditionSQL({ field: 'workloadRuntimes', operator: 'isNotEmpty', value: [] }));
    expect(nonEmpty.sql).toMatch(/cardinality\("devices"\."workload_runtimes"\) > 0/i);
  });
});

// Log-shipping health W04 (#8611, feature #8607): a fleet filter for devices
// whose log shipping has been failing for a sustained episode. The predicate
// must agree with deriveLogShipping (services/logShippingHealth.ts); the
// row-level agreement table runs against real Postgres in
// __tests__/integration/logShippingFailingFilter.integration.test.ts.
describe('filterEngine logShippingFailing (#8611)', () => {
  const norm = (s: string) => s.replace(/"/g, '');

  it('registers logShippingFailing as a yes/no boolean field with equals/notEquals', () => {
    const def = getFieldDefinition('logShippingFailing');
    expect(def).toBeDefined();
    expect(def?.type).toBe('boolean');
    expect(def?.operators).toEqual(['equals', 'notEquals']);
    expect(validateFilter({ field: 'logShippingFailing', operator: 'equals', value: 'yes' } as FilterCondition).valid).toBe(true);
    expect(validateFilter({ field: 'logShippingFailing', operator: 'contains', value: 'x' } as FilterCondition).valid).toBe(false);
  });

  it('equals yes emits the full predicate, with IS NOT NULL literally so the partial index is usable', () => {
    const q = dialect.sqlToQuery(buildConditionSQL({ field: 'logShippingFailing', operator: 'equals', value: 'yes' }));
    const s = norm(q.sql);
    expect(s).toContain("devices.status = 'online'");
    expect(s).toContain("devices.log_shipping_state = 'failing'");
    expect(s).toContain('devices.log_shipping_failure_started_at IS NOT NULL');
    // The window comes from LOG_SHIPPING_SUSTAINED_MS (30 min), not a re-typed literal.
    expect(s).toContain("devices.log_shipping_failure_started_at <= NOW() - (1800000 * interval '1 millisecond')");
    expect(s).not.toMatch(/^not /i);
    // No user value is bound: the predicate is entirely server-defined.
    expect(q.params).toEqual([]);
  });

  it.each([
    ['equals', 'no'],
    ['equals', false],
    ['equals', 'false'],
    ['notEquals', 'yes'],
  ] as const)('%s %s → negated, NULL-safe (COALESCE) so unknown devices read "not failing"', (operator, value) => {
    const s = norm(render({ field: 'logShippingFailing', operator, value } as FilterCondition));
    expect(s).toMatch(/^NOT COALESCE\(/);
    expect(s).toContain('log_shipping_failure_started_at IS NOT NULL');
  });

  it('notEquals no → double negative resolves positive', () => {
    const s = render({ field: 'logShippingFailing', operator: 'notEquals', value: 'no' });
    expect(s).not.toMatch(/^not /i);
    expect(norm(s)).toContain("devices.log_shipping_state = 'failing'");
  });

  it('is refused as an execution-target field (derived from agent-reported data)', () => {
    expect(isAgentReportedFilterField('logShippingFailing')).toBe(true);
    expect(isExecutionRefusedFilterField('logShippingFailing')).toBe(true);
    expect(getExecutionRefusedFieldsUsed(['osType', 'logShippingFailing'])).toEqual(['logShippingFailing']);
  });
});

/**
 * #9933 — dynamic-group preview and membership must leave out removed
 * (decommissioned) devices, exactly as /devices does. The exclusion is opt-in:
 * the generic filter preview also drives the device list's "show removed" view
 * and deployment targeting, whose populations are not this issue's to change.
 */
describe('filterEngine excludeDecommissioned option (#9933)', () => {
  const dialect = new PgDialect();
  const renderedWheres = () => dbMock.wheres.map((q) => dialect.sqlToQuery(q as never));
  const filter: FilterConditionGroup = {
    operator: 'AND',
    conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }],
  };
  const excludesDecommissioned = (q: { sql: string; params: unknown[] }) =>
    /"devices"\."status" <> \$\d+/.test(q.sql) && q.params.includes('decommissioned');

  beforeEach(() => {
    dbMock.wheres.length = 0;
    dbMock.queryError = undefined;
  });

  it.each([
    ['evaluateFilter', () => evaluateFilter(filter, { orgId: 'org-1', excludeDecommissioned: true })],
    ['evaluateFilterWithPreview', () => evaluateFilterWithPreview(filter, { orgId: 'org-1', previewLimit: 5, excludeDecommissioned: true })],
    ['deviceMatchesFilter', () => deviceMatchesFilter('device-1', filter, { excludeDecommissioned: true })],
  ] as const)('%s excludes decommissioned devices from every query when asked', async (_name, run) => {
    await run();
    const wheres = renderedWheres();
    expect(wheres.length).toBeGreaterThan(0);
    for (const where of wheres) expect(excludesDecommissioned(where)).toBe(true);
  });

  it.each([
    ['evaluateFilter', () => evaluateFilter(filter, { orgId: 'org-1' })],
    ['evaluateFilterWithPreview', () => evaluateFilterWithPreview(filter, { orgId: 'org-1', previewLimit: 5 })],
    ['deviceMatchesFilter', () => deviceMatchesFilter('device-1', filter)],
  ] as const)('%s keeps decommissioned devices by default', async (_name, run) => {
    await run();
    const wheres = renderedWheres();
    expect(wheres.length).toBeGreaterThan(0);
    for (const where of wheres) expect(excludesDecommissioned(where)).toBe(false);
  });
});
