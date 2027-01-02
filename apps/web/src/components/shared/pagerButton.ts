/** The look of a pager button that leads nowhere. */
export const PAGER_BUTTON_OFF = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

/**
 * Previous and Next of a pager that is not a `ListPager`. Never `disabled`: the
 * button that was pressed keeps the focus when it leads nowhere any more.
 */
export function pagerButton(off: boolean, press: () => void) {
  return {
    'aria-disabled': off || undefined,
    onClick: () => { if (!off) press(); },
  };
}
