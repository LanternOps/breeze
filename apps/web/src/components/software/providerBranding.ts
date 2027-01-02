import { i18n } from '@/lib/i18n';

/** Single source of truth for the provider set — the union and the type guard
 *  both derive from this, so adding a provider can't leave one of them stale. */
export const INTEGRATION_PROVIDERS = ['huntress', 'sentinelone'] as const;

export type IntegrationProvider = (typeof INTEGRATION_PROVIDERS)[number];

export interface ProviderBranding {
  label: string;
  blurb: string;
  /** Where the integration is connected. Connecting it adds the package to the catalog. */
  setupHref: string;
  websiteUrl?: string;
}

const BRANDING: Record<IntegrationProvider, Omit<ProviderBranding, 'blurb'>> = {
  huntress: {
    label: 'Huntress',
    setupHref: '/integrations#huntress',
    websiteUrl: 'https://www.huntress.com',
  },
  sentinelone: {
    label: 'SentinelOne',
    setupHref: '/integrations#sentinelone',
    websiteUrl: 'https://www.sentinelone.com',
  },
};

export function getProviderBranding(p: IntegrationProvider): ProviderBranding {
  return { ...BRANDING[p], blurb: i18n.t(/* i18n-dynamic */ `policies:software.builtinPackageDetail.blurb.${p}`) };
}

export function isIntegrationProvider(v: unknown): v is IntegrationProvider {
  return (INTEGRATION_PROVIDERS as readonly unknown[]).includes(v);
}
