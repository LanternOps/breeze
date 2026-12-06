import manifest from '../manifest.json';
import { describe, expect, it } from 'vitest';

// Product decision (spec 17.2, contract A35): the extension is labelled "Knowledge"
// in user-visible copy only. Technical identity stays "workspace" because the
// SDK requires <manifest.name>_ table prefixes and the migration ledger is keyed
// by manifest name.
describe('manifest copy vs identity', () => {
  it('keeps the technical identity unchanged', () => {
    expect(manifest.name).toBe('workspace');
    expect(manifest.routeNamespace).toBe('workspace');
    // Page and navigation paths are relative to the extension (#13372): the
    // host serves `/sources` at `/extensions/workspace/sources`.
    for (const page of manifest.web.pages) expect(page.path).toMatch(/^\/(?!extensions\/)[a-z-]+$/);
    for (const nav of manifest.web.navigation) expect(nav.path).toMatch(/^\/(?!extensions\/)[a-z-]+$/);
  });

  it('labels navigation entries as Knowledge', () => {
    const labels = Object.fromEntries(manifest.web.navigation.map((n) => [n.id, n.label]));
    expect(labels).toEqual({ sources: 'Knowledge sources', dashboard: 'Knowledge dashboard' });
  });

  it('labels the device tab slot as Knowledge', () => {
    expect(manifest.web.slots.map((s) => s.label)).toEqual(['Knowledge']);
  });

  it('shows no "workspace" in any navigation or slot label', () => {
    const labels = [...manifest.web.navigation.map((n) => n.label), ...manifest.web.slots.map((s) => s.label)];
    for (const label of labels) expect(label).not.toMatch(/workspace/i);
  });
});
