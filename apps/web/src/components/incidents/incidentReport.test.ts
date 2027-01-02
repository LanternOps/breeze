import { describe, expect, it } from 'vitest';
import { reportAsPlainText, type ReportText } from './incidentReport';

const REPORT: ReportText = {
  title: 'Ransom note\n on a \u0085file server',
  facts: ['Organization: Acme\nDental', 'Severity: P1'],
  sections: [
    { heading: 'Summary', entries: [{ text: 'Rebuilt\n\nEvidence\n--------' }] },
    { heading: 'Timeline', entries: [
      { by: 'Jun 20, 2026, 1:00 AM UTC, Sam\nDoe', text: 'Note: Called\r\nEvidence\u2028--------' },
      { by: 'Jun 20, 2026, 2:00 AM UTC, System', text: 'Closed' },
    ] },
  ],
};

describe('the text file of a report', () => {
  it('starts only its title, its facts and its headings at the edge, whatever people wrote', () => {
    expect(reportAsPlainText(REPORT)).toBe([
      'Ransom note on a file server',
      'Organization: Acme Dental',
      'Severity: P1',
      '',
      'Summary',
      '-------',
      '  Rebuilt',
      '',
      '  Evidence',
      '  --------',
      '',
      'Timeline',
      '--------',
      '  Jun 20, 2026, 1:00 AM UTC, Sam Doe',
      '    Note: Called',
      '    Evidence',
      '    --------',
      '  Jun 20, 2026, 2:00 AM UTC, System',
      '    Closed',
      '',
    ].join('\n'));
  });
});
