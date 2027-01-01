import { useChatStore } from '../stores/chatStore';
import { useT, useUiContext, type TFunction } from '../i18n/uiContext';
import { formatRelativeTime } from '../i18n/relativeTime';
import { ContactCard } from './ContactCard';
import { formatDetailsForCopy, formatLocalMinute, signedInLine, type CopyLabels } from './copyDetails';
import { useCopy } from './useCopy';
import { useThisComputer } from './useThisComputer';

/*
 * This computer (spec §3.6, #13240 W02): the name large with "Copy name" and
 * "Copy all details", the facts a help desk asks for, and the MSP's contact
 * card beside them. Read on the computer, so it works with no connection; the
 * footer says whether the server is reachable, or that this is not known yet.
 */

function size(bytes: number, locale: string, binary: boolean): string {
  const gb = bytes / (binary ? 1024 ** 3 : 1e9);
  const [value, unit] = gb >= 1000 ? [gb / 1000, 'terabyte'] : [gb, 'gigabyte'];
  return new Intl.NumberFormat(locale, {
    style: 'unit',
    unit,
    unitDisplay: 'short',
    maximumFractionDigits: value < 10 ? 1 : 0,
  }).format(value);
}

function copyLabels(t: TFunction): CopyLabels {
  return {
    computer: t('computer.copy.computer'),
    signedIn: t('computer.copy.signedIn'),
    ip: t('computer.copy.ip'),
    system: t('computer.copy.system'),
    model: t('computer.copy.model'),
    serial: t('computer.copy.serial'),
    lastRestart: t('computer.copy.lastRestart'),
    assistVersion: t('computer.copy.assistVersion'),
  };
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

export function ComputerTab() {
  const t = useT();
  const { locale } = useUiContext();
  const facts = useThisComputer();
  const assistVersion = useChatStore().agentConfig?.helper_version ?? null;
  const { copied, failed, copy } = useCopy();
  const local = facts.local;
  const signedIn = signedInLine(local?.account ?? null);
  const lastRestart = formatLocalMinute(local?.lastRestart);

  const details = () =>
    formatDetailsForCopy(
      {
        name: facts.name ?? '',
        account: local?.account ?? null,
        ipAddresses: local?.ipAddresses ?? [],
        system: facts.system ?? '',
        model: facts.model,
        serial: facts.serial,
        lastRestart: local?.lastRestart ?? null,
        assistVersion,
      },
      copyLabels(t),
    );

  return (
    <div className="ws-computer" data-testid="computer-tab">
      {facts.loading && (
        <div className="helper-history-loading">
          <span className="helper-spinner" />
          <span>{t('shell.loading')}</span>
        </div>
      )}
      {facts.failed && (
        <div className="helper-error-banner" role="alert">
          <span>{t('deviceInfo.loadFailed')}</span>
        </div>
      )}
      <div className="ws-computer-grid">
        <section
          className="ws-card"
          {...(facts.name ? { 'aria-labelledby': 'computer-name' } : { 'aria-label': t('shell.tab.computer') })}
        >
          {facts.name && (
            <>
              <h2 id="computer-name" className="ws-computer-name ws-computer-name-large">
                {facts.name}
              </h2>
              <div className="ws-computer-actions">
                <button type="button" className="helper-btn helper-btn-sm" onClick={() => void copy('name', facts.name!)}>
                  {copied === 'name' ? t('computer.copied') : t('computer.copyName')}
                </button>
                <button type="button" className="helper-btn helper-btn-sm" onClick={() => void copy('all', details())}>
                  {copied === 'all' ? t('computer.copied') : t('computer.copyAll')}
                </button>
              </div>
            </>
          )}
          {/* The copy confirmation is announced here, not by the button's changing name. */}
          <span className="ws-sr-only" role="status" aria-live="polite" data-testid="computer-copy-status">
            {copied ? t('computer.copied') : ''}
          </span>
          {failed && (
            <p className="ws-card-note" role="alert">
              {t('computer.copyFailed')}
            </p>
          )}
          <dl className="ws-kv" data-testid="computer-facts">
            {signedIn && <Fact label={t('computer.signedIn')}>{signedIn}</Fact>}
            {local && local.ipAddresses.length > 0 && (
              <Fact label={t('computer.ipAddresses')}>
                {local.ipAddresses.map((ip) => (
                  <div key={ip}>{ip}</div>
                ))}
              </Fact>
            )}
            {facts.serial && <Fact label={t('computer.serial')}>{facts.serial}</Fact>}
            {facts.model && <Fact label={t('computer.model')}>{facts.model}</Fact>}
            {facts.system && <Fact label={t('computer.system')}>{facts.system}</Fact>}
            {lastRestart && <Fact label={t('computer.lastRestart')}>{lastRestart}</Fact>}
            {local && local.storage.length > 0 && (
              <Fact label={t('computer.storage')}>
                {local.storage.map((v) => (
                  <div key={v.mount}>
                    {t('computer.storageLine', {
                      mount: v.mount,
                      free: size(v.freeBytes, locale, false),
                      total: size(v.totalBytes, locale, false),
                    })}
                  </div>
                ))}
              </Fact>
            )}
            {local && local.memoryTotalBytes > 0 && (
              <Fact label={t('computer.memory')}>{size(local.memoryTotalBytes, locale, true)}</Fact>
            )}
          </dl>
        </section>
        <ContactCard />
      </div>
      <footer className="ws-computer-footer" data-testid="computer-footer">
        {facts.connection === 'unknown' ? (
          <span>{t('computer.notKnown')}</span>
        ) : (
          <span className={facts.connection === 'online' ? 'ws-field-value-ok' : 'ws-field-value-bad'}>
            {t(facts.connection === 'online' ? 'computer.connected' : 'computer.offline')}
          </span>
        )}
        {facts.lastCheckIn && (
          <span>
            {t('computer.lastCheckIn')}: {formatRelativeTime(facts.lastCheckIn, locale)}
          </span>
        )}
        {assistVersion && <span>{t('computer.assistVersion', { version: assistVersion })}</span>}
      </footer>
    </div>
  );
}
