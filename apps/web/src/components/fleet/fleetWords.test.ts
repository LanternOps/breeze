import { describe, expect, it } from 'vitest';
import common from '../../locales/de-DE/common.json';
import pages from '../../locales/de-DE/pages.json';

// The heading said "Erkenntnisse", the list below it "Befunde".
describe('German: the findings of the fleet have one name', () => {
  it('in the navigation, the tab, the heading and the empty list', () => {
    const { nav, longTail: { fleet } } = common;
    expect([nav.findings, pages.titles.fleet, fleet.FleetOrchestrationPage.title]).toEqual(['Befunde', 'Befunde', 'Befunde']);
    expect(JSON.stringify(fleet)).not.toContain('Erkenntnis');
  });
});
