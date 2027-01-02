import { describe, expect, it } from 'vitest';

import { openApiSpec } from './openapi';

describe('POST /auth/register-partner', () => {
  it('documents the optional time zone of the sign-up', () => {
    const { schema } = openApiSpec.paths['/auth/register-partner'].post.requestBody.content['application/json'];
    expect(schema.properties).toHaveProperty('timezone', expect.objectContaining({ type: 'string' }));
    expect(schema.required).not.toContain('timezone');
  });
});
