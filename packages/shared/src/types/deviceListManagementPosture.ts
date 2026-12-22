/**
 * The `managementPosture` projection of `POST /devices/query` (feature #13852
 * W6b): one product of one management-posture category on each listed device,
 * read from the posture scan the device's agent reports
 * (`devices.management_posture`). The Fleet posture report's drill-down lists
 * these devices.
 */

/** Category keys of the posture scan (the agent ingest schema's categories). */
export type DeviceListManagementPostureCategory =
  | 'mdm'
  | 'rmm'
  | 'remoteAccess'
  | 'endpointSecurity'
  | 'policyEngine'
  | 'backup'
  | 'identityMfa'
  | 'siem'
  | 'dnsFiltering'
  | 'zeroTrustVpn'
  | 'patchManagement';

/** A detection status as the scan reports it. */
export type DeviceListManagementPostureStatus = 'active' | 'installed' | 'unknown';

/**
 * Args of the `managementPosture` projection. `product` is matched exactly (the
 * scan's product name), absent matches any product of the category; `status`
 * absent matches any status.
 */
export interface DeviceListManagementPostureProjectionArgs {
  category: DeviceListManagementPostureCategory;
  product?: string;
  status?: DeviceListManagementPostureStatus;
}

/** `projections.managementPosture` of a row. */
export interface DeviceListManagementPostureProjection {
  /** The device's last scan reports the product in the category (with the status, when the args name one). */
  detected: boolean;
  /** The status of the detection shown: active before installed before any other. Null when not detected or not reported. */
  status: string | null;
  /** The version that detection reports. Null when not detected or not reported. */
  version: string | null;
  /** When the device's last posture scan was collected (ISO 8601, UTC). Null when never scanned. */
  scannedAt: string | null;
}
