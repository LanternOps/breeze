import { providerPackageIdSchema, type PatchProvider } from '@breeze/shared';

/**
 * The one place a patch row becomes a provider key (#14129, plan P8 / contract C4).
 *
 * `patches.source` is `third_party` for every winget patch; the provider is only visible as the
 * `winget:` prefix of `external_id` (services/thirdPartyEnrichment.ts). The outcome, broken-install
 * and hold tables store the provider in `source`, so every writer and reader derives it here.
 */
export type ProviderKey = { provider: PatchProvider; packageId: string };

const WINGET_PREFIX = 'winget:';

/**
 * The provider key of a patch, or null when the patch is not a verifiable third-party package:
 * not a `winget:` external id, or a package id that fails `providerPackageIdSchema`.
 * `source` is accepted for the call shape but not trusted: the prefix decides.
 */
export function patchProviderKey(row: { source: string; externalId: string | null }): ProviderKey | null {
  const externalId = row.externalId;
  if (typeof externalId !== 'string' || !externalId.startsWith(WINGET_PREFIX)) return null;
  const packageId = externalId.slice(WINGET_PREFIX.length);
  if (!providerPackageIdSchema.safeParse(packageId).success) return null;
  return { provider: 'winget', packageId };
}

/** A map key for a provider key. winget ids are case-insensitive, so the id is lower-cased. */
export function providerKeyString(key: ProviderKey): string {
  return `${key.provider}:${key.packageId.toLowerCase()}`;
}
