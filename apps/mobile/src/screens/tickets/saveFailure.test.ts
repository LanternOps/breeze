import { describe, expect, it } from 'vitest';

import { FetchTimeoutError } from '../../services/fetchWithTimeout';
import { newTicketFailureCopy as copy, saveFailure } from './saveFailure';

const apiError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

describe('saveFailure', () => {
  it('after the time limit says that it may be saved, never "try again"', () => {
    expect(saveFailure(new FetchTimeoutError('x', 15000), copy, true)).toEqual({
      maybeSaved: true,
      text: 'It may already be saved. Check the list before you try again.',
    });
  });

  it('treats a lost connection and a gateway that gave up the same way', () => {
    expect(saveFailure(new TypeError('Network request failed'), copy, true).maybeSaved).toBe(true);
    expect(saveFailure(apiError(504, 'Gateway Timeout'), copy, true).maybeSaved).toBe(true);
  });

  it("shows the server's own sentence for a refusal", () => {
    expect(saveFailure(apiError(403, 'Organization not found or access denied'), copy, true)).toEqual({
      maybeSaved: false,
      text: 'Organization not found or access denied',
    });
    expect(saveFailure(apiError(500, 'An error occurred'), copy, true).text).toBe(copy.refused);
  });

  it('knows that nothing left the phone without a connection', () => {
    expect(saveFailure(new TypeError('Network request failed'), copy, false)).toEqual({
      maybeSaved: false,
      text: copy.offline,
    });
    expect(saveFailure(new FetchTimeoutError('x', 15000), copy, false).maybeSaved).toBe(true);
  });
});
