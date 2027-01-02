import { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import {
  Search,
  RefreshCw,
  ChevronRight,
  ChevronDown,
  Play,
  Pause,
  PlayCircle,
  Folder,
  FolderOpen,
  Calendar,
  Clock,
  AlertCircle,
  CheckCircle,
  Loader2,
  Info,
  History,
  Zap,
  FileCode,
  X
} from 'lucide-react';
import { cn, paddingLeftPxClass } from '@/lib/utils';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import { formatDateTime as formatUserDateTime } from '@/lib/dateTimeFormat';
import { taskTriggerText, type TaskTriggerInfo } from './taskTriggers';
import { ErrorState, LoadingState, MissingValue, StateRegion } from '@/components/shared/states';
import { UnverifiedOperationError } from './fileOperations';
import { keepFocus, useBusyRows, useDeviceQuestion } from './useDeviceQuestion';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { CHIP_TONE } from '../shared/chipTones';

// Types
export type TaskStatus = 'ready' | 'running' | 'disabled' | 'queued' | 'unknown';

export type TaskTrigger = TaskTriggerInfo & { enabled: boolean };

export type TaskAction = {
  /** The device's own word; `execute` starts a program. */
  type: string;
  path?: string;
  arguments?: string;
};

export type ScheduledTask = {
  name: string;
  path: string;
  folder: string;
  status: TaskStatus;
  lastRun?: string;
  lastResult?: number;
  nextRun?: string;
  author?: string;
  description?: string;
  triggers: TaskTriggerInfo[];
};

export type TaskDetails = {
  name: string;
  path: string;
  folder: string;
  status: TaskStatus;
  lastRun?: string;
  lastResult?: number;
  nextRun?: string;
  author?: string;
  description?: string;
  triggers: TaskTrigger[];
  actions: TaskAction[];
};

export type TaskHistory = {
  id: string;
  eventId: number;
  timestamp: string;
  level: 'info' | 'warning' | 'error';
  message: string;
  resultCode?: number;
};

export type FolderNode = {
  name: string;
  path: string;
  children: FolderNode[];
  expanded?: boolean;
};

export type ScheduledTasksProps = {
  deviceId: string;
  deviceName?: string;
  tasks?: ScheduledTask[];
  loading?: boolean;
  /**
   * Reason the last task-list fetch failed, or null/undefined for none.
   * Rendered INSTEAD of the empty state so an offline device's 503 can never
   * fall through and read as "no scheduled tasks" (mirrors ProcessManager
   * post-#4935).
   */
  loadError?: string | null;
  /** The device has more tasks than it listed: the folders and the search cover the listed ones. */
  cut?: boolean;
  onSelectFolder?: (folder: string) => void;
  onSelectTask?: (path: string) => Promise<TaskDetails>;
  /** These end once the list was read again. */
  onRunTask?: (path: string, name: string) => Promise<void>;
  onEnableTask?: (path: string, name: string) => Promise<void>;
  onDisableTask?: (path: string, name: string) => Promise<void>;
  onGetHistory?: (path: string) => Promise<TaskHistory[]>;
  onRefresh?: () => void;
  className?: string;
};

// Status badge configuration
const statusConfig: Record<TaskStatus, { labelKey: string; color: string; icon: typeof CheckCircle }> = {
  ready: { labelKey: 'scheduledTasks.status.ready', color: CHIP_TONE.success, icon: CheckCircle },
  running: { labelKey: 'scheduledTasks.status.running', color: CHIP_TONE.info, icon: Loader2 },
  disabled: { labelKey: 'scheduledTasks.status.disabled', color: CHIP_TONE.neutral, icon: Pause },
  queued: { labelKey: 'scheduledTasks.status.queued', color: CHIP_TONE.warning, icon: Clock },
  unknown: { labelKey: 'scheduledTasks.status.unknown', color: CHIP_TONE.neutral, icon: AlertCircle }
};

// Last result interpretation
type ResultInfo = { labelKey: string; code?: string; color: string; icon: typeof CheckCircle };

function getResultInfo(code: number): ResultInfo {
  switch (code) {
    case 0:
      return { labelKey: 'scheduledTasks.result.success', color: 'text-success-ink', icon: CheckCircle };
    case 1:
      return { labelKey: 'scheduledTasks.result.incorrectFunction', color: 'text-warning-ink', icon: AlertCircle };
    case 0x41301:
      return { labelKey: 'scheduledTasks.result.running', color: 'text-primary-ink', icon: Loader2 };
    case 0x41302:
      return { labelKey: 'scheduledTasks.result.disabled', color: 'text-muted-foreground', icon: Pause };
    case 0x41303:
      return { labelKey: 'scheduledTasks.result.notRunYet', color: 'text-muted-foreground', icon: Info };
    case 0x41306:
      return { labelKey: 'scheduledTasks.result.endedByUser', color: 'text-muted-foreground', icon: Pause };
    default:
      // `>>> 0`: an older agent sends codes above 2^31 as negative numbers.
      return { labelKey: 'scheduledTasks.result.error', code: '0x' + (code >>> 0).toString(16).toUpperCase(), color: 'text-destructive-ink', icon: AlertCircle };
  }
}

// Format date/time. A date that was not sent is the caller's to word.
function formatDateTime(dateString: string): string {
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return dateString;
  return formatUserDateTime(date, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

// Build folder tree from tasks
function buildFolderTree(tasks: ScheduledTask[]): FolderNode {
  const root: FolderNode = { name: '', path: '\\', children: [] };
  const folderMap = new Map<string, FolderNode>();
  folderMap.set('\\', root);

  // Collect all unique folders
  const folders = new Set<string>();
  tasks.forEach(task => {
    const parts = task.folder.split('\\').filter(Boolean);
    let currentPath = '\\';
    parts.forEach(part => {
      currentPath = currentPath === '\\' ? '\\' + part : currentPath + '\\' + part;
      folders.add(currentPath);
    });
  });

  // Build tree structure
  Array.from(folders).sort().forEach(folderPath => {
    const parts = folderPath.split('\\').filter(Boolean);
    const name = parts[parts.length - 1];
    const parentPath = parts.length > 1 ? '\\' + parts.slice(0, -1).join('\\') : '\\';

    const node: FolderNode = { name, path: folderPath, children: [], expanded: false };
    folderMap.set(folderPath, node);

    const parent = folderMap.get(parentPath);
    if (parent) {
      parent.children.push(node);
    }
  });

  return root;
}

// Folder Tree Component
function FolderTree({
  node,
  selectedFolder,
  onSelect,
  level = 0
}: {
  node: FolderNode;
  selectedFolder: string;
  onSelect: (path: string) => void;
  level?: number;
}) {
  const { t } = useTranslation('remote');
  const [expanded, setExpanded] = useState(level === 0);
  const hasChildren = node.children.length > 0;
  const isSelected = selectedFolder === node.path;

  return (
    <div>
      <button
        onClick={() => {
          if (hasChildren) setExpanded(!expanded);
          onSelect(node.path);
        }}
        className={cn(
          'w-full flex items-center gap-1.5 px-2 py-1.5 text-sm rounded-md transition-colors text-left',
          isSelected
            ? 'bg-primary/10 text-primary-ink'
            : 'hover:bg-muted text-muted-foreground',
          paddingLeftPxClass(level * 12 + 8)
        )}
      >
        {hasChildren ? (
          expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          )
        ) : (
          <span className="w-3.5" />
        )}
        {expanded ? (
          <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" />
        ) : (
          <Folder className="h-4 w-4 shrink-0 text-muted-foreground" />
        )}
        <span className="truncate">{node.name || t('scheduledTasks.rootFolder')}</span>
      </button>
      {expanded && hasChildren && (
        <div>
          {node.children.map(child => (
            <FolderTree
              key={child.path}
              node={child}
              selectedFolder={selectedFolder}
              onSelect={onSelect}
              level={level + 1}
            />
          ))}
        </div>
      )}
    </div>
  );
}

// Status Badge Component
function StatusBadge({ status }: { status: TaskStatus }) {
  const { t } = useTranslation('remote');
  const config = statusConfig[status] || statusConfig.unknown;
  const Icon = config.icon;

  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded-full border',
        config.color
      )}
    >
      <Icon className={cn('h-3 w-3', status === 'running' && 'animate-spin')} />
      {t(/* i18n-dynamic */ config.labelKey)}
    </span>
  );
}

// Result Badge Component
function ResultBadge({ code, lastRun }: { code?: number; lastRun?: string }) {
  const { t } = useTranslation('remote');
  if (code === undefined) {
    return lastRun
      ? <span className="text-sm"><MissingValue reason="notReported" filterable /></span>
      : <span className="text-sm text-foreground/70 dark:text-muted-foreground">{t('scheduledTasks.result.neverRun')}</span>;
  }
  const info = getResultInfo(code);
  const Icon = info.icon;
  const label = t(/* i18n-dynamic */ info.labelKey, { code: info.code });

  return (
    <span className={cn('inline-flex items-center gap-1 text-sm', info.color)} title={label}>
      <Icon className={cn('h-3.5 w-3.5', code === 0x41301 && 'animate-spin')} />
      <span>{label}</span>
    </span>
  );
}

// Task Detail Panel Component
function TaskDetailPanel({
  name,
  path,
  task,
  error,
  history,
  historyLoading,
  historyError,
  actionsBusy,
  onRetry,
  onRetryHistory,
  onClose,
  onRun,
  onEnable,
  onDisable
}: {
  name: string;
  path: string;
  /** Null while the task is read, and when it could not be read: then there is nothing to act on. */
  task: TaskDetails | null;
  error: string | null;
  history: TaskHistory[];
  historyLoading: boolean;
  historyError: string | null;
  actionsBusy: boolean;
  onRetry: () => void;
  onRetryHistory: () => void;
  onClose: () => void;
  onRun: () => void;
  onEnable: () => void;
  onDisable: () => void;
}) {
  const { t } = useTranslation('remote');
  const [activeTab, setActiveTab] = useState<'general' | 'triggers' | 'actions' | 'history'>('general');

  return (
    <div className="flex flex-col h-full bg-card border-t md:border-l md:border-t-0">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-3 border-b bg-muted/40">
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold text-foreground truncate">{name}</h3>
          <p className="text-xs text-muted-foreground truncate">{path}</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('common:actions.close')}
          className="p-1.5 hover:bg-muted rounded-md transition-colors ml-2"
        >
          <X className="h-4 w-4 text-muted-foreground" />
        </button>
      </div>

      <StateRegion label={name}>
        {!task && (
          <div className="p-4">
            {error
              ? <ErrorState size="sm" title={t('scheduledTasks.detailsFailed')} message={error} onRetry={onRetry} testId="task-detail-error" />
              : <LoadingState layout="block" testId="task-detail-loading" />}
          </div>
        )}
      </StateRegion>

      {task && (<>
      {/* Actions */}
      <div className="flex items-center gap-2 px-4 py-2 border-b">
        <button
          onClick={onRun}
          disabled={actionsBusy || task.status === 'running'}
          className={cn(
            'inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-md transition-colors',
            task.status === 'running'
              ? 'bg-muted text-muted-foreground cursor-not-allowed'
              : 'bg-primary text-primary-foreground hover:bg-primary/90'
          )}
        >
          <Play className="h-3.5 w-3.5" />
          {t('common:actions.run')}
        </button>
        {task.status === 'disabled' ? (
          <button
            onClick={onEnable}
            disabled={actionsBusy}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-md bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
          >
            <PlayCircle className="h-3.5 w-3.5" />
            {t('common:actions.enable')}
          </button>
        ) : (
          <button
            onClick={onDisable}
            disabled={actionsBusy}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-md bg-muted text-foreground hover:bg-accent transition-colors"
          >
            <Pause className="h-3.5 w-3.5" />
            {t('common:actions.disable')}
          </button>
        )}
      </div>

      {/* Tabs */}
      <div className="flex border-b overflow-x-auto">
        {[
          { id: 'general', label: t('scheduledTasks.tabs.general'), icon: Info },
          { id: 'triggers', label: t('scheduledTasks.tabs.triggers'), icon: Zap },
          { id: 'actions', label: t('scheduledTasks.tabs.actions'), icon: FileCode },
          { id: 'history', label: t('scheduledTasks.tabs.history'), icon: History }
        ].map(tab => {
          const Icon = tab.icon;
          return (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as typeof activeTab)}
              className={cn(
                'flex items-center gap-1.5 px-3 py-2 text-sm font-medium border-b-2 transition-colors whitespace-nowrap',
                activeTab === tab.id
                  ? 'border-primary text-primary'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              )}
            >
              <Icon className="h-3.5 w-3.5" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Tab Content */}
      <div className="flex-1 overflow-y-auto p-4">
        {activeTab === 'general' && (
          <div className="space-y-4">
            <div>
              <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider">{t('common:labels.status')}</label>
              <div className="mt-1">
                <StatusBadge status={task.status} />
              </div>
            </div>
            <div>
              <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider">{t('scheduledTasks.author')}</label>
              <p className="mt-1 text-sm text-foreground">{task.author || <MissingValue reason="notReported" filterable />}</p>
            </div>
            <div>
              <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider">{t('common:labels.description')}</label>
              <p className="mt-1 text-sm text-muted-foreground">{task.description || t('scheduledTasks.noDescription')}</p>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider">{t('scheduledTasks.lastRun')}</label>
                <p className="mt-1 text-sm text-foreground">{task.lastRun ? formatDateTime(task.lastRun) : t('scheduledTasks.result.neverRun')}</p>
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider">{t('scheduledTasks.lastResult')}</label>
                <div className="mt-1">
                  <ResultBadge code={task.lastResult} lastRun={task.lastRun} />
                </div>
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider">{t('scheduledTasks.nextRun')}</label>
                <p className="mt-1 text-sm text-foreground">{task.nextRun ? formatDateTime(task.nextRun) : t('scheduledTasks.notScheduled')}</p>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'triggers' && (
          <div className="space-y-3">
            {task.triggers.length === 0 ? (
              <p className="text-sm text-muted-foreground text-center py-4">{t('scheduledTasks.noTriggers')}</p>
            ) : (
              task.triggers.map((trigger, index) => (
                <div
                  key={index}
                  className={cn(
                    'p-3 rounded-lg border',
                    trigger.enabled ? 'bg-card border-border' : 'bg-muted/40 border-border'
                  )}
                >
                  <div className="flex items-start justify-between">
                    <div className="flex items-center gap-2">
                      <Zap className={cn('h-4 w-4', trigger.enabled ? 'text-primary-ink' : 'text-muted-foreground')} />
                      <span className="text-sm font-medium text-foreground">{taskTriggerText(t, trigger)}</span>
                    </div>
                    <span
                      className={cn(
                        'text-xs px-2 py-0.5 rounded',
                        trigger.enabled ? CHIP_TONE.success : CHIP_TONE.neutral
                      )}
                    >
                      {trigger.enabled ? t('common:states.enabled') : t('common:states.disabled')}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {activeTab === 'actions' && (
          <div className="space-y-3">
            {task.actions.length === 0 ? (
              <p className="text-sm text-muted-foreground text-center py-4">{t('scheduledTasks.noActions')}</p>
            ) : (
              task.actions.map((action, index) => (
                <div key={index} className="p-3 rounded-lg border bg-card border-border">
                  <div className="flex items-center gap-2 mb-2">
                    <FileCode className="h-4 w-4 text-muted-foreground" />
                    <span className="text-sm font-medium text-foreground">
                      {action.type === 'execute' ? t('scheduledTasks.startProgram') : action.type || t('common:states.unknown')}
                    </span>
                  </div>
                  {action.path && (
                    <div className="mt-2">
                      <label className="text-xs text-muted-foreground">{t('scheduledTasks.programScript')}:</label>
                      <code className="block mt-0.5 text-xs bg-muted px-2 py-1 rounded font-mono text-foreground break-all">
                        {action.path}
                      </code>
                    </div>
                  )}
                  {action.arguments && (
                    <div className="mt-2">
                      <label className="text-xs text-muted-foreground">{t('scheduledTasks.arguments')}:</label>
                      <code className="block mt-0.5 text-xs bg-muted px-2 py-1 rounded font-mono text-foreground break-all">
                        {action.arguments}
                      </code>
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        )}

        {activeTab === 'history' && (
          <div className="space-y-2">
            {historyLoading ? (
              <div className="flex items-center justify-center py-8">
                <Loader2 className="h-6 w-6 animate-spin text-primary-ink" />
              </div>
            ) : historyError ? (
              <ErrorState size="sm" title={t('scheduledTasks.historyFailed')} message={historyError} onRetry={onRetryHistory} testId="task-history-error" />
            ) : history.length === 0 ? (
              <p className="text-sm text-muted-foreground text-center py-4">{t('scheduledTasks.noHistory')}</p>
            ) : (
              history.map(entry => (
                <div
                  key={entry.id}
                  className={cn(
                    'p-3 rounded-lg border',
                    entry.level === 'error'
                      ? 'bg-destructive/10 border-destructive/30'
                      : entry.level === 'warning'
                      ? 'bg-warning/10 border-warning/30'
                      : 'bg-card border-border'
                  )}
                >
                  <div className="flex items-start justify-between">
                    <div className="flex items-center gap-2">
                      {entry.level === 'error' ? (
                        <AlertCircle className="h-4 w-4 text-destructive-ink" />
                      ) : entry.level === 'warning' ? (
                        <AlertCircle className="h-4 w-4 text-warning-ink" />
                      ) : (
                        <Info className="h-4 w-4 text-primary-ink" />
                      )}
                      <span className="text-sm text-foreground">{entry.message}</span>
                    </div>
                    <span className="text-xs text-muted-foreground whitespace-nowrap ml-2">
                      {formatDateTime(entry.timestamp)}
                    </span>
                  </div>
                  {entry.resultCode !== undefined && (
                    <div className="mt-1 ml-6">
                      <ResultBadge code={entry.resultCode} />
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </div>
      </>)}
    </div>
  );
}

// Main Component
export default function ScheduledTasks({
  deviceName,
  tasks: propTasks,
  loading: propLoading,
  loadError,
  cut = false,
  onSelectFolder,
  onSelectTask,
  onRunTask,
  onEnableTask,
  onDisableTask,
  onGetHistory,
  onRefresh,
  className
}: ScheduledTasksProps) {
  const { t } = useTranslation('remote');
  const [tasks, setTasks] = useState<ScheduledTask[]>(propTasks || []);
  const [selectedFolder, setSelectedFolder] = useState<string>('\\');
  const [selectedTaskPath, setSelectedTaskPath] = useState<string | null>(null);
  const [taskDetails, setTaskDetails] = useState<TaskDetails | null>(null);
  const [taskHistory, setTaskHistory] = useState<TaskHistory[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [taskError, setTaskError] = useState<string | null>(null);
  const [loading, setLoading] = useState(propLoading ?? false);
  const [searchQuery, setSearchQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [busy, markBusy] = useBusyRows();

  // Update tasks when props change
  useEffect(() => {
    if (propTasks) {
      setTasks(propTasks);
    }
  }, [propTasks]);

  useEffect(() => {
    if (propLoading !== undefined) {
      setLoading(propLoading);
    }
  }, [propLoading]);

  // Build folder tree
  const folderTree = useMemo(() => buildFolderTree(tasks), [tasks]);

  // Filter tasks by folder and search
  const filteredTasks = useMemo(() => {
    let filtered = tasks;

    // Filter by folder
    if (selectedFolder !== '\\') {
      filtered = filtered.filter(
        task => task.folder === selectedFolder || task.folder.startsWith(selectedFolder + '\\')
      );
    }

    // Filter by search
    if (searchQuery) {
      const query = searchQuery.toLowerCase();
      filtered = filtered.filter(
        task =>
          task.name.toLowerCase().includes(query) ||
          task.path.toLowerCase().includes(query) ||
          task.description?.toLowerCase().includes(query)
      );
    }

    return filtered;
  }, [tasks, selectedFolder, searchQuery]);

  // Handle folder selection
  const handleSelectFolder = useCallback(
    (folder: string) => {
      setSelectedFolder(folder);
      onSelectFolder?.(folder);
    },
    [onSelectFolder]
  );

  // Read one task and its history. A newer choice, or closing the panel, makes
  // the answer of an earlier one worthless: the panel has buttons that act on a
  // live machine, so it never shows another task than the chosen one.
  const loadSeq = useRef(0);
  const loadHistory = useCallback(
    async (path: string, seq: number) => {
      setTaskHistory([]);
      setHistoryError(null);
      if (!onGetHistory) return;
      setHistoryLoading(true);
      try {
        const history = await onGetHistory(path);
        if (seq === loadSeq.current) setTaskHistory(history);
      } catch (error) {
        console.error('Failed to load task history:', error);
        if (seq === loadSeq.current) {
          setHistoryError(error instanceof Error ? error.message : t('remoteToolsPage.errors.taskHistory'));
        }
      } finally {
        if (seq === loadSeq.current) setHistoryLoading(false);
      }
    },
    [onGetHistory, t]
  );

  const handleSelectTask = useCallback(
    async (path: string) => {
      const seq = ++loadSeq.current;
      setSelectedTaskPath(path);
      setTaskDetails(null);
      setTaskError(null);
      setTaskHistory([]);
      setHistoryError(null);
      setHistoryLoading(false);
      if (!onSelectTask) return;
      try {
        const details = await onSelectTask(path);
        if (seq !== loadSeq.current) return;
        setTaskDetails(details);
      } catch (error) {
        console.error('Failed to load task details:', error);
        if (seq === loadSeq.current) {
          setTaskError(error instanceof Error ? error.message : t('remoteToolsPage.errors.taskDetails'));
        }
        return;
      }
      await loadHistory(path, seq);
    },
    [onSelectTask, loadHistory, t]
  );

  // The panel shows the state it read before the action: read it again, unless
  // another task was chosen meanwhile.
  const selectedPathRef = useRef<string | null>(null);
  selectedPathRef.current = selectedTaskPath;
  const rereadPanel = useCallback(
    (path: string) => {
      if (selectedPathRef.current === path) void handleSelectTask(path);
    },
    [handleSelectTask]
  );

  /** Runs one action and reads the open panel again, also when nobody knows whether the device did it. */
  const runAndReread = useCallback(
    async (path: string, action: () => Promise<void> | undefined) => {
      try {
        await action();
      } catch (error) {
        if (error instanceof UnverifiedOperationError) rereadPanel(path);
        throw error;
      }
      rereadPanel(path);
    },
    [rereadPanel]
  );

  type TaskRef = { name: string; path: string };
  const rootRef = useRef<HTMLDivElement>(null);
  const { ask, dialog: question } = useDeviceQuestion(rootRef);
  const device = deviceName ?? t('remoteToolsPage.thisDevice');

  const askRun = ({ name, path }: TaskRef) => ask({
    title: t('scheduledTasks.question.runTitle'),
    message: t('scheduledTasks.question.runBody', { task: name, device }),
    confirmLabel: t('scheduledTasks.runNow'),
    variant: 'warning',
    row: path,
    run: () => runAndReread(path, () => onRunTask?.(path, name)),
  });

  const askDisable = ({ name, path }: TaskRef) => ask({
    title: t('scheduledTasks.question.disableTitle'),
    message: t('scheduledTasks.question.disableBody', { task: name, device }),
    confirmLabel: t('common:actions.disable'),
    variant: 'warning',
    row: path,
    run: () => runAndReread(path, () => onDisableTask?.(path, name)),
  });

  // Enabling only gives the schedule back, so it does not ask. The page tells what came of it.
  const handleEnableTask = async ({ name, path }: TaskRef) => {
    markBusy(path, true);
    try {
      await runAndReread(path, () => onEnableTask?.(path, name));
    } catch (error) {
      console.error('Failed to enable task:', error);
    } finally {
      markBusy(path, false);
      // After the panel, read again, took its buttons away.
      setTimeout(() => keepFocus(rootRef.current, path), 0);
    }
  };

  // On a phone the details stand below the list: each press on a task leads there.
  // Reading the task again after an action does not.
  const [opened, setOpened] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const openTask = (path: string) => {
    setOpened(count => count + 1);
    void handleSelectTask(path);
  };
  useEffect(() => {
    const [list, detail] = [listRef.current, detailRef.current];
    if (!opened || !list || !detail) return;
    if (detail.getBoundingClientRect().top >= list.getBoundingClientRect().bottom) scrollWithinNearest(detail, { block: 'start' });
  }, [opened]);

  // Beside an open task the list goes by its own width (`@container`), not by the window's,
  // and leaves out first what the details show as well.
  const column = selectedTaskPath
    ? { status: 'md:@max-[22rem]:hidden', triggers: 'hidden @4xl:table-cell', runs: 'hidden @4xl:table-cell', result: 'hidden @lg:table-cell' }
    : { status: '', triggers: 'hidden lg:table-cell', runs: 'hidden md:table-cell', result: 'hidden sm:table-cell' };

  // Handle refresh
  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      if (onRefresh) {
        await onRefresh();
      }
    } finally {
      setRefreshing(false);
    }
  }, [onRefresh]);

  // Close detail panel
  const tableRef = useRef<HTMLTableElement>(null);
  const handleCloseDetail = useCallback(() => {
    // The button that closes goes with the panel: back to the task it was about.
    tableRef.current?.querySelector<HTMLElement>('button[aria-current="true"]')?.focus();
    loadSeq.current += 1;
    setSelectedTaskPath(null);
    setTaskDetails(null);
    setTaskError(null);
    setTaskHistory([]);
    setHistoryError(null);
    setHistoryLoading(false);
  }, []);

  const selectedTask: TaskRef | null = selectedTaskPath === null ? null : {
    name: taskDetails?.name ?? tasks.find(task => task.path === selectedTaskPath)?.name ?? selectedTaskPath,
    path: selectedTaskPath,
  };

  return (
    <div ref={rootRef} className={cn('flex h-auto shrink-0 flex-col bg-muted/40 md:h-full md:min-h-120 md:shrink', className)}>
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 bg-card border-b">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-foreground">{t('scheduledTasks.title')}</h2>
          {deviceName && (
            <p className="text-sm text-muted-foreground wrap-break-word">{deviceName}</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <input
              type="text"
              placeholder={t('scheduledTasks.searchPlaceholder')}
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="pl-9 pr-3 py-2 text-sm bg-background text-foreground border rounded-lg focus:ring-2 focus:ring-ring focus:border-ring w-full sm:w-64"
            />
          </div>
          <button
            onClick={handleRefresh}
            disabled={refreshing}
            className="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-foreground bg-background border border-input rounded-lg hover:bg-muted disabled:opacity-50 transition-colors"
          >
            <RefreshCw className={cn('h-4 w-4', refreshing && 'animate-spin')} />
            {t('common:actions.refresh')}
          </button>
        </div>
      </div>

      {/* Main Content */}
      <div data-testid="two-panes" className="flex flex-1 flex-col overflow-hidden md:flex-row">
        {/* Folder Tree */}
        <div className="max-h-48 shrink-0 overflow-y-auto border-b bg-card p-2 md:max-h-none md:w-1/4 md:min-w-[200px] md:max-w-[300px] md:shrink md:border-b-0 md:border-r">
          <FolderTree
            node={folderTree}
            selectedFolder={selectedFolder}
            onSelect={handleSelectFolder}
          />
        </div>

        {/* Task List */}
        <div ref={listRef} className={cn('@container flex max-h-96 flex-auto flex-col overflow-hidden md:max-h-none md:flex-1', selectedTaskPath ? 'md:w-1/2' : 'md:w-3/4')}>
          {loading && tasks.length === 0 ? (
            <div className="flex-1 flex items-center justify-center">
              <Loader2 className="h-8 w-8 animate-spin text-primary-ink" />
            </div>
          ) : loadError ? (
            // Checked BEFORE the empty state so a failed fetch (e.g. an
            // offline device's 503) can never fall through and read as "no
            // scheduled tasks" (#4935-style regression, same fix as
            // ProcessManager).
            <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground">
              <AlertCircle className="h-12 w-12 mb-3 text-destructive-ink" />
              <p className="text-sm text-destructive-ink">{loadError}</p>
              <button
                type="button"
                onClick={handleRefresh}
                className="mt-2 text-xs text-primary hover:underline"
              >
                {t('common:actions.retry')}
              </button>
            </div>
          ) : filteredTasks.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground">
              <Calendar className="h-12 w-12 mb-3" />
              <p className="text-lg font-medium">{t('scheduledTasks.noTasksAvailable')}</p>
              <p className="text-sm">
                {searchQuery
                  ? t('scheduledTasks.adjustSearch')
                  : tasks.length === 0
                  ? t('scheduledTasks.notLoaded')
                  : t('scheduledTasks.noneInFolder')}
              </p>
            </div>
          ) : (
            <div className="flex-1 overflow-auto">
              <table ref={tableRef} className="w-full">
                {/* Opaque: the pane's own tint and the band's, on the page background. */}
                <thead className="sticky top-0 z-10 bg-background bg-linear-to-r from-muted/64 to-muted/64">
                  <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <th className="px-4 py-3">{t('common:labels.name')}</th>
                    <th className={cn('px-4 py-3', column.status)}>{t('common:labels.status')}</th>
                    <th className={cn('px-4 py-3', column.triggers)}>{t('scheduledTasks.tabs.triggers')}</th>
                    <th className={cn('px-4 py-3', column.runs)}>{t('scheduledTasks.nextRun')}</th>
                    <th className={cn('px-4 py-3', column.runs)}>{t('scheduledTasks.lastRun')}</th>
                    <th className={cn('px-4 py-3', column.result)}>{t('scheduledTasks.lastResult')}</th>
                    <th className="px-4 py-3 text-right sticky right-0 bg-background bg-linear-to-r from-muted/64 to-muted/64">{t('common:labels.actions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border bg-card">
                  {filteredTasks.map(task => (
                    <tr
                      key={task.path}
                      onClick={() => openTask(task.path)}
                      className={cn(
                        'group cursor-pointer transition-colors',
                        selectedTaskPath === task.path
                          ? 'bg-primary/10'
                          : 'hover:bg-muted'
                      )}
                    >
                      <td className="px-4 py-3">
                        <div>
                          <button
                            type="button"
                            data-row={task.path}
                            aria-current={selectedTaskPath === task.path ? 'true' : undefined}
                            onClick={e => {
                              e.stopPropagation();
                              openTask(task.path);
                            }}
                            className="block text-sm font-medium text-foreground rounded-sm text-left hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {task.name}
                          </button>
                          <p className="text-xs text-foreground/70 dark:text-muted-foreground truncate max-w-[200px]">{task.folder}</p>
                        </div>
                      </td>
                      <td className={cn('px-4 py-3', column.status)}>
                        <StatusBadge status={task.status} />
                      </td>
                      <td className={cn('px-4 py-3', column.triggers)}>
                        <span className="text-sm text-foreground/70 dark:text-muted-foreground">
                          {task.triggers[0] ? taskTriggerText(t, task.triggers[0]) : '-'}
                          {task.triggers.length > 1 && (
                            <span className="text-xs text-foreground/70 dark:text-muted-foreground ml-1">
                              +{task.triggers.length - 1}
                            </span>
                          )}
                        </span>
                      </td>
                      <td className={cn('px-4 py-3', column.runs)}>
                        <span className="text-sm text-foreground/70 dark:text-muted-foreground">{task.nextRun ? formatDateTime(task.nextRun) : t('scheduledTasks.notScheduled')}</span>
                      </td>
                      <td className={cn('px-4 py-3', column.runs)}>
                        <span className="text-sm text-foreground/70 dark:text-muted-foreground">{task.lastRun ? formatDateTime(task.lastRun) : t('scheduledTasks.result.neverRun')}</span>
                      </td>
                      <td className={cn('px-4 py-3', column.result)}>
                        <ResultBadge code={task.lastResult} lastRun={task.lastRun} />
                      </td>
                      {/* Opaque, with the tint of its row on top: the other cells pass under it. */}
                      <td
                        className={cn(
                          'px-4 py-3 text-right sticky right-0 bg-card',
                          selectedTaskPath === task.path
                            ? 'bg-linear-to-r from-primary/10 to-primary/10'
                            : 'transition-colors group-hover:bg-muted'
                        )}
                      >
                        <div className="flex items-center justify-end gap-1">
                          <button
                            onClick={e => {
                              e.stopPropagation();
                              askRun(task);
                            }}
                            disabled={busy.has(task.path) || task.status === 'running'}
                            className="p-1.5 text-muted-foreground hover:text-success hover:bg-success/10 rounded transition-colors disabled:opacity-50"
                            title={t('scheduledTasks.runNow')}
                          >
                            {busy.has(task.path) ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : (
                              <Play className="h-4 w-4" />
                            )}
                          </button>
                          {task.status === 'disabled' ? (
                            <button
                              onClick={e => {
                                e.stopPropagation();
                                void handleEnableTask(task);
                              }}
                              disabled={busy.has(task.path)}
                              className="p-1.5 text-muted-foreground hover:text-primary hover:bg-primary/10 rounded transition-colors disabled:opacity-50"
                              title={t('common:actions.enable')}
                            >
                              <PlayCircle className="h-4 w-4" />
                            </button>
                          ) : (
                            <button
                              onClick={e => {
                                e.stopPropagation();
                                askDisable(task);
                              }}
                              disabled={busy.has(task.path)}
                              className="p-1.5 text-muted-foreground hover:text-foreground hover:bg-muted rounded transition-colors disabled:opacity-50"
                              title={t('common:actions.disable')}
                            >
                              <Pause className="h-4 w-4" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Detail Panel */}
        {selectedTaskPath && selectedTask && (
          // Tall enough on a phone to reach the top of the page while the task is still read.
          <div ref={detailRef} className="shrink-0 max-md:min-h-[70vh] md:w-1/4 md:min-w-[280px] md:max-w-[400px] md:shrink" data-testid="task-detail">
            <TaskDetailPanel
              key={selectedTaskPath}
              name={selectedTask.name}
              path={selectedTaskPath}
              task={taskDetails}
              error={taskError}
              history={taskHistory}
              historyLoading={historyLoading}
              historyError={historyError}
              actionsBusy={busy.has(selectedTaskPath)}
              onRetry={() => void handleSelectTask(selectedTaskPath)}
              onRetryHistory={() => void loadHistory(selectedTaskPath, loadSeq.current)}
              onClose={handleCloseDetail}
              onRun={() => askRun(selectedTask)}
              onEnable={() => void handleEnableTask(selectedTask)}
              onDisable={() => askDisable(selectedTask)}
            />
          </div>
        )}
      </div>

      {question}

      {/* Footer */}
      <div className="px-4 py-2 bg-card border-t text-sm text-muted-foreground flex flex-wrap items-center justify-between gap-x-4">
        <span className="min-w-0 wrap-break-word">
          {/* No count while there is nothing to count: not read yet, or not readable. */}
          {!loadError && !(loading && tasks.length === 0) && t('scheduledTasks.taskCount', { count: filteredTasks.length })}
          {searchQuery && t('scheduledTasks.matching', { query: searchQuery })}
          {selectedFolder !== '\\' && t('scheduledTasks.inFolder', { folder: selectedFolder })}
          {cut && !loadError && (
            <span className="ml-2" data-testid="tasks-coverage">{t('scheduledTasks.listCut', { count: tasks.length, limit: 500 })}</span>
          )}
        </span>
      </div>
    </div>
  );
}
