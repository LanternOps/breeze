import { describe, expect, it } from 'vitest';
import type { PolicyWindowCounts } from '@breeze/shared';
import { openApiSpec } from './openapi';
import { createDeploymentSchema } from './services/softwareDeploymentOps';

const path = (openApiSpec.paths as Record<string, any>)['/software/deployments/window-preview'];

describe('window preview OpenAPI contract', () => {
  it('takes the target fields of a create', () => {
    const { required, properties } = path.post.requestBody.content['application/json'].schema;
    expect(required).toEqual(['targetType']);
    expect(Object.keys(properties)).toEqual(['targetType', 'targetIds', 'targetFilter']);
    expect(properties.targetType.enum).toEqual(createDeploymentSchema.shape.targetType.options);
  });

  it('names every count, and that it can refuse the caller', () => {
    const counts: Record<keyof PolicyWindowCounts, true> = {
      devices: true, withWindow: true, openNow: true, withoutWindow: true, suppressPatching: true, nextOpening: true, lastDeviceOpening: true,
    };
    const schema = path.post.responses['200'].content['application/json'].schema.properties.organizations.items.properties.counts;
    expect(Object.keys(schema.properties)).toEqual(Object.keys(counts));
    expect(schema.required).toEqual(Object.keys(counts));
    expect(path.post.responses).toHaveProperty('403');
  });
});
