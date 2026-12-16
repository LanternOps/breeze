import { describe, expect, it } from 'vitest';
import { dialogInHash, hashWithDialog } from './devicesDialogHash';

// The Devices page's dialogs (#add-device, #add-manual-asset, #add-network-asset,
// #import-definitions) live in the hash beside the list's own keys: opening or
// closing one must not reset the list's filter, page, org or `list=classic` (#13862).
describe('devices dialog hash', () => {
  it('opening a dialog puts its token first and keeps every key', () => {
    expect(hashWithDialog('#filters=abc&page=3&orgId=o1', 'add-network-asset')).toBe('#add-network-asset&filters=abc&page=3&orgId=o1');
    expect(hashWithDialog('', 'import-definitions')).toBe('#import-definitions');
  });

  it('opening a dialog replaces another dialog token', () => {
    expect(hashWithDialog('#add-device&list=classic', 'add-network-asset')).toBe('#add-network-asset&list=classic');
  });

  it('closing removes only the dialog token', () => {
    expect(hashWithDialog('#add-network-asset&filters=abc&list=classic', null)).toBe('#filters=abc&list=classic');
    expect(hashWithDialog('#add-network-asset', null)).toBe('');
    expect(hashWithDialog('#filters=abc', null)).toBe('#filters=abc');
  });

  it('reads the dialog from the first segment, with or without list keys after it', () => {
    expect(dialogInHash('add-device')).toBe('add-device');
    expect(dialogInHash('add-manual-asset&filters=abc')).toBe('add-manual-asset');
    expect(dialogInHash('#import-values&list=classic')).toBe('import-values');
    expect(dialogInHash('filters=abc')).toBeNull();
    expect(dialogInHash('somewhere-else')).toBeNull();
    expect(dialogInHash('')).toBeNull();
  });
});
