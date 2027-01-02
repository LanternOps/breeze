import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';

/**
 * True while the browser prints. For what is drawn as wide as it was measured on
 * the screen, such as a chart: nothing measures it again for the sheet.
 */
export function usePrinting(): boolean {
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    // flushSync: the browser takes its picture of the page as soon as the event returns.
    const start = () => flushSync(() => setPrinting(true));
    const end = () => flushSync(() => setPrinting(false));
    window.addEventListener('beforeprint', start);
    window.addEventListener('afterprint', end);
    return () => {
      window.removeEventListener('beforeprint', start);
      window.removeEventListener('afterprint', end);
    };
  }, []);
  return printing;
}

/** What a card leaves for a chart on a sheet of A4 or Letter with the usual margins, in CSS pixels. */
const SHEET_CHART_WIDTH = 620;

/** The width of a chart in a card: that of the card, and that of a sheet while the browser prints. */
export const useChartWidth = (): number | `${number}%` => (usePrinting() ? SHEET_CHART_WIDTH : '100%');
