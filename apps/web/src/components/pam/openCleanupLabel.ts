import type { TFunction } from 'i18next';
import type { ElevationRequest } from './types';

/**
 * An elevation that was ended here (expired or revoked) while the device has
 * not confirmed it, so that the row does not look finished. The API says
 * whether an attempt is still made (`cleanupState`).
 */
export function openCleanupLabel(t: TFunction, r: ElevationRequest): string | null {
  if (r.status !== 'expired' && r.status !== 'revoked') return null;
  switch (r.cleanupState) {
    case 'trying':
      return t('security:pamEnforcement.waitingForDevice', { defaultValue: 'Not confirmed by the device yet. Breeze keeps trying.' });
    case 'waiting':
      return t('security:pamEnforcement.waitingForOther', { defaultValue: 'Waiting for another elevation on this device to end.' });
    case 'unconfirmed':
      return t('security:pamEnforcement.notConfirmedYet');
    case 'stopped':
      return t('security:pamEnforcement.notConfirmed', { defaultValue: 'Not confirmed by the device.' });
    default:
      return null;
  }
}
