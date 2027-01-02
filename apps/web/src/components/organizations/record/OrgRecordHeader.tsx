import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { Check, Mail, MapPin, Phone, Settings } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { RecordAction, RecordHeaderSpec } from '@/components/shared/record';
import HashLink from '@/components/shared/HashLink';
import WispTalkButton from '@/components/wisp/WispTalkButton';
import type { usePermissions } from '@/lib/permissions';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import { formatDate } from '@/lib/dateTimeFormat';
import { formatAddress } from '@/lib/formatAddress';
import { FALLBACK_STATUS_CLASS, statusColors, statusLabelKeys } from '@/lib/orgStatus';
import type { Organization } from '@/stores/orgStore';
import type { OrgRecordOrg, OrgSummary } from './orgRecordFetch';

export interface OrgHeaderOptions {
  summary: OrgSummary | null;
  /** Read-only: the whole archive lifecycle, not just `status === 'archived'`. */
  archived: boolean;
  /** The summary could not be read: what stands on it says so, and does not go away. */
  summaryFailed?: boolean;
  /** Name of the org the OrgSwitcher points at, when that is NOT this record. */
  mismatchedScopeOrgName: string | null;
  /** The OrgSwitcher already points at this record's org. */
  workingHere?: boolean;
  /** The partner's own billing country: the address leaves a matching country off. */
  partnerCountry?: string | null;
  can: ReturnType<typeof usePermissions>['can'];
  onWorkHere: () => void;
  /** Omitted (with `onMerge`) while the record is read-only. */
  onArchive?: () => void;
  /** Merge is a partner-scope operation; system-scope sessions do not get it. */
  onMerge?: () => void;
  /** Opens the endpoint-message dialog targeting every device in the org. */
  onSendMessage?: () => void;
  /** Under the header: what the record's state means (archived). */
  banner?: ReactNode;
}

/** The scope line's id: "Work in this organization" is described by it. */
const SCOPE_LINE_ID = 'org-record-scope-line';
const BUTTON = 'inline-flex h-9 items-center gap-1.5 rounded-md border px-3 text-sm font-medium hover:bg-accent';

/**
 * What the organization record's header says: who this customer is, what state
 * they are in, and what you do from here (work in their context, shown as a
 * quiet "Working here" state once you already are, open their settings, message
 * their devices, run a lifecycle action).
 *
 * The page draws three things in the layout's open slots. The status has the
 * colours of the organizations list and the switcher. The scope line stands
 * under the status, where the layout's own (`scope.line`) would go above it;
 * "Work in this organization" is described by it, so the page draws that too.
 */
export function orgHeader(
  t: TFunction<'organizations'>,
  org: OrgRecordOrg,
  options: OrgHeaderOptions,
): RecordHeaderSpec<OrgRecordOrg> {
  const { archived, onArchive, onMerge, banner } = options;
  const lifecycle: RecordAction<OrgRecordOrg>[] = [];
  if (!archived && onArchive) {
    lifecycle.push({
      id: 'archive',
      label: t('orgRecord.actions.archive'),
      permission: 'organizations:write',
      appliesTo: () => true,
      run: async () => onArchive(),
      surfaces: ['record'],
      // Can be restored, so it is not drawn in red. Its dialog asks.
      confirm: 'destructive',
      tone: 'default',
      confirmation: 'own',
      testId: 'org-record-archive',
    });
  }
  if (!archived && onMerge) {
    lifecycle.push({
      id: 'merge',
      label: t('orgRecord.actions.merge'),
      permission: 'organizations:write',
      appliesTo: () => true,
      run: async () => onMerge(),
      surfaces: ['record'],
      confirm: 'destructive',
      confirmation: 'own',
      testId: 'org-record-merge',
    });
  }
  return {
    title: org.name,
    scope: { orgId: org.id, orgName: org.name, line: { show: false } },
    facts: [<StatusPills org={org} />, <OrgLines org={org} {...options} />],
    aside: <HeaderControls org={org} {...options} />,
    actions: lifecycle,
    banners: banner ? [banner] : undefined,
  };
}

/**
 * The status is ALWAYS stated here, unlike the organizations list where it is
 * exception-only: the list uses absence to mean "nothing to see", which only
 * works when every row is visible side by side. On a page about one customer
 * there is nothing to compare against.
 */
function StatusPills({ org }: { org: OrgRecordOrg }) {
  const { t } = useTranslation('organizations');
  const { t: tSettings } = useTranslation('settings');
  // Keyed by the store's Organization union. A status the client does not know
  // about still has to render something, so fall back to the raw value.
  const statusKey = org.status as Organization['status'];
  const labelKey = statusLabelKeys[statusKey];
  return (
    <>
      <span
        data-testid="org-record-status"
        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${statusColors[statusKey] ?? FALLBACK_STATUS_CLASS}`}
      >
        {labelKey ? tSettings(/* i18n-dynamic */ labelKey) : org.status}
      </span>
      {org.type && (
        <span
          data-testid="org-record-type"
          className="inline-flex items-center rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium text-foreground"
        >
          {org.type === 'internal' ? t('orgRecord.header.type.internal') : t('orgRecord.header.type.customer')}
        </span>
      )}
    </>
  );
}

/** A contact has no page of its own: the name opens the list of contacts. A contact may have no name. */
function ContactName({ name }: { name: string }) {
  if (!name) return null;
  return (
    <HashLink hash="contacts" className="font-medium text-primary hover:underline">
      {name}
    </HashLink>
  );
}

/** Which organization the header works in, when it was added, who to call and where the bill goes. */
function OrgLines({
  org,
  summary,
  summaryFailed = false,
  archived,
  mismatchedScopeOrgName,
  workingHere = false,
  partnerCountry = null,
  can,
}: { org: OrgRecordOrg } & OrgHeaderOptions) {
  const { t } = useTranslation('organizations');
  // What a contact is saved with, and the billing address; without it the line only states what is missing.
  const mayChange = can('organizations', 'write');
  const mayChangeBilling = can('invoices', 'write');
  const primary = summary?.contacts?.primary ?? null;
  const sitePrimaries = summary?.contacts?.sitePrimaries ?? [];
  const sitePrimary = sitePrimaries[0];
  const siteCount = summary?.sites.count;
  // An archived organization has no summary to read.
  const notLoaded = summaryFailed && !summary && !archived;
  const billingAddress = formatAddress({
    line1: org.billingAddressLine1,
    line2: org.billingAddressLine2,
    city: org.billingAddressCity,
    region: org.billingAddressRegion,
    postalCode: org.billingAddressPostalCode,
    country: org.billingAddressCountry,
  }, { homeCountry: partnerCountry });
  return (
    <div className="w-full min-w-0 [overflow-wrap:anywhere]">
      {mismatchedScopeOrgName && !workingHere && (
        // #9019: the mismatch used to live in a 12px chip whose meaning was
        // a `title` tooltip — out of reach for keyboard and touch users.
        <p id={SCOPE_LINE_ID} data-testid="org-record-scope-chip" className="text-sm text-muted-foreground print:hidden">
          {t('orgRecord.header.scopeLine', { currentOrg: mismatchedScopeOrgName, orgName: org.name })}
        </p>
      )}

      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
        {org.createdAt && <span>{t('orgRecord.header.created', { date: formatDate(org.createdAt) })}</span>}
        {typeof siteCount === 'number' && (
          <HashLink hash="sites" className="inline-flex items-center gap-1 text-primary hover:underline">
            <MapPin className="h-3.5 w-3.5" aria-hidden="true" />
            {t('orgRecord.header.sites', { count: siteCount })}
          </HashLink>
        )}
        {notLoaded && <span data-testid="org-record-sites-failed">{t('orgRecord.tabs.sites')}: {t('orgRecord.header.notLoaded')}</span>}
      </div>

      {notLoaded && (
        <p data-testid="org-record-primary-contact-failed" className="mt-1 text-sm text-muted-foreground">
          {t('orgRecord.header.primaryContact')}: {t('orgRecord.header.notLoaded')}
        </p>
      )}
      {primary ? (
        <div
          data-testid="org-record-primary-contact"
          className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm"
        >
          <span className="text-muted-foreground">{t('orgRecord.header.primaryContact')}:</span>
          <ContactName name={primary.name} />
          {primary.email && (
            <a className="inline-flex items-center gap-1 text-primary hover:underline" href={`mailto:${primary.email}`}>
              <Mail className="h-3.5 w-3.5" aria-hidden="true" />
              {primary.email}
            </a>
          )}
          {primary.phone && (
            <a className="inline-flex items-center gap-1 text-primary hover:underline" href={`tel:${primary.phone}`}>
              <Phone className="h-3.5 w-3.5" aria-hidden="true" />
              {primary.phone}
            </a>
          )}
        </div>
      ) : sitePrimary ? (
        // #9317: no org-level primary, but a site has one — say so instead of "none".
        <div
          data-testid="org-record-site-primary-contact"
          className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm"
        >
          <span className="text-muted-foreground">{t('orgRecord.header.noOrgPrimaryContact')}</span>
          <span>
            {t('orgRecord.header.sitePrimaryContact', { siteName: sitePrimary.siteName })}{' '}
            <ContactName name={sitePrimary.name} />
          </span>
          {sitePrimary.email && (
            <a className="inline-flex items-center gap-1 text-primary hover:underline" href={`mailto:${sitePrimary.email}`}>
              <Mail className="h-3.5 w-3.5" aria-hidden="true" />
              {sitePrimary.email}
            </a>
          )}
          {sitePrimary.phone && (
            <a className="inline-flex items-center gap-1 text-primary hover:underline" href={`tel:${sitePrimary.phone}`}>
              <Phone className="h-3.5 w-3.5" aria-hidden="true" />
              {sitePrimary.phone}
            </a>
          )}
          {sitePrimaries.length > 1 && (
            <span className="text-muted-foreground">
              {t('orgRecord.header.moreSitePrimaries', { count: sitePrimaries.length - 1 })}
            </span>
          )}
          {mayChange && (
            <HashLink hash="contacts" data-testid="org-record-primary-contact-link" className="text-primary hover:underline">
              {t('orgRecord.header.setOrgPrimaryLink')}
            </HashLink>
          )}
        </div>
      ) : (
        summary && (
          // #9024: the same "missing · fix it" shape as the billing line below.
          <p data-testid="org-record-no-primary-contact" className="mt-1 text-sm text-muted-foreground">
            {t('orgRecord.header.noPrimaryContact')}
            {mayChange && (
              <>
                <span aria-hidden="true"> · </span>
                <HashLink hash="contacts" data-testid="org-record-primary-contact-link" className="text-primary hover:underline">
                  {t('orgRecord.header.addContactLink')}
                </HashLink>
              </>
            )}
          </p>
        )
      )}

      {billingAddress ? (
        <div
          data-testid="org-record-billing-address"
          className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm"
        >
          <span className="text-muted-foreground">{t('orgRecord.header.billingAddress')}:</span>
          <span>{billingAddress}</span>
        </div>
      ) : (
        <p data-testid="org-record-no-billing-address" className="mt-1 text-sm text-muted-foreground">
          {t('orgRecord.header.noBillingAddress')}
          {mayChangeBilling && (
            <>
              <span aria-hidden="true"> · </span>
              <a
                data-testid="org-record-billing-address-link"
                href={`/settings/organizations/${org.id}#billing`}
                className="text-primary hover:underline"
              >
                {t('orgRecord.header.billingSettingsLink')}
              </a>
            </>
          )}
        </p>
      )}
    </div>
  );
}

/** What is not under More: the state or the button of the working organization last, where the layout puts a primary action. */
function HeaderControls({
  org,
  archived,
  mismatchedScopeOrgName,
  workingHere = false,
  can,
  onWorkHere,
  onSendMessage,
}: { org: OrgRecordOrg } & OrgHeaderOptions) {
  const { t } = useTranslation('organizations');
  // #8968: hidden until the build enables messaging.
  const canSendMessage = ENABLE_ENDPOINT_MESSAGING && can('endpoint_messages', 'send');
  return (
    <>
      {!archived && onSendMessage && canSendMessage && (
        <button type="button" data-testid="org-record-send-message" onClick={onSendMessage} className={BUTTON}>
          {t('orgRecord.actions.sendMessage')}
        </button>
      )}
      {/* An organization is its own org for the link's tenancy check. */}
      <WispTalkButton kind="organization" id={org.id} orgId={org.id} label={org.name} />
      <a data-testid="org-record-settings" href={`/settings/organizations/${org.id}`} className={BUTTON}>
        <Settings className="h-3.5 w-3.5" aria-hidden="true" />
        {t('orgRecord.actions.settings')}
      </a>
      {!archived &&
        (workingHere ? (
          // #9019: a state, not an action — same slot as the button so
          // the row doesn't jump when the switch lands.
          <span
            role="status"
            data-testid="org-record-working-here"
            aria-label={t('orgRecord.header.workingHereLabel', { orgName: org.name })}
            className="inline-flex h-9 items-center gap-1.5 rounded-md px-3 text-sm font-medium text-muted-foreground"
          >
            <Check className="h-4 w-4" aria-hidden="true" />
            {t('orgRecord.header.workingHere')}
          </span>
        ) : (
          <button
            type="button"
            data-testid="org-record-work-here"
            onClick={onWorkHere}
            aria-describedby={mismatchedScopeOrgName ? SCOPE_LINE_ID : undefined}
            className="inline-flex h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            {t('orgRecord.actions.workHere')}
          </button>
        ))}
    </>
  );
}
