import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import '@/lib/i18n';
import { useCallback, useEffect, useState } from 'react';
import { ShieldAlert, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useAuthStore } from '@/stores/auth';
import { getPartnersMe, invalidatePartnersMe } from '@/lib/api/partnersMe';
import { useJwtClaims } from '@/lib/authScope';
import { hasPermission } from '@/lib/permissions';

// Spec: docs/superpowers/specs/2026-09-18-mfa-required-default-new-partners-design.md (D4)
//
// New partners default to security.requireMfa = true. Partners created before
// that default get NO change on upgrade (the policy resolver still reads an
// absent key as "not required") — this banner is the nudge for their
// policy-managers. It never blocks anything: the setting is a choice the
// partner is allowed to make, so it is dismissible for the day (same per-day
// localStorage scheme as MfaEnrollmentGraceBanner), not permanently — there is
// no server-side dismissal store, and the point is a standing reminder.
//
// Gates, all client-side UX only (the server is the authority):
//   - partner scope (org-scoped users can't change it and GET /orgs/partners/me 403s them)
//   - canManagePartnerWide (org_access 'selected' members can't PATCH the setting)
//   - organizations:write (the PATCH's permission; read-only roles can't save it)
//   - GET /orgs/partners/me → settings.security.requireMfa !== true
//   - and not ssoRequired: with enforced single sign-on there is no password-only
//     session, and the identity provider decides about MFA (#13413)

export const PARTNER_SETTINGS_SAVED_EVENT = 'breeze:partner-settings-saved';

const DISMISS_STORAGE_KEY = 'breeze.mfaPolicyOffBannerDismissedOn';

/** Local YYYY-MM-DD for "today", used as the per-day dismissal key. */
function localDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function readDismissedOn(): string | null {
  try {
    return window.localStorage.getItem(DISMISS_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeDismissedOn(value: string): void {
  try {
    window.localStorage.setItem(DISMISS_STORAGE_KEY, value);
  } catch {
    // Dismissal just won't persist across reloads — not fatal.
  }
}

type PartnerMe = { settings?: { security?: { requireMfa?: unknown } }; ssoRequired?: boolean };

const PARTNER_SETTINGS_PATH = '/settings/partner';

function onPartnerSettingsRoute(): boolean {
  if (typeof window === 'undefined') return false;
  return window.location.pathname.replace(/\/+$/, '') === PARTNER_SETTINGS_PATH;
}

type MfaPolicyOffBannerProps = {
  /**
   * `layout` (default): the persisted global island in DashboardLayout. It
   * stands down on /settings/partner, where the page renders its own copy
   * (`page`) aligned to the page container and below the header (#9171).
   * Both read the same per-day dismissal key, so dismissing either hides both.
   */
  placement?: 'layout' | 'page';
};

export default function MfaPolicyOffBanner({ placement = 'layout' }: MfaPolicyOffBannerProps = {}) {
  const { t } = useTranslation('common');
  // The layout instance is `transition:persist`, so it does not remount on soft
  // navigation; re-read the route after each Astro swap / history traversal.
  const [onPartnerSettings, setOnPartnerSettings] = useState(onPartnerSettingsRoute);
  useEffect(() => {
    if (placement !== 'layout') return;
    const sync = () => {
      setOnPartnerSettings(onPartnerSettingsRoute());
      // The page copy may have been dismissed while this persisted instance
      // stood down; re-read the shared per-day key.
      setDismissedToday(readDismissedOn() === localDateKey(new Date()));
    };
    sync();
    document.addEventListener('astro:page-load', sync);
    window.addEventListener('popstate', sync);
    return () => {
      document.removeEventListener('astro:page-load', sync);
      window.removeEventListener('popstate', sync);
    };
  }, [placement]);
  const user = useAuthStore((s) => s.user);
  const claimsState = useJwtClaims();
  const [policyOff, setPolicyOff] = useState(false);
  const [dismissedToday, setDismissedToday] = useState(false);

  useEffect(() => {
    setDismissedToday(readDismissedOn() === localDateKey(new Date()));
  }, []);

  // Absent canManagePartnerWide = session persisted before the field existed;
  // treat as capable (the server enforces regardless) — same reading as the
  // owner-scope pickers.
  const canManage = user?.canManagePartnerWide !== false;
  // PATCH /orgs/partners/me also requires organizations:write. A Partner Viewer
  // has full partner access but only organizations:read, so the CTA would lead
  // to a form it cannot save (#10295). Permissions not loaded yet → hidden.
  const canWritePartner = hasPermission(user?.permissions, 'organizations', 'write');
  const isPartnerScope = claimsState.status === 'resolved' && claimsState.claims.scope === 'partner';
  const eligible = Boolean(user) && isPartnerScope && canManage && canWritePartner;

  const check = useCallback(async (isCurrent: () => boolean) => {
    try {
      // Shared with the page and the other layout islands reading it at load (#9172).
      const read = await getPartnersMe();
      if (!read.ok) {
        // Render nothing. A 403 here is an org-scoped or restricted session
        // the gates above should already have excluded; anything else is a
        // transient failure and the banner is not worth a broken page.
        if (isCurrent()) setPolicyOff(false);
        return;
      }
      const data = read.data as PartnerMe | null;
      if (!isCurrent()) return;
      // An unreadable body is treated like the other failure paths (render
      // nothing) rather than as "MFA is off" — the banner only claims the
      // policy is off when the server said so.
      setPolicyOff(data !== null && data.settings?.security?.requireMfa !== true && data.ssoRequired !== true);
    } catch {
      if (isCurrent()) setPolicyOff(false);
    }
  }, []);

  useEffect(() => {
    if (!eligible) {
      setPolicyOff(false);
      return;
    }
    // Latest request wins: a save-triggered re-check can overlap a slower
    // earlier GET, and the earlier (pre-save) answer must not land last and
    // resurrect the banner. Unmount/eligibility change invalidates all.
    let active = true;
    let latest = 0;
    const run = () => {
      const seq = ++latest;
      void check(() => active && seq === latest);
    };
    run();
    // A save changed the partner record: a read still in flight from before it
    // must not be shared with the re-check (#9172 in-flight de-dup).
    const recheck = () => { invalidatePartnersMe(); run(); };
    window.addEventListener(PARTNER_SETTINGS_SAVED_EVENT, recheck);
    return () => {
      active = false;
      window.removeEventListener(PARTNER_SETTINGS_SAVED_EVENT, recheck);
    };
  }, [eligible, check]);

  if (!eligible || dismissedToday || !policyOff) return null;
  if (placement === 'layout' && onPartnerSettings) return null;

  const dismiss = () => {
    writeDismissedOn(localDateKey(new Date()));
    setDismissedToday(true);
  };

  return (
    // Not a live region: role="status" re-announced on every page load (#9031).
    // One row at >=1024px (message + inline CTA + dismiss, ~40px); wraps below.
    <aside
      aria-label={t('mfaPolicyOffBanner.label')}
      data-testid="mfa-policy-off-banner"
      className={`flex items-center gap-3 rounded-lg border border-warning/40 bg-warning/10 px-4 py-2${placement === 'layout' ? ' mb-4' : ''}`}
    >
      <ShieldAlert className="h-5 w-5 shrink-0 text-warning" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1">
        <p className="max-w-prose text-sm text-foreground">{t('mfaPolicyOffBanner.message')}</p>
        <a
          href="/settings/partner#security"
          onClick={(event) => claimSamePageHashClick(event)}
          className="shrink-0 rounded-md bg-primary px-3 py-1 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
        >
          {t('mfaPolicyOffBanner.cta')}
        </a>
      </div>
      <button
        type="button"
        onClick={dismiss}
        aria-label={t('mfaPolicyOffBanner.dismiss')}
        className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:text-foreground"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </aside>
  );
}
