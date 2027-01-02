import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getLoginContext, type LoginContextBranding } from '../../lib/loginContext';
import { sanitizeImageSrc } from '../../lib/safeImageSrc';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';

/**
 * The entire left branded panel of the auth shell, as a React island.
 *
 * When a partner branding payload is present it shows the partner
 * logo/accent/headline and DROPS the Breeze marketing copy; otherwise it is the
 * stock Breeze marketing panel.
 *
 * `ssrBranding` is the branding AuthShellBranded.astro resolved on the server
 * (#13209), so the first paint already carries it and nothing is fetched:
 * `null` = resolved, no branding (stock panel). `undefined` = the server could
 * not resolve it (timeout, API down, rate limited, no internal API URL); the
 * island then starts stock and looks the context up in the browser, as before.
 *
 * `year` is the year of the copyright line, read once on the server. Read here
 * it came from two clocks: around New Year a browser in another time zone is in
 * another year than the server, and React threw the server's panel away.
 */
export default function AuthPanelBranding({
  tagline,
  year,
  partnerSlug,
  ssrBranding,
}: {
  tagline: string;
  year: number;
  partnerSlug?: string;
  ssrBranding?: LoginContextBranding | null;
}) {
  const { t } = useTranslation('auth');
  const serverResolved = ssrBranding !== undefined;
  const [branding, setBranding] = useState<LoginContextBranding | null>(ssrBranding ?? null);

  useEffect(() => {
    if (serverResolved) return;
    let cancelled = false;
    getLoginContext(partnerSlug).then((ctx) => {
      if (!cancelled && ctx.branding) setBranding(ctx.branding);
    });
    return () => {
      cancelled = true;
    };
  }, [partnerSlug, serverResolved]);

  const panelStyle = branding?.accentColor ? { backgroundColor: branding.accentColor } : undefined;
  const safeLogo = branding?.logoUrl ? sanitizeImageSrc(branding.logoUrl) : null;

  return (
    <div
      className="hidden u-w-pct-42 flex-col justify-between bg-[hsl(225,62%,48%)] p-10 text-white md:flex lg:p-14"
      style={panelStyle}
    >
      <div>
        <div className="flex items-center gap-3">
          {safeLogo ? (
            <img
              src={safeLogo}
              alt=""
              data-testid="partner-logo"
              // Sized for badge-style logos too (#7899): h-8 left a round
              // badge unreadable, h-16/lg:h-20 was still small, so h-24
              // (96px) / lg:h-32 (128px). The width cap is min(panel, 280px)
              // because the panel's content box is only ~242px wide at md.
              className="h-24 w-auto max-w-[min(100%,280px)] object-contain lg:h-32"
            />
          ) : (
            <>
              <svg className="h-8 w-8" viewBox="0 0 64 64" fill="none">
                <path d="M12 22C12 22 20 22 28 22C36 22 40 16 48 16C52 16 54 18 54 20C54 22 52 24 48 24C44 24 42 22 42 22" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" opacity="0.9" />
                <path d="M8 34C8 34 18 34 30 34C42 34 46 28 52 28C55 28 57 30 57 32C57 34 55 36 52 36C48 36 46 34 46 34" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" opacity="0.9" />
                <path d="M14 46C14 46 22 46 32 46C40 46 44 40 50 40C53 40 55 42 55 44C55 46 53 48 50 48C46 48 44 46 44 46" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" opacity="0.9" />
              </svg>
              <span className="text-xl font-bold tracking-tight">Breeze</span>
            </>
          )}
        </div>
      </div>

      <div className="space-y-10">
        <div>
          {/* Not a heading: it stands before the h1 of the page. */}
          <p className="text-2xl font-bold leading-snug tracking-tight [overflow-wrap:anywhere] lg:text-3xl">
            {branding?.headline ?? (
              <>
                {t('branding.headlineLine1', { defaultValue: 'Effortless endpoint' })}
                <br />
                {t('branding.headlineLine2', { defaultValue: 'management' })}
              </>
            )}
          </p>
          {!branding && (
            <p className="mt-3 text-sm leading-relaxed text-white/70">{tagline}</p>
          )}
        </div>

        {!branding && (
          <div className="space-y-5">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/10">
                <svg className="h-4 w-4 text-white/80" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="1.5">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 6.878V6a2.25 2.25 0 0 1 2.25-2.25h7.5A2.25 2.25 0 0 1 18 6v.878m-12 0c.235-.083.487-.128.75-.128h10.5c.263 0 .515.045.75.128m-12 0A2.25 2.25 0 0 0 4.5 9v.878m13.5-3A2.25 2.25 0 0 1 19.5 9v.878m0 0a2.246 2.246 0 0 0-.75-.128H5.25c-.263 0-.515.045-.75.128m15 0A2.25 2.25 0 0 1 21 12v6a2.25 2.25 0 0 1-2.25 2.25H5.25A2.25 2.25 0 0 1 3 18v-6c0-1.007.66-1.86 1.573-2.147" />
                </svg>
              </div>
              <div>
                <p className="text-sm font-semibold text-white/95">{t('branding.endpoints.title', { defaultValue: '10,000+ endpoints' })}</p>
                <p className="text-xs leading-relaxed text-white/55">{t('branding.endpoints.description', { defaultValue: 'Built to handle fleets of any size without breaking a sweat.' })}</p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/10">
                <svg className="h-4 w-4 text-white/80" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="1.5">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 13.5l10.5-11.25L12 10.5h8.25L9.75 21.75 12 13.5H3.75z" />
                </svg>
              </div>
              <div>
                <p className="text-sm font-semibold text-white/95">{t('branding.monitoring.title', { defaultValue: 'Real-time monitoring' })}</p>
                <p className="text-xs leading-relaxed text-white/55">{t('branding.monitoring.description', { defaultValue: 'Live telemetry, instant alerts, zero guesswork.' })}</p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/10">
                <svg className="h-4 w-4 text-white/80" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="1.5">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904 9 18.75l-.813-2.846a4.5 4.5 0 0 0-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 0 0 3.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 0 0 3.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 0 0-3.09 3.09Z" />
                </svg>
              </div>
              <div>
                <p className="text-sm font-semibold text-white/95">{t('branding.ai.title', { defaultValue: 'AI-powered insights' })}</p>
                <p className="text-xs leading-relaxed text-white/55">{t('branding.ai.description', { defaultValue: 'Smart diagnostics and automated remediation at your fingertips.' })}</p>
              </div>
            </div>
          </div>
        )}
      </div>

      <p className="text-xs text-white/40">&copy; {year} {branding ? '' : 'Breeze RMM'}</p>
    </div>
  );
}
