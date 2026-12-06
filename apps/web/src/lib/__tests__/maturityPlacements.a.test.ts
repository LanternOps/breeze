import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Surfaces with no test file that renders them cheaply: assert the registry
// badge is placed in the source, by key and not by line.
const read = (rel: string) => readFileSync(join(__dirname, '..', '..', 'components', rel), 'utf8');

describe('feature maturity placements (backup, security and device features)', () => {
  it('PeripheralPage labels the page heading with the peripheral_control badge', () => {
    const src = read('peripherals/PeripheralPage.tsx');
    const h1 = src.match(/<h1[\s\S]*?<\/h1>/)?.[0] ?? '';
    expect(h1).toContain('<MaturityBadge feature="peripheral_control"');
  });

  it('DevicePlaybookHistory labels the heading with the playbooks badge', () => {
    const src = read('devices/DevicePlaybookHistory.tsx');
    const h2 = src.match(/<h2[\s\S]*?<\/h2>/)?.[0] ?? '';
    expect(h2).toContain('<MaturityBadge feature="playbooks"');
  });

  it('DeviceDetails gives the playbooks tab the playbooks feature', () => {
    const src = read('devices/DeviceDetails.tsx');
    const tab = src.match(/\{\s*id: "playbooks",[\s\S]*?\n\s*\},/)?.[0] ?? '';
    expect(tab).toContain('feature: "playbooks"');
  });
});
