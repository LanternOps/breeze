/** Rows as the `/c2c` routes answer them. */
export interface C2CConnection {
  id: string;
  provider: string;
  authMethod?: string | null;
  displayName: string;
  tenantId?: string | null;
  status: string;
  lastSyncAt: string | null;
  createdAt: string;
}

/** Removed in Breeze: the row stays, with this status. */
export const isRevoked = (connection: C2CConnection): boolean => connection.status.toLowerCase() === 'revoked';

export interface C2CConfig {
  id: string;
  connectionId: string;
  name: string;
  backupScope: string;
  targetUsers: unknown;
  storageConfigId?: string | null;
  schedule?: unknown;
  retention?: unknown;
  isActive: boolean;
  createdAt: string;
}

export interface C2CJob {
  id: string;
  configId: string;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  itemsProcessed: number;
  itemsNew: number;
  bytesTransferred: number;
  errorLog: string | null;
}

export interface C2CItem {
  id: string;
  itemType: string;
  userEmail: string | null;
  subjectOrName: string | null;
  parentPath: string | null;
  sizeBytes: number | null;
  itemDate: string | null;
}
