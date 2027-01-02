import type { JSX, ReactNode } from 'react';
import { SearchX } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { claimSamePageHashClick } from '../../../lib/samePageHashClick';
import { STATE_BUTTON } from './stateButton';

export interface NotFoundStateProps {
  /** The kind of record, in the singular and already translated ("site"). */
  object: string;
  /** The list the record belongs to. */
  homeHref: string;
  /** Names that list ("Back to sites"). Defaults to "Go to the list". */
  homeLabel?: string;
  /** What the page knows about the record (archived, merged), in place of the general sentence. */
  detail?: ReactNode;
  testId?: string;
}

/** The server answered 404 for a record. No retry: it would answer 404 again. */
export function NotFoundState({ object, homeHref, homeLabel, detail, testId = 'not-found-state' }: NotFoundStateProps): JSX.Element {
  const { t } = useTranslation('common');
  return (
    <div role="alert" className="rounded-lg border border-border bg-muted/30 p-8 text-center" data-testid={testId}>
      <SearchX className="mx-auto h-10 w-10 text-muted-foreground" aria-hidden="true" />
      <h2 className="mt-4 text-base font-semibold">{t('stateParts.notFound.title', { object })}</h2>
      <div className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
        {detail ?? <p>{t('stateParts.notFound.description')}</p>}
      </div>
      <a href={homeHref} onClick={(event) => claimSamePageHashClick(event)} className={`${STATE_BUTTON} mt-4`} data-testid={`${testId}-home`}>
        {homeLabel ?? t('stateParts.notFound.home')}
      </a>
    </div>
  );
}
