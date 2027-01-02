import { i18n } from './i18n';

/**
 * The name of a record's organization, from the list of organizations. `settled`: that
 * read is over, with or without an answer. A name that is not in it "could not be loaded";
 * the id or its start is no name for a person. Draw it in the muted tone.
 */
export function organizationName(orgs: ReadonlyArray<{ id: string; name: string }>, id: string, settled: boolean): string {
  return orgs.find((org) => org.id === id)?.name || (settled ? i18n.t('common:loadErrors.name') : '…');
}
