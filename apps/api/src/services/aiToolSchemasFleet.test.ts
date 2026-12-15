import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { describeGroupRule } from './deviceGroupRuleText';
import {
  fleetToolInputSchemas,
  MAX_GROUP_RULE_CONDITIONS,
  MAX_GROUP_RULE_DEPTH,
  MAX_GROUP_RULE_LIST_ITEMS,
  MAX_GROUP_RULE_VALUE_LENGTH,
} from './aiToolSchemasFleet';

const TEST_UUID = '00000000-0000-0000-0000-000000000001';
const TEST_UUID2 = '00000000-0000-0000-0000-000000000002';

function parse(tool: string, input: unknown) {
  return fleetToolInputSchemas[tool]!.safeParse(input);
}

// ─── manage_deployments ─────────────────────────────────────────────────

describe('manage_deployments schema', () => {
  it('accepts valid list', () => {
    expect(parse('manage_deployments', { action: 'list' }).success).toBe(true);
  });

  it('requires deploymentId for get/start/pause/resume/cancel', () => {
    for (const action of ['get', 'device_status', 'start', 'pause', 'resume', 'cancel']) {
      expect(parse('manage_deployments', { action }).success).toBe(false);
    }
  });

  it('accepts pause with deploymentId', () => {
    expect(parse('manage_deployments', { action: 'pause', deploymentId: TEST_UUID }).success).toBe(true);
  });

  it('requires all fields for create', () => {
    expect(parse('manage_deployments', { action: 'create', name: 'Deploy' }).success).toBe(false);
  });

  it('accepts valid create', () => {
    expect(parse('manage_deployments', {
      action: 'create',
      name: 'Feb Update',
      type: 'software',
      payload: { url: 'https://example.com/pkg' },
      targetType: 'group',
      targetConfig: { groupId: TEST_UUID },
      rolloutConfig: { batchSize: 10 },
    }).success).toBe(true);
  });
});

// ─── manage_patches ─────────────────────────────────────────────────────

describe('manage_patches schema', () => {
  it('accepts valid list', () => {
    expect(parse('manage_patches', { action: 'list' }).success).toBe(true);
  });

  it('accepts list with filters', () => {
    expect(parse('manage_patches', { action: 'list', source: 'microsoft', severity: 'critical' }).success).toBe(true);
  });

  it('requires patchId for approve/decline/defer/rollback', () => {
    for (const action of ['approve', 'decline', 'defer', 'rollback']) {
      expect(parse('manage_patches', { action }).success).toBe(false);
    }
  });

  it('accepts approve with patchId', () => {
    expect(parse('manage_patches', { action: 'approve', patchId: TEST_UUID }).success).toBe(true);
  });

  it('requires patchIds for bulk_approve', () => {
    expect(parse('manage_patches', { action: 'bulk_approve' }).success).toBe(false);
  });

  it('accepts bulk_approve with patchIds', () => {
    expect(parse('manage_patches', { action: 'bulk_approve', patchIds: [TEST_UUID, TEST_UUID2] }).success).toBe(true);
  });

  it('requires patchIds and deviceIds for install', () => {
    expect(parse('manage_patches', { action: 'install', patchIds: [TEST_UUID] }).success).toBe(false);
    expect(parse('manage_patches', { action: 'install', deviceIds: [TEST_UUID] }).success).toBe(false);
  });

  it('accepts valid install', () => {
    expect(parse('manage_patches', {
      action: 'install',
      patchIds: [TEST_UUID],
      deviceIds: [TEST_UUID2],
    }).success).toBe(true);
  });

  it('requires deviceIds for scan', () => {
    expect(parse('manage_patches', { action: 'scan' }).success).toBe(false);
  });

  it('accepts scan with deviceIds', () => {
    expect(parse('manage_patches', { action: 'scan', deviceIds: [TEST_UUID] }).success).toBe(true);
  });

  it('requires deviceIds for rollback', () => {
    expect(parse('manage_patches', { action: 'rollback', patchId: TEST_UUID }).success).toBe(false);
  });

  it('accepts rollback with patchId and deviceIds', () => {
    expect(parse('manage_patches', {
      action: 'rollback',
      patchId: TEST_UUID,
      deviceIds: [TEST_UUID2],
    }).success).toBe(true);
  });

  it('validates deferUntil as ISO datetime', () => {
    expect(parse('manage_patches', { action: 'defer', patchId: TEST_UUID, deferUntil: 'not-a-date' }).success).toBe(false);
    expect(parse('manage_patches', { action: 'defer', patchId: TEST_UUID, deferUntil: '2026-03-01T00:00:00Z' }).success).toBe(true);
  });

  // #5585: an AI decline by name (no known UUID) must be expressible.
  it('accepts patchName in place of patchId for approve/decline/defer', () => {
    expect(parse('manage_patches', { action: 'decline', patchName: 'KB5001234' }).success).toBe(true);
    expect(parse('manage_patches', { action: 'approve', patchName: 'KB5001234' }).success).toBe(true);
    expect(parse('manage_patches', {
      action: 'defer', patchName: 'KB5001234', deferUntil: '2026-03-01T00:00:00Z',
    }).success).toBe(true);
  });

  it('still requires patchId (never patchName) for rollback', () => {
    expect(parse('manage_patches', {
      action: 'rollback', patchName: 'KB5001234', deviceIds: [TEST_UUID],
    }).success).toBe(false);
  });

  it('accepts ringId to scope approve/decline/defer to one update ring', () => {
    expect(parse('manage_patches', { action: 'decline', patchId: TEST_UUID, ringId: TEST_UUID2 }).success).toBe(true);
  });

  it('accepts allRings on decline to clear every ring approval', () => {
    expect(parse('manage_patches', { action: 'decline', patchId: TEST_UUID, allRings: true }).success).toBe(true);
  });

  it('rejects allRings combined with ringId', () => {
    expect(parse('manage_patches', {
      action: 'decline', patchId: TEST_UUID, allRings: true, ringId: TEST_UUID2,
    }).success).toBe(false);
  });

  it('rejects allRings on actions other than decline', () => {
    expect(parse('manage_patches', { action: 'approve', patchId: TEST_UUID, allRings: true }).success).toBe(false);
  });

  // #6665: device_history is the read path that closes the "no AI tool sees
  // scheduled patch jobs" gap.
  it('requires deviceId for device_history', () => {
    expect(parse('manage_patches', { action: 'device_history' }).success).toBe(false);
  });

  it('accepts device_history with deviceId', () => {
    expect(parse('manage_patches', { action: 'device_history', deviceId: TEST_UUID }).success).toBe(true);
  });

  it('accepts device_history with since/until/resultStatus/limit', () => {
    expect(parse('manage_patches', {
      action: 'device_history',
      deviceId: TEST_UUID,
      since: '2026-09-01T00:00:00Z',
      until: '2026-09-22T00:00:00Z',
      resultStatus: 'failed',
      limit: 10,
    }).success).toBe(true);
  });

  it('rejects an invalid resultStatus for device_history', () => {
    expect(parse('manage_patches', {
      action: 'device_history', deviceId: TEST_UUID, resultStatus: 'approved',
    }).success).toBe(false);
  });
});

// ─── manage_groups ──────────────────────────────────────────────────────

describe('manage_groups schema', () => {
  it('review_state needs a groupId and takes an admission state, a cursor and a limit (#13824 A5)', () => {
    expect(parse('manage_groups', { action: 'review_state' }).success).toBe(false);
    expect(parse('manage_groups', { action: 'review_state', groupId: TEST_UUID }).success).toBe(true);
    for (const admissionState of ['admitted', 'proposed', 'removal_proposed', 'dismissed', 'pinned_unmatched']) {
      expect(parse('manage_groups', { action: 'review_state', groupId: TEST_UUID, admissionState, cursor: TEST_UUID2, limit: 50 }).success).toBe(true);
    }
    expect(parse('manage_groups', { action: 'review_state', groupId: TEST_UUID, admissionState: 'pending' }).success).toBe(false);
    expect(parse('manage_groups', { action: 'review_state', groupId: TEST_UUID, cursor: 'not-a-uuid' }).success).toBe(false);
  });

  it('confirmReviewChange confirms entering review on update only; leaving review is refused with REVIEW_EXIT_REQUIRES_PERSON', () => {
    const enter = { groupId: TEST_UUID, direction: 'enter', revision: 2 };
    expect(parse('manage_groups', { action: 'update', groupId: TEST_UUID, confirmReviewChange: [enter] }).success).toBe(true);
    expect(parse('manage_groups', { action: 'create', name: 'G', confirmReviewChange: [enter] }).success).toBe(false);
    const exit = parse('manage_groups', { action: 'update', groupId: TEST_UUID, confirmReviewChange: [enter, { ...enter, groupId: TEST_UUID2, direction: 'exit' }] });
    expect(exit.success).toBe(false);
    expect(JSON.stringify(exit.error?.issues)).toContain('REVIEW_EXIT_REQUIRES_PERSON');
    expect(parse('manage_groups', { action: 'update', groupId: TEST_UUID, confirmReviewChange: [{ ...enter, revision: -1 }] }).success).toBe(false);
    expect(parse('manage_groups', { action: 'update', groupId: TEST_UUID, confirmReviewChange: Array.from({ length: 51 }, () => enter) }).success).toBe(false);
  });

  it('accepts valid list', () => {
    expect(parse('manage_groups', { action: 'list' }).success).toBe(true);
  });

  it('requires groupId for get/update/delete/membership_log/add_devices/remove_devices', () => {
    for (const action of ['get', 'membership_log', 'update', 'delete', 'add_devices', 'remove_devices']) {
      expect(parse('manage_groups', { action }).success).toBe(false);
    }
  });

  it('requires name for create', () => {
    expect(parse('manage_groups', { action: 'create' }).success).toBe(false);
  });

  it('rejects a name that is only spaces on create and update', () => {
    expect(parse('manage_groups', { action: 'create', name: '   ' }).success).toBe(false);
    expect(parse('manage_groups', { action: 'update', groupId: TEST_UUID, name: '   ' }).success).toBe(false);
  });

  it('accepts create with name', () => {
    expect(parse('manage_groups', { action: 'create', name: 'Accounting' }).success).toBe(true);
  });

  it('requires deviceIds for add_devices/remove_devices', () => {
    expect(parse('manage_groups', { action: 'add_devices', groupId: TEST_UUID }).success).toBe(false);
  });

  it('accepts add_devices with groupId and deviceIds', () => {
    expect(parse('manage_groups', {
      action: 'add_devices',
      groupId: TEST_UUID,
      deviceIds: [TEST_UUID2],
    }).success).toBe(true);
  });

  it('requires filterConditions for preview', () => {
    expect(parse('manage_groups', { action: 'preview' }).success).toBe(false);
  });

  it('accepts preview with filterConditions', () => {
    expect(parse('manage_groups', {
      action: 'preview',
      filterConditions: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] },
    }).success).toBe(true);
  });

  it('accepts a rule of conditions and nested groups for create and update', () => {
    const filterConditions = {
      operator: 'AND',
      conditions: [
        { field: 'osType', operator: 'equals', value: 'windows' },
        { operator: 'OR', conditions: [{ field: 'tags', operator: 'hasAny', value: ['a', 'b'] }, { field: 'hostname', operator: 'isNotNull' }] },
      ],
    };
    expect(parse('manage_groups', { action: 'create', name: 'G', type: 'dynamic', filterConditions }).success).toBe(true);
    expect(parse('manage_groups', { action: 'update', groupId: TEST_UUID, filterConditions }).success).toBe(true);
  });

  it('rejects a filter that is not a group of conditions', () => {
    for (const filterConditions of [
      { os: 'windows' },
      { operator: 'AND', conditions: [] },
      { operator: 'XOR', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] },
      { operator: 'AND', conditions: [{ field: 'osType', operator: 'is', value: 'windows' }] },
    ]) {
      expect(parse('manage_groups', { action: 'create', name: 'G', type: 'dynamic', filterConditions }).success, JSON.stringify(filterConditions)).toBe(false);
    }
  });

  it('accepts a null filter on update, which clears the rule', () => {
    expect(parse('manage_groups', { action: 'update', groupId: TEST_UUID, filterConditions: null }).success).toBe(true);
  });

  it('rejects a null filter for preview', () => {
    expect(parse('manage_groups', { action: 'preview', filterConditions: null }).success).toBe(false);
  });

  const rule = (conditions: unknown[]) => ({ operator: 'OR', conditions });
  const create = (filterConditions: unknown) => ({ action: 'create', name: 'G', type: 'dynamic', filterConditions });
  const hostnames = (n: number) => Array.from({ length: n }, (_, i) => ({ field: 'hostname', operator: 'equals', value: `h${i}` }));
  const messages = (input: unknown): string => {
    const result = parse('manage_groups', input);
    return result.success ? '' : result.error.issues.map((issue) => issue.message).join(' | ');
  };

  it('caps the number of conditions in a rule', () => {
    expect(parse('manage_groups', create(rule(hostnames(MAX_GROUP_RULE_CONDITIONS)))).success).toBe(true);
    expect(messages(create(rule(hostnames(MAX_GROUP_RULE_CONDITIONS + 1))))).toMatch(/at most \d+ conditions/);
  });

  it('caps how deeply groups of conditions nest', () => {
    const nest = (depth: number): unknown => depth === 1
      ? rule(hostnames(1))
      : { operator: 'AND', conditions: [nest(depth - 1)] };
    expect(parse('manage_groups', create(nest(MAX_GROUP_RULE_DEPTH))).success).toBe(true);
    expect(messages(create(nest(MAX_GROUP_RULE_DEPTH + 1)))).toMatch(/nest/);
  });

  it('caps the length of a text value', () => {
    const value = (n: number) => rule([{ field: 'hostname', operator: 'matches', value: 'a'.repeat(n) }]);
    expect(parse('manage_groups', create(value(MAX_GROUP_RULE_VALUE_LENGTH))).success).toBe(true);
    expect(messages(create(value(MAX_GROUP_RULE_VALUE_LENGTH + 1)))).toMatch(/characters/);
  });

  it('caps the length of a list value and of each item', () => {
    const list = (items: string[]) => rule([{ field: 'tags', operator: 'hasAny', value: items }]);
    const tags = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
    expect(parse('manage_groups', create(list(tags(MAX_GROUP_RULE_LIST_ITEMS)))).success).toBe(true);
    expect(messages(create(list(tags(MAX_GROUP_RULE_LIST_ITEMS + 1))))).toMatch(/items/);
    expect(messages(create(list(['a'.repeat(MAX_GROUP_RULE_VALUE_LENGTH + 1)])))).toMatch(/characters/);
  });

  it('refuses a rule too long to show in full for approval, and says where to make it instead', () => {
    // Within every other bound, but the whole rule in words is longer than an approver is shown.
    const long = rule(Array.from({ length: MAX_GROUP_RULE_CONDITIONS }, (_, i) => ({
      field: 'hostname', operator: 'equals', value: `${i}-${'x'.repeat(MAX_GROUP_RULE_VALUE_LENGTH - 4)}`,
    })));
    expect(messages(create(long))).toMatch(/too long to show in full for approval.*web app/);
    expect(messages({ action: 'update', groupId: TEST_UUID, filterConditions: long })).toMatch(/web app/);
  });

  it('refuses a rule on a static group create', () => {
    const filterConditions = rule(hostnames(1));
    expect(messages({ action: 'create', name: 'G', type: 'static', filterConditions })).toMatch(/static group has no rule/);
    expect(messages({ action: 'create', name: 'G', filterConditions })).toMatch(/static group has no rule/);
    expect(parse('manage_groups', { action: 'create', name: 'G', type: 'static' }).success).toBe(true);
    expect(parse('manage_groups', { action: 'create', name: 'G', type: 'static', filterConditions: null }).success).toBe(true);
  });

  it('accepts conditions with no value for the valueless operators', () => {
    const valueless = rule([
      { field: 'hostname', operator: 'isNull' },
      { field: 'hostname', operator: 'isNotNull' },
      { field: 'tags', operator: 'isEmpty' },
      { field: 'tags', operator: 'isNotEmpty' },
    ]);
    expect(parse('manage_groups', create(valueless)).success).toBe(true);
  });
});

describe('manage_groups rule values: object values are strict', () => {
  const rule = (field: string, operator: string, value: unknown) => ({
    action: 'create', name: 'Recent', type: 'dynamic',
    filterConditions: { operator: 'AND', conditions: [{ field, operator, value }] },
  });

  it('refuses a relative time value that also carries range keys', () => {
    const parsed = parse('manage_groups', rule('lastSeenAt', 'withinLast', { from: 7, to: 7, amount: 3650, unit: 'days' }));
    expect(parsed.success).toBe(false);
  });

  it('refuses a range value that also carries software keys', () => {
    const parsed = parse('manage_groups', rule('metrics.cpuPercent', 'between', { name: 'x', version: '1', from: 0, to: 100 }));
    expect(parsed.success).toBe(false);
  });

  it('refuses an object value under an operator that reads none', () => {
    expect(parse('manage_groups', rule('hostname', 'equals', { from: 1, to: 2 })).success).toBe(false);
  });

  it('refuses an object value whose keys belong to another operator', () => {
    expect(parse('manage_groups', rule('lastSeenAt', 'withinLast', { from: 1, to: 2 })).success).toBe(false);
  });

  it('accepts a clean relative time value and a clean range', () => {
    expect(parse('manage_groups', rule('lastSeenAt', 'withinLast', { amount: 7, unit: 'days' })).success).toBe(true);
    expect(parse('manage_groups', rule('metrics.cpuPercent', 'between', { from: 0, to: 100 })).success).toBe(true);
    expect(parse('manage_groups', rule('software.version', 'atLeast', { name: '7-Zip', version: '23.1' })).success).toBe(true);
  });

  it('accepts a date range and keeps the dates as the text the assistant sent', () => {
    const parsed = parse('manage_groups', rule('lastSeenAt', 'between', { from: '2026-01-01', to: '2026-02-01T12:00:00Z' }));
    expect(parsed.success).toBe(true);
    const condition = (parsed.data as any).filterConditions.conditions[0];
    expect(condition.value).toEqual({ from: '2026-01-01', to: '2026-02-01T12:00:00Z' });
    expect(describeGroupRule((parsed.data as any).filterConditions).text).toContain('"2026-01-01" (00:00 UTC) and "2026-02-01T12:00:00Z"');
  });

  it('refuses a range whose ends are text that is not a date', () => {
    expect(parse('manage_groups', rule('lastSeenAt', 'between', { from: 'yesterday', to: 'today' })).success).toBe(false);
  });

  it('refuses a date the database would not read as written: an offset, a day that does not exist, a spaced date', () => {
    for (const end of ['2026-01-01T00:00:00+05:00', '2026-02-30', ' 2026-01-01', '2026-01-01 00:00:00']) {
      expect(parse('manage_groups', rule('lastSeenAt', 'between', { from: end, to: '2026-03-01' })).success, end).toBe(false);
      expect(parse('manage_groups', rule('lastSeenAt', 'before', end)).success, end).toBe(false);
    }
  });

  it('names the condition and what it takes when a value is outside the allowlist', () => {
    const refused = parse('manage_groups', rule('patches.pending', 'equals', 'maybe'));
    expect(refused.success).toBe(false);
    const message = refused.success ? '' : refused.error.issues.map((issue) => issue.message).join(' | ');
    expect(message).toContain('field "patches.pending" with operator "equals" takes true or false');
    expect(message).toMatch(/web app/);
  });

  it('accepts a software version equals with its name and version, and refuses an extra key', () => {
    expect(parse('manage_groups', rule('software.version', 'equals', { name: '7-Zip', version: '23.1' })).success).toBe(true);
    expect(parse('manage_groups', rule('software.version', 'equals', { name: '7-Zip', version: '23.1', from: 1 })).success).toBe(false);
  });

  it('refuses a software name or version with leading or trailing spaces, so the stored rule is the one shown', () => {
    expect(parse('manage_groups', rule('software.version', 'equals', { name: ' 7-Zip', version: '23.1' })).success).toBe(false);
    expect(parse('manage_groups', rule('software.version', 'atLeast', { name: '7-Zip', version: '23.1 ' })).success).toBe(false);
  });

  it('refuses a software version the engine does not compare in full', () => {
    for (const version of ['23.1-rc9', 'latest', '', '1..2']) {
      for (const operator of ['below', 'atLeast', 'equals']) {
        expect(parse('manage_groups', rule('software.version', operator, { name: '7-Zip', version })).success, `${operator} ${version}`).toBe(false);
      }
    }
  });

  it('accepts a software version of numbers and dots, with or without a leading v', () => {
    for (const version of ['23.1', '10', '1.2.3.4', 'v23.1', 'V10']) {
      for (const operator of ['below', 'atLeast', 'equals']) {
        expect(parse('manage_groups', rule('software.version', operator, { name: '7-Zip', version })).success, `${operator} ${version}`).toBe(true);
      }
    }
  });

  it('refuses a software version value on a field that does not read one', () => {
    expect(parse('manage_groups', rule('hostname', 'equals', { name: '7-Zip', version: '23.1' })).success).toBe(false);
  });

  it('can be stated as JSON Schema, which is how the assistant is shown it', () => {
    expect(() => z.toJSONSchema(fleetToolInputSchemas.manage_groups!)).not.toThrow();
  });
});

// ─── manage_maintenance_windows ─────────────────────────────────────────

describe('manage_maintenance_windows schema', () => {
  it('accepts valid list', () => {
    expect(parse('manage_maintenance_windows', { action: 'list' }).success).toBe(true);
  });

  it('accepts active_now', () => {
    expect(parse('manage_maintenance_windows', { action: 'active_now' }).success).toBe(true);
  });

  it('requires windowId for get/update/delete', () => {
    for (const action of ['get', 'update', 'delete']) {
      expect(parse('manage_maintenance_windows', { action }).success).toBe(false);
    }
  });

  it('requires name, startTime, endTime, targetType for create', () => {
    expect(parse('manage_maintenance_windows', { action: 'create', name: 'Test' }).success).toBe(false);
  });

  it('accepts valid create', () => {
    expect(parse('manage_maintenance_windows', {
      action: 'create',
      name: 'Nightly window',
      startTime: '2026-03-01T02:00:00Z',
      endTime: '2026-03-01T06:00:00Z',
      targetType: 'site',
      suppressAlerts: true,
    }).success).toBe(true);
  });

  it('rejects invalid datetime for startTime/endTime', () => {
    expect(parse('manage_maintenance_windows', {
      action: 'create',
      name: 'Bad dates',
      startTime: 'next tuesday',
      endTime: '2026-03-01T06:00:00Z',
      targetType: 'site',
    }).success).toBe(false);
  });
});

// ─── manage_automations ─────────────────────────────────────────────────

describe('manage_automations schema', () => {
  it('accepts valid list', () => {
    expect(parse('manage_automations', { action: 'list' }).success).toBe(true);
  });

  it('accepts list with triggerType filter', () => {
    expect(parse('manage_automations', { action: 'list', triggerType: 'schedule' }).success).toBe(true);
  });

  it('requires automationId for get/history/update/delete/enable/disable/run', () => {
    for (const action of ['get', 'history', 'update', 'delete', 'enable', 'disable', 'run']) {
      expect(parse('manage_automations', { action }).success).toBe(false);
    }
  });

  it('requires name, trigger, actions for create', () => {
    expect(parse('manage_automations', { action: 'create', name: 'Auto' }).success).toBe(false);
  });

  it('accepts valid create', () => {
    expect(parse('manage_automations', {
      action: 'create',
      name: 'Disk cleanup',
      trigger: { type: 'schedule', cron: '0 2 * * *' },
      actions: [{ type: 'script', scriptId: TEST_UUID }],
    }).success).toBe(true);
  });

  it('rejects create with empty actions array', () => {
    expect(parse('manage_automations', {
      action: 'create',
      name: 'Empty',
      trigger: { type: 'event' },
      actions: [],
    }).success).toBe(false);
  });
});

// ─── manage_alert_rules ─────────────────────────────────────────────────

describe('manage_alert_rules schema', () => {
  it('accepts valid list_rules', () => {
    expect(parse('manage_alert_rules', { action: 'list_rules' }).success).toBe(true);
  });

  it.each(['list_templates', 'create_rule', 'update_rule', 'delete_rule'])('rejects retired action %s even with complete input', (action) => {
    expect(parse('manage_alert_rules', {
      action, ruleId: TEST_UUID, name: 'High CPU alert', templateId: TEST_UUID,
      targetType: 'group', targetId: TEST_UUID2,
    }).success).toBe(false);
  });

  it.each(['list_channels', 'alert_summary'])('accepts %s', (action) => {
    expect(parse('manage_alert_rules', { action }).success).toBe(true);
  });

  it.each(['get_rule', 'test_rule'])('requires ruleId for %s', (action) => {
    expect(parse('manage_alert_rules', { action }).success).toBe(false);
    expect(parse('manage_alert_rules', { action, ruleId: TEST_UUID }).success).toBe(true);
  });

});

// ─── generate_report ────────────────────────────────────────────────────

describe('generate_report schema', () => {
  it('accepts valid list', () => {
    expect(parse('generate_report', { action: 'list' }).success).toBe(true);
  });

  it('requires reportId for update/delete/history', () => {
    for (const action of ['update', 'delete', 'history']) {
      expect(parse('generate_report', { action }).success).toBe(false);
    }
  });

  it('requires reportId or reportType for generate', () => {
    expect(parse('generate_report', { action: 'generate' }).success).toBe(false);
  });

  it('accepts generate with reportType', () => {
    expect(parse('generate_report', { action: 'generate', reportType: 'executive_summary' }).success).toBe(true);
  });

  it('accepts generate with reportId', () => {
    expect(parse('generate_report', { action: 'generate', reportId: TEST_UUID }).success).toBe(true);
  });

  it('requires reportType for data', () => {
    expect(parse('generate_report', { action: 'data' }).success).toBe(false);
  });

  it('accepts data with reportType', () => {
    expect(parse('generate_report', { action: 'data', reportType: 'device_inventory' }).success).toBe(true);
  });

  it('requires name and reportType for create', () => {
    expect(parse('generate_report', { action: 'create', name: 'Weekly' }).success).toBe(false);
  });

  it('accepts valid create', () => {
    expect(parse('generate_report', {
      action: 'create',
      name: 'Weekly inventory',
      reportType: 'device_inventory',
      schedule: 'weekly',
      format: 'csv',
    }).success).toBe(true);
  });

  it('rejects invalid reportType', () => {
    expect(parse('generate_report', { action: 'data', reportType: 'invalid_type' }).success).toBe(false);
  });

  it('rejects invalid format', () => {
    expect(parse('generate_report', { action: 'create', name: 'Test', reportType: 'compliance', format: 'docx' }).success).toBe(false);
  });

  // #9222 reverses the #3198 W02 pin: the business types are reachable by type
  // because the handler now applies the route gates (msp_staff audience, per-type
  // read permissions, site-restricted refusal) — see
  // aiToolsFleet.reportAudience.test.ts. The schema only closes the enum.
  it.each(['ticket_sla_attainment', 'technician_time_billability', 'ar_aging', 'ai_usage_by_client', 'mrr_renewals', 'quote_win_rate', 'client_profitability'])(
    'accepts business type %s for create, generate and data',
    (reportType) => {
      expect(parse('generate_report', { action: 'create', name: 'Biz', reportType }).success).toBe(true);
      expect(parse('generate_report', { action: 'generate', reportType }).success).toBe(true);
      expect(parse('generate_report', { action: 'data', reportType }).success).toBe(true);
    },
  );

  it('still rejects a business-looking type that does not exist (no #6830 types yet)', () => {
    expect(parse('generate_report', { action: 'data', reportType: 'ar_ageing' }).success).toBe(false);
  });
});

// ─── manage_patches: setup_auto_approval ────────────────────────────────

describe('manage_patches setup_auto_approval schema', () => {
  it('accepts valid setup_auto_approval with defaults', () => {
    expect(parse('manage_patches', { action: 'setup_auto_approval' }).success).toBe(true);
  });

  it('accepts setup_auto_approval with all options', () => {
    expect(parse('manage_patches', {
      action: 'setup_auto_approval',
      configPolicyId: TEST_UUID,
      scheduleFrequency: 'weekly',
      scheduleTime: '03:00',
      rebootPolicy: 'if_required',
    }).success).toBe(true);
  });

  it('rejects invalid scheduleTime format', () => {
    expect(parse('manage_patches', { action: 'setup_auto_approval', scheduleTime: 'midnight' }).success).toBe(false);
  });

  it('rejects out-of-range scheduleTime values', () => {
    expect(parse('manage_patches', { action: 'setup_auto_approval', scheduleTime: '25:00' }).success).toBe(false);
    expect(parse('manage_patches', { action: 'setup_auto_approval', scheduleTime: '99:99' }).success).toBe(false);
    expect(parse('manage_patches', { action: 'setup_auto_approval', scheduleTime: '1:00' }).success).toBe(false);
  });

  it('accepts valid edge-case scheduleTime values', () => {
    expect(parse('manage_patches', { action: 'setup_auto_approval', scheduleTime: '00:00' }).success).toBe(true);
    expect(parse('manage_patches', { action: 'setup_auto_approval', scheduleTime: '23:59' }).success).toBe(true);
  });

  it('no longer declares policy-level autoApprove / autoApproveSeverities (moved to Update Rings)', () => {
    const r = parse('manage_patches', {
      action: 'setup_auto_approval',
      autoApprove: true,
      autoApproveSeverities: ['critical'],
    }) as { success: boolean; data?: Record<string, unknown> };
    expect(r.success).toBe(true);
    expect(r.data).not.toHaveProperty('autoApprove');
    expect(r.data).not.toHaveProperty('autoApproveSeverities');
  });

  it('rejects invalid rebootPolicy', () => {
    expect(parse('manage_patches', { action: 'setup_auto_approval', rebootPolicy: 'reboot_now' }).success).toBe(false);
  });
});

// ─── manage_service_monitors ────────────────────────────────────────────

describe('manage_service_monitors schema', () => {
  it('accepts valid list', () => {
    expect(parse('manage_service_monitors', { action: 'list' }).success).toBe(true);
  });

  it('accepts list with configPolicyId filter', () => {
    expect(parse('manage_service_monitors', { action: 'list', configPolicyId: TEST_UUID }).success).toBe(true);
  });

  it('rejects invalid actions (add/remove/update are not supported)', () => {
    expect(parse('manage_service_monitors', { action: 'add' }).success).toBe(false);
    expect(parse('manage_service_monitors', { action: 'remove' }).success).toBe(false);
    expect(parse('manage_service_monitors', { action: 'update' }).success).toBe(false);
    expect(parse('manage_service_monitors', { action: 'restart' }).success).toBe(false);
  });
});
