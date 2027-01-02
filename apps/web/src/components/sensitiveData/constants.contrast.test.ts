import { describe, it } from 'vitest';
import { expectReadable, QUEUE_BASES } from '../../testUtils/themeContrast';
import { DATA_TYPE_COLORS, RISK_COLORS, SCAN_STATUS_COLORS, STATUS_COLORS } from './constants';

/** Every chip of the page, in the light and the dark theme: at least 4.5. */
describe.each(Object.entries({ DATA_TYPE_COLORS, RISK_COLORS, STATUS_COLORS, SCAN_STATUS_COLORS }))('%s', (_, colors) => {
  it.each(Object.entries(colors))('%s', (name, classes) => expectReadable(name, classes, [], QUEUE_BASES));
});
