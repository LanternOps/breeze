import { describe, it, expect, vi, beforeEach } from 'vitest';

const { fetchWithAuth, showToast } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock('../stores/auth', () => ({ fetchWithAuth }));
vi.mock('../components/shared/Toast', () => ({ showToast }));

import { mapEdrSeverity, s1ThreatToIncident, huntressIncidentToIncident, promoteToIncident, edrDetectionToIncident, findingToIncident } from './incidents';
import { exampleDetail, exampleRow } from '../components/security/threats/threatsTestKit';
import { ActionError } from './runAction';

const edrDet: any = {
  id: '11111111-1111-4111-8111-111111111111', orgId: 'org-1', provider: 'bitdefender',
  providerLabel: 'Bitdefender GravityZone', severity: 'critical', status: 'open',
  title: 'Ransomware behaviour', threatName: 'Ransom.X', breezeDeviceId: 'dev-1', deviceName: 'PC-1',
  detectedAt: '2026-06-20T00:00:00.000Z', detached: false, promotedIncidentId: null,
};

describe('edrDetectionToIncident (#8166)', () => {
  it('maps a framework detection to an edr_detection incident', () => {
    const input = edrDetectionToIncident(edrDet);
    expect(input).toMatchObject({
      orgId: 'org-1',
      title: 'Bitdefender GravityZone: Ransom.X',
      classification: 'edr-detection',
      severity: 'p1',
      affectedDevices: ['dev-1'],
      detectedAt: '2026-06-20T00:00:00.000Z',
      sourceType: 'edr_detection',
      sourceRef: edrDet.id,
    });
    expect(input.summary).toContain('PC-1');
  });

  it('falls back to title, then a generic name, and clamps; no device -> empty list', () => {
    expect(edrDetectionToIncident({ ...edrDet, threatName: null }).title).toBe('Bitdefender GravityZone: Ransomware behaviour');
    const bare = edrDetectionToIncident({ ...edrDet, threatName: null, title: null, breezeDeviceId: null, detectedAt: null });
    expect(bare.title).toBe('Bitdefender GravityZone: Detection');
    expect(bare.affectedDevices).toEqual([]);
    expect(bare.detectedAt).toBeUndefined();
    expect(edrDetectionToIncident({ ...edrDet, threatName: 'x'.repeat(900) }).title.length).toBe(500);
  });
});

describe('promoteToIncident suppressErrorToast', () => {
  const input: any = { orgId: 'o', title: 'abc', classification: 'edr-detection', severity: 'p3' };
  const conflict = () => ({ ok: false, status: 409, statusText: 'Conflict', json: async () => ({ error: 'This finding has already been promoted to an incident' }) } as Response);

  it('toasts a 409 by default (existing callers unchanged)', async () => {
    fetchWithAuth.mockResolvedValueOnce(conflict());
    await expect(promoteToIncident(input)).rejects.toBeInstanceOf(ActionError);
    expect(showToast).toHaveBeenCalled();
  });

  it('suppresses the toast when asked, still throwing ActionError(409)', async () => {
    fetchWithAuth.mockResolvedValueOnce(conflict());
    const err = await promoteToIncident(input, { suppressErrorToast: (s) => s === 409 }).catch((e) => e);
    expect(err).toBeInstanceOf(ActionError);
    expect(err.status).toBe(409);
    expect(showToast).not.toHaveBeenCalled();
  });
});

function ok(b: unknown) {
  return { ok: true, status: 201, json: async () => b } as Response;
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
});

describe('mapEdrSeverity', () => {
  it('maps EDR severities to p1-p4 with a safe default', () => {
    expect(mapEdrSeverity('critical')).toBe('p1');
    expect(mapEdrSeverity('HIGH')).toBe('p2');
    expect(mapEdrSeverity('medium')).toBe('p3');
    expect(mapEdrSeverity('low')).toBe('p4');
    expect(mapEdrSeverity(null)).toBe('p3');
    expect(mapEdrSeverity('weird')).toBe('p3');
  });
});

describe('mappers', () => {
  it('builds an incident input from an S1 threat', () => {
    const input = s1ThreatToIncident({
      id: 't1',
      orgId: 'org-1',
      deviceId: 'dev-9',
      deviceName: 'PC',
      threatName: 'Emotet',
      severity: 'critical',
      status: 'active',
      detectedAt: '2026-06-20T00:00:00Z',
    } as any);
    expect(input.orgId).toBe('org-1');
    expect(input.severity).toBe('p1');
    expect(input.affectedDevices).toEqual(['dev-9']);
    expect(input.classification).toBe('sentinelone-threat');
    expect(input.title).toContain('Emotet');
  });

  it('builds an incident input from a Huntress incident with no device', () => {
    const input = huntressIncidentToIncident({
      id: 'i1',
      orgId: 'org-2',
      deviceId: null,
      title: 'Persistence',
      severity: 'high',
      status: 'open',
      reportedAt: '2026-06-21T00:00:00Z',
    } as any);
    expect(input.orgId).toBe('org-2');
    expect(input.severity).toBe('p2');
    expect(input.affectedDevices).toEqual([]);
    expect(input.classification).toBe('huntress-incident');
  });

  it('s1ThreatToIncident sets the s1 source link', () => {
    const input = s1ThreatToIncident({ id: 't1', orgId: 'org-1', deviceId: 'dev-9', deviceName: 'PC',
      s1ThreatId: 's1-xyz', threatName: 'Emotet', severity: 'critical', status: 'active',
      detectedAt: '2026-06-20T00:00:00Z' } as any);
    expect(input.sourceType).toBe('s1_threat');
    expect(input.sourceRef).toBe('s1-xyz');
  });

  it('huntressIncidentToIncident sets the huntress source link', () => {
    const input = huntressIncidentToIncident({ id: 'i1', orgId: 'org-1', deviceId: 'dev-9',
      huntressIncidentId: 'hunt-1', title: 'Bad login', severity: 'high', status: 'open',
      reportedAt: '2026-06-20T00:00:00Z' } as any);
    expect(input.sourceType).toBe('huntress_incident');
    expect(input.sourceRef).toBe('hunt-1');
  });
});

describe('promoteToIncident', () => {
  it('POSTs /incidents and returns the new id', async () => {
    let body: unknown;
    fetchWithAuth.mockImplementation((_url: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return Promise.resolve(ok({ id: 'inc-1' }));
    });
    const res = await promoteToIncident({
      orgId: 'org-1',
      title: 'X',
      classification: 'sentinelone-threat',
      severity: 'p1',
      affectedDevices: ['dev-9'],
    });
    expect(res).toEqual({ id: 'inc-1' });
    expect(fetchWithAuth.mock.calls[0][0]).toBe('/incidents');
    expect((body as any).orgId).toBe('org-1');
    expect((body as any).severity).toBe('p1');
  });
});

describe('findingToIncident', () => {
  it.each([
    ['breeze', 'security_threat', 'b0000000-0000-4000-8000-000000000001', 'breeze-threat', 'Breeze: Eicar-Test-File', 'p2', 'Promoted from Breeze threat "Eicar-Test-File" on Front desk.'],
    ['s1', 's1_threat', 's1-threat-1', 'sentinelone-threat', 'SentinelOne: example.exe', 'p1', 'Promoted from SentinelOne threat "example.exe" on Front desk.'],
    ['huntress', 'huntress_incident', 'huntress-incident-1', 'huntress-incident', 'Huntress: Persistent foothold', 'p3', 'Promoted from Huntress incident "Persistent foothold" on Front desk.'],
    ['edr', 'edr_detection', 'f0000000-0000-4000-8000-000000000001', 'edr-detection', 'Bitdefender GravityZone: Suspicious script', 'p3', 'Promoted from Bitdefender GravityZone detection "Suspicious script" on Front desk.'],
  ] as const)('%s: its line of the id table, a classification and a summary', (kind, sourceType, sourceRef, classification, title, severity, summary) => {
    const row = exampleRow(kind);
    expect(findingToIncident(row)).toEqual({
      orgId: row.orgId, title, classification, severity, summary, sourceType, sourceRef,
      affectedDevices: [row.device!.id], detectedAt: row.foundAt,
    });
  });

  it.each([['critical', 'p1'], ['high', 'p2'], ['medium', 'p3'], ['unknown', 'p3'], ['low', 'p4'], ['info', 'p4']] as const)('a finding of severity %s gives %s', (severity, incident) => {
    expect(findingToIncident(exampleRow('s1', { severity })).severity).toBe(incident);
  });

  it('puts the recommendation in the summary, else the description', () => {
    const row = exampleRow('huntress');
    expect(findingToIncident(row, exampleDetail(row)).summary).toMatch(/on Front desk\. What to do about it\.$/);
    expect(findingToIncident(row, exampleDetail(row, { recommendation: null })).summary).toMatch(/on Front desk\. What was found\.$/);
    expect(findingToIncident(row, exampleDetail(row, { recommendation: null, description: null })).summary).toMatch(/on Front desk\.$/);
  });

  it('names a device by its hostname when it has no display name, and does without a device', () => {
    const row = exampleRow('s1');
    expect(findingToIncident({ ...row, device: { ...row.device!, displayName: null } }).summary).toContain('on pc-01.');
    const bare = findingToIncident({ ...row, device: null });
    expect(bare.summary).toContain('on an unknown device.');
    expect(bare.affectedDevices).toEqual([]);
  });

  it('keeps to the lengths that the route takes', () => {
    const row = exampleRow('huntress', { title: 'x'.repeat(900) });
    const input = findingToIncident(row, exampleDetail(row, { recommendation: 'y'.repeat(20000) }));
    expect(input.title).toHaveLength(500);
    expect(input.summary).toHaveLength(10000);
  });
});
