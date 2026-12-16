import { z } from 'zod';

/**
 * Wire shapes of one UniFi telemetry poll, shared by the agent ingest route
 * (which validates the agent's request) and the telemetry worker (which
 * re-validates the queued job strictly before any write).
 */
export const unifiTelemetryDeviceSchema = z.object({
  // Non-empty: the telemetry upsert key is (collectorId, unifiDeviceId); an empty
  // id would collapse multiple devices to one row, last-write-wins.
  unifiDeviceId: z.string().min(1),
  unifiSiteId: z.string().nullable().optional(),
  mac: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  uptimeSeconds: z.number().nullable().optional(),
  cpuPct: z.number().nullable().optional(),
  memPct: z.number().nullable().optional(),
  txBytes: z.number().nullable().optional(),
  rxBytes: z.number().nullable().optional(),
  numClients: z.number().nullable().optional(),
  poePorts: z.unknown().optional(),
  raw: z.unknown(),
});

export const unifiTelemetryClientSchema = z.object({
  mac: z.string(),
  unifiSiteId: z.string().nullable().optional(),
  hostname: z.string().nullable().optional(),
  ip: z.string().nullable().optional(),
  connectedDeviceId: z.string().nullable().optional(),
  uplinkPortIdx: z.number().nullable().optional(),
  isWired: z.boolean().nullable().optional(),
  ssid: z.string().nullable().optional(),
  vlan: z.number().nullable().optional(),
  signalDbm: z.number().nullable().optional(),
  txBytes: z.number().nullable().optional(),
  rxBytes: z.number().nullable().optional(),
  uptimeSeconds: z.number().nullable().optional(),
  raw: z.unknown(),
});

/** The poll fields an agent sends, without the optional topology companions. */
export const unifiTelemetryPollShape = {
  collectorId: z.string().min(1),
  polledAt: z.string(),
  firmwareOk: z.boolean(),
  devices: z.array(unifiTelemetryDeviceSchema),
  clients: z.array(unifiTelemetryClientSchema),
  sites: z.array(z.object({ id: z.string().min(1), name: z.string().nullable().optional() })).optional(),
  error: z.string().optional(),
};

/**
 * The queued ingest job: the poll plus the fields only the ingest route
 * stamps (the token-resolved posting device id and the PoE detail window).
 * Strict: a job carrying any other top-level field is not one the route wrote.
 */
export const unifiTelemetryJobSchema = z.object({
  ...unifiTelemetryPollShape,
  deviceId: z.string().min(1),
  poeDetailWindow: z.boolean().optional(),
}).strict();
