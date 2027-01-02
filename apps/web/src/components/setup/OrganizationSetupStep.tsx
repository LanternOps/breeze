import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Briefcase, Building2, MapPin, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth, type FetchWithAuthOptions } from '../../stores/auth';
import { fetchAllSites } from '@/lib/fetchAllSites';
import { fetchAllOrganizationsFrom } from '@/lib/fetchAllOrganizations';
import { extractApiError } from '@/lib/apiError';
import { useStableT } from '@/lib/i18n/useStableT';
import { ErrorState, StateRegion, loadErrorFromThrown, type LoadError } from '@/components/shared/states';
import { STATE_BUTTON } from '@/components/shared/states/stateButton';
import { useStateRegion } from '@/components/shared/states/StateRegion';

interface OrgData {
  partner?: { name: string };
  organization?: { id: string; name: string };
  site?: { id: string; name: string };
}

/**
 * Why there is no form: the records could not be read, a create may or may not
 * have worked, or the record this step works on is not in the lists any more.
 */
type Blocked = { reason: 'load'; error: LoadError } | { reason: 'unconfirmed'; message?: string } | { reason: 'gone' };

/** The records this step works on. They are found again by id: a rename changes the order of the lists. */
interface Kept {
  orgId?: string | null;
  siteId?: string | null;
}

/** A create whose outcome is not known: only a new read can tell whether the record is there. */
class UnconfirmedCreateError extends Error {}

/** The server refused the request: nothing was written. */
class RefusedError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

/** The name a new self-hosted server gives its company (`db/seed.ts`). It stands for "not asked yet" and is never offered. */
const PLACEHOLDER_COMPANY = 'Default Partner';

/** This step names its organization itself: the one selected in the header is not added to any request. */
const OWN_SCOPE: FetchWithAuthOptions = { skipOrgIdInjection: true };

interface OrganizationSetupStepProps {
  /** What the wizard saved before, when the user comes back to this step. */
  orgId?: string | null;
  siteId?: string | null;
  onNext: (orgId: string, siteId: string, orgName: string, siteName: string) => void;
}

/**
 * The record to edit: the kept one, or null when it is gone. With nothing kept,
 * the one that carries the typed name (a create without an answer), else the first.
 */
function pick<T extends { id: string; name: string }>(list: T[], keptId: string | null | undefined, typedName: string | undefined): T | undefined | null {
  if (keptId) return list.find((record) => record.id === keptId) ?? null;
  return list.find((record) => record.name === typedName) ?? list[0];
}

/** Drops the kept records. Like Retry, it keeps the focus in the region while it reads. */
function OtherOrganizationButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  const region = useStateRegion();
  return (
    <button
      type="button"
      data-testid="setup-organization-other"
      className={STATE_BUTTON}
      onClick={(event) => {
        region?.retryStarted(event.currentTarget);
        onClick();
      }}
    >
      {children}
    </button>
  );
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 100) || 'default';
}

export default function OrganizationSetupStep({ orgId, siteId, onNext }: OrganizationSetupStepProps) {
  const { t } = useTranslation('auth');
  const stableT = useStableT(t);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [blocked, setBlocked] = useState<Blocked | null>(null);
  const [error, setError] = useState<string>();
  const [success, setSuccess] = useState<string>();
  const [orgData, setOrgData] = useState<OrgData>({});
  // Read at once by a second press, unlike `saving`. It stays set once the step is done.
  const savingRef = useRef(false);
  const keptRef = useRef<Kept>(orgId ? { orgId, siteId } : {});

  const [companyName, setCompanyName] = useState('');
  // A typed company name stays when the records are read again.
  const companyTypedRef = useRef(false);
  const companyInputRef = useRef<HTMLInputElement>(null);
  const [companyMissing, setCompanyMissing] = useState(false);
  /** The name that was answered with 403: the next Save goes on without it, unless it is another one. */
  const [deniedCompany, setDeniedCompany] = useState<string | null>(null);
  /** Whether the error on the screen is that answer. */
  const [errorIsDeniedCompany, setErrorIsDeniedCompany] = useState(false);
  const [orgName, setOrgName] = useState('');
  const [siteName, setSiteName] = useState('');

  /** `typed`: the names in the form, when the user typed them and only the records are read again. */
  const loadOrgData = useCallback(async (typed?: { orgName: string; siteName: string }) => {
    setLoading(true);
    setBlocked(null);
    setError(undefined);

    // Without the partner the step still works: only the stored name is not known then.
    let partner: OrgData['partner'];
    let storedCompany = '';
    try {
      const partnerRes = await fetchWithAuth('/partner/me', OWN_SCOPE);
      if (!partnerRes.ok) throw new Error(`partner/me answered ${partnerRes.status}`);
      partner = await partnerRes.json();
      storedCompany = partner?.name && partner.name !== PLACEHOLDER_COMPANY ? partner.name : '';
      if (!companyTypedRef.current) setCompanyName(storedCompany);
    } catch (err) {
      console.warn('[OrganizationSetupStep] the partner could not be read', err);
      setError(stableT('setup.organization.warnings.someDataUnavailable', {
        warnings: stableT('setup.organization.warnings.loadPartnerFailed'),
      }));
    }

    // Save creates what is not in these lists, so without both there is no form.
    // `strictShape`: an answer that is not a list is a failure, not "none yet".
    try {
      const organizations = await fetchAllOrganizationsFrom<{ id: string; name: string }>('/orgs/organizations', OWN_SCOPE, { strictShape: true });
      const kept = keptRef.current;
      const organization = pick(organizations, kept.orgId, typed?.orgName.trim());
      if (organization === null) {
        setBlocked({ reason: 'gone' });
        setLoading(false);
        return;
      }
      const sites = organization
        ? await fetchAllSites<{ id: string; name: string }>(`/orgs/sites?organizationId=${encodeURIComponent(organization.id)}`, OWN_SCOPE, { strictShape: true })
        : [];
      const site = pick(sites, kept.siteId, typed?.siteName.trim());
      if (site === null) {
        setBlocked({ reason: 'gone' });
        setLoading(false);
        return;
      }
      setOrgData({ partner, organization, site });
      // A typed name stays only for the record it was typed for, or for one still to be created.
      if (!typed || (organization && !kept.orgId)) setOrgName(organization?.name ?? storedCompany);
      if (!typed || (site && !kept.siteId)) setSiteName(site?.name ?? '');
      keptRef.current = { orgId: organization?.id, siteId: site?.id };
    } catch (err) {
      const loadError = loadErrorFromThrown(err);
      // The session ended: the sign-in redirect is on its way.
      if (!loadError) return;
      setBlocked({ reason: 'load', error: loadError });
    }
    setLoading(false);
  }, [stableT]);

  useEffect(() => {
    void loadOrgData();
  }, [loadOrgData]);

  const renameRecord = async (path: string, name: string, fallback: string) => {
    const res = await fetchWithAuth(path, { ...OWN_SCOPE, method: 'PATCH', body: JSON.stringify({ name }) });
    if (!res.ok) throw new RefusedError(extractApiError(await res.json().catch(() => null), fallback), res.status);
  };

  const createRecord = async (path: string, body: Record<string, string>, fallback: string): Promise<string> => {
    const res = await fetchWithAuth(path, { ...OWN_SCOPE, method: 'POST', body: JSON.stringify(body) }).catch((err: unknown) => {
      console.error('[OrganizationSetupStep] no answer to a create', err);
      throw new UnconfirmedCreateError();
    });
    const data = await res.json().catch(() => null);
    if (res.status >= 500) throw new UnconfirmedCreateError(extractApiError(data, ''));
    if (!res.ok) throw new RefusedError(extractApiError(data, fallback));
    if (typeof data?.id !== 'string') throw new UnconfirmedCreateError();
    return data.id;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingRef.current) return;
    const typedCompany = companyName.trim();
    // Going on with an empty field would leave the placeholder on every document.
    if (orgData.partner && !typedCompany && deniedCompany === null) {
      setError(undefined);
      setCompanyMissing(true);
      companyInputRef.current?.focus();
      return;
    }
    savingRef.current = true;
    setError(undefined);
    setErrorIsDeniedCompany(false);
    setSaving(true);

    try {
      let written = false;
      let { organization, site } = orgData;

      if (typedCompany && typedCompany !== orgData.partner?.name && typedCompany !== deniedCompany) {
        try {
          await renameRecord('/orgs/partners/me', typedCompany, t('setup.organization.errors.updateCompanyFailed'));
        } catch (err) {
          if (err instanceof RefusedError && err.status === 403) {
            setDeniedCompany(typedCompany);
            setErrorIsDeniedCompany(true);
          }
          throw err;
        }
        // Kept, so that a later part that fails does not write it a second time.
        setOrgData((prev) => ({ ...prev, partner: { ...prev.partner, name: typedCompany } }));
        written = true;
      }

      const typedOrgName = orgName.trim();
      if (organization) {
        if (typedOrgName && typedOrgName !== organization.name) {
          await renameRecord(`/orgs/organizations/${organization.id}`, typedOrgName, t('setup.organization.errors.updateOrganizationFailed'));
          organization = { ...organization, name: typedOrgName };
          written = true;
        }
      } else {
        const name = typedOrgName || 'My Organization';
        const id = await createRecord('/orgs/organizations', { name, slug: slugify(name) }, t('setup.organization.errors.createOrganizationFailed'));
        organization = { id, name };
        written = true;
      }
      // Kept before the site is written: if that fails, the next Save updates this organization.
      setOrgData((prev) => ({ ...prev, organization }));
      keptRef.current = { ...keptRef.current, orgId: organization.id };

      const typedSiteName = siteName.trim();
      if (site) {
        if (typedSiteName && typedSiteName !== site.name) {
          await renameRecord(`/orgs/sites/${site.id}`, typedSiteName, t('setup.organization.errors.updateSiteFailed'));
          site = { ...site, name: typedSiteName };
          written = true;
        }
      } else {
        const name = typedSiteName || 'Main Office';
        const id = await createRecord('/orgs/sites', { orgId: organization.id, name }, t('setup.organization.errors.createSiteFailed'));
        site = { id, name };
        written = true;
      }
      setOrgData((prev) => ({ ...prev, site }));
      keptRef.current = { orgId: organization.id, siteId: site.id };

      const done = [organization.id, site.id, organization.name, site.name] as const;
      if (!written) {
        onNext(...done);
        return;
      }
      setSuccess(t('setup.organization.success'));
      setTimeout(() => onNext(...done), 600);
    } catch (err) {
      savingRef.current = false;
      if (err instanceof UnconfirmedCreateError) {
        setBlocked({ reason: 'unconfirmed', ...(err.message ? { message: err.message } : {}) });
      } else {
        setError(err instanceof RefusedError ? err.message : t('setup.common.unexpectedError'));
      }
    } finally {
      setSaving(false);
    }
  };

  const renderForm = () => (
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="setup-company" className="flex items-center gap-2 text-sm font-medium">
            <Briefcase className="h-4 w-4 text-muted-foreground" />
            {t('setup.organization.companyName')}
          </label>
          <input
            id="setup-company"
            ref={companyInputRef}
            type="text"
            autoComplete="organization"
            maxLength={255}
            value={companyName}
            onChange={(e) => {
              companyTypedRef.current = true;
              setCompanyName(e.target.value);
              setCompanyMissing(false);
            }}
            aria-invalid={companyMissing || undefined}
            aria-describedby={companyMissing ? 'setup-company-missing setup-company-hint' : 'setup-company-hint'}
            placeholder={t('setup.organization.companyPlaceholder')}
            className="mt-1 block w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-xs placeholder:text-muted-foreground focus:border-primary focus:outline-hidden focus:ring-1 focus:ring-primary"
          />
          {companyMissing && (
            <p id="setup-company-missing" role="alert" className="text-xs text-destructive">
              {t('setup.organization.errors.companyMissing')}
            </p>
          )}
          <p id="setup-company-hint" className="text-xs text-muted-foreground">
            {t('setup.organization.companyHint')}
          </p>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="setup-org" className="flex items-center gap-2 text-sm font-medium">
            <Building2 className="h-4 w-4 text-muted-foreground" />
            {t('setup.organization.organizationName')}
          </label>
          <input
            id="setup-org"
            type="text"
            value={orgName}
            onChange={(e) => setOrgName(e.target.value)}
            placeholder={t('setup.organization.organizationPlaceholder')}
            className="mt-1 block w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-xs placeholder:text-muted-foreground focus:border-primary focus:outline-hidden focus:ring-1 focus:ring-primary"
          />
          <p className="text-xs text-muted-foreground">
            {t('setup.organization.organizationHint')}
          </p>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="setup-site" className="flex items-center gap-2 text-sm font-medium">
            <MapPin className="h-4 w-4 text-muted-foreground" />
            {t('setup.organization.siteName')}
          </label>
          <input
            id="setup-site"
            type="text"
            value={siteName}
            onChange={(e) => setSiteName(e.target.value)}
            placeholder={t('setup.organization.sitePlaceholder')}
            className="mt-1 block w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-xs placeholder:text-muted-foreground focus:border-primary focus:outline-hidden focus:ring-1 focus:ring-primary"
          />
          <p className="text-xs text-muted-foreground">
            {t('setup.organization.siteHint')}
          </p>
        </div>

        {error && (
          <div role="alert" className="space-y-1 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            <p>{error}</p>
            {errorIsDeniedCompany && <p>{t('setup.organization.errors.companyDenied')}</p>}
          </div>
        )}

        {success && (
          <div role="status" className="rounded-md border border-emerald-500/50 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-700 dark:text-emerald-400">
            {success}
          </div>
        )}

        <div className="flex justify-end pt-2">
          <button
            type="submit"
            disabled={saving || success !== undefined}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-xs hover:bg-primary/90 disabled:opacity-50"
          >
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {t('setup.common.saveAndContinue')}
          </button>
        </div>
      </form>
  );

  const renderBody = () => {
    if (loading) {
      return (
        <div className="flex flex-col items-center justify-center gap-3 py-12" data-state-loading="">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          <p className="text-sm text-muted-foreground">{t('setup.organization.loadingAccount')}</p>
        </div>
      );
    }
    if (blocked?.reason === 'unconfirmed') {
      return (
        <ErrorState
          testId="setup-organization-error"
          title={t('setup.organization.unconfirmed.title')}
          hint={t('setup.organization.unconfirmed.hint')}
          message={blocked.message}
          onRetry={() => void loadOrgData({ orgName, siteName })}
        />
      );
    }
    if (blocked?.reason === 'gone') {
      return (
        <div className="space-y-3">
          <ErrorState
            testId="setup-organization-gone"
            title={t('setup.organization.gone.title')}
            hint={t('setup.organization.gone.hint')}
            onRetry={() => void loadOrgData(orgName !== '' || siteName !== '' ? { orgName, siteName } : undefined)}
          />
          <OtherOrganizationButton
            onClick={() => {
              keptRef.current = {};
              void loadOrgData();
            }}
          >
            {t('setup.organization.gone.other')}
          </OtherOrganizationButton>
        </div>
      );
    }
    if (blocked) {
      return (
        <ErrorState
          testId="setup-organization-error"
          kind={blocked.error.kind === 'timeout' ? 'timeout' : 'error'}
          title={t('setup.organization.loadError.title')}
          hint={t('setup.organization.loadError.hint')}
          message={blocked.error.message}
          onRetry={blocked.error.retryable ? () => void loadOrgData(orgName !== '' || siteName !== '' ? { orgName, siteName } : undefined) : undefined}
        />
      );
    }
    return renderForm();
  };

  return (
    <StateRegion label={t('setup.organization.title')} className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold">{t('setup.organization.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('setup.organization.description')}
        </p>
      </div>

      {renderBody()}
    </StateRegion>
  );
}
