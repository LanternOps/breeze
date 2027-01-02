import { applyLocale } from './i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { formatBytes as formatBackupBytes } from '@/components/backup/backupDashboardHelpers';
import { ListFetchError } from './fetchAllPages';
import { HttpError } from './httpError';
import { formatBytes, formatNumber, formatRelativeTime, formatSafeDate, formatToolName, friendlyFetchError, plural } from './utils';

describe('plural', () => {
  it('uses the singular form for exactly 1', () => {
    expect(plural(1, 'device')).toBe('1 device');
    expect(plural(1, 'finding')).toBe('1 finding');
  });

  it('adds an s for 0 and many', () => {
    expect(plural(0, 'device')).toBe('0 devices');
    expect(plural(3, 'finding')).toBe('3 findings');
  });

  it('supports an explicit plural form for irregular nouns', () => {
    expect(plural(2, 'entry', 'entries')).toBe('2 entries');
    expect(plural(1, 'entry', 'entries')).toBe('1 entry');
  });
});

describe('formatToolName (#10197)', () => {
  it.each([
    ['sync_edr_data', 'Sync EDR Data'],
    ['manage_dns_policy', 'Manage DNS Policy'],
    ['manage_ai_agents (authorize_supervised_key)', 'Manage AI Agents (Authorize Supervised Key)'],
    [
      'manage_dr_plan (create_plan/update_plan/add_group/update_group)',
      'Manage DR Plan (Create Plan/Update Plan/Add Group/Update Group)',
    ],
    ['edr_endpoint_action (scan)', 'EDR Endpoint Action (Scan)'],
    ['ioc_hunt (sweep/import_iocs)', 'IOC Hunt (Sweep/Import IOCs)'],
    ['apply_cis_remediation', 'Apply CIS Remediation'],
    ['get_sla_compliance', 'Get SLA Compliance'],
    ['manage_hyperv_vm (start/stop)', 'Manage Hyper-V VM (Start/Stop)'],
    ['query_hyperv_vms', 'Query Hyper-V VMs'],
    ['m365_revoke_sessions', 'M365 Revoke Sessions'],
    ['trigger_unifi_sync', 'Trigger UniFi Sync'],
    ['get_ip_history', 'Get IP History'],
    ['run_script', 'Run Script'],
  ])('%s -> %s', (key, label) => {
    expect(formatToolName(key)).toBe(label);
  });

  it('names AI-task tool and action keys without the retired "Operator" noun', () => {
    expect(formatToolName('operator_plan')).toBe('AI Task Plan');
    expect(formatToolName('list_operator_tasks')).toBe('List AI Tasks');
    expect(formatToolName('get_operator_task')).toBe('Get AI Task');
    expect(formatToolName('create_operator_task')).toBe('Create AI Task');
    expect(formatToolName('launch_specialist (operator_recipe/patch_plan)')).toBe(
      'Launch Specialist (AI Task/Patch Plan)',
    );
  });

  it('maps whole words only, never a word that merely starts with an acronym', () => {
    expect(formatToolName('drive_aid_report')).toBe('Drive Aid Report');
  });
});

describe('in another language', () => {
  beforeEach(() => applyLocale('de-DE'));
  afterEach(async () => { vi.useRealTimers(); await applyLocale('en'); });

  it.each([
    [undefined, 'Ein unerwarteter Fehler ist aufgetreten. Bitte versuchen Sie es erneut.'],
    [new TypeError('Failed to fetch'), 'Netzwerkfehler – prüfen Sie Ihre Verbindung und versuchen Sie es erneut.'],
    [new Error('401 Unauthorized'), 'Sitzung abgelaufen – bitte melden Sie sich erneut an.'],
    [new Error('403 Forbidden'), 'Sie sind nicht berechtigt, diese Daten anzuzeigen.'],
    [new Error('429'), 'Zu viele Anfragen – bitte warten Sie einen Moment und versuchen Sie es erneut.'],
    [new Error('503 Unavailable'), 'Serverfehler – bitte versuchen Sie es später erneut.'],
    [new Error('503'), 'Serverfehler – bitte versuchen Sie es später erneut.'],
    [new Error('503 Service Unavailable'), 'Serverfehler – bitte versuchen Sie es später erneut.'],
    [new Error('500 Internal Server Error'), 'Serverfehler – bitte versuchen Sie es später erneut.'],
    [new HttpError(500, 'Internal Server Error'), 'Serverfehler – bitte versuchen Sie es später erneut.'],
    [new HttpError(502, 'the proxy gave up on this one'), 'Serverfehler – bitte versuchen Sie es später erneut.'],
    [new HttpError(403), 'Sie sind nicht berechtigt, diese Daten anzuzeigen.'],
    [new HttpError(404, 'Not Found'), 'Ein unerwarteter Fehler ist aufgetreten. Bitte versuchen Sie es erneut.'],
    [new Error('HTTP 500'), 'Serverfehler – bitte versuchen Sie es später erneut.'],
    [new DOMException('Request timed out after 30s', 'TimeoutError'), 'Innerhalb der Zeitgrenze kam keine Antwort. Versuchen Sie es erneut.'],
    [new DOMException('signal timed out', 'TimeoutError'), 'Innerhalb der Zeitgrenze kam keine Antwort. Versuchen Sie es erneut.'],
    [new DOMException('The operation was aborted.', 'AbortError'), 'Ein unerwarteter Fehler ist aufgetreten. Bitte versuchen Sie es erneut.'],
    [new TypeError('Load failed'), 'Netzwerkfehler – prüfen Sie Ihre Verbindung und versuchen Sie es erneut.'],
    [new TypeError('The Internet connection appears to be offline.'), 'Netzwerkfehler – prüfen Sie Ihre Verbindung und versuchen Sie es erneut.'],
    [new Error('The Internet connection appears to be offline.'), 'Netzwerkfehler – prüfen Sie Ihre Verbindung und versuchen Sie es erneut.'],
    [new TypeError('NetworkError when attempting to fetch resource.'), 'Netzwerkfehler – prüfen Sie Ihre Verbindung und versuchen Sie es erneut.'],
    [new TypeError("Cannot read properties of undefined (reading 'map')"), 'Ein unerwarteter Fehler ist aufgetreten. Bitte versuchen Sie es erneut.'],
    [new SyntaxError('The string did not match the expected pattern.'), 'Vom Server wurde eine ungültige Antwort erhalten.'],
    [Object.assign(new Error('[{"code":"invalid_type"}]'), { name: 'ZodError' }), 'Vom Server wurde eine ungültige Antwort erhalten.'],
    [Object.assign(new Error('Session expired'), { name: 'AuthSessionExpiredError' }), 'Sitzung abgelaufen – bitte melden Sie sich erneut an.'],
    [new ListFetchError(500, 'Failed to fetch sites (status 500)'), 'Serverfehler – bitte versuchen Sie es später erneut.'],
    [new ListFetchError(200, 'Unexpected list shape'), 'Vom Server wurde eine ungültige Antwort erhalten.'],
    ['Ein Satz der Seite', 'Ein Satz der Seite'],
    [new Error('500 devices could not be read'), '500 devices could not be read'],
    [new Error('50 jobs are locked'), '50 jobs are locked'],
    [new Error('Request failed (403)'), 'Sie sind nicht berechtigt, diese Daten anzuzeigen.'],
    [new Error('Request failed (500)'), 'Serverfehler – bitte versuchen Sie es später erneut.'],
    [new Error('Malformed response body (200)'), 'Vom Server wurde eine ungültige Antwort erhalten.'],
    [new Error('Unexpected response shape (200)'), 'Vom Server wurde eine ungültige Antwort erhalten.'],
    [new SyntaxError('Unexpected token <'), 'Vom Server wurde eine ungültige Antwort erhalten.'],
    [new Error('The device group is locked'), 'The device group is locked'],
  ])('a failed load (%s) says "%s"', (err, text) => {
    expect(friendlyFetchError(err)).toBe(text);
  });

  it.each([
    [new HttpError(500), 'Die Rollen konnten nicht geladen werden'],
    [new HttpError(404), 'Die Rollen konnten nicht geladen werden'],
    [new Error('Request failed (404)'), 'Die Rollen konnten nicht geladen werden'],
    [new TypeError('x is not iterable'), 'Die Rollen konnten nicht geladen werden'],
    [null, 'Die Rollen konnten nicht geladen werden'],
    [new HttpError(403), 'Sie sind nicht berechtigt, diese Daten anzuzeigen.'],
    [new DOMException('signal timed out', 'TimeoutError'), 'Innerhalb der Zeitgrenze kam keine Antwort. Versuchen Sie es erneut.'],
  ])('with a sentence of the page, %s says "%s"', (err, text) => {
    expect(friendlyFetchError(err, 'Die Rollen konnten nicht geladen werden')).toBe(text);
  });

  it('an AI task has its translated name, also inside a list of actions', () => {
    expect(formatToolName('operator_plan')).toBe('KI-Aufgabenplan');
    expect(formatToolName('launch_specialist (operator_recipe/patch_plan)')).toBe('Launch Specialist (KI-Aufgabe/Patch Plan)');
  });

  it.each([
    ['2027-01-01T11:59:30.000Z', 'jetzt'],
    ['2027-01-01T12:00:20.000Z', 'jetzt'],
    ['2027-01-01T13:00:00.000Z', 'jetzt'],
    ['2027-01-01T11:55:00.000Z', 'vor 5 Minuten'],
    ['2027-01-01T09:00:00.000Z', 'vor 3 Stunden'],
    ['2026-12-28T12:00:00.000Z', 'vor 4 Tagen'],
    ['2026-12-01T12:00:00.000Z', '1.12.2026'],
  ])('%s reads as "%s"', (at, text) => {
    vi.useFakeTimers({ now: new Date('2027-01-01T12:00:00.000Z') });
    expect(formatRelativeTime(new Date(at))).toBe(text);
  });

  // The age is cut, not rounded: 1 h 40 min is not yet two hours.
  it.each([
    [59_999, 'jetzt'],
    [59 * 60_000 + 40_000, 'vor 59 Minuten'],
    [100 * 60_000, 'vor 1 Stunde'],
    [23 * 3_600_000 + 40 * 60_000, 'vor 23 Stunden'],
    [47 * 3_600_000, 'vor 1 Tag'],
    [6 * 24 * 3_600_000 + 14 * 3_600_000, 'vor 6 Tagen'],
  ])('an age of %i ms is %s', (ageMs, text) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-20T12:00:00Z'));
    try {
      expect(formatRelativeTime(new Date(Date.now() - ageMs))).toBe(text);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('numbers and dates in the language of the person', () => {
  beforeEach(() => applyLocale('de-DE'));
  afterEach(() => applyLocale('en'));

  it('formatNumber groups as the person reads it, not as the browser does', () => {
    expect(formatNumber(1234567)).toBe('1.234.567');
  });

  it('formatSafeDate writes the date of that language, and the fallback for no date', () => {
    expect(formatSafeDate('2026-03-09T12:00:00Z')).toBe('9.3.2026');
    expect(formatSafeDate('not a date')).toBe('-');
    expect(formatSafeDate(null, 'none')).toBe('none');
  });
});

describe('formatBytes', () => {
  it('keeps three digits that count, and whole bytes', () => {
    expect([1, 512, 1024, 1_572_864, 12.34 * 1024 ** 3, 408.5 * 1024 ** 3, 5 * 1024 ** 4].map((bytes) => formatBytes(bytes)))
      .toEqual(['1 B', '512 B', '1.00 KB', '1.50 MB', '12.3 GB', '409 GB', '5.00 TB']);
  });

  it('takes the next unit instead of "1,024", and ends at terabytes', () => {
    expect(formatBytes(1024 * 1023.99)).toBe('1.00 MB');
    expect(formatBytes(2 * 1024 ** 5)).toBe('2,048 TB');
  });

  it('writes zero as 0 B, and what is not known as the caller says', () => {
    expect(formatBytes(0, '-')).toBe('0 B');
    expect([undefined, null, Number.NaN, -1].map((bytes) => formatBytes(bytes, '-'))).toEqual(['-', '-', '-', '-']);
    expect(formatBytes(null)).toBe('0 B');
  });

  it.each([1, 1023.6, 4_823_117, 99.96 * 1024 ** 2, 1024 ** 3 * 1023.7])('%s: as the pages of Backup write it', (bytes) => {
    expect(formatBytes(bytes)).toBe(formatBackupBytes(bytes));
  });
});
