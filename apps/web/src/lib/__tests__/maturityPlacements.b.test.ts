import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Source-reference assertion for the Beta placement with no render harness: the
// `.astro` header. It proves the placement exists, not that it renders.
const read = (path: string) => readFileSync(resolve(__dirname, '../..', path), 'utf8');

describe('Beta label placements without a render harness', () => {
  it.each([
    ['pages/settings/connected-apps.astro', 'mcp_oauth'],
  ])('%s heading carries %s through the Astro badge', (path, key) => {
    const source = read(path);
    expect(source).toMatch(/import MaturityBadge from '[./]+components\/shared\/MaturityBadge\.astro';/);
    const heading = source.match(/<(h1|PageHeader)\b[\s\S]*?<\/\1>/)?.[0] ?? '';
    expect(heading).toContain(`<MaturityBadge feature="${key}"`);
  });
});

// One Beta badge per feature on a screen: a heading badge, plus at most a nav
// tag. A notice that carries explanatory text keeps the text, not a second chip.
const component = (rel: string) => read(`components/${rel}`);
const badgeCount = (src: string, key: string) =>
  (src.match(new RegExp(`<MaturityBadge[^>]*feature=["']${key}["']`, 'g')) ?? []).length;

describe('one Beta badge per feature on a screen', () => {
  // The area's title above the tabs is "Alerts", so the page's label stands at its own heading.
  it('correlations: the heading of the groups carries alert_correlations, the page adds none', () => {
    const groups = component('alerts/CorrelatedAlertGroups.tsx');
    expect(groups.match(/<h2\b[\s\S]*?<\/h2>/)?.[0]).toContain('<MaturityBadge feature="alert_correlations"');
    expect(badgeCount(groups, 'alert_correlations')).toBe(1);
    expect(read('pages/alerts/correlations.astro')).not.toContain('MaturityBadge');
  });

  it('connected apps: the page heading carries mcp_oauth, the card does not', () => {
    expect(component('shared/McpUrlCard.tsx')).not.toContain('MaturityBadge');
    expect(badgeCount(read('pages/settings/connected-apps.astro'), 'mcp_oauth')).toBe(1);
  });

  it('partner defaults: the update policy field carries agent_update_policy, the pins section only on the organization screen', () => {
    expect(badgeCount(component('settings/PartnerDefaultsTab.tsx'), 'agent_update_policy')).toBe(1);
    const pins = component('settings/AgentVersionPinSelectors.tsx');
    expect(badgeCount(pins, 'agent_update_policy')).toBe(1);
  });

  it('recovery bootstrap: the tab heading carries backup_bare_metal, the panel heading does not', () => {
    expect(badgeCount(component('backup/RecoveryBootstrapTab.tsx'), 'backup_bare_metal')).toBe(1);
    expect(component('backup/BareMetalRecoveryPanel.tsx')).not.toContain('MaturityBadge');
  });

  it('disaster recovery: the heading badge stays, the notice keeps its text without a second badge', () => {
    const src = component('dr/DRDashboard.tsx');
    expect(badgeCount(src, 'dr_plans')).toBe(1);
    expect(src).not.toMatch(/<MaturityBadge[^>]*variant="banner"/);
    expect(src).toContain('Disaster Recovery orchestration is in early access');
  });
});

describe('previewed hidden features carry one Beta badge', () => {
  it.each([
    ['devices/DeviceCompare.tsx', 'device_compare'],
    ['devices/AssetCircuitCard.tsx', 'asset_circuits'],
    ['remote/SessionHistoryPage.tsx', 'session_recording'],
    ['configurationPolicies/featureTabs/WarrantyTab.tsx', 'hp_warranty_collection'],
  ])('%s badges %s exactly once', (path, key) => {
    expect(badgeCount(component(path), key)).toBe(1);
  });
});
