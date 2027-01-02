import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { focusMain, focusMainAfterPageChange, MAIN_ID } from '../../lib/mainFocus';
import { keepMainPlace } from '../../lib/mainPlace';

/**
 * The first control of every page with the frame: past the menu and the header
 * to the content. Seen only while it has the focus. One per session (it stays
 * through a change of page), so it also looks after the focus then, and
 * after the place on the page.
 */
export default function SkipLink() {
  const { t } = useTranslation('common');
  useEffect(focusMainAfterPageChange, []);
  // Not ended with this link: a page without the frame has none, and Back from it has a place to find.
  useEffect(() => { keepMainPlace(); }, []);
  return (
    // bare-hash-anchor-exempt: its own click moves the focus and leaves the hash alone
    <a
      href={`#${MAIN_ID}`}
      onClick={(event) => {
        // The hash holds the page's tab and filters.
        event.preventDefault();
        focusMain();
      }}
      data-testid="skip-to-content"
      className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-70 focus:rounded-md focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:shadow-lg"
    >
      {t('layout.skipToContent')}
    </a>
  );
}
