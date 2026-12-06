import type { HiddenFeatureOwnership } from './types';

export const ownership: HiddenFeatureOwnership = {
  key: 'hp_warranty_collection', scope: 'sub', enforced: false,
  apiRoutes: [], webPaths: [],
  webComponents: ['src/components/configurationPolicies/featureTabs/WarrantyTab.tsx'],
  aiTools: [],
  workers: [], eventSubscribers: [], promptPhrases: [],
};
