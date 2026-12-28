import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Surfaces with no test file that renders them cheaply: assert the registry
// badge is placed in the source, by key and not by line.
const read = (rel: string) => readFileSync(join(__dirname, '..', '..', 'components', rel), 'utf8');

describe('feature maturity placements (backup, security and device features)', () => {
  it('PeripheralPage labels the page heading with the peripheral_control badge', () => {
    const src = read('peripherals/PeripheralPage.tsx');
    const header = src.match(/<PageHeader.*$/m)?.[0] ?? '';
    expect(header).toContain('badge={<MaturityBadge feature="peripheral_control"');
  });

  it('DevicePlaybookHistory labels the heading with the playbooks badge', () => {
    const src = read('devices/DevicePlaybookHistory.tsx');
    const h2 = src.match(/<h2[\s\S]*?<\/h2>/)?.[0] ?? '';
    expect(h2).toContain('<MaturityBadge feature="playbooks"');
  });

  it.each([
    ['PamTab', 'pam'],
    ['PeripheralControlTab', 'peripheral_control'],
    ['WakeOnLanTab', 'wake_on_lan'],
  ])('%s passes its featureType to FeatureTabShell so the heading badge renders', (file, featureType) => {
    const src = read(`configurationPolicies/featureTabs/${file}.tsx`);
    const shell = src.match(/<FeatureTabShell[\s\S]*?>/)?.[0] ?? '';
    expect(shell).toContain(`featureType="${featureType}"`);
  });

  it('DeviceDetails gives the playbooks tab the playbooks feature', () => {
    const src = read('devices/DeviceDetails.tsx');
    const tab = src.match(/\{\s*id: "playbooks",[\s\S]*?\n\s*\},/)?.[0] ?? '';
    expect(tab).toContain('feature: "playbooks"');
  });
});
