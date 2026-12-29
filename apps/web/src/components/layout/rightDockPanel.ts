/**
 * Geometry of the single right dock frame in DockShell.tsx, which hosts
 * Breeze AI and Help.
 *
 * The frame starts below the app header (`Header.tsx`, `h-16`). Starting at
 * `top-0` covered the right end of the header, so clicks on the bell, theme
 * and account menu landed on the panel (#10107). `top-16` must track the header's
 * height; `Header.test.tsx` pins `h-16` for that reason.
 *
 * `max-w-full` keeps the 400px panel inside a phone-width viewport instead of
 * pushing its left edge (title, back button) off-screen.
 */
export const RIGHT_DOCK_PANEL_CLASS =
  'fixed right-0 top-16 bottom-0 z-40 flex w-[400px] max-w-full flex-col border-l bg-card transition-transform duration-300';

/**
 * Below `lg` the dock dims the page behind it. Clicking there closes the
 * active tool. The scrim starts below the header too, so the header stays usable.
 */
export const RIGHT_DOCK_BACKDROP_CLASS = 'fixed inset-x-0 top-16 bottom-0 z-30 bg-black/30 lg:hidden';
