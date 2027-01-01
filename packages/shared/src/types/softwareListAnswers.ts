// The answers that Approve, Deny and "keep removing" give about the
// organization's default software lists (#15430).

/** What a list would bring with it when it takes over devices. */
export interface SoftwareListTakeover {
  displaced: Array<{ name: string | null; partnerWide: boolean; deviceCount: number }>;
  gainedDeviceCount: number;
  /** The rank would also hold for a device that is not there yet. */
  futureDevices: boolean;
  /** Rules that come into force with it. */
  storedRuleCount: number;
  /** At most 50 rules are named. */
  removing: { count: number; rules: Array<{ name: string; vendor: string | null; waitHours: number }> };
}

/** Beside the body of approve, deny, keep removing and bulk. One code per question that was answered yes. */
export interface SoftwareListConfirm {
  takeover?: string;
  otherVendors?: string;
}

/** The devices that another software policy decides, and that policy. `name` is null where the caller may not see it. */
export interface SoftwareListReach {
  decidedElsewhere: number;
  by: Array<{ name: string | null; deviceCount: number }>;
}
