/**
 * A panel under a button closes on a press beside it through `useClickOutside`
 * (`hooks/useClickOutside.ts`). A listener written by hand misses a press into a
 * page in a frame (Help), and the panel stays open beside it.
 *
 * This finds `mousedown` and `pointerdown` listeners on `document` or `window`.
 * Each file that has one stands below with the reason. Not seen: a listener whose
 * event name comes from a variable, and one on another element.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { listSourceFiles, stripComments, WEB_SRC } from './uiCoherenceGuard';

const TO_DO = 'to do: the same as useClickOutside';

const LISTENS: Record<string, string> = {
  'hooks/useClickOutside.ts': 'the shared part itself',

  // Not a panel: they follow where the person goes on.
  'components/auth/IdleWarningDialog.tsx': 'any press says that the person is there',
  'components/backup/useKeptFocus.ts': 'a press means that the focus is not given back',
  'components/shared/list/useListFocus.ts': 'a press means that the focus is not given back',
  'components/shared/record/useFocusAfterAction.ts': 'a press means that the focus is not given back',
  'components/shared/states/StateRegion.tsx': 'a press means that the focus is not given back',
  'lib/mainFocus.ts': 'a press takes the focus from the page as a whole',
  'components/tickets/TicketComposer.tsx': 'folds the composer on a phone, where Help covers the page',

  // Panels, in work elsewhere.
  'components/billing/quotes/QuoteActions.tsx': TO_DO,
  'components/billing/quotes/QuoteEditor.tsx': TO_DO,
  'components/billing/quotes/QuoteLineRows.tsx': TO_DO,
  'components/billing/shared/OrgCombobox.tsx': TO_DO,
  'components/onboarding/OnboardingTour.tsx': TO_DO,
};

const HANDMADE = /\b(?:document|window)\s*\.\s*addEventListener\(\s*['"`](?:mousedown|pointerdown)['"`]/;

it('finds a listener written by hand, and not one on an element or for another event', () => {
  expect(HANDMADE.test("document.addEventListener('mousedown', close)")).toBe(true);
  expect(HANDMADE.test('window.addEventListener(\n  "pointerdown", close, true)')).toBe(true);
  expect(HANDMADE.test("panel.addEventListener('mousedown', close)")).toBe(false);
  expect(HANDMADE.test("document.addEventListener('keydown', close)")).toBe(false);
});

it('a panel uses useClickOutside, or its file stands in the list with a reason', () => {
  const found = listSourceFiles().filter((file) => {
    const source = stripComments(readFileSync(join(WEB_SRC, file), 'utf8'));
    return HANDMADE.test(source) || file === 'hooks/useClickOutside.ts';
  });
  expect(found.filter((file) => !(file in LISTENS)), 'Use useClickOutside (hooks/useClickOutside.ts), or add the file to LISTENS with the reason.').toEqual([]);
  expect(Object.keys(LISTENS).filter((file) => !found.includes(file)), 'Remove these from LISTENS.').toEqual([]);
});
