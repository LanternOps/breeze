// @vitest-environment node
/** The page is drawn on the server first: no list of it reads the window, the address or the storage there. */
import { renderToString } from 'react-dom/server';
import type { ReactElement } from 'react';
import { expect, it } from 'vitest';
import '@/lib/i18n';
import DiscoveryJobList from './DiscoveryJobList';
import DiscoveryPage from './DiscoveryPage';
import DiscoveryProfileList from './DiscoveryProfileList';
import NetworkBaselinesPanel from './NetworkBaselinesPanel';
import NetworkChangesPanel from './NetworkChangesPanel';

const PARTS: Array<[name: string, part: () => ReactElement, shows: string]> = [
  ['the page', () => <DiscoveryPage />, 'Network Discovery'],
  ['profiles', () => <DiscoveryProfileList profiles={[]} onRetry={() => undefined} />, 'discovery-profiles'],
  ['jobs', () => <DiscoveryJobList />, 'discovery-jobs'],
  ['baselines', () => <NetworkBaselinesPanel currentOrgId="org-1" currentSiteId={null} siteOptions={[]} />, 'network-baselines'],
  ['changes', () => <NetworkChangesPanel currentOrgId="org-1" siteOptions={[]} />, 'network-changes'],
];

it.each(PARTS)('draws without a browser: %s', (_name, part, shows) => {
  expect(typeof window).toBe('undefined');
  expect(renderToString(part())).toContain(shows);
});
