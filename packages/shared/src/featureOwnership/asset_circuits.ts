import type { HiddenFeatureOwnership } from './types';

export const ownership: HiddenFeatureOwnership = {
  key: 'asset_circuits', scope: 'whole', enforced: true,
  apiRoutes: ['/api/v1/circuits', '/api/v1/devices/:id/circuits', '/api/v1/discovery/assets/:id/circuits'],
  webPaths: [],
  webComponents: ['apps/web/src/components/devices/AssetCircuitCard.tsx'],
  aiTools: [],
  aiToolPattern: /(^|_)circuits?(_|$)/,
  workers: [], eventSubscribers: [], promptPhrases: [],
};
