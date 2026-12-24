import { describe, expect, it } from 'vitest';
import { i18n } from '@/lib/i18n';
import { describeCron } from './describeCron';

const t = i18n.getFixedT('en', 'scripts');

describe('describeCron', () => {
  it.each([
    ['0 * * * *', 'Every hour at minute 0'],
    ['*/5 * * * *', 'Every 5 minutes'],
    ['*/10 * * * *', 'Every 10 minutes'],
    ['* * * * *', 'Every minute'],
    ['15 * * * *', 'Every hour at minute 15'],
    ['0 0 * * *', 'Every day at midnight'],
    ['  0 9 * * 1-5 ', 'Weekdays at 9:00 AM'],
    ['0 0 1 * *', 'First day of every month at midnight'],
    ['15 6 * * *', 'daily 06:15'],
  ])('%s: %s', (cron, words) => {
    expect(describeCron(cron, t)).toBe(words);
  });

  // Words that leave a part out would be wrong, so there are none.
  it.each(['*/5 * * * 1-5', '15 * 1 * *', '* * * 6 *', '*/45 * * * *', '0,30 * * * *', '0 9 * * 2', '99 9 * * *', 'nonsense', ''])(
    'has no words for "%s"', (cron) => {
      expect(describeCron(cron, t)).toBeNull();
    },
  );
});
