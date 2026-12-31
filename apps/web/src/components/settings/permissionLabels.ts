import { i18n } from '@/lib/i18n';

// The permission catalog names its resources and actions in English only. The
// labels here are for the reader's language; what has none keeps the name the
// server gives it, and else its code.
const label = (group: 'resources' | 'actions', code: string, serverLabel?: string): string =>
  i18n.t(/* i18n-dynamic */ `settings:permissionLabels.${group}.${code}`, { defaultValue: serverLabel ?? code });

export const permissionResourceLabel = (resource: string, serverLabel?: string): string => label('resources', resource, serverLabel);
export const permissionActionLabel = (action: string, serverLabel?: string): string => label('actions', action, serverLabel);
/** "Devices: Read" for `devices:read`. */
export const permissionLabel = (permission: { resource: string; action: string }): string =>
  `${permissionResourceLabel(permission.resource)}: ${permissionActionLabel(permission.action)}`;
