export type DeviceOption = {
  id: string;
  /** The organization the device belongs to. `GET /devices/options` always says it; a list built from other rows may not know it. */
  orgId?: string;
  hostname: string;
  displayName: string | null;
  osType: string;
  status: string;
  /** The end of the maintenance lease (ISO 8601), null without one; see `shownDeviceStatus`. */
  maintenanceUntil?: string | null;
  siteId: string | null;
  siteName: string | null;
};

/** What an answer adds to a number of devices when it is asked for the owner of a target (`owner`). */
export type DeviceTargetCount = {
  /** Organizations that hold at least one of the counted devices. */
  organizationCount: number;
  /** The caller sees only part of what the target covers: the number is a lower bound. */
  partial: boolean;
};

export type DeviceOptionPage = {
  data: DeviceOption[];
  page: {
    nextCursor: string | null;
    returned: number;
    total: number;
    hasMore: boolean;
    observedAt: string;
  } & Partial<DeviceTargetCount>;
};
