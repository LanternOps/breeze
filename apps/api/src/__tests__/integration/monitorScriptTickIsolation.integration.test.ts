/**
 * One script-monitor tick serves every customer in one transaction. Each
 * monitor is on its own in it, and each device of a monitor: a check that
 * cannot be sent, for whatever reason, costs nobody else a turn.
 *
 * Two organizations of two partners, on real Postgres.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../db';
import { monitorDefinitions, scripts, tenantVariables } from '../../db/schema';
import { processScriptMonitorTick } from '../../jobs/monitorScriptWorker';
import { encryptTenantVariableValue } from '../../services/tenantVariables';
import { alertDevice, alertMonitor, alertPolicy, alertTenant, orgOwned, partnerOwned, type AlertTenant, type PolicyOwner } from './alertEvaluationFixtures';
import { clearStatementFaults, failStatementsOn, failWritesOn } from './caughtQueryFaults';
import { setOnline } from './policyWinnerFleet';
import { sys } from './policySetFixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type ProbeScript = Pick<typeof scripts.$inferInsert, 'content' | 'parameters'>;

const PLAIN: ProbeScript = { content: 'exit 0' };
const VARIABLE_IN_TEXT: ProbeScript = { content: 'Test-Url {{var.repo_url}}' };
const BOUND_PARAMETER: ProbeScript = {
  content: 'Test-Url $env:BREEZE_PARAM_URL',
  parameters: [{ name: 'url', type: 'string', required: true, source: 'tenantVariable', variableKey: 'repo_url' }],
};

async function scriptMonitor(owner: PolicyOwner, script: ProbeScript): Promise<string> {
  const [row] = await getTestDb().insert(scripts).values({
    ...owner, name: `probe-${randomUUID().slice(0, 8)}`, osTypes: ['windows'], language: 'powershell', ...script,
  }).returning({ id: scripts.id });
  const monitorId = await alertMonitor(owner, 'runsScript');
  await getTestDb().update(monitorDefinitions).set({
    condition: { scriptId: row!.id, intervalMinutes: 5, timeoutSeconds: 60, breachOnNonZeroExit: true },
  }).where(eq(monitorDefinitions.id, monitorId));
  return monitorId;
}

async function setVariable(owner: PolicyOwner, value: string, key = 'repo_url'): Promise<void> {
  const id = randomUUID();
  await sys(() => db.insert(tenantVariables).values({ ...owner, id, key, value: encryptTenantVariableValue(id, value) }));
}

interface Customer { tenant: AlertTenant; device: string; monitorId: string }

/** An organization with one online device and one monitor of its own. */
async function customer(script: ProbeScript): Promise<Customer> {
  const tenant = await alertTenant();
  const device = await alertDevice(tenant);
  await setOnline([device]);
  const monitorId = await scriptMonitor(orgOwned(tenant), script);
  await alertPolicy(orgOwned(tenant), { monitors: { attach: [{ monitorId }] }, assignments: [{ level: 'organization', targetId: tenant.orgId }] });
  return { tenant, device, monitorId };
}

/** The checks sent so far, each with what its command carries. */
async function sent(): Promise<Array<{ monitor_id: string; device_id: string; content: string; url: string | null }>> {
  return Array.from(await getTestDb().execute<{ monitor_id: string; device_id: string; content: string; url: string | null }>(sql`
    SELECT e.monitor_id, e.device_id, c.payload->>'content' AS content, c.payload->'parameters'->>'url' AS url
    FROM script_executions e JOIN device_commands c ON c.payload->>'executionId' = e.id::text
    WHERE e.monitor_id IS NOT NULL
  `));
}
const sentBy = async (monitorId: string) => (await sent()).filter((check) => check.monitor_id === monitorId);

let errorLog: ReturnType<typeof vi.spyOn>;
beforeEach(() => { errorLog = vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(async () => {
  errorLog.mockRestore();
  await clearStatementFaults();
});

describe('a monitor whose script reads a tenant variable', () => {
  describe.each([
    ['in its text', VARIABLE_IN_TEXT],
    ['through a parameter', BOUND_PARAMETER],
  ])('%s', (_name, script) => {
    runDb.each(['before', 'after'] as const)('is sent with the value, %s the monitor of another partner', async (position) => {
      const first = await customer(position === 'before' ? script : PLAIN);
      const second = await customer(position === 'before' ? PLAIN : script);
      const reader = position === 'before' ? first : second;
      const plain = position === 'before' ? second : first;
      await setVariable(orgOwned(reader.tenant), 'https://one.example');

      expect(await processScriptMonitorTick()).toMatchObject({ dispatched: 2, skipped: 0, errors: 0 });

      expect(await sentBy(plain.monitorId)).toHaveLength(1);
      const [check] = await sentBy(reader.monitorId);
      expect(script === BOUND_PARAMETER ? check!.url : check!.content).toContain('https://one.example');
    });
  });

  runDb('gets the value of its own organization, and the partner\'s where that has none', async () => {
    const tenant = await alertTenant();
    const other = await alertTenant();
    const own = await alertDevice(tenant);
    // A second organization of the same partner, without a value of its own.
    const [org] = Array.from(await getTestDb().execute<{ id: string }>(sql`
      UPDATE organizations SET partner_id = ${tenant.partnerId}::uuid WHERE id = ${other.orgId}::uuid RETURNING id
    `));
    const inherited = await alertDevice({ ...other, partnerId: tenant.partnerId });
    await setOnline([own, inherited]);
    const monitorId = await scriptMonitor(partnerOwned(tenant), BOUND_PARAMETER);
    await alertPolicy(partnerOwned(tenant), { monitors: { attach: [{ monitorId }] }, assignments: [{ level: 'partner', targetId: tenant.partnerId }] });
    await setVariable(partnerOwned(tenant), 'https://partner.example');
    await setVariable(orgOwned(tenant), 'https://own.example');
    expect(org).toBeDefined();

    expect(await processScriptMonitorTick()).toMatchObject({ dispatched: 2, errors: 0 });

    expect(Object.fromEntries((await sent()).map((check) => [check.device_id, check.url]))).toEqual({
      [own]: 'https://own.example', [inherited]: 'https://partner.example',
    });
  });

  runDb.each([
    ['a value that is not set, in the text', VARIABLE_IN_TEXT, false],
    ['a value that is not set, for a parameter', BOUND_PARAMETER, false],
    ['a value that cannot be read', BOUND_PARAMETER, true],
  ])('is refused for a device with %s, and no error', async (_name, script, unreadable) => {
    const reader = await customer(script);
    const plain = await customer(PLAIN);
    if (unreadable) {
      await setVariable(orgOwned(reader.tenant), 'https://one.example');
      await getTestDb().execute(sql`UPDATE tenant_variables SET value = 'enc:v1:broken' WHERE org_id = ${reader.tenant.orgId}::uuid`);
    }

    expect(await processScriptMonitorTick()).toMatchObject({ dispatched: 1, skipped: 1, errors: 0 });
    expect(await processScriptMonitorTick()).toMatchObject({ dispatched: 0, errors: 0 });

    expect(await sentBy(reader.monitorId)).toEqual([]);
    expect(await sentBy(plain.monitorId)).toHaveLength(1);
    // Two ticks, one line about the variable; a value that is not set is the customer's to add.
    expect(errorLog.mock.calls.map((call: unknown[]) => call[0])).toEqual(unreadable ? ['[monitorScriptWorker] a variable cannot be read'] : []);
  });
});

describe('a check that fails', () => {
  /** The devices with a stored execution and command, sorted. */
  async function storedOn(monitorId: string): Promise<string[]> {
    const rows = await getTestDb().execute<{ device_id: string; command_id: string | null }>(sql`
      SELECT e.device_id, c.id AS command_id FROM script_executions e LEFT JOIN device_commands c ON c.payload->>'executionId' = e.id::text
      WHERE e.monitor_id = ${monitorId}::uuid
    `);
    expect(rows.filter((row) => row.command_id === null)).toEqual([]);
    return rows.map((row) => row.device_id).sort();
  }

  /** The audit entry of a command is written beside the tick: waits for those of the stored ones, then names the ones without a command. */
  async function auditedWithoutCommand(): Promise<string[]> {
    const entries = () => getTestDb().execute<{ audited: string | null; stored: string | null }>(sql`
      SELECT a.details->>'commandId' AS audited, c.id AS stored
      FROM (SELECT * FROM audit_logs WHERE action = 'agent.command.script' AND result = 'dispatched') a
      FULL JOIN (SELECT * FROM device_commands WHERE type = 'script') c ON c.id::text = a.details->>'commandId'
    `);
    await vi.waitFor(async () => expect((await entries()).filter((row) => row.audited === null)).toEqual([]), { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 250));
    return (await entries()).filter((row) => row.stored === null).map((row) => row.audited!);
  }

  const deviceFailure = (monitorId: string, deviceId: unknown, code = 'P0001') => [
    '[monitorScriptWorker] a script monitor could not be checked',
    { monitorId, deviceId, error: 'DrizzleQueryError', code, at: expect.any(String) },
  ];

  /** Four devices of one monitor and the monitor of another partner, written before or after it. */
  async function fleet(position: 'before' | 'after') {
    const plain = position === 'after' ? await customer(PLAIN) : null;
    const broken = await customer(PLAIN);
    const devices = [broken.device];
    for (let i = 0; i < 3; i++) devices.push(await alertDevice(broken.tenant));
    await setOnline(devices);
    return { broken, devices: devices.sort(), other: plain ?? await customer(PLAIN) };
  }

  afterEach(async () => {
    await clearStatementFaults();
    await getTestDb().execute(sql`DROP SEQUENCE IF EXISTS check_of_monitor`);
  });

  runDb.each(['before', 'after'] as const)('on the second device of a monitor costs that device its turn and nobody else (%s another partner\'s)', async (position) => {
    const { broken, devices, other } = await fleet(position);
    // Whatever order the devices come in: a sequence does not roll back.
    await getTestDb().execute(sql`CREATE SEQUENCE check_of_monitor`);
    await getTestDb().execute(sql`GRANT USAGE ON SEQUENCE check_of_monitor TO breeze_app`);
    await failWritesOn('script_executions', { ops: 'INSERT', when: `NEW.monitor_id = '${broken.monitorId}' AND nextval('check_of_monitor') = 2` });

    expect(await processScriptMonitorTick()).toMatchObject({ dispatched: 4, errors: 1 });
    const stored = await storedOn(broken.monitorId);
    expect(stored).toHaveLength(3);
    expect(await sentBy(other.monitorId)).toHaveLength(1);
    expect(await auditedWithoutCommand()).toEqual([]);
    const [refused] = devices.filter((id) => !stored.includes(id));
    expect(errorLog.mock.calls).toEqual([deviceFailure(broken.monitorId, refused)]);

    // Its own next turn, and none for the three that were sent.
    expect(await processScriptMonitorTick()).toMatchObject({ dispatched: 1, errors: 0 });
    expect(await storedOn(broken.monitorId)).toEqual(devices);
  });

  runDb('on the same device every time never costs the others theirs', async () => {
    const { broken, devices } = await fleet('after');
    const [refused, ...others] = devices;
    await failWritesOn('script_executions', { ops: 'INSERT', when: `NEW.device_id = '${refused}'` });

    expect(await processScriptMonitorTick()).toMatchObject({ dispatched: 4, errors: 1 });
    await getTestDb().execute(sql`UPDATE script_executions SET created_at = created_at - interval '10 minutes'`);
    expect(await processScriptMonitorTick()).toMatchObject({ dispatched: 4, errors: 1 });

    expect(await storedOn(broken.monitorId)).toEqual([...others, ...others].sort());
    expect(await auditedWithoutCommand()).toEqual([]);
    // Two ticks, one line.
    expect(errorLog.mock.calls).toEqual([deviceFailure(broken.monitorId, refused)]);
  });

  runDb('after the execution was written leaves no part of the check behind', async () => {
    const { broken, devices } = await fleet('after');
    const [refused, ...others] = devices;
    await failWritesOn('device_commands', { ops: 'INSERT', when: `NEW.device_id = '${refused}'` });

    expect(await processScriptMonitorTick()).toMatchObject({ dispatched: 4, errors: 1 });

    expect(await storedOn(broken.monitorId)).toEqual(others);
    expect(await auditedWithoutCommand()).toEqual([]);
  });

  runDb.each([
    ['in the text', VARIABLE_IN_TEXT],
    ['through a parameter', BOUND_PARAMETER],
  ])('because of one organization\'s value costs only its own devices (%s)', async (_name, script) => {
    const tenant = await alertTenant();
    const moved = await alertTenant();
    await getTestDb().execute(sql`UPDATE organizations SET partner_id = ${tenant.partnerId}::uuid WHERE id = ${moved.orgId}::uuid`);
    const second: AlertTenant = { ...moved, partnerId: tenant.partnerId };
    const refused = await alertDevice(second);
    const others = [await alertDevice(tenant), await alertDevice(tenant)].sort();
    await setOnline([refused, ...others]);
    const monitorId = await scriptMonitor(partnerOwned(tenant), script);
    await alertPolicy(partnerOwned(tenant), { monitors: { attach: [{ monitorId }] }, assignments: [{ level: 'partner', targetId: tenant.partnerId }] });
    await setVariable(partnerOwned(tenant), 'https://partner.example');
    // Postgres stores no U+0000 in a jsonb text.
    await setVariable(orgOwned(second), 'https://second\u0000.example');

    expect(await processScriptMonitorTick()).toMatchObject({ dispatched: 2, errors: 1 });
    expect(await processScriptMonitorTick()).toMatchObject({ dispatched: 0, errors: 1 });

    expect(await storedOn(monitorId)).toEqual(others);
    expect(await auditedWithoutCommand()).toEqual([]);
    expect(errorLog.mock.calls).toEqual([deviceFailure(monitorId, refused, '22P05')]);
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('second');
  });

  runDb.each(['before', 'after'] as const)('before any device costs its monitor the turn and no other one (%s it)', async (position) => {
    const plain = position === 'after' ? await customer(PLAIN) : null;
    const reader = await customer(VARIABLE_IN_TEXT);
    await setVariable(orgOwned(reader.tenant), 'https://one.example');
    const other = plain ?? await customer(PLAIN);
    await failStatementsOn('tenant_variables');

    expect(await processScriptMonitorTick()).toMatchObject({ dispatched: 1, errors: 1 });
    expect(await sentBy(reader.monitorId)).toEqual([]);
    expect(await sentBy(other.monitorId)).toHaveLength(1);
    expect(errorLog.mock.calls).toEqual([[
      '[monitorScriptWorker] a script monitor could not be checked',
      { monitorId: reader.monitorId, error: 'DrizzleQueryError', code: '42P01', at: expect.any(String) },
    ]]);

    await clearStatementFaults();
    expect(await processScriptMonitorTick()).toMatchObject({ dispatched: 1, errors: 0 });
    expect(await sentBy(reader.monitorId)).toHaveLength(1);
  });
});
