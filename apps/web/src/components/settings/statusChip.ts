import { NEUTRAL_CHIP_TEXT } from '../tickets/ticketConfig';

/** Colours of a chip on the users, roles and API keys pages. A hue means a state; an attribute is neutral. */
export const STATUS_CHIP = {
  success: 'border border-success/30 bg-success/15 text-success-ink',
  warning: 'border border-warning/30 bg-warning/15 text-warning-ink',
  destructive: 'border border-destructive/30 bg-destructive/15 text-destructive-ink',
  neutral: `border border-transparent bg-muted ${NEUTRAL_CHIP_TEXT}`,
  outline: 'border text-foreground/80',
} as const;

const USER_STATUS_CHIP: Record<string, string> = {
  active: STATUS_CHIP.success,
  invited: STATUS_CHIP.warning,
  suspended: STATUS_CHIP.destructive,
};

export const userStatusChip = (status: string): string => USER_STATUS_CHIP[status] ?? STATUS_CHIP.neutral;
