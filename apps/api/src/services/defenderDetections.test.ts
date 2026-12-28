import { describe, expect, it } from 'vitest';
import {
  defenderDetectionsIngestSchema, defenderSeverity, defenderStatus, defenderThreatRowId, toDefenderThreatRow,
} from './defenderDetections';

const DEVICE = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', orgId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
const NOW = new Date('2026-12-27T12:00:00Z');
const parse = (detection: Record<string, unknown>) =>
  defenderDetectionsIngestSchema.parse({ detections: [{ detectionId: '{D1}', ...detection }] }).detections[0]!;
const row = (detection: Record<string, unknown>) => toDefenderThreatRow(DEVICE, parse(detection), NOW);

describe('Defender detections (#3695)', () => {
  it('derives a stable UUID per device and detection', () => {
    const id = defenderThreatRowId(DEVICE.id, '{D1}');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(defenderThreatRowId(DEVICE.id.toUpperCase(), '{d1}')).toBe(id);
    expect(defenderThreatRowId(DEVICE.orgId, '{D1}')).not.toBe(id);
    expect(defenderThreatRowId(DEVICE.id, '{D2}')).not.toBe(id);
  });

  it.each([[0, 'medium'], [1, 'low'], [2, 'medium'], [3, 'high'], [4, 'high'], [5, 'critical'], [undefined, 'medium']])(
    'severity %s is %s', (id, want) => expect(defenderSeverity(id as number | undefined)).toBe(want));

  it.each([
    [undefined, 'detected'], [0, 'detected'], [1, 'detected'], [2, 'removed'], [3, 'quarantined'], [4, 'removed'], [5, 'allowed'], [6, 'removed'],
    [102, 'failed'], [103, 'failed'], [104, 'failed'], [105, 'failed'], [106, 'failed'], [107, 'failed'], [108, 'detected'],
  ])('status %s is %s', (id, want) => expect(defenderStatus(id as number | undefined).status).toBe(want));

  it('maps a full detection', () => {
    expect(row({
      threatName: 'Trojan:Win32/Test', severityId: 5, statusId: 4,
      initialDetectionTime: '2026-12-20T10:00:00.1234567Z', statusChangedTime: '2026-12-20T10:05:00.0000000Z',
      resources: ['process:_pid:12', 'file:_C:\\Temp\\bad.exe'],
    })).toMatchObject({
      orgId: DEVICE.orgId, deviceId: DEVICE.id, provider: 'windows_defender', threatType: 'trojan',
      severity: 'critical', status: 'removed', filePath: 'C:\\Temp\\bad.exe', resolvedBy: 'defender',
      detectedAt: new Date('2026-12-20T10:00:00.123Z'), resolvedAt: new Date('2026-12-20T10:05:00Z'),
      details: { defenderStatus: 'removed', statusChangedAt: '2026-12-20T10:05:00.000Z' },
    });
  });

  it('keeps a quarantined threat unresolved', () => {
    expect(row({ statusId: 3 })).toMatchObject({ status: 'quarantined', resolvedAt: null, resolvedBy: null });
  });

  it('uses the current time for a missing, unreadable or future time', () => {
    for (const time of [undefined, 'not a date', '2099-01-01T00:00:00Z']) {
      expect(row({ initialDetectionTime: time }).detectedAt).toEqual(NOW);
    }
  });

  it.each([
    [['containerfile:_C:\\a.zip', 'file:_C:\\a.zip->bad.exe'], null],
    [['containerfile:_C:\\a.zip', 'file:_C:\\bad.exe'], 'C:\\bad.exe'],
    [['regkey:_HKLM\\Run', 'process:_pid:12'], null],
  ])('takes only a real file as the path: %j', (resources, want) => {
    expect(row({ resources })).toMatchObject({ filePath: want, details: { resources } });
  });

  it('cuts the process name to the column after redaction', () => {
    const processName = `${'x'.repeat(182)} password=abcdefgh`; // 200 characters, 202 after redaction
    expect(row({ processName }).processName!.length).toBeLessThanOrEqual(200);
    expect(row({ processName }).processName).not.toContain('abcdefgh');
    expect(row({ processName: 'y'.repeat(900) }).processName).toHaveLength(200);
  });

  it('truncates long text and refuses a detection without an ID', () => {
    const d = parse({ threatName: 'x'.repeat(500), resources: Array(20).fill('y'.repeat(5000)) });
    expect(d.threatName).toHaveLength(200);
    expect(d.resources).toHaveLength(10);
    expect(d.resources![0]).toHaveLength(1024);
    expect(defenderDetectionsIngestSchema.safeParse({ detections: [{ statusId: 1 }] }).success).toBe(false);
    expect(defenderDetectionsIngestSchema.safeParse({ detections: Array(101).fill({ detectionId: 'a' }) }).success).toBe(false);
  });
});
