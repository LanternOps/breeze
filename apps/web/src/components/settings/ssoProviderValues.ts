import type { SsoProviderFormValues } from './SsoProviderForm';

type Mapping = SsoProviderFormValues['attributeMapping'];

/** What `GET /sso/providers/:id` says about the settings that the form shows. */
export type StoredSsoProvider = {
  name: string;
  preset?: string | null;
  issuer?: string | null;
  clientId?: string | null;
  scopes?: string | null;
  attributeMapping?: Mapping | null;
  autoProvision?: boolean | null;
  defaultRoleId?: string | null;
  allowedDomains?: string | null;
  enforceSSO?: boolean | null;
  trustsIdpMfa?: boolean | null;
  stepUpAcr?: string | null;
};

// What the server uses when nothing is stored.
const DEFAULT_SCOPES = 'openid profile email';
const DEFAULT_MAPPING: Mapping = { email: 'email', name: 'name' };

/** The stored provider as the form shows it: every field has a value, or a change that is taken back would stay a change. */
export function storedFormValues(stored: StoredSsoProvider) {
  return {
    name: stored.name,
    preset: stored.preset || '',
    issuer: stored.issuer || '',
    clientId: stored.clientId || '',
    clientSecret: '',
    scopes: stored.scopes || DEFAULT_SCOPES,
    attributeMapping: { firstName: '', lastName: '', groups: '', ...(stored.attributeMapping || DEFAULT_MAPPING) },
    autoProvision: stored.autoProvision ?? true,
    defaultRoleId: stored.defaultRoleId || '',
    allowedDomains: stored.allowedDomains || '',
    enforceSSO: stored.enforceSSO ?? false,
    trustsIdpMfa: stored.trustsIdpMfa ?? false,
    stepUpAcr: stored.stepUpAcr ?? '',
  } satisfies Partial<SsoProviderFormValues>;
}

/**
 * The body of an edit: only what the person changed. The defaults that the form
 * shows for an empty stored value are not written, and `preset`, `type` and
 * `ownerScope` never are: they cannot be changed after creation.
 *
 * A role is sent when it was changed, or when the person chose to save it again
 * (`renewDefaultRole`): the server then notes them as the administrator behind it.
 */
export function changedSsoFields(values: SsoProviderFormValues, stored: StoredSsoProvider): Record<string, unknown> {
  const before = storedFormValues(stored);
  const body: Record<string, unknown> = {};
  const plain = [
    'name', 'issuer', 'clientId', 'scopes', 'autoProvision', 'defaultRoleId', 'allowedDomains', 'enforceSSO', 'trustsIdpMfa',
  ] as const;
  // An emptied field goes out as '', which the API stores as "none".
  for (const field of plain) if ((values[field] ?? '') !== before[field]) body[field] = values[field] ?? '';
  // An empty secret field means "keep the stored one".
  if (values.clientSecret) body.clientSecret = values.clientSecret;
  const acr = values.stepUpAcr?.trim() ?? '';
  if (acr !== before.stepUpAcr) body.stepUpAcr = acr || null;
  if (values.renewDefaultRole && before.defaultRoleId && values.defaultRoleId === before.defaultRoleId) {
    body.defaultRoleId = before.defaultRoleId;
  }

  // The API replaces the mapping as a whole: the stored one, with the changed names.
  const mapping: Record<string, string | undefined> = { ...(stored.attributeMapping || DEFAULT_MAPPING) };
  let mappingChanged = false;
  for (const name of ['email', 'name', 'firstName', 'lastName', 'groups'] as const) {
    const value = values.attributeMapping[name] ?? '';
    if (value === (before.attributeMapping[name] ?? '')) continue;
    mappingChanged = true;
    if (value) mapping[name] = value;
    else delete mapping[name];
  }
  if (mappingChanged) body.attributeMapping = mapping;
  return body;
}
