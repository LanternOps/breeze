import { pageCopy } from './copy/pageCopy';
import { pickTrustCopy } from './trustCopy';

/**
 * What a visitor reads when there is no trust page to show. One sentence for every reason: an address that never
 * existed and a page that is not public must not be told apart.
 */
export function TrustPageUnavailable({ locale }: { locale: string | null | undefined }) {
  const t = pickTrustCopy(pageCopy, locale);
  return (
    <div data-testid="trust-page-error" className="mx-auto max-w-lg p-8 text-center">
      <h1 className="font-display text-lg font-semibold text-foreground">{t.pageTitle}</h1>
      <p className="mt-2 text-sm text-muted-foreground">{t.unavailable}</p>
    </div>
  );
}
