import { describe, it } from 'vitest';
import { expectReadable, QUEUE_BASES } from '../testUtils/themeContrast';
import { STATUS_BADGE } from './postureCategories';

describe('the status of a detected product can be read in both themes', () => {
  it.each(Object.entries(STATUS_BADGE))('%s', (status, classes) => expectReadable(status, classes, [], QUEUE_BASES));
});
