import { useTranslation } from 'react-i18next';
import OrgCombobox from '../billing/shared/OrgCombobox';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion } from '../shared/states/StateRegion';
import { readBody, useRead, type Read } from '../shared/states/useRead';
import { usePermissions } from '@/lib/permissions';
import { fetchWithAuth } from '../../stores/auth';

export type UserOption = {
  id: string;
  name: string;
  email: string;
};

async function readUsers(url: string, signal: AbortSignal): Promise<UserOption[]> {
  const body = await readBody<{ data?: unknown }>(await fetchWithAuth(url, { signal }));
  // Anything but a list is a failed read: it must not pass for "no users".
  if (!Array.isArray(body?.data)) throw new Error('audit filters: the answer holds no list of users');
  return body.data.map((u: Record<string, unknown>) => ({
    id: String(u.id || ''),
    name: String(u.name || u.fullName || ''),
    email: String(u.email || ''),
  }));
}

/** The people a user filter can name. `denied`: this person may not read them. */
export function useAuditUsers(): { read: Read<UserOption[]>; denied: boolean } {
  const { permissions, can } = usePermissions();
  // Undefined: not known yet. Then the server decides.
  const refused = permissions !== undefined && !can('users', 'read');
  const read = useRead(refused ? null : '/api/users', readUsers);
  return { read, denied: refused || read.error?.kind === 'forbidden' };
}

/**
 * Two people can have one name, so the email always stands beside it: in the closed
 * field on the same line, in the list on a line of its own (see `LIST_LINES`).
 */
const optionName = ({ name, email }: UserOption) => (name && email ? `${name}\n(${email})` : name || email);

/** `OrgCombobox` cuts an entry after one line. Here it shows the break of `optionName` and cuts nothing. */
const LIST_LINES = '[&_[role=option]>button]:whitespace-pre-line [&_[role=option]>button]:wrap-anywhere';

/** The id of the entry that keeps the typed text. Not the text itself: the closed field shows that one as it is. */
const KEEP_TEXT = 'keep-typed-text';

/**
 * The user of the audit filter. The caller keeps the typed text: a name or an
 * email typed in full is applied without being picked.
 */
export function AuditUserPicker({ read, selectedId, selectedFallback, typed, onTyped, onSelect, errorId }: {
  read: Read<UserOption[]>;
  selectedId: string | undefined;
  /** What the chosen user is called while the list does not name them. */
  selectedFallback: string | undefined;
  typed: string;
  onTyped: (text: string) => void;
  onSelect: (id: string | undefined) => void;
  /** The element that says what is wrong with the typed text. */
  errorId?: string;
}) {
  const { t } = useTranslation('admin');
  const users = read.data ?? [];
  const failed = read.error !== null;
  const text = typed.trim();
  const search = text.toLowerCase();
  const isNamed = (user: UserOption) => user.name.toLowerCase() === search || user.email.toLowerCase() === search;
  const matches = users
    .filter((user) => user.name.toLowerCase().includes(search) || user.email.toLowerCase().includes(search))
    // Enter takes the first: a name typed in full stands before those that only hold it.
    .sort((a, b) => Number(isNamed(b)) - Number(isNamed(a)) || a.name.localeCompare(b.name))
    .map((user) => ({ id: user.id, name: optionName(user) }));

  const everyone = { id: '', name: t('audit.auditFilters.allUsers') };
  const selectedUser = users.find((user) => user.id === selectedId);
  const selected = selectedId
    ? { id: selectedId, name: selectedUser ? optionName(selectedUser) : selectedFallback ?? selectedId }
    : everyone;
  const choices = selectedId ? [selected, everyone] : [everyone];
  // The first option is the one that Enter takes at once. Without a text that is the
  // present choice, and for a text that finds nobody (yet) the one that keeps the text.
  const options = search
    ? [...(matches.length > 0 ? matches : [{ id: KEEP_TEXT, name: t('audit.auditFilters.keepText', { text }) }]), ...choices.filter(({ id }) => matches.every((match) => match.id !== id))]
    : [...choices, ...matches.filter(({ id }) => id !== selectedId)];

  const failure = t('audit.auditFilters.usersFailed');
  let note: string | undefined;
  if (failed) note = failure;
  else if (read.data === null) note = t('audit.auditFilters.loadingUsers');
  else if (matches.length === 0) note = t('audit.auditFilters.noUsersFound');

  const label = t('audit.auditFilters.user');
  // Typed and not picked: the closed field shows it, since it counts when the filters are applied.
  const shown = search ? text : selected.name;
  return (
    <StateRegion label={label} className="space-y-3">
      <div role="group" aria-label={label} aria-describedby={errorId} className={LIST_LINES}>
        <OrgCombobox
          options={options}
          // A value that is no option is shown as it is.
          value={search ? text : selected.id}
          onSelect={(id) => { if (id !== KEEP_TEXT) onSelect(id || undefined); }}
          label={`${label}: ${shown.replace('\n', ' ')}`}
          testId="audit-user-filter"
          onQueryChange={onTyped}
          initialQuery={typed}
          searchPlaceholder={t('audit.auditFilters.searchUsers')}
          note={note}
          onRetry={failed ? read.reload : undefined}
        />
      </div>
      {failed && (
        <ReadFailed
          message={failure}
          onRetry={read.reload}
          testId="audit-users-failed"
          retryTestId="audit-users-retry"
        />
      )}
    </StateRegion>
  );
}
