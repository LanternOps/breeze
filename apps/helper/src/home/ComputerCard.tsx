import { useThisComputer } from '../computer/useThisComputer';
import { useCopy } from '../computer/useCopy';
import { useT } from '../i18n/uiContext';
import { useOsAccount } from './osAccount';

/**
 * "This computer" on Home: the name a help desk asks for, with Copy, the
 * signed-in account, IP, system and serial. Read on the computer, so it shows
 * with no connection (#13240 W02); the serial falls back to the server's
 * record and then to the last-known value.
 */
export function ComputerCard() {
  const t = useT();
  const facts = useThisComputer();
  const account = useOsAccount();
  const { copied, failed, copy } = useCopy();

  const signedIn = account.realName ?? (account.username || facts.local?.account.username) ?? null;
  const ip = facts.local?.ipAddresses[0] ?? null;

  return (
    <section className="ws-card ws-computer-card" data-testid="home-computer" aria-labelledby="home-computer-title">
      <h2 id="home-computer-title" className="ws-card-title">
        {t('home.computer.title')}
      </h2>
      {facts.failed && (
        <p className="ws-card-note" role="status">
          {t('deviceInfo.loadFailed')}
        </p>
      )}
      {facts.name && (
        <div className="ws-computer-name-row">
          <span className="ws-computer-name">{facts.name}</span>
          <button
            type="button"
            className="helper-btn helper-btn-sm"
            onClick={() => void copy('name', facts.name!)}
            aria-label={t('home.computer.copyName')}
          >
            {copied === 'name' ? t('home.computer.copied') : t('home.computer.copy')}
          </button>
        </div>
      )}
      {failed && (
        <p className="ws-card-note" role="alert">
          {t('computer.copyFailed')}
        </p>
      )}
      <dl className="ws-kv">
        {signedIn && (
          <>
            <dt>{t('home.computer.signedIn')}</dt>
            <dd>{signedIn}</dd>
          </>
        )}
        {ip && (
          <>
            <dt>{t('home.computer.ip')}</dt>
            <dd>{ip}</dd>
          </>
        )}
        {facts.system && (
          <>
            <dt>{t('home.computer.system')}</dt>
            <dd>{facts.system}</dd>
          </>
        )}
        {facts.serial && (
          <>
            <dt>{t('home.computer.serial')}</dt>
            <dd>{facts.serial}</dd>
          </>
        )}
      </dl>
    </section>
  );
}
