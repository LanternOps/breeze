import { describe, expect, it } from 'vitest';
import { openApiSpec } from './openapi';
import { NATIVE_AUTH_BINDING_HEADER } from './services/authBrowserTransition';

describe('OpenAPI: sign-out of the phone app', () => {
  const operation = openApiSpec.paths['/auth/native/logout'].post;

  it('names the header that the route requires', () => {
    expect(operation.parameters).toEqual([
      expect.objectContaining({ name: NATIVE_AUTH_BINDING_HEADER, in: 'header', required: true }),
    ]);
  });

  it('says what else ends on the phone', () => {
    expect(operation.description).toContain('older sessions of the same user on the same phone');
    expect(operation.description).toContain('push notifications');
  });
});
