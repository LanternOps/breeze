import { describe, expect, it } from 'vitest';
import type { PolicyWindowCounts } from '@breeze/shared';
import { openApiSpec } from './openapi';
import { createDeploymentSchema } from './services/softwareDeploymentOps';
import { retryDeploymentSchema } from './services/softwareDeploymentLifecycle';
import type { PolicyWindowResultFields } from './services/softwareDeploymentQueries';

const paths = openApiSpec.paths as Record<string, any>;
const json = (holder: any) => holder.content['application/json'].schema;
const create = paths['/software/deployments']?.post;

describe('software deployments that wait for a window, in the OpenAPI document', () => {
  it('the create takes the fields and the schedule types of the route, and says what is deprecated', () => {
    const { properties, required } = json(create.requestBody);
    expect(Object.keys(properties).sort()).toEqual(Object.keys(createDeploymentSchema.shape).sort());
    expect(required.sort()).toEqual(['deploymentType', 'name', 'scheduleType', 'targetType']);
    expect(properties.scheduleType.enum).toEqual(createDeploymentSchema.shape.scheduleType.options);
    expect(properties.maintenanceWindowId.description).toMatch(/stays accepted and is deprecated/);
    expect(properties.maintenanceWindowId.deprecated).toBe(true);
  });

  it('the create answers with the counts, or with 409 while the servers are updated', () => {
    const counts: Record<keyof PolicyWindowCounts, true> = {
      devices: true, withWindow: true, openNow: true, withoutWindow: true, suppressPatching: true, nextOpening: true, lastDeviceOpening: true,
    };
    expect(Object.keys(json(create.responses['201']).properties.windows.properties)).toEqual(Object.keys(counts));
    expect(json(create.responses['409']).properties.code.enum).toEqual(['SERVERS_UPDATING']);
  });

  it('the results name each field, and what null means', () => {
    const fields: Record<keyof PolicyWindowResultFields, 'null' | 'never null'> = {
      waiting: 'never null', windowOpensAt: 'null', windowClosesAt: 'null', windowTimezone: 'null', waitUntil: 'never null',
      windowReason: 'null', missedWindow: 'never null', cancelRequested: 'never null',
    };
    const { get } = paths['/software/deployments/{id}/results'];
    const row = json(get.responses['200']).properties.data.items.properties;
    for (const [name, kind] of Object.entries(fields)) {
      expect(row[name], name).toBeDefined();
      expect(row[name].description, name).toMatch(/\S/);
      if (kind === 'null') {
        expect(row[name].nullable, name).toBe(true);
        expect(row[name].description, name).toMatch(/null/i);
      } else expect(row[name].nullable, name).toBeUndefined();
    }
    expect(get.parameters.map((parameter: any) => parameter.name ?? parameter.$ref)).toEqual(
      ['#/components/parameters/idParam', 'status', 'waiting', 'limit', 'offset', 'orgId'],
    );
  });

  it('cancel and retry name their numbers and the limit', () => {
    expect(Object.keys(json(paths['/software/deployments/{id}/cancel'].post.responses['200']).properties))
      .toEqual(['data', 'cancelledQueuedCommands', 'cancelledWaiting', 'cancelledQueued', 'alreadyHandedOver']);
    const retry = paths['/software/deployments/{id}/retry'].post;
    const { maxItems } = json(retry.requestBody).properties.deviceIds;
    const ids = (length: number) => ({ deviceIds: Array.from({ length }, () => '22222222-2222-4222-8222-222222222222') });
    expect([maxItems, maxItems + 1].map((length) => retryDeploymentSchema.safeParse(ids(length)).success)).toEqual([true, false]);
    expect(Object.keys(json(retry.responses['200']).properties)).toEqual(['retriedDeviceIds', 'skippedDeviceIds']);
  });
});
