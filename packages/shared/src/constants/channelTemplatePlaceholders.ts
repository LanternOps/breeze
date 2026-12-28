/**
 * Placeholder names the notification dispatcher supplies when it renders a
 * per-channel `alert_triggered` template (apps/api/src/services/notificationDispatcher.ts).
 * The channel form's help text and example strings may only use these.
 */
export const CHANNEL_TEMPLATE_PLACEHOLDERS = [
  'alertName',
  'severity',
  'message',
  'deviceId',
  'device',
  'deviceName',
  'ownerKind',
  'ownerLabel',
  'subjectName',
  'hostname',
  'orgName',
  'triggeredAt',
] as const;

export type ChannelTemplatePlaceholder = (typeof CHANNEL_TEMPLATE_PLACEHOLDERS)[number];
