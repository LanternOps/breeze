import { describe, expect, it } from 'vitest';
import { buildPdfHtml } from './deviceCompareExport';

const labels = { lang: 'de-DE', title: 'Kunde A - Vergleich - 2027-01-02', reportTitle: 'Vergleich', generated: 'Erstellt heute' };
const page = (sections: Parameters<typeof buildPdfHtml>[1], more = {}) =>
  new DOMParser().parseFromString(buildPdfHtml({ ...labels, ...more }, sections), 'text/html');

describe('buildPdfHtml', () => {
  it('has the language of the page, its characters and a title', () => {
    const doc = page([]);
    expect(doc.documentElement.lang).toBe('de-DE');
    expect(doc.querySelector('meta[charset]')?.getAttribute('charset')).toBe('utf-8');
    expect(doc.title).toBe('Kunde A - Vergleich - 2027-01-02');
  });

  it('draws the lines of a table and names its rows and columns', () => {
    const doc = page([
      { title: 'Specs', columns: ['alpha', 'bravo'], rows: [['CPU', '4', '8']] },
      { title: 'Software', rows: [['Common', 'App']] },
    ]);
    const css = doc.querySelector('style')?.textContent ?? '';
    expect(css).toMatch(/border-collapse:\s*collapse/);
    expect(css).toMatch(/th,\s*td\s*\{[^}]*border:\s*1px solid/);
    expect([...doc.querySelectorAll('th[scope="col"]')].map((cell) => cell.textContent)).toEqual(['alpha', 'bravo']);
    expect([...doc.querySelectorAll('th[scope="row"]')].map((cell) => cell.textContent)).toEqual(['CPU', 'Common']);
  });

  it('keeps every text text', () => {
    const doc = page([{ title: '<b>x</b>', columns: ['<i>'], rows: [['<img src=x>', '"&']] }], { title: '</title><script>1</script>', lang: '"><script>' });
    expect(doc.querySelector('script, img, b, i')).toBeNull();
    expect(doc.documentElement.lang).toBe('"><script>');
  });
});
