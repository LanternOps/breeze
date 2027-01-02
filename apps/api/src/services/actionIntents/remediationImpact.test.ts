import { beforeEach, describe, expect, it, vi } from 'vitest';

const { preview, capture } = vi.hoisted(() => ({ preview: vi.fn(), capture: vi.fn() }));
vi.mock('../vulnerabilityRemediation', () => ({ previewRemediation: preview }));
vi.mock('../../middleware/auth', () => ({ withAuthDbAccessContext: (_auth: unknown, fn: () => unknown) => fn() }));
vi.mock('../sentry', () => ({ captureException: capture }));

import type { AuthContext } from '../../middleware/auth';
import { describeRemediationImpact, resolveRemediationPreview } from './remediationImpact';

const auth = { orgId: null } as unknown as AuthContext;

describe('describeRemediationImpact (#14577)', () => {
  it('counts devices, findings and skips with their reasons', () => {
    expect(describeRemediationImpact({
      scheduled: 3, installs: 2, deviceIds: ['d1', 'd2'],
      skipped: [{ id: 'a', reason: 'held_version' }, { id: 'b', reason: 'held_version' }, { id: 'c', reason: 'patch_not_approved' }],
    })).toBe('Installs approved patches on 2 devices for 3 findings. Devices may restart to finish installing. '
      + '3 findings skipped: 2 version held, 1 patch not approved.');
  });

  it('says when nothing can be installed', () => {
    expect(describeRemediationImpact({ scheduled: 0, installs: 0, deviceIds: [], skipped: [{ id: 'a', reason: 'not_installable' }] }))
      .toBe('Nothing can be installed now. 1 finding skipped: 1 the agent cannot install this update.');
  });
});

describe('resolveRemediationPreview', () => {
  beforeEach(() => { preview.mockReset(); capture.mockReset(); });

  it('reads nothing for another tool', async () => {
    expect(await resolveRemediationPreview('manage_patches', { deviceVulnerabilityIds: ['a'] }, auth)).toBeNull();
    expect(preview).not.toHaveBeenCalled();
  });

  it('previews under the caller, and a failed read costs only the counts', async () => {
    preview.mockResolvedValueOnce({ scheduled: 1 }).mockRejectedValueOnce(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const input = { deviceVulnerabilityIds: ['a'] };
    expect(await resolveRemediationPreview('remediate_vulnerability', input, auth)).toEqual({ scheduled: 1 });
    expect(preview).toHaveBeenCalledWith(null, ['a'], auth);
    expect(await resolveRemediationPreview('remediate_vulnerability', input, auth)).toBeNull();
    expect(capture).toHaveBeenCalled();
  });
});
