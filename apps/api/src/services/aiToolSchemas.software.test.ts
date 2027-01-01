import { describe, expect, it } from 'vitest';
import { aiTools } from './aiTools';
import { toolInputSchemas, validateToolInput } from './aiToolSchemas';
import { softwareToolSchemas } from './aiToolSchemasSoftware';
import { createDeploymentSchema } from './softwareDeploymentOps';

/**
 * Full-control W12 (#6782): the W12 tool schemas. Pins what the W12 plan left
 * OUT ("Not built" + quorum QW3/QW5) so a later edit cannot quietly add it, and
 * keeps every Zod schema's keys and action enum equal to the registry's
 * `input_schema` (the model sees the registry; the validator enforces Zod).
 */
const W12 = Object.keys(softwareToolSchemas) as Array<keyof typeof softwareToolSchemas>;

function registryProps(name: string): Record<string, { enum?: unknown[] }> {
  return ((aiTools.get(name)!.definition.input_schema as { properties?: Record<string, { enum?: unknown[] }> }).properties) ?? {};
}

describe('W12 schemas (#6782)', () => {
  it('are the nine W12 tools, all merged into toolInputSchemas', () => {
    expect([...W12].sort()).toEqual([
      'bootstrap_homebrew', 'get_device_software', 'manage_custom_fields', 'manage_device_software', 'manage_fleet_findings',
      'manage_software_catalog', 'manage_software_deployments', 'manage_software_inventory', 'search_packages',
    ]);
    for (const name of W12) expect(toolInputSchemas[name]).toBe(softwareToolSchemas[name]);
  });

  it.each(W12)('%s: Zod keys === registry keys, and the action enums agree', (name) => {
    const shape = softwareToolSchemas[name].shape as Record<string, unknown>;
    expect(Object.keys(shape).sort()).toEqual(Object.keys(registryProps(name)).sort());
    const zodAction = (shape.action as { options?: readonly string[] } | undefined)?.options;
    expect(zodAction ? [...zodAction] : undefined).toEqual(registryProps(name).action?.enum);
    expect((aiTools.get(name)!.definition.input_schema as { additionalProperties?: boolean }).additionalProperties).toBe(false);
  });

  it('no download-url reader, no version upload, no install scripts in the catalog tool (plan "Not built", QW5)', () => {
    const shape = softwareToolSchemas.manage_software_catalog.shape;
    expect(shape.action.options).not.toEqual(expect.arrayContaining(['download_url']));
    for (const action of ['download_url', 'upload_version', 'delete_version']) expect(shape.action.options).not.toContain(action);
    for (const key of ['preInstallScript', 'postInstallScript', 's3Key']) expect(Object.keys(shape)).not.toContain(key);
  });

  it('a deployment targets named devices only: no groups, all, filter or sites; at most 100 (quorum QW3)', () => {
    const shape = softwareToolSchemas.manage_software_deployments.shape;
    for (const key of ['targetType', 'targetIds', 'targetFilter', 'groupIds']) expect(Object.keys(shape)).not.toContain(key);
    const deviceIds = shape.deviceIds;
    expect(deviceIds.safeParse(Array.from({ length: 100 }, () => '00000000-0000-4000-8000-000000000000')).success).toBe(true);
    expect(deviceIds.safeParse(Array.from({ length: 101 }, () => '00000000-0000-4000-8000-000000000000')).success).toBe(false);
    expect(shape.action.options).not.toContain('deploy');
  });

  // validateToolInput runs before a call is put to a person for approval.
  describe('a deployment for a later time names its schedule type', () => {
    const ID = '00000000-0000-4000-8000-000000000000';
    const create = { action: 'create', name: 'Package', softwareVersionId: ID, deviceIds: [ID] };
    const scheduledAt = '2030-01-01T00:00:00.000Z';

    it.each([
      ['maintenanceWindowId', { maintenanceWindowId: ID }],
      ['scheduledAt', { scheduledAt }],
    ])('refuses a create with %s and no scheduleType', (_field, extra) => {
      const result = validateToolInput('manage_software_deployments', { ...create, ...extra });
      expect(result).toMatchObject({ success: false, error: expect.stringContaining('scheduleType is required') });
    });

    it.each([
      ['no time and no window', {}],
      ['a window and its type', { scheduleType: 'maintenance', maintenanceWindowId: ID }],
      ['a time and its type', { scheduleType: 'scheduled', scheduledAt }],
    ])('accepts a create with %s', (_label, extra) => {
      expect(validateToolInput('manage_software_deployments', { ...create, ...extra })).toMatchObject({ success: true });
    });
  });

  // #15461: refused before a person is asked to approve it, in the words of the create itself.
  describe('a deployment in the maintenance window of each device', () => {
    const ID = '00000000-0000-4000-8000-000000000000';
    const create = { action: 'create', name: 'Package', softwareVersionId: ID, deviceIds: [ID], scheduleType: 'policy_window' };

    it('is accepted, and so are the preview and the filter of the results', () => {
      expect(validateToolInput('manage_software_deployments', create)).toMatchObject({ success: true });
      expect(validateToolInput('manage_software_deployments', { action: 'preview_windows', deviceIds: [ID] })).toMatchObject({ success: true });
      expect(validateToolInput('manage_software_deployments', { action: 'results', deploymentId: ID, waiting: true })).toMatchObject({ success: true });
    });

    it.each([['scheduledAt', '2030-01-01T00:00:00.000Z'], ['maintenanceWindowId', ID]])('refuses %s with the text of the create', (field, value) => {
      const own = createDeploymentSchema.safeParse({
        name: 'Package', softwareVersionId: ID, deploymentType: 'install', targetType: 'devices', targetIds: [ID], scheduleType: 'policy_window', [field]: value,
      });
      const text = own.error!.issues[0]!.message;
      expect(text).toBe(`${field} does not apply to policy_window deployments`);
      expect(validateToolInput('manage_software_deployments', { ...create, [field]: value })).toMatchObject({ success: false, error: expect.stringContaining(text) });
    });

    it('the definition for the model offers the same schedule types and actions as the schema', () => {
      const properties = registryProps('manage_software_deployments') as Record<string, { enum?: unknown[]; description?: string }>;
      const shape = softwareToolSchemas.manage_software_deployments.shape;
      expect(properties.scheduleType!.enum).toEqual(shape.scheduleType.unwrap().options);
      expect(properties.action!.enum).toEqual([...shape.action.options]);
      expect(properties.scheduleType!.description).toMatch(/preview_windows first.*tell the person how many/);
    });
  });

  it('fleet findings: no remediate action', () => {
    expect(softwareToolSchemas.manage_fleet_findings.shape.action.options).toEqual(['acknowledge', 'dismiss', 'reopen']);
  });

  it('rejects unknown keys (strict)', () => {
    expect(softwareToolSchemas.bootstrap_homebrew.safeParse({ deviceId: '00000000-0000-4000-8000-000000000000', installerUrl: 'x' }).success).toBe(false);
  });
});

describe('software rule keys on manage_software_policies (#7947)', () => {
  it('accepts permittedOnly and literalName on a rule', () => {
    const parsed = toolInputSchemas.manage_software_policies!.safeParse({
      action: 'update',
      policyId: '55555555-5555-4555-8555-555555555555',
      rules: { software: [{ name: 'Acme*', literalName: true, permittedOnly: true }] },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && (parsed.data as any).rules.software[0]).toMatchObject({ literalName: true, permittedOnly: true });
  });
});

describe('the rule lists of the two software policy tools', () => {
  const POLICY_ID = '00000000-0000-4000-8000-000000000000';
  it.each([
    ['manage_software_policy', (lists: unknown) => ({ action: 'update', policyId: POLICY_ID, ...(lists as object) })],
    ['manage_software_policies', (lists: unknown) => ({ action: 'update', policyId: POLICY_ID, rules: lists })],
  ])('%s takes approved and denied, with the rule shape of software', (tool, input) => {
    expect(validateToolInput(tool, input({ denied: [{ name: 'A', autoRemove: true }], approved: [] }))).toEqual({ success: true });
    expect(validateToolInput(tool, input({ denied: [{ vendor: 'A' }] })).success).toBe(false);
    expect(validateToolInput(tool, input({ approved: [{ vendor: 'A' }] })).success).toBe(false);
    // The handler would drop it, and read the list as cleared.
    expect(validateToolInput(tool, input({ denied: [{ name: ' ' }] })).success).toBe(false);
  });
});
