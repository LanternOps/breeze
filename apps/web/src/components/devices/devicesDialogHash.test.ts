import { describe, expect, it } from 'vitest';
import { dialogInHash, dialogSiteInHash, hashWithDialog } from './devicesDialogHash';

// The Devices page's dialogs (#add-device, #add-manual-asset, #add-network-asset,
// #import-definitions) live in the hash beside the list's own keys: opening or
// closing one must not reset the list's filter, page, org or `list=classic` (#13862).
describe('devices dialog hash', () => {
  it('opening a dialog puts its token first and keeps every key', () => {
    expect(hashWithDialog('#filters=abc&page=3&orgId=o1', 'add-network-asset')).toBe('#add-network-asset&filters=abc&page=3&orgId=o1');
    expect(hashWithDialog('', 'import-definitions')).toBe('#import-definitions');
  });

  it('keeps the grid view key while a dialog opens and closes (#14316)', () => {
    expect(hashWithDialog('#filters=abc&view=grid', 'add-device')).toBe('#add-device&filters=abc&view=grid');
    expect(hashWithDialog('#add-device&filters=abc&view=grid', null)).toBe('#filters=abc&view=grid');
    expect(dialogInHash('view=grid')).toBeNull();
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

  // The site record's Add device link opens the dialog on that site (#14516).
  it('reads the site the dialog opens on, only beside a dialog token and only a uuid', () => {
    const site = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    expect(dialogSiteInHash(`add-device&site=${site}`)).toBe(site);
    expect(dialogSiteInHash(`#add-device&filters=abc&site=${site}`)).toBe(site);
    expect(dialogSiteInHash(`filters=abc&site=${site}`)).toBeNull();
    expect(dialogSiteInHash('add-device&site=not-a-uuid')).toBeNull();
    expect(dialogSiteInHash('add-device')).toBeNull();
  });

  it('closing the dialog drops the site it opened on and keeps the list keys', () => {
    expect(hashWithDialog('#add-device&site=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee&page=3', null)).toBe('#page=3');
  });
});
