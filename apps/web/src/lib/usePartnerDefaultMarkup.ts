import { useEffect, useState } from 'react';
import { fetchWithAuth } from '../stores/auth';

export interface PartnerDefaultMarkup {
  /** Billing defaults, "Default markup (%)". Null: not set, or not read yet. */
  markupPct: number | null;
  /** The setting could not be read, so a start price does not use it. */
  failed: boolean;
}

/** The partner's default markup over cost, read again every time a window opens. */
export function usePartnerDefaultMarkup(enabled: boolean): PartnerDefaultMarkup {
  const [state, setState] = useState<PartnerDefaultMarkup>({ markupPct: null, failed: false });

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void (async () => {
      let next: PartnerDefaultMarkup = { markupPct: null, failed: true };
      try {
        const res = await fetchWithAuth('/orgs/partners/me');
        const body = res.ok
          ? ((await res.json().catch(() => null)) as { defaultMarkupPercent?: string | number | null } | null)
          : null;
        if (body) {
          const pct = body.defaultMarkupPercent == null ? NaN : Number(body.defaultMarkupPercent);
          next = { markupPct: Number.isFinite(pct) && pct >= 0 ? pct : null, failed: false };
        }
      } catch { /* reported as failed */ }
      if (!cancelled) setState(next);
    })();
    return () => { cancelled = true; };
  }, [enabled]);

  return state;
}
