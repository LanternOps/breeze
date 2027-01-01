// What the combined threat list looked at, and what is not in it: one line
// above the list, and the text in place of its rows.
import '@/lib/i18n';
import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { FindingSource, FindingSourceNote } from '@breeze/shared';
import { useJwtClaims } from '@/lib/authScope';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber, resolvedFormattingLocale } from '@/lib/i18n/format';
import { usePermissions } from '@/lib/permissions';
import { EmptyState } from '../../shared/EmptyState';
import { STATE_BUTTON } from '../../shared/states/stateButton';
import { findingSourceLabel } from './findingLabels';

const lookedAtName = (source: FindingSource, t: TFunction): string =>
  source === 'breeze' ? t('threatSources:breezeScans') : findingSourceLabel(source);

const nameList = (names: string[]): string => new Intl.ListFormat(resolvedFormattingLocale(), { style: 'short', type: 'unit' }).format(names);

/** Why a source may lack newer threats; null while it is connected and up to date, or when the viewer may not see that. */
function behind({ source, connected, stale, lastSyncAt }: FindingSourceNote, t: TFunction): string | null {
  const name = findingSourceLabel(source);
  if (connected === false) return t('threatSources:disconnected', { source: name });
  if (!stale) return null;
  return lastSyncAt === null
    ? t('threatSources:neverRead', { source: name })
    : t('threatSources:stale', { source: name, when: formatDateTime(lastSyncAt) });
}

function leftOut({ hiddenDisconnected: count }: FindingSourceNote, t: TFunction): string | null {
  return count > 0 ? t('threatSources:hidden', { count, formatted: formatNumber(count) }) : null;
}

export interface FindingSourceNotesProps {
  sources: FindingSourceNote[];
  /** Findings without a device are left out for this person. */
  siteLimited: boolean;
  /** Asks the list for the findings of disconnected sources too. */
  onShowDisconnected(): void;
}

/** The line above the list; nothing when every source is connected and up to date. */
export function FindingSourceNotes({ sources, siteLimited, onShowDisconnected }: FindingSourceNotesProps): JSX.Element | null {
  const { t } = useTranslation('threatSources');
  const noted = sources.filter((note) => behind(note, t) !== null || note.hiddenDisconnected > 0);
  if (noted.length === 0 && !siteLimited) return null;
  return (
    <div className="space-y-1 text-sm text-muted-foreground" data-testid="findings-notes">
      {noted.map((note) => {
        const hidden = leftOut(note, t);
        return (
          <p key={note.source} data-testid={`findings-note-${note.source}`}>
            {behind(note, t) ?? `${findingSourceLabel(note.source)}:`}
            {hidden !== null && (
              <>
                {` ${hidden} `}
                <button
                  type="button"
                  onClick={() => onShowDisconnected()}
                  className="font-medium text-primary underline-offset-2 hover:underline"
                  data-testid={`findings-show-disconnected-${note.source}`}
                >
                  {t('threatSources:show', { count: note.hiddenDisconnected })}
                </button>
              </>
            )}
          </p>
        );
      })}
      {siteLimited && <p data-testid="findings-note-sites">{t('threatSources:siteLimited')}</p>}
    </div>
  );
}

export interface FindingsEmptyProps {
  /** Empty when the server does not know them, which is not "all fine". */
  sources: FindingSourceNote[];
  /** The person's own filter or search leaves nothing. */
  filtered: boolean;
  onClearFilters?(): void;
}

/** In place of the rows. It says that there are no open threats only when every source could have shown one. */
export function FindingsEmpty({ sources, filtered, onClearFilters }: FindingsEmptyProps): JSX.Element {
  const { t } = useTranslation('threatSources');
  const { can } = usePermissions();
  const jwt = useJwtClaims();

  const reasons = sources.flatMap((note) => {
    const source = findingSourceLabel(note.source);
    return [
      note.connected === null ? t('threatSources:connectionUnknown', { source }) : behind(note, t),
      // A sync that the viewer is not told of may be an old one. Breeze's own scans have none.
      note.source !== 'breeze' && note.connected && (note.stale === null || (note.partial === null && !note.stale)) ? t('threatSources:syncUnknown', { source }) : null,
      note.connected !== false && note.partial ? t('threatSources:partial', { source }) : null,
      leftOut(note, t),
    ].filter((reason) => reason !== null);
  });
  const sure = sources.length > 0 && reasons.length === 0;
  const lookedAt = sources.filter((note) => note.connected).map((note) => lookedAtName(note.source, t));
  const onlyBreeze = sources.length > 0 && sources.every((note) => note.source === 'breeze' || note.connected === false);
  const canConnect = jwt.status === 'resolved' && jwt.claims.scope !== 'organization' && can('organizations', 'read');

  const sentences = sources.length === 0
    ? [t('threatSources:notKnown')]
    : [
        ...(lookedAt.length > 0 ? [t('threatSources:lookedAtList', { sources: nameList(lookedAt) })] : []),
        ...reasons,
        ...(onlyBreeze && sure ? [t('threatSources:onlyBreeze')] : []),
      ];
  const title = filtered
    ? t('common:stateParts.noMatch.titleFor', { object: t('common:stateParts.objects.threats') })
    : sure ? t('threatSources:none') : t('threatSources:noneShown');

  return (
    <EmptyState
      title={title}
      intro={
        <p className="mx-auto mt-1 max-w-prose text-sm text-muted-foreground" data-testid="findings-empty-sources">
          {sentences.join(' ')}
        </p>
      }
      action={
        filtered ? (
          onClearFilters && (
            <button type="button" className={STATE_BUTTON} onClick={() => onClearFilters()} data-testid="findings-empty-clear">
              {t('common:stateParts.noMatch.clearFilters')}
            </button>
          )
        ) : onlyBreeze && canConnect ? (
          <a href="/integrations#security" className={STATE_BUTTON} data-testid="findings-empty-integrations">{t('threatSources:openIntegrations')}</a>
        ) : undefined
      }
      testId="findings-empty"
    />
  );
}
