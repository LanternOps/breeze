import { useTranslation } from 'react-i18next';

/** How many titles a question draws; the rest are a number. */
const SHOWN = 5;

/** The patches a bulk question is about: ticked ones can be on another page, so the question names them. */
export function PatchTitles({ titles, lost }: {
  titles: readonly string[];
  /** How many ticks are gone, because their patch was decided or removed since. */
  lost: number;
}) {
  const { t } = useTranslation('patches');
  return (
    <>
    <ul data-testid="patch-bulk-titles" className="mt-3 list-disc space-y-1 pl-5 text-sm">
      {titles.slice(0, SHOWN).map((title, index) => (
        // Nothing of an entry is sure to be its own.
        <li key={index} className="break-words">{title}</li>
      ))}
      {titles.length > SHOWN && (
        <li className="text-muted-foreground">{t('patchList.bulkTitles.more', { count: titles.length - SHOWN })}</li>
      )}
    </ul>
    {lost > 0 && <p data-testid="patch-bulk-lost" className="mt-3 text-sm font-medium">{t('patchList.ticksLost.line', { count: lost })}</p>}
    </>
  );
}
