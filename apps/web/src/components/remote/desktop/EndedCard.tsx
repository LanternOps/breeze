import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { loginPathWithNext } from '@/lib/authNext';
import { launchFailureText, type LaunchFailure } from './launchFailureText';
import { BackToDevice, PRIMARY, StateCard } from './StateCard';

export type Ended =
  | { reason: 'operator' | 'replaced' | 'signed-out' | 'stall' | 'lost' | 'crashed' }
  | { reason: 'failed'; failure: LaunchFailure };

export function endedTitle(t: TFunction<'remote'>, { reason }: Ended): string {
  switch (reason) {
    case 'operator': return t('browserDesktop.ended.operatorTitle');
    case 'replaced': return t('browserDesktop.ended.replacedTitle');
    case 'signed-out': return t('browserDesktop.ended.signedOutTitle');
    case 'stall': return t('browserDesktop.ended.stallTitle');
    case 'lost': return t('browserDesktop.ended.lostTitle');
    case 'crashed': return t('browserDesktop.ended.crashedTitle');
    case 'failed': return t('browserDesktop.failed.title');
  }
}

export function endedBody(t: TFunction<'remote'>, ended: Ended): string {
  switch (ended.reason) {
    case 'operator': return t('browserDesktop.ended.operator');
    case 'replaced': return t('browserDesktop.ended.replaced');
    case 'signed-out': return t('browserDesktop.ended.signedOut');
    case 'stall': return t('browserDesktop.ended.stall');
    case 'lost': return t('browserDesktop.ended.lost');
    case 'crashed': return t('browserDesktop.ended.crashed');
    case 'failed': return launchFailureText(t, ended.failure);
  }
}

export function EndedCard({ deviceId, ended, onConnect }: { deviceId: string; ended: Ended; onConnect: () => void }) {
  const { t } = useTranslation('remote');
  return (
    <StateCard
      testId="browser-desktop-ended"
      data={{ reason: ended.reason }}
      title={endedTitle(t, ended)}
      settle
      actions={(
        <>
          {ended.reason === 'signed-out' ? (
            // Loads the login anew: another tab may have signed in as someone else.
            <a href={loginPathWithNext()} data-astro-reload data-testid="browser-desktop-sign-in" data-main-action className={PRIMARY}>
              {t('browserDesktop.actions.signIn')}
            </a>
          ) : (
            <button type="button" onClick={onConnect} data-testid="browser-desktop-connect-again" data-main-action className={PRIMARY}>
              {t('browserDesktop.actions.connectAgain')}
            </button>
          )}
          <BackToDevice deviceId={deviceId} />
        </>
      )}
    >
      <p>{endedBody(t, ended)}</p>
    </StateCard>
  );
}
