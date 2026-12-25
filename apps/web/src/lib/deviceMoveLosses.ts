import { fetchWithAuth } from '@/stores/auth';
import { asList } from './asList';

interface FieldDef {
  name: string;
  fieldKey: string;
  orgId?: string | null;
  partnerId?: string | null;
}

interface MoveTarget {
  id: string;
  partnerId?: string | null;
}

/** What a device leaves behind when it moves to another organization, by name. */
export interface DeviceMoveLosses {
  customFields: string[];
  staticGroups: string[];
}

/** Whether a field belongs to the target organization, or to all organizations of its partner. */
const knownThere = (def: FieldDef, target: MoveTarget): boolean =>
  def.orgId ? def.orgId === target.id : !def.partnerId || !target.partnerId || def.partnerId === target.partnerId;

const isSet = (value: unknown): boolean => value !== null && value !== undefined && value !== '';

/**
 * The custom field values whose key the target organization does not define,
 * and the static groups the device is in: the move drops both (a dynamic group
 * is worked out again). Throws when it cannot be read.
 */
export async function readDeviceMoveLosses(
  device: { id: string; orgId: string },
  target: MoveTarget,
): Promise<DeviceMoveLosses> {
  const [record, definitions] = await Promise.all([
    fetchWithAuth(`/devices/${device.id}`),
    fetchWithAuth('/custom-fields', { orgIdOverride: target.id }),
  ]);
  if (!record.ok || !definitions.ok) throw new Error('What the move drops could not be read');
  const body = (await record.json()) as {
    customFields?: Record<string, unknown> | null;
    groups?: { groupName?: string; groupType?: string }[];
  };
  const defs = asList<FieldDef>(await definitions.json());
  const known = new Set(defs.filter((def) => knownThere(def, target)).map((def) => def.fieldKey));
  const nameOf = (key: string) =>
    (defs.find((def) => def.fieldKey === key && def.orgId === device.orgId) ?? defs.find((def) => def.fieldKey === key))?.name ?? key;
  return {
    customFields: Object.entries(body.customFields ?? {})
      .filter(([key, value]) => isSet(value) && !known.has(key))
      .map(([key]) => nameOf(key)),
    staticGroups: (body.groups ?? []).filter((group) => group.groupType === 'static').map((group) => group.groupName ?? ''),
  };
}
