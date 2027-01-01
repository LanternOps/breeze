import '@/lib/i18n';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useMemo, useEffect, useRef, useState, type ChangeEvent } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { SSO_OIDC_PRESET_IDS, type SsoOidcPresetId } from '@breeze/shared';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import SsoTestResult, { type SsoConnectionTest } from './SsoTestResult';

const createSsoProviderSchema = (t: TFunction) => z.object({
  name: z.string().min(1, t('ssoProviderForm.providerNameIsRequired')),
  // New providers are created with OpenID Connect only (the API rejects 'saml'
  // on create), and a provider's type cannot be changed. The page omits `type`
  // from edit PATCHes, so a legacy SAML row stays editable.
  type: z.literal('oidc'),
  // Ownership axis (#2183, mirrors software policies #2126): 'partner' = a
  // partner-wide provider used for technician login. Surfaced on create only,
  // for partner-scope users (showOwnerScope); the server derives the partner
  // from the caller's own token. Update schema omits it (create-only).
  ownerScope: z.enum(['organization', 'partner']).optional(),
  preset: z.string().optional(),
  issuer: z.string().url(t('ssoProviderForm.issuerMustBeAUrl')).optional().or(z.literal('')),
  clientId: z.string().optional(),
  clientSecret: z.string().optional(),
  scopes: z.string().optional(),
  attributeMapping: z.object({
    email: z.string().min(1, t('ssoProviderForm.emailAttributeIsRequired')),
    name: z.string().min(1, t('ssoProviderForm.nameAttributeIsRequired')),
    firstName: z.string().optional(),
    lastName: z.string().optional(),
    groups: z.string().optional()
  }),
  autoProvision: z.boolean(),
  defaultRoleId: z.string().optional(),
  // Not a setting: the person's choice to save an unchanged role again.
  renewDefaultRole: z.boolean().optional(),
  allowedDomains: z.string().optional(),
  enforceSSO: z.boolean(),
  // #4018: whether Breeze accepts the IdP's own MFA assertion (`amr: mfa` or
  // `amr: phr` in the id_token) as satisfying MFA-gated routes. Off by default — the API
  // schemas (createProviderSchema/updateProviderSchema) already mark it
  // optional and default it to false; this mirrors that on the client.
  trustsIdpMfa: z.boolean(),
  stepUpAcr: z.string().trim().max(255).optional()
});

export type SsoProviderFormValues = z.infer<ReturnType<typeof createSsoProviderSchema>>;

export type ProviderPreset = {
  id: string;
  name: string;
  scopes: string;
  attributeMapping: {
    email: string;
    name: string;
    firstName?: string;
    lastName?: string;
    groups?: string;
  };
};

export type Role = {
  id: string;
  name: string;
  // Present on roles fetched from /roles. Used to filter the default-role
  // dropdown by the selected ownership scope (partner vs organization).
  scope?: 'partner' | 'organization';
  // Present on roles fetched from /roles. A built-in system role's org_id /
  // partner_id are always NULL, so it can never be resolved by the SSO JIT
  // provisioning path's strict axis-equality check (SR2-10 Fix 1) even though
  // it's a perfectly valid role for ordinary user invites — the API's
  // config-time validator now 400s a defaultRoleId for exactly this reason.
  // Filtered out of the dropdown below so an admin can't pick a role
  // guaranteed to fail, which would otherwise silently brick every future SSO
  // sign-in on the provider.
  isSystem?: boolean;
};

/**
 * The roles the server accepts as the default role of a customer's provider:
 * custom roles of that customer. Built-in ones are refused.
 */
export const offeredDefaultRoles = (roles: Role[]): Role[] =>
  roles.filter((role) => role.scope !== 'partner' && !role.isSystem);

type SsoProviderFormProps = {
  onSubmit?: (values: SsoProviderFormValues) => void | Promise<void>;
  onCancel?: () => void;
  onTestConnection?: () => void;
  defaultValues?: Partial<SsoProviderFormValues>;
  presets?: ProviderPreset[];
  roles?: Role[];
  submitLabel?: string;
  loading?: boolean;
  /** The last test of the saved provider, or null. */
  connectionTest?: SsoConnectionTest | null;
  /** The form holds values that are not saved. */
  onDirtyChange?: (dirty: boolean) => void;
  /** The provider being edited belongs to the partner. */
  partnerWide?: boolean;
  /** `roles` is the server's answer, not the empty start or a failed read. */
  rolesRead?: boolean;
  /** The organization of this form is gone: what was typed stays readable, and nothing is saved. */
  organizationGone?: boolean;
  isEditing?: boolean;
  hasClientSecret?: boolean;
  /** Show the ownership-scope selector (create-only, partner-scope users). */
  showOwnerScope?: boolean;
  /**
   * #7252: the viewer is in the All-organizations (fleet) view, so there is no
   * org for an org-owned provider to belong to — the API 400s that create.
   * Only meaningful alongside `showOwnerScope`.
   */
  noOrgSelected?: boolean;
  /**
   * Whether the viewer may create partner-wide state (`canManagePartnerWide`
   * from /users/me — false for `org_access = 'selected'` partner users; absent
   * is treated as capable, the server enforces regardless). Only meaningful
   * alongside `showOwnerScope`.
   */
  canManagePartnerWide?: boolean;
};

// Option values are the API's preset ids (#9601). The Record is keyed by the
// shared SsoOidcPresetId union — the same type the API's PROVIDER_PRESETS table
// uses — so adding, renaming or misspelling a preset fails typecheck here
// instead of silently autofilling nothing. (Azure was once 'azure' here vs
// 'azure-ad' in the API.)
const PRESET_LABEL_KEYS: Record<SsoOidcPresetId, string> = {
  'azure-ad': 'ssoProviderForm.azureADEntraID',
  okta: 'ssoProviderForm.okta',
  google: 'ssoProviderForm.googleWorkspace',
  auth0: 'ssoProviderForm.auth0'
};

const presetOptions: { value: SsoOidcPresetId | ''; labelKey: string }[] = [
  { value: '', labelKey: 'ssoProviderForm.customConfiguration' },
  ...SSO_OIDC_PRESET_IDS.map(id => ({ value: id, labelKey: PRESET_LABEL_KEYS[id] }))
];

// The fields a preset owns. Every attribute-mapping key is spelled out so that
// applying a preset REPLACES the whole mapping: a key the new preset omits is
// written as '' instead of being left at the previous preset's value (#9948 —
// Okta's `groups=groups` survived a switch to Azure AD, which sets no groups
// claim, and the groups claim feeds group-based role mapping).
type PresetFields = {
  scopes: string;
  attributeMapping: { email: string; name: string; firstName: string; lastName: string; groups: string };
};

function toPresetFields(values: {
  scopes?: string;
  attributeMapping?: Partial<SsoProviderFormValues['attributeMapping']>;
}): PresetFields {
  const mapping = values.attributeMapping ?? {};
  return {
    scopes: values.scopes ?? '',
    attributeMapping: {
      email: mapping.email ?? '',
      name: mapping.name ?? '',
      firstName: mapping.firstName ?? '',
      lastName: mapping.lastName ?? '',
      groups: mapping.groups ?? ''
    }
  };
}

function samePresetFields(a: PresetFields, b: PresetFields): boolean {
  return a.scopes === b.scopes
    && a.attributeMapping.email === b.attributeMapping.email
    && a.attributeMapping.name === b.attributeMapping.name
    && a.attributeMapping.firstName === b.attributeMapping.firstName
    && a.attributeMapping.lastName === b.attributeMapping.lastName
    && a.attributeMapping.groups === b.attributeMapping.groups;
}

/**
 * Why a field was refused. It is in the page before the text comes: the focus goes into
 * the field before the reason is drawn, so the reason is read from here, not with the field.
 */
function FieldError({ id, message, again }: { id: string; message?: string; again: number }) {
  return (
    <p id={id} role="alert" className={message && 'mt-2 text-sm text-destructive'}>
      {message && <span key={again}>{message}</span>}
    </p>
  );
}

/** What a field says of its own refusal. */
const refusal = (id: string, message?: string) =>
  (message ? { 'aria-invalid': true, 'aria-describedby': id } : {});

export default function SsoProviderForm({
  onSubmit,
  onCancel,
  onTestConnection,
  defaultValues,
  presets = [],
  roles = [],
  submitLabel,
  loading,
  connectionTest = null,
  onDirtyChange,
  partnerWide = false,
  rolesRead = false,
  organizationGone = false,
  isEditing,
  hasClientSecret,
  showOwnerScope = false,
  noOrgSelected = false,
  canManagePartnerWide = true
}: SsoProviderFormProps) {
  const { t } = useTranslation('settings');
  const [showSecret, setShowSecret] = useState(false);

  // #7252: never offer (or default to) an owner the API is guaranteed to
  // refuse. An org-owned create needs a selected org; a partner-wide create
  // needs full partner org access. Both only apply to the create-time
  // selector — edits never send ownerScope.
  const ownerSelectorActive = showOwnerScope && !isEditing;
  const orgOwnerDisabled = ownerSelectorActive && noOrgSelected;
  const partnerOwnerDisabled = ownerSelectorActive && !canManagePartnerWide;
  const noOwnerAvailable = orgOwnerDisabled && partnerOwnerDisabled;
  const initialOwnerScope: 'organization' | 'partner' =
    orgOwnerDisabled && !partnerOwnerDisabled ? 'partner' : 'organization';

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting, isDirty },
    setValue,
    getValues,
    control,
  } = useForm<SsoProviderFormValues>({
    resolver: zodResolver(createSsoProviderSchema(t)),
    defaultValues: {
      name: '',
      type: 'oidc',
      preset: '',
      issuer: '',
      clientId: '',
      clientSecret: '',
      scopes: 'openid profile email',
      attributeMapping: {
        email: 'email',
        name: 'name',
        firstName: '',
        lastName: '',
        groups: ''
      },
      autoProvision: true,
      defaultRoleId: '',
      renewDefaultRole: false,
      allowedDomains: '',
      enforceSSO: false,
      trustsIdpMfa: false,
      stepUpAcr: '',
      ownerScope: initialOwnerScope,
      ...defaultValues
    }
  });

  const enforceSSO = useWatch({ control, name: 'enforceSSO' });
  const ownerScope = useWatch({ control, name: 'ownerScope' });
  const chosenRoleId = useWatch({ control, name: 'defaultRoleId' });

  useEffect(() => onDirtyChange?.(isDirty), [onDirtyChange, isDirty]);
  const testing = connectionTest !== null && connectionTest.answer === null;

  // Nobody gets an account by signing in with a partner-wide provider: an
  // unknown person is told to ask for an invitation (routes/sso.ts, "NO JIT").
  const createsNoAccounts = isEditing ? partnerWide : ownerScope === 'partner';
  const offeredRoles = createsNoAccounts ? [] : offeredDefaultRoles(roles);
  // A stored role is always in the list, or the form would show another choice than the server has.
  const storedRoleId = (isEditing && defaultValues?.defaultRoleId) || '';
  const storedRole = roles.find((role) => role.id === storedRoleId);
  const storedRoleIsOffered = offeredRoles.some((role) => role.id === storedRoleId);
  // The server looks the role up at every sign-in, also of people who have an account, and
  // ends it with an error when the role is gone or not one that this provider may use.
  const storedRoleRefused = rolesRead && storedRoleId !== '' && (createsNoAccounts
    ? storedRole?.scope !== 'partner' || Boolean(storedRole.isSystem)
    : !storedRoleIsOffered);
  const canRenewRole = storedRoleIsOffered && chosenRoleId === storedRoleId;
  const showsDefaultRole = !createsNoAccounts || storedRoleId !== '';

  // `initialOwnerScope` only seeds the form at mount. If availability changes
  // while it is open (e.g. the org selection is cleared), a disabled radio
  // stays checked and would still submit, so move the selection to the option
  // that is still available.
  useEffect(() => {
    if (ownerScope === 'organization' && orgOwnerDisabled && !partnerOwnerDisabled) {
      setValue('ownerScope', 'partner');
    } else if (ownerScope === 'partner' && partnerOwnerDisabled && !orgOwnerDisabled) {
      setValue('ownerScope', 'organization');
    }
  }, [ownerScope, orgOwnerDisabled, partnerOwnerDisabled, setValue]);

  // Preset application (#9948). Picking a preset replaces every preset-owned
  // field (scopes + the whole attribute mapping). It does so silently only when
  // nothing the admin owns would be lost: the fields still hold what the last
  // preset (or the form's own create defaults) put there, or already equal the
  // new preset's values. Otherwise — the admin typed over them, or this is an
  // edit of a saved provider whose stored mapping is the admin's — it asks
  // first. Cancel keeps both the edits and the previous preset selection.
  //
  // Applied from the select's change handler rather than an effect on the
  // watched value so a re-render (e.g. `presets` arriving) can never re-apply a
  // preset over edits made after it was picked.
  //
  // `presetBaselineRef`: the preset-owned values as the last preset left them;
  // null when the starting values are the admin's (edit, or caller-supplied).
  const [initialPresetBaseline] = useState<PresetFields | null>(() =>
    isEditing || defaultValues?.scopes !== undefined || defaultValues?.attributeMapping !== undefined
      ? null
      : toPresetFields(getValues())
  );
  const presetBaselineRef = useRef<PresetFields | null>(initialPresetBaseline);
  const appliedPresetRef = useRef<string>(getValues('preset') ?? '');
  const [pendingPreset, setPendingPreset] = useState<{ id: string; label: string; fields: PresetFields } | null>(null);

  const applyPreset = (id: string, fields: PresetFields) => {
    setValue('preset', id, { shouldDirty: true });
    setValue('scopes', fields.scopes, { shouldDirty: true });
    setValue('attributeMapping', fields.attributeMapping, { shouldDirty: true });
    presetBaselineRef.current = fields;
    appliedPresetRef.current = id;
  };

  const presetField = register('preset');
  const handlePresetChange = (event: ChangeEvent<HTMLSelectElement>) => {
    const id = event.target.value;
    const preset = id ? presets.find(p => p.id === id) : undefined;
    if (!preset) {
      // Custom configuration: keep the current values for the admin to edit.
      // (Preset options not in the loaded list are disabled, see the select.)
      appliedPresetRef.current = id;
      void presetField.onChange(event);
      return;
    }
    const next = toPresetFields(preset);
    const current = toPresetFields(getValues());
    const baseline = presetBaselineRef.current;
    if (samePresetFields(current, next) || (baseline !== null && samePresetFields(current, baseline))) {
      applyPreset(id, next);
      return;
    }
    const labelKey = (PRESET_LABEL_KEYS as Record<string, string | undefined>)[id];
    setPendingPreset({ id, label: labelKey ? t(/* i18n-dynamic */ labelKey) : preset.name, fields: next });
  };

  const confirmPendingPreset = () => {
    if (pendingPreset) applyPreset(pendingPreset.id, pendingPreset.fields);
    setPendingPreset(null);
  };

  const cancelPendingPreset = () => {
    // The uncontrolled select already shows the declined choice; put it back.
    setValue('preset', appliedPresetRef.current);
    setPendingPreset(null);
  };

  // Enter again in a refused field moves nothing, so its reason is drawn anew to be read again.
  const [again, setAgain] = useState(0);
  const isLoading = useMemo(() => loading ?? isSubmitting, [loading, isSubmitting]);

  return (
    <form
      onSubmit={event => {
        // Enter in a field submits too, and Save can be pressed while it is being sent.
        if (isLoading) {
          event.preventDefault();
          return;
        }
        if (document.activeElement?.getAttribute('aria-invalid') === 'true') setAgain(count => count + 1);
        void handleSubmit(async values => {
          if (noOwnerAvailable || organizationGone) return;
          await onSubmit?.(values);
        })(event);
      }}
      className="space-y-6"
    >
      {/* Ownership scope — partner-scope creators only, create-only (#2183) */}
      {showOwnerScope && !isEditing && (
        <fieldset className="space-y-2 rounded-md border p-4" data-testid="sso-provider-owner">
          <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">{t('ssoProviderForm.appliesTo')}</legend>
          <label className={`flex items-center gap-2 text-sm${orgOwnerDisabled ? ' text-muted-foreground' : ''}`}>
            <input
              type="radio"
              value="organization"
              disabled={orgOwnerDisabled}
              {...register('ownerScope')}
              data-testid="sso-provider-owner-org"
            />
            {t('ssoProviderForm.thisOrganization')}</label>
          {orgOwnerDisabled && !noOwnerAvailable && (
            <p className="pl-6 text-xs text-muted-foreground" data-testid="sso-provider-owner-org-hint">
              {t('ssoProviderForm.selectAnOrganizationToCreateAnOrgProvider')}</p>
          )}
          <label className={`flex items-center gap-2 text-sm${partnerOwnerDisabled ? ' text-muted-foreground' : ''}`}>
            <input
              type="radio"
              value="partner"
              disabled={partnerOwnerDisabled}
              {...register('ownerScope')}
              data-testid="sso-provider-owner-partner"
            />
            {t('ssoProviderForm.partnerTechnicianLogin')}{' '}
            <span className="text-muted-foreground">{t('ssoProviderForm.yourOwnTeamSignsInWithThis')}</span>
          </label>
          {partnerOwnerDisabled && !noOwnerAvailable && (
            <p className="pl-6 text-xs text-muted-foreground" data-testid="sso-provider-owner-partner-hint">
              {t('ssoProviderForm.partnerProviderRequiresFullPartnerAccess')}</p>
          )}
          {noOwnerAvailable && (
            <p role="alert" className="text-sm text-destructive" data-testid="sso-provider-owner-blocked">
              {t('ssoProviderForm.selectAnOrganizationBeforeCreatingAProvider')}</p>
          )}
        </fieldset>
      )}

      {/* Basic Information */}
      <div className="space-y-4">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          {t('ssoProviderForm.basicInformation')}</h3>
        <div className="grid gap-6 md:grid-cols-2">
          <div className="space-y-2">
            <label htmlFor="provider-name" className="text-sm font-medium">
              {t('ssoProviderForm.providerName')}</label>
            <div>
              <input
                id="provider-name"
                placeholder={t('ssoProviderForm.eGOktaProduction')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('name')}
                {...refusal('provider-name-error', errors.name?.message)}
              />
              <FieldError id="provider-name-error" message={errors.name?.message} again={again} />
            </div>
          </div>

          <div className="space-y-2">
            <label htmlFor="provider-preset" className="text-sm font-medium">
              {t('ssoProviderForm.providerPreset')}</label>
            <select
              id="provider-preset"
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              {...presetField}
              onChange={handlePresetChange}
            >
              {presetOptions.map(option => (
                <option
                  key={option.value}
                  value={option.value}
                  // A preset applies only from the loaded list; until it loads
                  // (or if /sso/presets failed) picking one could fill nothing.
                  disabled={option.value !== '' && !presets.some(p => p.id === option.value)}
                >
                  {t(/* i18n-dynamic */ option.labelKey)}
                </option>
              ))}
            </select>
            <p className="text-xs text-muted-foreground">
              {t('ssoProviderForm.selectAPresetToAutoFillRecommendedSettings')}</p>
          </div>
        </div>
      </div>

      {/* Connection Settings */}
      <div className="space-y-4 border-t pt-6">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          {t('ssoProviderForm.connectionSettings')}</h3>
        <div className="grid gap-6 md:grid-cols-2">
          <div className="space-y-2 md:col-span-2">
            <label htmlFor="provider-issuer" className="text-sm font-medium">
              {t('ssoProviderForm.issuerURL')}</label>
            <div>
              <input
                id="provider-issuer"
                type="url"
                placeholder={t('ssoProviderForm.httpsYourTenantOktaCom')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('issuer')}
                {...refusal('provider-issuer-error', errors.issuer?.message)}
              />
              <FieldError id="provider-issuer-error" message={errors.issuer?.message} again={again} />
            </div>
            <p className="text-xs text-muted-foreground">
              {t('ssoProviderForm.theOpenIDConnectDiscoveryURLWithoutWellKnownOpenidConfig')}</p>
          </div>

          <div className="space-y-2">
            <label htmlFor="provider-client-id" className="text-sm font-medium">
              {t('ssoProviderForm.clientID')}</label>
            <input
              id="provider-client-id"
              placeholder={t('ssoProviderForm.yourClientId')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              {...register('clientId')}
            />
            {errors.clientId && <p className="text-sm text-destructive">{errors.clientId.message}</p>}
          </div>

          <div className="space-y-2">
            <label htmlFor="provider-client-secret" className="text-sm font-medium">
              {/* The separator is a real space, not just the span's margin: the
                  label's accessible name concatenates its text nodes verbatim, so
                  without it the hint runs straight into the label with no gap.
                  The pre-extraction source had it as JSX newline whitespace. */}
              {t('ssoProviderForm.clientSecret')}{' '}{isEditing && hasClientSecret && (
                <span className="ml-2 text-xs text-muted-foreground">{t('ssoProviderForm.leaveBlankToKeepExisting')}</span>
              )}
            </label>
            <div className="relative">
              <input
                id="provider-client-secret"
                type={showSecret ? 'text' : 'password'}
                placeholder={isEditing && hasClientSecret ? '********' : t('ssoProviderForm.yourClientSecret')}
                className="h-10 w-full rounded-md border bg-background px-3 pr-10 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('clientSecret')}
              />
              <button
                type="button"
                onClick={() => setShowSecret(!showSecret)}
                aria-label={showSecret ? t('ssoProviderForm.hideClientSecret') : t('ssoProviderForm.showClientSecret')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                {showSecret ? (
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                  </svg>
                ) : (
                  <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                  </svg>
                )}
              </button>
            </div>
            {errors.clientSecret && <p className="text-sm text-destructive">{errors.clientSecret.message}</p>}
          </div>

          <div className="space-y-2 md:col-span-2">
            <label htmlFor="provider-scopes" className="text-sm font-medium">
              {t('ssoProviderForm.scopes')}</label>
            <input
              id="provider-scopes"
              placeholder={t('ssoProviderForm.openidProfileEmail')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              {...register('scopes')}
            />
            <p className="text-xs text-muted-foreground">
              {t('ssoProviderForm.spaceSeparatedListOfOAuthScopesToRequest')}</p>
          </div>
        </div>
      </div>

      {/* Attribute Mapping */}
      <div className="space-y-4 border-t pt-6">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          {t('ssoProviderForm.attributeMapping')}</h3>
        <p className="text-sm text-muted-foreground">
          {t('ssoProviderForm.mapIdentityProviderClaimsToUserAttributes')}</p>
        <div className="grid gap-6 md:grid-cols-2">
          <div className="space-y-2">
            <label htmlFor="attr-email" className="text-sm font-medium">
              {t('ssoProviderForm.emailAttribute')}</label>
            <div>
              <input
                id="attr-email"
                placeholder={t('ssoProviderForm.email')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('attributeMapping.email')}
                {...refusal('attr-email-error', errors.attributeMapping?.email?.message)}
              />
              <FieldError id="attr-email-error" message={errors.attributeMapping?.email?.message} again={again} />
            </div>
          </div>

          <div className="space-y-2">
            <label htmlFor="attr-name" className="text-sm font-medium">
              {t('ssoProviderForm.displayNameAttribute')}</label>
            <div>
              <input
                id="attr-name"
                placeholder={t('ssoProviderForm.name')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('attributeMapping.name')}
                {...refusal('attr-name-error', errors.attributeMapping?.name?.message)}
              />
              <FieldError id="attr-name-error" message={errors.attributeMapping?.name?.message} again={again} />
            </div>
          </div>

          <div className="space-y-2">
            <label htmlFor="attr-first-name" className="text-sm font-medium">
              {t('ssoProviderForm.firstNameAttribute')}<span className="text-muted-foreground">{t('ssoProviderForm.optional')}</span>
            </label>
            <input
              id="attr-first-name"
              placeholder={t('ssoProviderForm.givenName')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              {...register('attributeMapping.firstName')}
            />
          </div>

          <div className="space-y-2">
            <label htmlFor="attr-last-name" className="text-sm font-medium">
              {t('ssoProviderForm.lastNameAttribute')}<span className="text-muted-foreground">{t('ssoProviderForm.optional')}</span>
            </label>
            <input
              id="attr-last-name"
              placeholder={t('ssoProviderForm.familyName')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              {...register('attributeMapping.lastName')}
            />
          </div>

          <div className="space-y-2 md:col-span-2">
            <label htmlFor="attr-groups" className="text-sm font-medium">
              {t('ssoProviderForm.groupsAttribute')}<span className="text-muted-foreground">{t('ssoProviderForm.optional')}</span>
            </label>
            <input
              id="attr-groups"
              placeholder={t('ssoProviderForm.groups')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              {...register('attributeMapping.groups')}
            />
            <p className="text-xs text-muted-foreground">
              {t('ssoProviderForm.usedForGroupBasedRoleMappingIfSupportedByYourIdP')}</p>
          </div>
        </div>
      </div>

      {/* Provisioning Settings */}
      <div className="space-y-4 border-t pt-6">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          {t('ssoProviderForm.userProvisioning')}</h3>
        <div className="space-y-4">
          {createsNoAccounts ? (
            <p className="text-sm" data-testid="sso-partner-invite-note">
              {t('ssoProviderForm.partnerCreatesNoAccounts')}
              {isEditing && defaultValues?.autoProvision && (
                <span className="mt-1 block text-muted-foreground" data-testid="sso-stored-auto-provision">
                  {t('ssoProviderForm.storedAutoProvisionHasNoEffect', { setting: t('ssoProviderForm.autoProvisionUsers') })}</span>
              )}
            </p>
          ) : (
            <label className="flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1 h-4 w-4 rounded border-border text-primary focus:ring-primary"
                {...register('autoProvision')}
              />
              <div>
                <span className="text-sm font-medium">{t('ssoProviderForm.autoProvisionUsers')}</span>
                <p className="text-xs text-muted-foreground">
                  {t('ssoProviderForm.automaticallyCreateUserAccountsWhenTheyFirstSignInViaSSO')}</p>
              </div>
            </label>
          )}

          {showsDefaultRole && (
            <div className="space-y-2">
              <label htmlFor="default-role" className="block text-sm font-medium">
                {t('ssoProviderForm.defaultRoleForNewUsers')}</label>
              <select
                id="default-role"
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring md:w-1/2"
                {...register('defaultRoleId')}
              >
                <option value="">
                  {createsNoAccounts ? t('ssoProviderForm.noDefaultRole') : t('ssoProviderForm.selectARole')}</option>
                {/* One element before and after the roles are read, or the browser would drop the choice. */}
                {storedRoleId !== '' && (
                  <option value={storedRoleId}>{storedRole?.name
                    ?? (rolesRead ? t('ssoProviderForm.storedRoleNotFound') : t('ssoProviderForm.storedRoleUnknown'))}</option>
                )}
                {offeredRoles.filter((role) => role.id !== storedRoleId).map(role => (
                  <option key={role.id} value={role.id}>
                    {role.name}
                  </option>
                ))}
              </select>
              {storedRoleRefused ? (
                <p className="text-sm text-warning-ink" data-testid="sso-stored-role-refused">
                  {!storedRole && <span className="block">{t('ssoProviderForm.storedRoleGone')}</span>}
                  {createsNoAccounts
                    ? t('ssoProviderForm.storedPartnerRoleRefused', { none: t('ssoProviderForm.noDefaultRole') })
                    : t('ssoProviderForm.storedRoleRefused')}</p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {createsNoAccounts
                    ? t('ssoProviderForm.partnerRoleIsNotGiven')
                    : t('ssoProviderForm.roleAssignedToAutoProvisionedUsers')}</p>
              )}
              {canRenewRole && (
                <div className="space-y-1" data-testid="sso-renew-role">
                  <p className="text-xs text-muted-foreground">{t('ssoProviderForm.roleNeedsItsAdministrator')}</p>
                  <label className="flex items-start gap-3 text-sm">
                    <input
                      type="checkbox"
                      className="mt-0.5 h-4 w-4 rounded border-border text-primary focus:ring-primary"
                      {...register('renewDefaultRole')}
                    />
                    {t('ssoProviderForm.renewDefaultRole')}
                  </label>
                </div>
              )}
            </div>
          )}

          <div className="space-y-2">
            <label htmlFor="allowed-domains" className="block text-sm font-medium">
              {t('ssoProviderForm.allowedEmailDomains')}</label>
            <input
              id="allowed-domains"
              placeholder={t('ssoProviderForm.exampleComCompanyOrg')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring md:w-1/2"
              {...register('allowedDomains')}
            />
            <p className="text-xs text-muted-foreground">
              {t('ssoProviderForm.commaSeparatedListOfAllowedEmailDomainsLeaveEmptyToAllow')}</p>
          </div>
        </div>
      </div>

      {/* Security Settings */}
      <div className="space-y-4 border-t pt-6">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          {t('ssoProviderForm.securitySettings')}</h3>
        <div className="space-y-4">
          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              data-testid="provider-enforce-sso"
              className="mt-1 h-4 w-4 rounded border-border text-primary focus:ring-primary"
              {...register('enforceSSO')}
            />
            <div>
              <span className="text-sm font-medium">{t('ssoProviderForm.enforceSSOOnlyLogin')}</span>
              <p className="text-xs text-muted-foreground">
                {t('ssoProviderForm.usersMustUseSSOToSignInPasswordLoginWillBeDisabled')}</p>
            </div>
          </label>

          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              data-testid="provider-trusts-idp-mfa"
              className="mt-1 h-4 w-4 rounded border-border text-primary focus:ring-primary"
              {...register('trustsIdpMfa')}
            />
            <div>
              <span className="text-sm font-medium">{t('ssoProviderForm.trustThisProvidersMFA')}</span>
              <p className="text-xs text-muted-foreground">
                {t('ssoProviderForm.trustThisProvidersMFAHelperText')}</p>
            </div>
          </label>

          <div className="space-y-2">
            <label htmlFor="provider-step-up-acr" className="text-sm font-medium">
              {t('ssoProviderForm.stepUpAcrLabel')}
            </label>
            <input
              id="provider-step-up-acr"
              data-testid="provider-step-up-acr"
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
              maxLength={255}
              {...register('stepUpAcr')}
            />
            <p className="text-xs text-muted-foreground">{t('ssoProviderForm.stepUpAcrHelp')}</p>
            {errors.stepUpAcr && <p className="text-xs text-destructive">{errors.stepUpAcr.message}</p>}
          </div>

          {enforceSSO && (
            <div className="rounded-md border border-amber-200 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-950">
              <div className="flex gap-3">
                <svg
                  className="h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400"
                  fill="currentColor"
                  viewBox="0 0 20 20"
                >
                  <path
                    fillRule="evenodd"
                    d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z"
                    clipRule="evenodd"
                  />
                </svg>
                <div>
                  <h4 className="text-sm font-medium text-amber-800 dark:text-amber-200">
                    {t('ssoProviderForm.warningSSOEnforcementEnabled')}</h4>
                  <p className="mt-1 text-sm text-amber-700 dark:text-amber-300">
                    {t('ssoProviderForm.usersWillNotBeAbleToSignInWithPasswordsMakeSureYourSSOCo')}</p>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* In the page before its text, so that the result is read out. */}
      <div className={connectionTest?.answer ? 'border-t pt-6' : undefined}>
        <SsoTestResult test={connectionTest?.answer ? connectionTest : null} unsaved={isDirty} />
      </div>

      {organizationGone && (
        <p role="alert" className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm" data-testid="sso-form-organization-gone">
          {t('ssoProviderForm.organizationGone')}</p>
      )}

      {/* Form Actions */}
      <div className="flex flex-col gap-3 border-t pt-6 sm:flex-row sm:justify-between">
        {onTestConnection && (
          <button
            type="button"
            onClick={testing ? undefined : onTestConnection}
            aria-disabled={testing}
            className="flex h-11 w-full items-center justify-center gap-2 rounded-md border bg-background text-sm font-medium text-foreground transition hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60 sm:w-auto sm:px-6"
          >
            {testing ? (
              <>
                <div className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />
                {t('ssoProviderForm.testing')}</>
            ) : (
              <>
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                {t('ssoProviderForm.testConnection')}</>
            )}
          </button>
        )}

        <div className="flex flex-col gap-3 sm:ml-auto sm:flex-row">
          <button
            type="button"
            onClick={onCancel}
            className="h-11 w-full rounded-md border bg-background text-sm font-medium text-foreground transition hover:bg-muted sm:w-auto sm:px-6"
          >
            {t('ssoProviderForm.cancel')}</button>
          <button
            type="submit"
            data-testid="provider-save"
            disabled={noOwnerAvailable || organizationGone}
            // Not `disabled` while it is sent: that would drop the focus.
            aria-disabled={isLoading}
            className="flex h-11 w-full items-center justify-center rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60 sm:w-auto sm:px-6"
          >
            {isLoading ? t('ssoProviderForm.saving') : submitLabel ?? t('ssoProviderForm.saveProvider')}
          </button>
        </div>
      </div>

      {/* #9948: replacing an edited or stored mapping is never silent. Warning,
          not destructive: nothing is saved until the admin clicks Save. */}
      <ConfirmDialog
        open={pendingPreset !== null}
        onClose={cancelPendingPreset}
        onConfirm={confirmPendingPreset}
        variant="warning"
        title={t('ssoProviderForm.replacePresetFields.title', { preset: pendingPreset?.label ?? '' })}
        message={t('ssoProviderForm.replacePresetFields.message', { preset: pendingPreset?.label ?? '' })}
        confirmLabel={t('ssoProviderForm.replacePresetFields.confirm')}
        confirmTestId="sso-preset-replace-confirm"
      />
    </form>
  );
}
