import type { HiddenFeatureOwnership } from './types';

export const ownership: HiddenFeatureOwnership = {
  key: 'device_list_v2', scope: 'sub', enforced: true,
  apiRoutes: [], webPaths: [],
  webComponents: ['src/components/devices/list/useDeviceListPreview.ts'],
  aiTools: [],
  workers: [], eventSubscribers: [], promptPhrases: [],
};
