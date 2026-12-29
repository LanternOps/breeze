import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TriggerSummaries, TriggerSummary } from './TriggerSummary';

describe('TriggerSummary', () => {
  it.each([
    ['0 9 * * 1-5', 'Schedule: Weekdays at 9:00 AM (Europe/Berlin)'],
    ['30 2 * * *', 'Schedule: daily 02:30 (Europe/Berlin)'],
    ['30 2 ? * Mon', 'Schedule: Weekly on Monday at 02:30 (Europe/Berlin)'],
    ['0 9,17 * * 1,3', 'Schedule: Every Monday and Wednesday at 09:00 and 17:00 (Europe/Berlin)'],
    // Not one of the patterns the helper knows: shown as it is.
    ['0 9 1-7 * 2', 'Schedule: 0 9 1-7 * 2 (Europe/Berlin)'],
  ])('a schedule %s reads "%s"', (cron, text) => {
    const { container } = render(<TriggerSummary trigger={{ type: 'schedule', cron, timezone: 'Europe/Berlin' }} />);
    expect(container.textContent).toBe(text);
  });

  it('a webhook trigger names its authentication mode (W05 #5220)', () => {
    const { container } = render(<TriggerSummary trigger={{ type: 'webhook', auth: 'token' }} />);
    expect(container.textContent).toBe('Webhook: Secret in a header');
  });

  it('a webhook trigger without an explicit mode is signed (the default)', () => {
    const { container } = render(<TriggerSummary trigger={{ type: 'webhook' } as never} />);
    expect(container.textContent).toBe('Webhook: Signed request (HMAC-SHA256)');
  });

  it('says that this version does not know the start, and keeps the lines beside it', () => {
    const definition = {
      version: 2, name: 'n', quietPeriodMinutes: 60, inputs: [], steps: [],
      triggers: [
        { id: '11111111-1111-4111-8111-000000000001', kind: 'schedule', cron: '30 2 * * *', timezone: 'Europe/Berlin' },
        { id: '11111111-1111-4111-8111-000000000002', kind: 'once', at: '2027-01-14T22:00', timezone: 'Europe/Paris' },
        { id: '11111111-1111-4111-8111-000000000003', kind: 'webhook', auth: 'token' },
      ],
    };
    const { container } = render(<TriggerSummaries definition={definition as never} />);
    expect([...container.children].map((line) => line.textContent)).toEqual([
      'Schedule: daily 02:30 (Europe/Berlin)',
      'A start this version does not know',
      'Webhook: Secret in a header',
    ]);
  });
});
