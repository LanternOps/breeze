import { describe, expect, it } from 'vitest';
import type { PolicyWindowCounts } from '@breeze/shared';
import { openApiSpec } from './openapi';
import { listQuerySchema } from './routes/softwareDeploymentRequests';
import { MAX_FLEET_DEPLOYMENT_GROUPS, fleetDeploymentPreviewSchema, fleetDeploymentRequestSchema } from './services/fleetDeploymentTargets';
import { SOFTWARE_DEPLOYMENT_AGGREGATE_STATUSES } from './services/softwareDeploymentQueries';

const paths = openApiSpec.paths as Record<string, any>;
const BASE = '/software/deployment-requests';
const json = (holder: any) => holder.content['application/json'].schema;
const COUNTS: Record<keyof PolicyWindowCounts, true> = {
  devices: true, withWindow: true, openNow: true, withoutWindow: true, suppressPatching: true, nextOpening: true, lastDeviceOpening: true,
};

describe('deployment requests for several organizations, in the OpenAPI document', () => {
  it('the create and the preview take the fields of the routes, and policy_window', () => {
    for (const [path, schema] of [[BASE, fleetDeploymentRequestSchema], [`${BASE}/preview`, fleetDeploymentPreviewSchema]] as const) {
      const { properties, required } = json(paths[path].post.requestBody);
      expect(Object.keys(properties).sort(), path).toEqual(Object.keys(schema.shape).sort());
      const needed = Object.entries(schema.shape).filter(([, field]) => !(field as { isOptional: () => boolean }).isOptional()).map(([name]) => name);
      expect([...required].sort(), path).toEqual(needed.sort());
      // `maintenance` is read only to be refused.
      expect(properties.scheduleType.enum, path).toEqual(['immediate', 'scheduled', 'policy_window']);
      expect(properties.partnerGroupIds.maxItems, path).toBe(MAX_FLEET_DEPLOYMENT_GROUPS);
    }
  });

  it('the preview and the create name the counts, and the create its refusals', () => {
    const preview = json(paths[`${BASE}/preview`].post.responses['200']).properties;
    const create = paths[BASE].post;
    for (const windows of [preview.windows, preview.organizations.items.properties.windows, json(create.responses['201']).properties.organizations.items.properties.windows]) {
      expect(Object.keys(windows.properties)).toEqual(Object.keys(COUNTS));
      expect(windows.description).toMatch(/For `policy_window` only/);
    }
    expect(preview).toHaveProperty('asOf');
    expect(json(create.responses['201']).properties.organizations.items.properties.outcome.enum).toEqual(['created', 'existing', 'failed', 'not_created']);
    expect(json(create.responses['409']).properties.code.enum).toEqual(['SERVERS_UPDATING', 'DEPLOYMENT_REQUEST_ID_REUSED', 'DEPLOYMENT_REQUEST_IN_PROGRESS']);
    expect(json(create.responses['200']).properties.code.enum).toEqual(['FLEET_DEPLOYMENT_NOT_CREATED']);
  });

  it('the list names the page size of the route', () => {
    const limit = paths[BASE].get.parameters.find((param: any) => param.name === 'limit');
    expect(limit.schema).toMatchObject({ default: listQuerySchema.parse({}).limit, maximum: 100 });
  });

  it('the reads say how many devices wait', () => {
    const row = json(paths[BASE].get.responses['200']).properties.data.items.properties;
    expect(row.status.enum).toEqual([...SOFTWARE_DEPLOYMENT_AGGREGATE_STATUSES]);
    const one = json(paths[`${BASE}/{requestId}`].get.responses['200']).properties.organizations.items.properties.deployments.items.properties;
    for (const counts of [row.counts, one.counts]) expect(counts.properties).toHaveProperty('waiting');
  });
});
