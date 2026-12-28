import { describe, expect, it } from 'vitest';
import { toolInputSchemas } from '../aiToolSchemas';
import {
  ceilingCoversUnattendedRead, classifyWispUnattendedRead, UNATTENDED_EVENT_LOGS, WISP_UNATTENDED_READ_DECIDING_KEYS,
} from './unattendedReads';

/** The second consent under unattended reads: named event logs besides Security. */

const DEVICE = '00000000-0000-4000-8000-000000000001';
const ON = { eventLogs: true };
const query = (payload: Record<string, unknown>, top: Record<string, unknown> = {}) =>
  ({ deviceId: DEVICE, commandType: 'event_logs_query', payload, ...top });
const browse = (o: Record<string, unknown>) => ({ action: 'query', deviceId: DEVICE, logName: 'Application', ...o });
const FILTER = '*[System[(Level=1 or Level=2) and TimeCreated[timediff(@SystemTime) <= 86400000]]]';

describe('the named event logs', () => {
  it('is a reviewed list: a new log is a new consent, so changing it must change this test', () => {
    expect([...UNATTENDED_EVENT_LOGS].sort()).toEqual([
      'Application',
      'Microsoft-Windows-AAD/Operational',
      'Microsoft-Windows-Biometrics/Operational',
      'Microsoft-Windows-HelloForBusiness/Operational',
      'Microsoft-Windows-Hyper-V-VMMS-Admin',
      'Microsoft-Windows-Hyper-V-Worker-Admin',
      'Microsoft-Windows-PrintService/Admin',
      'Microsoft-Windows-TaskScheduler/Operational',
      'Microsoft-Windows-User Device Registration/Admin',
      'Microsoft-Windows-WMI-Activity/Operational',
    ]);
  });

  it.each([...UNATTENDED_EVENT_LOGS])('%s: both tools, any case, the canonical name is what runs', (logName) => {
    const byCommand = classifyWispUnattendedRead('execute_command', query({ logName: logName.toUpperCase(), query: FILTER }), ON);
    expect(byCommand).toMatchObject({ kind: 'event_log_query', tool: 'execute_command', pinned: { payload: { logName, query: FILTER } } });
    const byBrowse = classifyWispUnattendedRead('browse_device_event_log', browse({ logName: logName.toLowerCase(), level: 'error' }), ON);
    expect(byBrowse).toMatchObject({ kind: 'event_log_query', tool: 'browse_device_event_log', pinned: { logName, level: 'error' } });
  });

  it('one event by its record id', () => {
    expect(classifyWispUnattendedRead('browse_device_event_log', browse({ action: 'get_event', recordId: 7 }), ON))
      .toMatchObject({ kind: 'event_log_query', pinned: { action: 'get_event', logName: 'Application', recordId: 7 } });
  });

  it.each(['System', 'Setup'])('%s with a filter; without one it is already card-free by another rule', (logName) => {
    for (const filter of [{ query: FILTER }, { level: 'error' }, { source: 'Service Control Manager' }, { eventId: 7031 }]) {
      expect(classifyWispUnattendedRead('execute_command', query({ logName, ...filter }), ON)?.kind).toBe('event_log_query');
      expect(classifyWispUnattendedRead('execute_command', query({ logName, ...filter }))).toBeNull();
    }
    expect(classifyWispUnattendedRead('execute_command', query({ logName, limit: 5, page: 1 }), ON)).toBeNull();
    expect(classifyWispUnattendedRead('execute_command', query({ logName }), ON)).toBeNull();
    expect(classifyWispUnattendedRead('browse_device_event_log', browse({ logName }), ON)).toBeNull();
  });

  it('needs its own consent: without it, none of these is an unattended read', () => {
    for (const opts of [undefined, {}, { eventLogs: false }, { eventLogs: undefined }]) {
      for (const logName of UNATTENDED_EVENT_LOGS) {
        expect(classifyWispUnattendedRead('execute_command', query({ logName }), opts)).toBeNull();
        expect(classifyWispUnattendedRead('browse_device_event_log', browse({ logName }), opts)).toBeNull();
      }
      expect(classifyWispUnattendedRead('execute_command', query({ logName: 'System', query: FILTER }), opts)).toBeNull();
    }
  });

  it('leaves the Security read as the kind it was', () => {
    expect(classifyWispUnattendedRead('execute_command', query({ logName: 'Security' }), ON)?.kind).toBe('security_event_query');
  });
});

describe('everything else still asks', () => {
  it.each([
    ['PowerShell', 'Microsoft-Windows-PowerShell/Operational'],
    ['classic PowerShell', 'Windows PowerShell'],
    ['PowerShell 7', 'PowerShellCore/Operational'],
    ['Sysmon', 'Microsoft-Windows-Sysmon/Operational'],
    ['a wildcard', '*'],
    ['a prefix wildcard', 'Application*'],
    ['two logs', 'Application,Microsoft-Windows-PowerShell/Operational'],
    ['padding', ' Application '],
    ['an empty name', ''],
    ['a custom log', 'Contoso/Operational'],
    ['a prototype name', 'constructor'],
  ])('%s', (_label, logName) => {
    expect(classifyWispUnattendedRead('execute_command', query({ logName }), ON)).toBeNull();
    expect(classifyWispUnattendedRead('browse_device_event_log', browse({ logName }), ON)).toBeNull();
  });

  it.each([
    ['a QueryList that selects another log', { logName: 'Application', query: '<QueryList><Query><Select Path="Security">*</Select></Query></QueryList>' }],
    ['event data', { logName: 'Application', query: "*[EventData[Data='x']]" }],
    ['a filter and a field', { logName: 'Application', query: FILTER, eventId: 1 }],
    ['an unknown field', { logName: 'Application', path: 'x' }],
    ['a quote in the source', { logName: 'Application', source: "a'b" }],
    ['too many events', { logName: 'Application', limit: 501 }],
    ['no log', {}],
  ])('execute_command with %s', (_label, payload) => {
    expect(classifyWispUnattendedRead('execute_command', query(payload), ON)).toBeNull();
  });

  it.each([
    ['listing the logs', { action: 'list_logs' }],
    ['a record without an id', { action: 'get_event' }],
    ['a record with a query field', { action: 'get_event', recordId: 1, level: 'error' }],
    ['an unknown field', { extra: 1 }],
    ['too many events', { limit: 101 }],
    ['a device that is not an id', { deviceId: 'nope' }],
    ['Security, which this tool still asks for', { logName: 'Security' }],
  ])('browse_device_event_log with %s', (_label, input) => {
    expect(classifyWispUnattendedRead('browse_device_event_log', browse(input), ON)).toBeNull();
  });
});

describe('what runs is what was classified', () => {
  it('is a frozen, detached copy that passes the tool\'s own schema', () => {
    const input = query({ logName: 'application', eventId: 1000 });
    const command = classifyWispUnattendedRead('execute_command', input, ON)!;
    (input.payload as Record<string, unknown>).logName = 'Security';
    expect(command.pinned).toEqual({ deviceId: DEVICE, commandType: 'event_logs_query', payload: { logName: 'Application', eventId: 1000 } });
    expect(Object.isFrozen(command.pinned.payload)).toBe(true);
    expect(toolInputSchemas.execute_command!.safeParse(command.pinned).success).toBe(true);
    for (const o of [{ level: 'error', source: 'MSSQLSERVER', page: 20, limit: 100 }, { action: 'get_event', recordId: 3 }]) {
      const read = classifyWispUnattendedRead('browse_device_event_log', browse(o), ON)!;
      expect(toolInputSchemas.browse_device_event_log!.safeParse(read.pinned).success).toBe(true);
    }
  });

  it('declares the keys that decide it', () => {
    expect([...WISP_UNATTENDED_READ_DECIDING_KEYS.browse_device_event_log!].sort())
      .toEqual(['action', 'deviceId', 'eventId', 'level', 'limit', 'logName', 'page', 'recordId', 'source']);
  });
});

describe('ceilingCoversUnattendedRead: the re-check just before a read runs', () => {
  const security = classifyWispUnattendedRead('execute_command', query({ logName: 'Security' }))!;
  const application = classifyWispUnattendedRead('execute_command', query({ logName: 'Application' }), ON)!;
  it.each([
    ['both on', { unattendedReads: true, unattendedEventLogs: true }, true, true],
    ['only the first consent', { unattendedReads: true }, true, false],
    ['the second without the first', { unattendedEventLogs: true }, false, false],
    ['neither', {}, false, false],
  ])('%s', (_label, ceiling, coversSecurity, coversApplication) => {
    expect(ceilingCoversUnattendedRead(ceiling, security)).toBe(coversSecurity);
    expect(ceilingCoversUnattendedRead(ceiling, application)).toBe(coversApplication);
  });
});
