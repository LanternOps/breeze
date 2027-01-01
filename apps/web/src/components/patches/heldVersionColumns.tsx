// The columns of the held versions, and what their cells say.
import type { TFunction } from 'i18next';
import { formatDate } from '@/lib/dateTimeFormat';
import { heldVersionKey, type HeldVersion } from '@/lib/api/heldVersions';
import type { ListColumn, ListQueryState } from '../shared/list';

/**
 * Why a version is held. Counts, the note and the holder come only to a caller with
 * partner-wide access, so a row without them (or with a zero count) reads in the
 * count-less wording rather than "0 of your devices".
 */
function holdReason(row: HeldVersion, t: TFunction<'patches'>): { text: string; note: string | null } {
  // A Breeze advisory carries a severity and nothing else a tenant may see: no count, no holder.
  if (row.origin === 'advisory') {
    return {
      text: row.severity === 'removes_app' ? t('patches:heldVersions.why.advisoryRemovesApp') : t('patches:heldVersions.why.advisoryFailsToInstall'),
      note: null,
    };
  }
  switch (row.reasonCode) {
    case 'removes_app': {
      const count = row.damagedDevices ?? 0;
      return { text: count > 0 ? t('patches:heldVersions.why.removesApp', { count }) : t('patches:heldVersions.why.removesAppNoCount'), note: null };
    }
    case 'fails_to_install': {
      const count = row.failedDevices ?? 0;
      return { text: count > 0 ? t('patches:heldVersions.why.failsToInstall', { count }) : t('patches:heldVersions.why.failsToInstallNoCount'), note: null };
    }
    default: {
      const name = row.heldBy?.name;
      return { text: name ? t('patches:heldVersions.why.heldBy', { name }) : t('patches:heldVersions.why.heldManually'), note: row.note || null };
    }
  }
}

/** Who holds the version: Breeze by itself, a technician, or a Breeze advisory. */
function holdType(row: HeldVersion, t: TFunction<'patches'>): string {
  if (row.origin === 'advisory') return t('patches:heldVersions.type.advisory');
  return row.origin === 'auto' ? t('patches:heldVersions.type.auto') : t('patches:heldVersions.type.manual');
}

/** The one organization an automatic hold applies to, or null when it applies to all. */
export const limitedTo = (row: HeldVersion) => (row.origin === 'advisory' ? null : row.limitedToOrg ?? null);

/** The one organization a version is held for, in words, or null when it is held for all. */
function reachOf(row: HeldVersion, t: TFunction<'patches'>): string | null {
  const only = limitedTo(row);
  return only && t('patches:heldVersions.onlyFor', { organization: only.name ?? t('patches:heldVersions.oneOrganization') });
}

/** Under the reason: the note and the CVEs it would fix. */
function whyLines(row: HeldVersion, t: TFunction<'patches'>): { note: string | null; fixes: string | null } {
  return {
    note: holdReason(row, t).note,
    fixes: row.origin !== 'advisory' && row.fixesCves.length > 0 ? t('patches:heldVersions.fixesCves', { cves: row.fixesCves.join(', ') }) : null,
  };
}

export const HELD_VERSION_COLUMNS = ['package', 'version', 'type', 'why', 'until'];

export function heldVersionColumns(t: TFunction<'patches'>): ListColumn<HeldVersion>[] {
  return [
    {
      id: 'package', label: t('patches:heldVersions.columns.package'), locked: true, card: 'title', sortKey: 'package', exportValue: (row) => row.name ?? row.packageId,
      // What the row's actions are about cannot be hidden: the package, its version, and whom the hold is for.
      cell: (row) => (
        <div className="min-w-40 max-w-80">
          <span className="block font-medium">{row.name ?? row.packageId}</span>
          {row.name && <span className="block break-all text-xs font-normal text-muted-foreground">{row.packageId}</span>}
          {limitedTo(row) && <span className="block whitespace-normal text-xs font-normal text-muted-foreground" data-testid={`held-version-reach-${heldVersionKey(row)}`}>{reachOf(row, t)}</span>}
        </div>
      ),
    },
    {
      id: 'version', label: t('patches:heldVersions.columns.version'), locked: true, sortKey: 'version', exportValue: (row) => row.version,
      cell: (row) => <span className="break-all font-mono text-xs">{row.version}</span>,
    },
    {
      id: 'type', label: t('patches:heldVersions.columns.type'), sortKey: 'type', exportValue: (row) => holdType(row, t),
      cell: (row) => <span data-testid={`held-version-type-${heldVersionKey(row)}`}>{holdType(row, t)}</span>,
    },
    {
      id: 'why', label: t('patches:heldVersions.columns.why'), sortKey: 'why', exportValue: (row) => holdReason(row, t).text,
      cell: (row) => {
        const { note, fixes } = whyLines(row, t);
        return (
          <div data-testid={`held-version-why-${heldVersionKey(row)}`}>
            <span>{holdReason(row, t).text}</span>
            {note && <span className="block text-xs text-muted-foreground">{note}</span>}
            {fixes && <span className="block text-xs text-muted-foreground">{fixes}</span>}
          </div>
        );
      },
    },
    {
      id: 'until', label: t('patches:heldVersions.columns.until'), sortKey: 'until', exportValue: (row) => row.expiresAt,
      cell: (row) => (
        <span data-testid={`held-version-until-${heldVersionKey(row)}`}>{row.expiresAt ? formatDate(row.expiresAt) : t('patches:heldVersions.untilReleased')}</span>
      ),
    },
  ];
}

/** The search finds a version by what its row says. */
export const heldVersionMatches = (t: TFunction<'patches'>) => (row: HeldVersion, { search }: ListQueryState): boolean => {
  const wanted = search.trim().toLowerCase();
  const { note, fixes } = whyLines(row, t);
  return [row.name, row.packageId, row.version, holdType(row, t), holdReason(row, t).text, reachOf(row, t), note, fixes]
    .some((text) => text?.toLowerCase().includes(wanted));
};
