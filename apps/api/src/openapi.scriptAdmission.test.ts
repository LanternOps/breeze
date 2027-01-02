import { describe, expect, it } from 'vitest';

import { SCRIPT_RUN_MAX_GROUPS } from '@breeze/shared';
import { openApiSpec } from './openapi';

describe('script admission OpenAPI contract', () => {
  it('documents the exact canonical 201 response instead of terminal success', () => {
    const response = openApiSpec.paths['/scripts/{id}/execute'].post.responses['201'];
    expect(response.description).toBe('Per-target queue admission result');
    expect(response.content['application/json'].schema).toEqual({
      $ref: '#/components/schemas/ScriptAdmissionResult',
    });

    expect(openApiSpec.components.schemas.ScriptAdmissionResult).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['requestId', 'status', 'targets'],
      properties: {
        requestId: { type: 'string', format: 'uuid' },
        status: { type: 'string', enum: ['queued', 'partially_queued', 'rejected'] },
        targets: {
          type: 'array',
          items: { $ref: '#/components/schemas/ScriptAdmissionTarget' },
        },
      },
    });
  });

  it('documents a run on device groups: the target, its preview and the confirmed number', () => {
    const { requestBody, responses } = openApiSpec.paths['/scripts/{id}/execute'].post;
    const schema = requestBody.content['application/json'].schema;
    expect(schema.oneOf).toEqual([{ required: ['deviceIds'] }, { required: ['target'] }]);
    expect(schema.properties.target).toEqual({ $ref: '#/components/schemas/ScriptRunGroupTarget' });
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(['confirmedCount', 'previewDigest']));
    expect(responses['409'].description).toContain('GROUP_TARGET_CHANGED');

    expect(openApiSpec.components.schemas.ScriptRunGroupTarget.properties.groupIds.maxItems).toBe(SCRIPT_RUN_MAX_GROUPS);
    const preview = openApiSpec.paths['/scripts/group-target/preview'].post;
    expect(preview.operationId).toBe('previewScriptGroupTarget');
    expect(preview.responses['400'].description).toContain('PARTNER_GROUP_TARGET_UNSUPPORTED');
    expect(preview.responses['403'].description).toContain('PARTNER_GROUP_TARGET_UNSUPPORTED');
    expect(preview.responses['404'].description).toContain('GROUP_NOT_FOUND');
  });
});
