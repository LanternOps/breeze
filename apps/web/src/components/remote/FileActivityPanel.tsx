import { useMemo } from 'react';
import {
  Copy,
  ArrowRight,
  Trash2,
  RotateCcw,
  Upload,
  Download,
  X,
  ChevronLeft,
  ChevronRight,
  Clock,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  FolderPlus,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';

export type FileActivity = {
  id: string;
  timestamp: string;
  action: 'copy' | 'move' | 'delete' | 'restore' | 'upload' | 'download' | 'purge' | 'mkdir';
  paths: string[];
  result: 'success' | 'failure' | 'unverified';
  error?: string;
  /** What a person should know about an action that was done. */
  note?: string;
};

export type FileActivityPanelProps = {
  deviceId: string;
  open: boolean;
  onToggle: () => void;
  activities: FileActivity[];
  onClear?: () => void;
};

const actionConfig: Record<
  FileActivity['action'],
  { labelKey: string; icon: typeof Copy; color: string }
> = {
  copy: { labelKey: 'fileActivityPanel.actions.copy', icon: Copy, color: 'text-muted-foreground' },
  move: { labelKey: 'fileActivityPanel.actions.move', icon: ArrowRight, color: 'text-muted-foreground' },
  delete: { labelKey: 'fileActivityPanel.actions.delete', icon: Trash2, color: 'text-destructive' },
  restore: { labelKey: 'fileActivityPanel.actions.restore', icon: RotateCcw, color: 'text-muted-foreground' },
  upload: { labelKey: 'fileActivityPanel.actions.upload', icon: Upload, color: 'text-muted-foreground' },
  download: { labelKey: 'fileActivityPanel.actions.download', icon: Download, color: 'text-muted-foreground' },
  purge: { labelKey: 'fileActivityPanel.actions.purge', icon: Trash2, color: 'text-destructive' },
  mkdir: { labelKey: 'fileActivityPanel.actions.mkdir', icon: FolderPlus, color: 'text-muted-foreground' },
};

function truncatePath(path: string, maxLength = 40): string {
  if (path.length <= maxLength) return path;
  const start = path.slice(0, 12);
  const end = path.slice(-Math.max(maxLength - 15, 20));
  return `${start}...${end}`;
}

export default function FileActivityPanel({
  open,
  onToggle,
  activities,
  onClear,
}: FileActivityPanelProps) {
  const { t } = useTranslation('remote');
  const timeAgo = (dateString: string): string => {
    const seconds = Math.floor((Date.now() - new Date(dateString).getTime()) / 1000);
    if (seconds < 60) return t('fileActivityPanel.time.justNow');
    if (seconds < 3600) return t('fileActivityPanel.time.minutesAgo', { count: Math.floor(seconds / 60) });
    if (seconds < 86400) return t('fileActivityPanel.time.hoursAgo', { count: Math.floor(seconds / 3600) });
    return t('fileActivityPanel.time.daysAgo', { count: Math.floor(seconds / 86400) });
  };
  const sortedActivities = useMemo(
    () =>
      [...activities].sort(
        (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
      ),
    [activities]
  );

  // Collapsed state: render only the toggle tab
  if (!open) {
    return (
      <button
        type="button"
        onClick={onToggle}
        className="flex h-24 w-8 items-center justify-center rounded-l-md border border-r-0 bg-card text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
        title={t('fileActivityPanel.showActivity')}
      >
        <ChevronLeft className="h-4 w-4" />
      </button>
    );
  }

  return (
    <div className="flex h-full w-[300px] flex-col border-l bg-card transition-all">
      {/* Panel header */}
      <div className="flex items-center justify-between border-b px-3 py-2">
        <div className="flex items-center gap-2">
          <Clock className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold text-foreground">{t('fileActivityPanel.title')}</h3>
          {activities.length > 0 && (
            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
              {activities.length}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          {activities.length > 0 && onClear && (
            <button
              type="button"
              onClick={onClear}
              className="rounded px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
              title={t('fileActivityPanel.clearActivity')}
            >
              {t('fileActivityPanel.clear')}
            </button>
          )}
          <button
            type="button"
            onClick={onToggle}
            className="flex h-6 w-6 items-center justify-center rounded hover:bg-muted transition-colors"
            title={t('fileActivityPanel.hideActivity')}
          >
            <ChevronRight className="h-4 w-4 text-muted-foreground" />
          </button>
        </div>
      </div>

      {/* Activity list */}
      <div className="flex-1 overflow-auto">
        {sortedActivities.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
            <Clock className="mb-2 h-8 w-8" />
            <p className="text-sm">{t('fileActivityPanel.empty')}</p>
          </div>
        ) : (
          <div className="divide-y">
            {sortedActivities.map((activity) => {
              const config = actionConfig[activity.action];
              const ActionIcon = config.icon;
              const isFailure = activity.result === 'failure';
              const isUnverified = activity.result === 'unverified';

              return (
                <div
                  key={activity.id}
                  className="px-3 py-2.5 hover:bg-muted/40 transition-colors"
                >
                  {/* Action + timestamp row */}
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <ActionIcon className={cn('h-3.5 w-3.5 shrink-0', config.color)} />
                      <span className="text-xs font-medium text-foreground">
                        {t(/* i18n-dynamic */ config.labelKey)}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      {activity.result === 'failure' ? (
                        <span
                          className="inline-flex items-center gap-1 rounded-full bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium text-destructive-ink"
                          title={activity.error || t('fileActivityPanel.operationFailed')}
                        >
                          <AlertCircle className="h-2.5 w-2.5" />
                          {t('fileActivityPanel.results.failed')}
                        </span>
                      ) : activity.result === 'unverified' ? (
                        <span
                          className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning-ink"
                          title={activity.error || t('fileActivityPanel.unverifiedHint')}
                        >
                          <AlertTriangle className="h-2.5 w-2.5" />
                          {t('fileActivityPanel.results.unverified')}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full bg-success/15 px-1.5 py-0.5 text-[10px] font-medium text-success-ink">
                          <CheckCircle2 className="h-2.5 w-2.5" />
                          {t('fileActivityPanel.results.success')}
                        </span>
                      )}
                      <span className="whitespace-nowrap text-[10px] text-muted-foreground">
                        {timeAgo(activity.timestamp)}
                      </span>
                    </div>
                  </div>

                  {/* Paths */}
                  <div className="mt-1 space-y-0.5">
                    {activity.paths.map((p, i) => (
                      <p
                        key={`${activity.id}-path-${i}`}
                        className="truncate chart-legend-xs text-muted-foreground"
                        title={p}
                      >
                        {truncatePath(p)}
                      </p>
                    ))}
                  </div>

                  {/* Error message */}
                  {(isFailure || isUnverified) && activity.error && (
                    <p
                      className={cn(
                        'mt-1 truncate chart-legend-xs',
                        isUnverified ? 'text-warning-ink' : 'text-destructive-ink',
                      )}
                      title={activity.error}
                    >
                      {activity.error}
                    </p>
                  )}
                  {activity.note && (
                    <p className="mt-1 whitespace-pre-line text-warning-ink chart-legend-xs">{activity.note}</p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
