import { formatDateTime } from '@/lib/dateTimeFormat';

/** When a scheduled task starts, in the device's words. */
export type TaskTriggerInfo = { type: string; schedule?: string };

/** The list of a device names the kinds in English, the record of one task by code. */
const KINDS: Record<string, string> = {
  registration: 'registration',
  'at task creation': 'registration',
  boot: 'boot',
  'at startup': 'boot',
  logon: 'logon',
  'at log on': 'logon',
  idle: 'idle',
  'on idle': 'idle',
  time: 'time',
  'one time': 'time',
  daily: 'daily',
  weekly: 'weekly',
  monthly: 'monthly',
  event: 'event',
  'on event': 'event',
  session_change: 'sessionChange',
  'on session change': 'sessionChange',
  schedule: 'schedule',
};

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** A kind that is not known here stays as the device wrote it. */
export function taskTriggerText(t: Translate, { type, schedule }: TaskTriggerInfo): string {
  const kind = KINDS[type.trim().toLowerCase()];
  const label = kind ? t(/* i18n-dynamic */ `remote:scheduledTasks.trigger.${kind}`) : type;
  if (!schedule) return label;
  const when = formatDateTime(schedule, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  return t(/* i18n-dynamic */ 'remote:scheduledTasks.triggerFrom', { trigger: label, when });
}
