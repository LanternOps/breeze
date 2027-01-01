import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// #15430: a Deny and "Keep removing" can be on either default list. A text about
// them takes the name of the list from the page (`softwarePolicyDisplayName`),
// and a text that is not told the list names none.
const dir = dirname(fileURLToPath(import.meta.url));
const locales = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

type Tree = { [key: string]: string | Tree };
const read = (locale: string, file: string) => JSON.parse(readFileSync(join(dir, locale, file), 'utf8')) as Tree;
const text = (tree: Tree, path: string) => path.split('.').reduce<string | Tree | undefined>((node, key) => (node as Tree | undefined)?.[key], tree) as string;

/** The placeholders that each text must have, in every language. */
const NAMED: Record<string, string[]> = {
  'softwareInventory.takenOffBlocklist': ['name', 'policy', 'allowlist'],
  'softwareInventory.listQuestion.vendorsDeny': ['policy'],
  'softwareInventory.listQuestion.vendorsKeep': ['policy'],
  'softwareInventory.bulk.denyMeaning': ['blocklist', 'allowlist'],
  'softwareInventory.bulk.codeTakenOffBlocklist': ['policy'],
  'softwareInventory.bulk.codeAllowlistWouldNotApply': ['policy'],
  'softwareInventory.bulk.ownDenialOff': ['formatted', 'policy'],
  'softwareInventory.bulk.ownDenialOffDetail': ['formatted', 'policy'],
  'softwareInventory.ownDenialTakenOff': ['name', 'policy', 'allowlist'],
  'softwareInventory.bulk.takenOffBlocklistDetail': ['formatted', 'policy'],
  'softwareInventory.bulk.noLongerDenied': ['formatted', 'policy'],
  'softwareInventory.bulk.noLongerAllowed': ['formatted', 'policy'],
  'titleRemoval.keepConfirmMessage': ['blocklist', 'allowlist'],
  'titleRemoval.onLists_one': ['lists'],
  'titleRemoval.onLists_other': ['lists'],
  'titleRemoval.enforcementTurnedOn': ['lists'],
  'titleRemoval.autoUninstallAlreadyOn': ['lists'],
  'titleRemoval.autoUninstallStillOn': ['lists'],
  'titleRemoval.autoUninstallUnlisted': ['policy'],
  'titleRemoval.listInactive': ['lists'],
  'titleRemoval.wouldArmBlocklist': ['lists'],
  'titleRemoval.wouldArmWholeList': ['lists'],
  'titleRemoval.keepRemovingInactive_one': ['lists'],
  'titleRemoval.keepRemovingInactive_other': ['lists'],
  'removal.keepRemovingHelp': ['lists'],
  'removal.keepRemovingPartial_one': ['lists', 'governed', 'count'],
  'removal.keepRemovingPartial_other': ['lists', 'governed', 'count'],
  'removal.cappedKeepRemoving': ['lists'],
};
/** Texts that cannot know the list. */
const UNNAMED = ['softwareInventory.denied', 'softwareInventory.bulk.codeMovedFromOtherList', 'removal.keepRemovingListChanged'];

const placeholders = (value: string) => [...value.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]!).sort();

describe.each(locales)('the software list texts in %s', (locale) => {
  const software = read(locale, 'policies.json').software as Tree;
  const english = read('en', 'policies.json').software as Tree;
  const errors = read(locale, 'errors.json') as Record<string, string>;
  const handWritten = (value: string) => {
    const said = value.toLowerCase().replace(/’/g, "'");
    return ['policyCoverage.defaultAllowlist', 'policyCoverage.defaultBlocklist']
      .map((path) => text(software, path).toLowerCase().replace(/’/g, "'"))
      .concat('default allowlist', 'default blocklist', 'blocklist predefinita')
      .filter((name) => said.includes(name));
  };

  it.each(Object.entries(NAMED))('%s takes the name of the list', (path, names) => {
    const value = text(software, path);
    expect(placeholders(value)).toEqual([...names].sort());
    expect(handWritten(value)).toEqual([]);
    if (locale !== 'en') expect(value).not.toBe(text(english, path));
  });

  it.each(UNNAMED)('%s names no list', (path) => {
    expect(handWritten(text(software, path))).toEqual([]);
    if (locale !== 'en') expect(text(software, path)).not.toBe(text(english, path));
  });

  it('the refusal without a known list names none', () => {
    expect(handWritten(errors.KEEP_REMOVING_WOULD_ARM_LIST!)).toEqual([]);
  });

  it('"Uninstall when found" is not said to be for blocklists only', () => {
    const label = text(software, 'policyForm.autoRemove');
    expect(errors.SOFTWARE_RULE_KEY_MODE_MISMATCH).toContain(label);
    expect(errors.KEEP_REMOVING_WILDCARD).toContain(label);
  });

  it('a name with * is denied from the inventory, not typed in the editor, where it would be a pattern', () => {
    const said = errors.KEEP_REMOVING_WILDCARD!;
    const [deny, editor] = [said.indexOf(text(software, 'softwareInventory.deny')), said.indexOf(text(software, 'policyForm.autoRemove'))];
    expect(deny).toBeGreaterThan(-1);
    expect(deny).toBeLessThan(editor);
  });

  it('the refusal of an approved title names the lists in no words of its own', () => {
    expect(handWritten(errors.KEEP_REMOVING_APPROVED!)).toEqual([]);
    expect(errors.KEEP_REMOVING_APPROVED).not.toMatch(/blocklist|sperrliste|bloque|blocage|bloccati|engelleme/i);
  });

  it('no software text writes out the name of a default list', () => {
    const strings = (node: unknown, path: string): Array<[string, string]> => (typeof node === 'string'
      ? [[path, node]]
      : Object.entries(node as Tree).flatMap(([key, value]) => strings(value, path ? `${path}.${key}` : key)));
    const written = strings(software, '').filter(([path, value]) =>
      !path.startsWith('policyCoverage.default') && (handWritten(value).length > 0 || /standard-(positiv|negativ)liste/i.test(value)));
    expect(written).toEqual([]);
  });
});
