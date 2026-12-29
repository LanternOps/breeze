import { describe, expect, it, vi } from 'vitest';
import { ERROR_CODES } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

import { networkAssetSearch } from './search';

describe('networkAssetSearch', () => {
  it('refuses a search', () => {
    expect(() => networkAssetSearch('core')).toThrow(expect.objectContaining({
      status: 400, errorCode: ERROR_CODES.INVALID_LIST_QUERY, message: expect.stringContaining('search'),
    }));
  });
});
