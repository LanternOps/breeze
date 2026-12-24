import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Info } from 'lucide-react';
import type { AutomationRun } from './AutomationRunHistory';
import type { RunHistoryTrigger, TriggerCounter } from './useRunHistory';

type ScriptsT = TFunction<'scripts'>;

const EVENT_TYPE_KEYS: Record<string, string> = {
  'device.offline': 'wentOffline',
  'device.online': 'cameOnline',
  'device.enrolled': 'enrolled',
  'alert.triggered': 'alertTriggered',
  'alert.resolved': 'alertResolved',
};

const DAILY_CRON = /^(\d{1,2}) (\d{1,2}) \* \* \*$/;

/** "daily 06:15" for a plain `M H * * *` cron; the expression itself otherwise. */
function describeCron(cron: string, t: ScriptsT): string {
  const match = DAILY_CRON.exec(cron.trim());
  if (match) {
    const minute = Number(match[1]);
    const hour = Number(match[2]);
    if (minute < 60 && hour < 24) {
      const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
      return t('automationRunHistory.trigger.daily', { time });
    }
  }
  return cron.trim();
}

function describeTrigger(kind: string, trigger: RunHistoryTrigger | undefined, t: ScriptsT): string {
  if (kind === 'schedule') {
    return trigger?.cron
      ? t('automationRunHistory.trigger.schedule', { when: describeCron(trigger.cron, t) })
      : t('automationRunHistory.trigger.scheduleBare');
  }
  if (kind === 'event') {
    const key = trigger?.eventType ? EVENT_TYPE_KEYS[trigger.eventType] : undefined;
    return key
      ? t(/* i18n-dynamic */ `automationRunHistory.trigger.eventType.${key}`)
      : trigger?.eventType ?? t('automationRunHistory.trigger.event');
  }
  if (kind === 'webhook') return t('automationRunHistory.trigger.webhook');
  if (kind === 'manual') return t('automationRunHistory.trigger.manual');
  return t('automationRunHistory.trigger.unknown');
}

/** The label of one trigger of the source ("Schedule, daily 06:15", "Came online"). */
export function triggerOptionLabel(trigger: RunHistoryTrigger, t: ScriptsT): string {
  return describeTrigger(trigger.kind, trigger, t);
}

/** What triggered a run: its trigger by key when known, else its kind alone. */
export function runTriggerLabel(
  run: Pick<AutomationRun, 'triggerKind' | 'triggerKey'>,
  triggers: RunHistoryTrigger[] | undefined,
  t: ScriptsT,
): string {
  const match = run.triggerKey ? triggers?.find((trigger) => trigger.id === run.triggerKey) : undefined;
  return describeTrigger(match?.kind ?? run.triggerKind ?? 'unknown', match, t);
}

export type TriggerCounterTotal = { triggerKey: string; covered: number; dropped: number };

/** Seven-day totals per trigger, only for triggers with a non-zero count. */
export function sumTriggerCounters(counters: TriggerCounter[] | null): TriggerCounterTotal[] {
  if (!counters) return [];
  const totals = new Map<string, TriggerCounterTotal>();
  for (const counter of counters) {
    const total = totals.get(counter.triggerKey) ?? { triggerKey: counter.triggerKey, covered: 0, dropped: 0 };
    total.covered += counter.covered;
    total.dropped += counter.dropped;
    totals.set(counter.triggerKey, total);
  }
  return [...totals.values()].filter((total) => total.covered > 0 || total.dropped > 0);
}

/**
 * Whether events were dropped in the latest day the counters hold, when that
 * day is today or yesterday (UTC).
 */
export function hasRecentDrops(counters: TriggerCounter[] | null, now: Date = new Date()): boolean {
  if (!counters || counters.length === 0) return false;
  const latest = counters.reduce((max, counter) => (counter.day > max ? counter.day : max), '');
  const day = (offset: number) => new Date(now.getTime() - offset * 86_400_000).toISOString().slice(0, 10);
  if (latest !== day(0) && latest !== day(1)) return false;
  return counters.some((counter) => counter.day === latest && counter.dropped > 0);
}

/** Event triggers are rate limited; shown in the editor of an item with a quiet period and only event triggers. */
export function EventRateLimitNote({ className }: { className?: string }) {
  const { t } = useTranslation('scripts');
  return (
    <p
      data-testid="event-rate-limit-note"
      className={`flex items-start gap-2 text-xs text-muted-foreground ${className ?? ''}`}
    >
      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span>{t('automationRunHistory.rateLimitNote')}</span>
    </p>
  );
}

export function EventRateLimitWarning() {
  const { t } = useTranslation('scripts');
  return (
    <div
      role="status"
      data-testid="event-rate-limit-warning"
      className="mb-3 flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-800 dark:text-amber-300"
    >
      <AlertTriangle className="h-4 w-4 shrink-0" />
      <span>{t('automationRunHistory.rateLimitWarning')}</span>
    </div>
  );
}
