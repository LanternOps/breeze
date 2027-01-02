import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../eventBus', async (importOriginal) => {
  const original = await importOriginal<typeof import('../eventBus')>();
  return { ...original, publishEvent: vi.fn().mockResolvedValue('event-1') };
});
vi.mock('../sentry', () => ({ captureException: vi.fn() }));

import { publishEvent } from '../eventBus';
import { captureException } from '../sentry';
import { publishVersionHoldEvent, type VersionHoldEvent } from './events';

const PARTNER_ID = '11111111-1111-4111-8111-111111111111';
const event: VersionHoldEvent = {
  partnerId: PARTNER_ID,
  provider: 'winget',
  packageId: 'Zoom.Zoom',
  version: '6.4.1',
  origin: 'auto',
  reasonCode: 'removes_app',
  expiresAt: new Date('2027-03-01T00:00:00.000Z'),
  actorUserId: null,
  limitedToOrgId: null,
};

describe('publishVersionHoldEvent (#14133)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(publishEvent).mockResolvedValue('event-1');
  });

  it('publishes patch.version_held on the partner (the bus routes a partner-level event on its partner id)', async () => {
    await publishVersionHoldEvent('held', event);
    expect(publishEvent).toHaveBeenCalledWith('patch.version_held', PARTNER_ID, {
      partnerId: PARTNER_ID, provider: 'winget', packageId: 'Zoom.Zoom', version: '6.4.1', origin: 'auto',
      reasonCode: 'removes_app', expiresAt: '2027-03-01T00:00:00.000Z', limitedToOrgId: null, actorUserId: null,
    }, 'patchHolds', expect.objectContaining({ priority: 'high' }));
  });

  it('publishes patch.version_released with the releasing user and no expiry', async () => {
    await publishVersionHoldEvent('released', { ...event, origin: 'manual', reasonCode: 'manual', expiresAt: null, actorUserId: 'user-1' });
    expect(publishEvent).toHaveBeenCalledWith('patch.version_released', PARTNER_ID, expect.objectContaining({
      expiresAt: null, actorUserId: 'user-1', origin: 'manual',
    }), 'patchHolds', expect.objectContaining({ priority: 'normal', userId: 'user-1' }));
  });

  it('a failing publish is reported and never rejects', async () => {
    vi.mocked(publishEvent).mockRejectedValue(new Error('redis down'));
    await expect(publishVersionHoldEvent('held', event)).resolves.toBeUndefined();
    expect(captureException).toHaveBeenCalled();
  });
});
