import { fetchWithAuth } from "@/stores/auth";
import { readInstallFailure } from "../patches/patchHelpers";
import type { OSType } from "./deviceTypes";
import { formatDisk, formatRam } from "./hardwareFormat";
import { readAwaitingRestart } from "./patchInstallPolling";
import type { DeviceRead } from "./useDeviceReads";

export type MetricKey = "cpu" | "ram" | "disk";
export type TimeRange = "1h" | "6h" | "24h";

type MetricPoint = { timestamp: number } & Record<MetricKey, number | null>;

/** What the device answer holds. `null` means that the device did not report the field. */
export type ComparedDevice = {
  id: string;
  name: string;
  orgId: string | null;
  orgName: string | null;
  os: OSType | null;
  osVersion: string | null;
  cpuModel: string | null;
  totalRam: string | null;
  diskTotal: string | null;
  agentVersion: string | null;
  /** Oldest first. */
  metrics: MetricPoint[];
  readAt: number;
};

/** What the device record's Patches tab says of a patch: its status, or the marker of the latest install. */
export type PatchState =
  | "installed"
  | "pending"
  | "installFailed"
  | "awaitingRestart";

type PatchItem = {
  id: string;
  name: string;
  state: PatchState;
  /** The device record's Patches tab leaves installed Linux packages out. */
  installedLinuxPackage: boolean;
};

export type DevicePatches = {
  /** False when the device has no patch record at all, not even an old one. */
  recorded: boolean;
  patches: PatchItem[];
};

export type PatchRow = {
  id: string;
  name: string;
  /** State by device id; no entry when the device did not report the patch. */
  states: Record<string, PatchState>;
};

const MINUTE = 60 * 1000;
const RANGE_MS: Record<TimeRange, number> = {
  "1h": 60 * MINUTE,
  "6h": 6 * 60 * MINUTE,
  "24h": 24 * 60 * MINUTE,
};
export const TIME_RANGES = Object.keys(RANGE_MS) as TimeRange[];
const SOFTWARE_PAGE = 1000;

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;
const finite = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

async function readJson(url: string): Promise<Record<string, unknown>> {
  const response = await fetchWithAuth(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

export async function readDevice(id: string): Promise<ComparedDevice> {
  const raw = await readJson(`/devices/${encodeURIComponent(id)}`);
  const name = text(raw.displayName) ?? text(raw.hostname);
  if (!text(raw.id) || !name) throw new Error("Device answer was malformed");
  const hardware = (raw.hardware ?? {}) as Record<string, unknown>;
  const ramMb = finite(hardware.ramTotalMb);
  const diskGb = finite(hardware.diskTotalGb);
  const samples = Array.isArray(raw.recentMetrics) ? raw.recentMetrics : [];
  return {
    id,
    name,
    orgId: text(raw.orgId),
    orgName: text(raw.orgName),
    os: text(raw.osType) as OSType | null,
    osVersion: text(raw.osVersion),
    cpuModel: text(hardware.cpuModel),
    totalRam: ramMb === null ? null : formatRam(ramMb),
    diskTotal: diskGb === null ? null : formatDisk(diskGb),
    agentVersion: text(raw.agentVersion),
    metrics: samples
      .map((sample: Record<string, unknown>) => ({
        timestamp: Date.parse(String(sample.timestamp)),
        cpu: finite(sample.cpuPercent),
        ram: finite(sample.ramPercent),
        disk: finite(sample.diskPercent),
      }))
      .filter((point) => Number.isFinite(point.timestamp))
      .sort((a, b) => a.timestamp - b.timestamp),
    readAt: Date.now(),
  };
}

/** Every distinct software name on the device, over all pages of the inventory. */
export async function readSoftware(id: string): Promise<string[]> {
  const names = new Set<string>();
  let seen = 0;
  for (let page = 1; ; page += 1) {
    const body = await readJson(
      `/devices/${encodeURIComponent(id)}/software?limit=${SOFTWARE_PAGE}&page=${page}`,
    );
    if (!Array.isArray(body.data))
      throw new Error("Software answer was malformed");
    for (const item of body.data) {
      const name = text(item?.name);
      if (name) names.add(name);
    }
    seen += body.data.length;
    if (body.data.length === 0) return [...names].sort();
    const total = finite((body.pagination as { total?: unknown })?.total);
    if (total === null) throw new Error("Software answer was malformed");
    if (seen >= total) return [...names].sort();
  }
}

export async function readPatches(id: string): Promise<DevicePatches> {
  // approvalView=0 skips the approval evaluation, which this page does not show.
  const body = await readJson(
    `/devices/${encodeURIComponent(id)}/patches?approvalView=0`,
  );
  const data = body.data as { patches?: unknown; pending?: unknown } | undefined;
  const list = data?.patches;
  if (!Array.isArray(list)) throw new Error("Patches answer was malformed");
  // Only the pending list carries the markers of the latest install.
  const marked = new Map<string, PatchState>();
  for (const item of Array.isArray(data?.pending) ? data.pending : []) {
    if (readInstallFailure(item.installFailure)) marked.set(String(item.id), "installFailed");
    else if (readAwaitingRestart(item.awaitingRestart)) marked.set(String(item.id), "awaitingRestart");
  }
  return {
    recorded: list.length > 0,
    // Like the Patches tab, only pending and installed. "missing" is not an outstanding patch
    // but an old record that the latest scan no longer lists.
    patches: list.flatMap((item: Record<string, unknown>) => {
      if (item.status !== "pending" && item.status !== "installed") return [];
      const patchId = String(item.id);
      const state: PatchState =
        item.status === "pending" ? (marked.get(patchId) ?? "pending") : "installed";
      return [
        {
          id: patchId,
          name: text(item.name) ?? patchId,
          state,
          installedLinuxPackage: state === "installed" && item.source === "linux",
        },
      ];
    }),
  };
}

/** One state for a section: it is ready only when the read of every device succeeded. */
export type SectionRead<T> =
  | { state: "loading" }
  | { state: "error"; failed: ComparedDevice[] }
  | { state: "ready"; byDevice: Map<string, T> };

export function sectionRead<T>(
  devices: ComparedDevice[],
  get: (id: string) => DeviceRead<T>,
): SectionRead<T> {
  const byDevice = new Map<string, T>();
  const failed: ComparedDevice[] = [];
  for (const device of devices) {
    const read = get(device.id);
    if (read.state === "loading") return { state: "loading" };
    if (read.state === "error") failed.push(device);
    else byDevice.set(device.id, read.data);
  }
  return failed.length > 0
    ? { state: "error", failed }
    : { state: "ready", byDevice };
}

export function compareSoftware(byDevice: Map<string, string[]>) {
  const lists = [...byDevice.values()].map((names) => new Set(names));
  const common = [...(lists[0] ?? [])].filter((name) =>
    lists.every((names) => names.has(name)),
  );
  const shared = new Set(common);
  const unique = new Map(
    [...byDevice].map(([id, names]) => [
      id,
      names.filter((name) => !shared.has(name)),
    ]),
  );
  return { common, unique, empty: lists.every((names) => names.size === 0) };
}

/** Counted as the device record's Patches tab counts them: a marked patch is still pending. */
export const countPatches = (patches: PatchItem[]) => ({
  installed: patches.filter(
    (patch) => patch.state === "installed" && !patch.installedLinuxPackage,
  ).length,
  pending: patches.filter((patch) => patch.state !== "installed").length,
});

export function comparePatches(byDevice: Map<string, DevicePatches>): PatchRow[] {
  const rows = new Map<string, PatchRow & { listed: boolean }>();
  byDevice.forEach(({ patches }, deviceId) => {
    for (const patch of patches) {
      const row = rows.get(patch.id) ?? {
        id: patch.id,
        name: patch.name,
        states: {},
        listed: false,
      };
      row.states[deviceId] = patch.state;
      row.listed ||= !patch.installedLinuxPackage;
      rows.set(patch.id, row);
    }
  });
  return [...rows.values()].filter((row) => row.listed);
}

export type ChartRow = { timestamp: number } & Record<string, number>;

/** One unbroken run of samples of one device; a longer silence starts the next run. */
export type ChartLine = { device: ComparedDevice; from: number; to: number };

/** Why a device's values do not fill the chosen range. */
export type CoverageNote =
  | { kind: "none" | "outside"; device: ComparedDevice }
  | { kind: "late"; device: ComparedDevice; since: number };

/** The recorded values of one metric in one range. Nothing here is computed or filled in. */
export function buildPerformance(
  devices: ComparedDevice[],
  metric: MetricKey,
  range: TimeRange,
) {
  const to = Math.max(0, ...devices.map((device) => device.readAt));
  const from = to - RANGE_MS[range];
  const rows = new Map<number, ChartRow>();
  const lines: ChartLine[] = [];
  const notes: CoverageNote[] = [];

  for (const device of devices) {
    const recorded = device.metrics.filter((point) => point[metric] !== null);
    if (recorded.length === 0) {
      notes.push({ kind: "none", device });
      continue;
    }
    const inRange = recorded.filter((point) => point.timestamp >= from);
    if (inRange.length === 0) {
      notes.push({ kind: "outside", device });
      continue;
    }
    const spacings = recorded
      .slice(1)
      .map((point, index) => point.timestamp - recorded[index].timestamp)
      .sort((a, b) => a - b);
    const silence = Math.max(
      5 * MINUTE,
      3 * (spacings[Math.floor(spacings.length / 2)] ?? 0),
    );
    const since = recorded[0].timestamp;
    if (since > from + silence) notes.push({ kind: "late", device, since });

    let line: ChartLine | undefined;
    for (const point of inRange) {
      const { timestamp } = point;
      const row = rows.get(timestamp) ?? ({ timestamp } as ChartRow);
      row[device.id] = point[metric]!;
      rows.set(timestamp, row);
      if (line && timestamp - line.to <= silence) line.to = timestamp;
      else lines.push((line = { device, from: timestamp, to: timestamp }));
    }
  }

  return {
    from,
    to,
    rows: [...rows.values()].sort((a, b) => a.timestamp - b.timestamp),
    lines,
    notes,
  };
}
