export interface ProcessInfo {
  pid: number;
  name: string;
  cpuPercent: number;
  memoryMB: number;
  user: string;
  status: 'running' | 'sleeping' | 'stopped' | 'zombie';
  startTime: string;
  commandLine: string;
  parentPid: number | null;
  threads: number;
}

export interface ServiceInfo {
  name: string;
  displayName: string;
  /** `unknown`: the device sent no state, or one Breeze has no word for. */
  status: 'running' | 'stopped' | 'paused' | 'starting' | 'stopping' | 'failed' | 'unknown';
  startType: 'auto' | 'manual' | 'disabled' | 'auto_delayed' | 'masked' | 'unknown';
  account: string;
  description: string;
  path: string;
  dependencies: string[];
}

export interface RegistryKey {
  name: string;
  path: string;
  subKeyCount: number;
  valueCount: number;
  lastModified: string;
}

export interface RegistryValue {
  name: string;
  type: 'REG_SZ' | 'REG_EXPAND_SZ' | 'REG_BINARY' | 'REG_DWORD' | 'REG_QWORD' | 'REG_MULTI_SZ';
  /** Never a rounded number: a REG_QWORD above 2^53 is its decimal digits as text. */
  data: string | number | string[] | number[];
  /** False when the agent could not send the whole value (cut, left out, unknown type). It must not be written back. */
  exact: boolean;
  /** REG_QWORD only: the exact decimal digits, or null when they are not known. */
  dataText?: string | null;
}

export interface EventLogInfo {
  name: string;
  displayName: string;
  /** Absent when the agent did not report a count; 0 means an empty log. */
  recordCount?: number;
  maxSize: number;
  retentionDays: number;
  lastWriteTime: string;
}

export interface EventLogEntry {
  recordId: number;
  timeCreated: string;
  level: 'information' | 'warning' | 'error' | 'critical' | 'verbose' | 'unknown';
  /** The device's own word for a level that is `unknown` here, for example in its language. */
  levelText?: string;
  source: string;
  eventId: number;
  message: string;
  category: string;
  user: string | null;
  computer: string;
  rawXml?: string;
}

export interface ScheduledTaskInfo {
  path: string;
  name: string;
  state: 'ready' | 'running' | 'disabled' | 'queued' | 'unknown';
  lastRunTime: string | null;
  lastRunResult: number | null;
  nextRunTime: string | null;
  author: string;
  description: string;
  triggers: Array<{
    type: string;
    enabled: boolean;
    schedule?: string;
  }>;
  actions: Array<{
    type: string;
    path?: string;
    arguments?: string;
  }>;
}

export interface TaskHistoryEntry {
  id: string;
  eventId: number;
  timestamp: string;
  level: 'info' | 'warning' | 'error';
  message: string;
  resultCode?: number;
}

export interface FileEntryInfo {
  name: string;
  path: string;
  /**
   * For a resolved macOS Finder alias this is the *target's* kind, so clients
   * navigate into a folder alias and download through a file alias without
   * needing alias-specific handling.
   */
  type: 'file' | 'directory';
  size?: number;
  modified?: string;
  permissions?: string;
  /** Set when the agent resolved this entry as a macOS Finder alias. */
  isAlias?: boolean;
  /** Absolute path the alias resolved to; `path` still names the alias file. */
  aliasTarget?: string;
}
