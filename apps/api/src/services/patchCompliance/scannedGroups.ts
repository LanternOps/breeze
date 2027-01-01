/** The groups of updates that patch compliance keeps a scan date for (#15191). */
export interface ScannedPatchGroups {
  os: boolean;
  thirdParty: boolean;
}

/** The source of the operating system's own updates, by `devices.os_type`. */
export const OS_PATCH_SOURCE_BY_OS_TYPE: Readonly<Partial<Record<string, 'microsoft' | 'apple' | 'linux'>>> = {
  windows: 'microsoft', macos: 'apple', linux: 'linux',
};
