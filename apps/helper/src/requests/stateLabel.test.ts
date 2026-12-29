import { describe, expect, it } from 'vitest';

import { translate } from '../i18n';
import { stateLabelKey } from './stateLabel';

describe('stateLabel', () => {
  it('maps the server state to Open, Waiting on you and Done', () => {
    expect(translate(stateLabelKey('open'), 'en')).toBe('Open');
    expect(translate(stateLabelKey('waiting'), 'en')).toBe('Waiting on you');
    expect(translate(stateLabelKey('done'), 'en')).toBe('Done');
  });

  it('reads an unknown state as Open', () => {
    expect(translate(stateLabelKey('closed' as never), 'en')).toBe('Open');
  });
});
