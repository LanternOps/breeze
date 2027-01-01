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
  const allowed = can('users', 'read');
  const read = useRead(allowed ? '/api/users' : null, readUsers);
  // Undefined: the permissions are not known yet.
  return { read, denied: (permissions !== undefined && !allowed) || read.error?.kind === 'forbidden' };
}

/** Two people can have one name, so the email always stands beside it. */
const optionName = ({ name, email }: UserOption) => [name, email].filter(Boolean).join(' · ');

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
  const search = typed.trim().toLowerCase();
  const matches = users
    .filter((user) => user.name.toLowerCase().includes(search) || user.email.toLowerCase().includes(search))
    .map((user) => ({ id: user.id, name: optionName(user) }));

  const everyone = { id: '', name: t('audit.auditFilters.allUsers') };
  const selectedUser = users.find((user) => user.id === selectedId);
  const selected = selectedId
    ? { id: selectedId, name: selectedUser ? optionName(selectedUser) : selectedFallback ?? selectedId }
    : everyone;
  const chosen = selectedId && !matches.some((option) => option.id === selectedId) ? [selected] : [];
  // While searching the matches lead, and without a match the present choice does:
  // Enter takes the best match or changes nothing.
  const options = search ? [...matches, ...chosen, everyone] : [everyone, ...chosen, ...matches];

  const failure = t('audit.auditFilters.usersFailed');
  let note: string | undefined;
  if (failed) note = failure;
  else if (read.data === null) note = t('audit.auditFilters.loadingUsers');
  else if (matches.length === 0) note = t('audit.auditFilters.noUsersFound');

  const label = t('audit.auditFilters.user');
  // Typed and not picked: the closed field shows it, since it counts when the filters are applied.
  const shown = search ? typed.trim() : selected.name;
  return (
    <StateRegion label={label} className="space-y-3">
      <div role="group" aria-label={label} aria-describedby={errorId}>
        <OrgCombobox
          options={options}
          // A value that is no option is shown as it is.
          value={search ? typed.trim() : selected.id}
          onSelect={(id) => onSelect(id || undefined)}
          label={`${label}: ${shown}`}
          testId="audit-user-filter"
          onQueryChange={onTyped}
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
