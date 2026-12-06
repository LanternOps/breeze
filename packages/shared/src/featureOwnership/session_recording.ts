import type { HiddenFeatureOwnership } from './types';

export const ownership: HiddenFeatureOwnership = {
  key: 'session_recording', scope: 'whole', enforced: false,
  apiRoutes: [], webPaths: [],
  webComponents: ['src/components/remote/SessionHistoryPage.tsx'],
  aiTools: [],
  workers: [], eventSubscribers: [], promptPhrases: [],
};
