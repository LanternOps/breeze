export type SLAConfig = {
  id: string;
  name: string;
  // Field names mirror the API row (backup_sla_configs).
  rpoTargetMinutes: number;
  rtoTargetMinutes: number;
  seedOverdueGraceDays?: number;
  targetDevices?: string[] | null;
  targetGroups?: string[] | null;
  isActive: boolean;
  alertOnBreach?: boolean;
  createdAt?: string;
};

export type SLAEvent = {
  id: string;
  deviceId: string | null;
  deviceName?: string | null;
  deviceHostname?: string | null;
  eventType: 'rpo' | 'rpo_breach' | 'rto' | 'rto_breach' | 'missed' | 'missed_backup';
  notificationHeld?: boolean;
  detectedAt: string;
  resolvedAt?: string | null;
  slaConfigId?: string;
};
