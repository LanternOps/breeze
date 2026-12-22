import { useCallback, useEffect, useRef, useState } from 'react';
import { Building2, MapPin, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth, type FetchWithAuthOptions } from '../../stores/auth';
import { fetchAllSites } from '@/lib/fetchAllSites';
import { fetchAllOrganizationsFrom } from '@/lib/fetchAllOrganizations';
import { extractApiError } from '@/lib/apiError';
import { useStableT } from '@/lib/i18n/useStableT';
import { ErrorState, StateRegion, loadErrorFromThrown, type LoadError } from '@/components/shared/states';

interface OrgData {
  partner?: { id: string; name: string; slug: string };
  organization?: { id: string; name: string };
  site?: { id: string; name: string };
}

/** Why there is no form: the records could not be read, or a create may or may not have worked. */
type Blocked = { reason: 'load'; error: LoadError } | { reason: 'unconfirmed'; message?: string };

/** A create whose outcome is not known: only a new read can tell whether the record is there. */
class UnconfirmedCreateError extends Error {}

/** The server refused the request: nothing was written. */
class RefusedError extends Error {}

/** This step names its organization itself: the one selected in the header is not added to any request. */
const OWN_SCOPE: FetchWithAuthOptions = { skipOrgIdInjection: true };

interface OrganizationSetupStepProps {
  onNext: (orgId: string, siteId: string, orgName: string, siteName: string) => void;
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 100) || 'default';
}

export default function OrganizationSetupStep({ onNext }: OrganizationSetupStepProps) {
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

  const [orgName, setOrgName] = useState('');
  const [siteName, setSiteName] = useState('');

  /** `keepNames`: the user typed them, and only the records are read again. */
  const loadOrgData = useCallback(async (options?: { keepNames?: boolean }) => {
    setLoading(true);
    setBlocked(null);
    setError(undefined);

    // The partner only gives a default name, so the step works without it.
    let partner: OrgData['partner'];
    try {
      const partnerRes = await fetchWithAuth('/partner/me', OWN_SCOPE);
      if (!partnerRes.ok) throw new Error(`partner/me answered ${partnerRes.status}`);
      partner = await partnerRes.json();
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
      const organization = organizations[0];
      const sites = organization
        ? await fetchAllSites<{ id: string; name: string }>(`/orgs/sites?organizationId=${encodeURIComponent(organization.id)}`, OWN_SCOPE, { strictShape: true })
        : [];
      const site = sites[0];
      setOrgData({ partner, organization, site });
      if (!options?.keepNames) {
        setOrgName(organization?.name ?? partner?.name ?? '');
        setSiteName(site?.name ?? '');
      }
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
    if (!res.ok) throw new RefusedError(extractApiError(await res.json().catch(() => null), fallback));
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
    savingRef.current = true;
    setError(undefined);
    setSaving(true);

    try {
      let written = false;
      let { organization, site } = orgData;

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
            {t('setup.organization.organizationHint', {
              partnerName: orgData.partner?.name || t('setup.organization.yourMsp')
            })}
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
          <div className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        )}

        {success && (
          <div className="rounded-md border border-emerald-500/50 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-700 dark:text-emerald-400">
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
          onRetry={() => void loadOrgData({ keepNames: true })}
        />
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
          onRetry={blocked.error.retryable ? () => void loadOrgData({ keepNames: orgName !== '' }) : undefined}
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
