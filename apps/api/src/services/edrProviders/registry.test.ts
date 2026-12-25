import { describe, expect, it } from 'vitest';
import { isEdrStateConfirmedAction } from '@breeze/shared';
import { EDR_PROVIDER_KEYS, getEdrProvider, isEdrProviderKey, listEdrProviders } from './registry';
import { EDR_DETAIL_OWNED_STATE_PROVIDER_KEYS, EDR_INSTALLER_PROVIDER_KEYS, EDR_PROVIDER_LABELS } from './providerKeys';

describe('edr provider registry', () => {
  it('throws on an unknown key, including inherited object keys', () => {
    for (const k of ['nope', '__proto__', 'constructor', 'toString']) {
      expect(() => getEdrProvider(k)).toThrow(/Unknown EDR provider/);
      expect(isEdrProviderKey(k)).toBe(false);
    }
  });

  it('every registered adapter declares a non-empty host allowlist and a self-consistent capability set', () => {
    for (const a of listEdrProviders()) {
      expect(a.hostAllowlist.length).toBeGreaterThan(0);
      expect(a.capabilities.actions.length === 0 || typeof a.performAction === 'function').toBe(true);
      expect(a.capabilities.detectionDelivery === 'poll' || typeof a.verifyWebhook === 'function').toBe(true);
      expect(typeof a.fetchInstallerMaterial === 'function').toBe(a.capabilities.installer !== 'none');
      expect(typeof a.buildInstaller === 'function').toBe(a.capabilities.installer !== 'none');
      expect((a.installerHostAllowlist?.length ?? 0) > 0).toBe(a.capabilities.installer !== 'none');
      // A5: the re-read status model needs its read hook, and only that model has one.
      expect(typeof a.rereadDetectionStatus === 'function').toBe(a.capabilities.detectionStatusModel === 'reread_open_on_inventory');
      // #12789: an accepted isolate / un-isolate is confirmed only by a live
      // read of the endpoint (reconcileAction), never by stored inventory.
      if (a.capabilities.actions.some((x) => isEdrStateConfirmedAction(x))) {
        expect(typeof a.reconcileAction).toBe('function');
      }
    }
  });

  it('EDR_INSTALLER_PROVIDER_KEYS is exactly the adapters that can supply an installer', () => {
    expect([...EDR_INSTALLER_PROVIDER_KEYS]).toEqual(
      listEdrProviders().filter((a) => a.capabilities.installer !== 'none').map((a) => a.key),
    );
  });

  it('EDR_DETAIL_OWNED_STATE_PROVIDER_KEYS is exactly the adapters whose health or online is detail-owned (#12825)', () => {
    expect([...EDR_DETAIL_OWNED_STATE_PROVIDER_KEYS]).toEqual(
      listEdrProviders()
        .filter((a) => (a.capabilities.detailOwnedFields ?? []).some((f) => f === 'health' || f === 'online'))
        .map((a) => a.key),
    );
  });

  it('registry keys are the pinned set and each adapter reports its own key', () => {
    expect([...EDR_PROVIDER_KEYS]).toEqual(['bitdefender', 'emsisoft', 'sophos']);
    for (const k of EDR_PROVIDER_KEYS) expect(getEdrProvider(k).key).toBe(k);
  });

  it('the import-free display labels match each adapter label (#8166)', () => {
    for (const k of EDR_PROVIDER_KEYS) expect(EDR_PROVIDER_LABELS[k]).toBe(getEdrProvider(k).label);
  });

  it('declares the incidents operation class budget', () => {
    expect(getEdrProvider('bitdefender').capabilities.operationBudgets?.incidents).toEqual({ perMinute: 2 });
  });

  it('emsisoft declares no connection-wide incidents budget (its incidents are per workspace; scheduler.ts:22-27 assumes one call per run)', () => {
    expect(getEdrProvider('emsisoft').capabilities.operationBudgets?.incidents).toBeUndefined();
  });

  it('sophos: alerts are read per tenant (no incidents budget), and every connection shares one provider window (#8169)', () => {
    const c = getEdrProvider('sophos').capabilities;
    expect(c.operationBudgets?.incidents).toBeUndefined();
    expect(c.operationBudgets?.actions).toEqual({ perMinute: 30 });
    expect(c.providerBudget).toEqual({ perMinute: 100 });
    expect(c.closesAbsentDetections).toBe(true);
    expect(c.perTenantHost).toBe(true);
  });
});
