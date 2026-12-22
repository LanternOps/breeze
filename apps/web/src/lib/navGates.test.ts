import { expect, it } from 'vitest';
import { isNavGateVisible, type NavGateContext } from './navGates';
const context: NavGateContext = { isPlatformAdmin: false, permissions: [{ resource: 'billing', action: 'manage' }],
  getScope: () => 'partner', toolSourcesEnabled: false, aiForOfficeEnabled: false, serviceManagementMode: 'native' };
it('autopay navigation fails closed until its partner gate is explicitly enabled', () => {
  const gate = { requiresAutopay: true, requiredPermission: { resource: 'billing', action: 'manage' } } as const;
  expect(isNavGateVisible(gate, context)).toBe(false);
  expect(isNavGateVisible(gate, { ...context, autopayEnabled: false })).toBe(false);
  expect(isNavGateVisible(gate, { ...context, autopayEnabled: true })).toBe(true);
  expect(isNavGateVisible(gate, { ...context, autopayEnabled: true, permissions: [] })).toBe(false);
});

it('Wisp memory fails closed until the server reports wispEnabled (W03: flag off = no card, no nav entry)', async () => {
  const { SETTINGS_CATALOG } = await import('./settingsCatalog');
  const entry = SETTINGS_CATALOG.find((e) => e.id === 'wisp-memory');
  expect(entry?.requiresWisp).toBe(true);
  const ctx = { ...context, permissions: [{ resource: 'ai_sessions', action: 'use' }] };
  expect(isNavGateVisible(entry!, ctx)).toBe(false);
  expect(isNavGateVisible(entry!, { ...ctx, wispEnabled: false })).toBe(false);
  expect(isNavGateVisible(entry!, { ...ctx, wispEnabled: true })).toBe(true);
  expect(isNavGateVisible(entry!, { ...ctx, wispEnabled: true, permissions: [] })).toBe(false);
});

it('flows navigation fails closed until the server flag is explicitly on', () => {
  const gate = { requiresFlows: true, requiredPermission: { resource: 'automations', action: 'read' } } as const;
  const ctx = { ...context, permissions: [{ resource: 'automations', action: 'read' }] };
  expect(isNavGateVisible(gate, ctx)).toBe(false);
  expect(isNavGateVisible(gate, { ...ctx, flowsEnabled: false })).toBe(false);
  expect(isNavGateVisible(gate, { ...ctx, flowsEnabled: true })).toBe(true);
  expect(isNavGateVisible(gate, { ...ctx, flowsEnabled: true, permissions: [] })).toBe(false);
});

it('the Wisp sidebar entry locks (not hides) when the flag is off, and still needs ai_sessions:use (#10145, #10136)', async () => {
  const { navSections } = await import('../components/layout/Sidebar');
  const entry = navSections.flatMap((s) => s.items).find((i) => i.href === '/wisp');
  expect(entry).toBeDefined();
  expect(entry!.lockedWhenWispOff).toBe(true);
  const ctx = { ...context, permissions: [{ resource: 'ai_sessions', action: 'use' }] };
  expect(isNavGateVisible(entry!, ctx)).toBe(true);
  expect(isNavGateVisible(entry!, { ...ctx, permissions: [] })).toBe(false);
});

it('the Wisp sidebar entry is hidden for a non-partner token: grants are partner-staff only, so it would only bounce to /ai/chat (#10200)', async () => {
  const { navSections } = await import('../components/layout/Sidebar');
  const entry = navSections.flatMap((s) => s.items).find((i) => i.href === '/wisp');
  const ctx = { ...context, permissions: [{ resource: 'ai_sessions', action: 'use' }] };
  expect(isNavGateVisible(entry!, { ...ctx, getScope: () => 'organization' })).toBe(false);
  expect(isNavGateVisible(entry!, { ...ctx, getScope: () => 'partner' })).toBe(true);
});

it('a hidden feature hides its entry unless the server previews it; a beta feature never hides', () => {
  const hidden = { feature: 'asset_circuits' } as const;
  expect(isNavGateVisible(hidden, context)).toBe(false);
  expect(isNavGateVisible(hidden, { ...context, previewFeatures: [] })).toBe(false);
  expect(isNavGateVisible(hidden, { ...context, previewFeatures: ['c2c_backup'] })).toBe(false);
  expect(isNavGateVisible(hidden, { ...context, previewFeatures: ['asset_circuits'] })).toBe(true);
  const beta = { feature: 'dr_plans' } as const;
  expect(isNavGateVisible(beta, context)).toBe(true);
  expect(isNavGateVisible(beta, { ...context, previewFeatures: [] })).toBe(true);
  expect(isNavGateVisible(beta, { ...context, previewFeatures: ['asset_circuits'] })).toBe(true);
});

it('previewing a hidden feature lifts only maturity: its permission still applies', () => {
  const gate = { feature: 'asset_circuits', requiredPermission: { resource: 'devices', action: 'read' } } as const;
  const previewed = { ...context, previewFeatures: ['asset_circuits'] };
  expect(isNavGateVisible(gate, previewed)).toBe(false);
  expect(isNavGateVisible(gate, { ...previewed, permissions: [{ resource: 'devices', action: 'read' }] })).toBe(true);
});

it('the holding area: a full partner admin with organizations:write, or a technician while triage is on (#8318 §9)', () => {
  const gate = { requiresHoldingArea: true, requiredPermission: { resource: 'devices', action: 'write' } } as const;
  const devicesWrite = { resource: 'devices', action: 'write' };
  const orgsWrite = { resource: 'organizations', action: 'write' };
  const admin = { ...context, permissions: [devicesWrite, orgsWrite], canManagePartnerWide: true };
  expect(isNavGateVisible(gate, admin)).toBe(true);
  // The pre-assignment gates still ask a full admin for organizations:write.
  expect(isNavGateVisible(gate, { ...admin, permissions: [devicesWrite] })).toBe(false);
  // Unknown capability fails closed.
  expect(isNavGateVisible(gate, { ...admin, canManagePartnerWide: undefined })).toBe(false);

  const technician = { ...context, permissions: [devicesWrite], canManagePartnerWide: false };
  expect(isNavGateVisible(gate, technician)).toBe(false);
  expect(isNavGateVisible(gate, { ...technician, holdingAreaTriage: false })).toBe(false);
  expect(isNavGateVisible(gate, { ...technician, holdingAreaTriage: true })).toBe(true);
  expect(isNavGateVisible(gate, { ...technician, holdingAreaTriage: true, permissions: [] })).toBe(false);
});
