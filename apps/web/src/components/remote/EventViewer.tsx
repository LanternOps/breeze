import { useMemo, useRef, useState, useEffect, useCallback } from 'react';
import {
  Search,
  ChevronLeft,
  ChevronRight,
  Info,
  AlertTriangle,
  XCircle,
  Skull,
  Calendar,
  RefreshCw,
  Download,
  Filter,
  X,
  ChevronDown,
  Loader2,
  FileText,
  Clock,
  Hash,
  ExternalLink,
  HelpCircle
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Drawer } from '../shared/Drawer';
import { formatDate as formatUserDate, formatDateTime as formatUserDateTime } from '@/lib/dateTimeFormat';
import { ErrorState } from '@/components/shared/states';
import { useListFocus } from '@/components/shared/list/useListFocus';
import { useRetrying } from './useRetrying';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { toCsv } from '@/lib/csvExport';
import { downloadBlob } from '@/lib/downloadBlob';
import { fileDay, orgFilename } from '@/lib/downloadFilename';
import { STICKY_TABLE_HEAD } from '@/components/shared/stickyTableHead';

// Platform type
export type Platform = 'windows' | 'macos' | 'linux';

// Types - Windows uses capitalized levels, macOS uses lowercase
/** `Unknown`: the device used a word Breeze cannot read, for example in its own language. */
export type EventLevel = 'Information' | 'Warning' | 'Error' | 'Critical' | 'Verbose' | 'Unknown';
export type MacOSEventLevel = 'info' | 'warning' | 'error' | 'critical';
export type MacOSCategory = 'security' | 'hardware' | 'application' | 'system';

export type EventLog = {
  name: string;
  displayName: string;
  recordCount?: number;
  lastWriteTime?: string;
};

export type EventLogEntry = {
  recordId: string;
  logName: string;
  level: EventLevel;
  /** The device's own word, when `level` is `Unknown`. */
  levelText?: string;
  timeCreated: string;
  source: string;
  eventId: number | string;
  message: string;
  taskCategory?: string;
  keywords?: string[];
  userId?: string;
  computerName?: string;
  processId?: number;
  threadId?: number;
  rawXml?: string;
  // macOS-specific fields
  category?: MacOSCategory;
  details?: Record<string, unknown>;
};

export type EventFilter = {
  levels?: EventLevel[];
  startDate?: string;
  endDate?: string;
  sources?: string[];
  eventId?: number;
  /** Only events older than this record. */
  beforeRecordId?: string;
  category?: MacOSCategory;
};

export type EventPage = {
  events: EventLogEntry[];
  /** The device has older events that match. */
  hasMore: boolean;
  /** False when the device's agent did not use the filter: there may be matches it never looked for. */
  filterApplied: boolean;
};

export type EventViewerProps = {
  deviceId: string;
  deviceName?: string;
  platform?: Platform;
  logs?: EventLog[];
  selectedLog?: string;
  events?: EventLogEntry[];
  loading?: boolean;
  /**
   * Reason the top-level event-log LIST fetch failed, or null/undefined for
   * none. Surfaced through the same banner as a failed events query
   * (`fetchError`) so a device that never got past listing its logs (e.g.
   * offline, 503) reads the same as one whose query for the selected log
   * failed — never as an empty "No Events" table (#4935-style regression).
   */
  loadError?: string | null;
  onSelectLog?: (logName: string) => void;
  onQueryEvents?: (logName: string, filter: EventFilter) => Promise<EventPage>;
  /** Reads the list of logs again, after `loadError`. */
  onReloadLogs?: () => void;
  onGetEvent?: (logName: string, recordId: string) => Promise<EventLogEntry>;
};

// Normalize macOS lowercase levels to display levels
function normalizeLevel(level: string): EventLevel {
  switch (level.toLowerCase()) {
    case 'info':
    case 'information':
      return 'Information';
    case 'warning':
      return 'Warning';
    case 'error':
      return 'Error';
    case 'critical':
    case 'fault':
      return 'Critical';
    case 'verbose':
      return 'Verbose';
    default:
      return 'Unknown';
  }
}

/** The levels a person can ask for; `Unknown` is only ever an answer. */
const FILTER_LEVELS: EventLevel[] = ['Information', 'Warning', 'Error', 'Critical', 'Verbose'];

const RANGE_HOURS: Record<string, number> = { '1h': 1, '24h': 24, '7d': 24 * 7, '30d': 24 * 30 };

/** Windows event ids have at most five digits. */
const EVENT_ID = /^\d{1,5}$/;

// Default logs (Windows)
const defaultWindowsLogs: EventLog[] = [
  { name: 'System', displayName: 'System' },
  { name: 'Application', displayName: 'Application' },
  { name: 'Security', displayName: 'Security' },
  { name: 'Setup', displayName: 'Setup' }
];

// Default categories (macOS)
const defaultMacOSLogs: EventLog[] = [
  { name: 'security', displayName: 'Security' },
  { name: 'hardware', displayName: 'Hardware' },
  { name: 'application', displayName: 'Application' },
  { name: 'system', displayName: 'System' }
];

// Level configuration
const levelConfig: Record<EventLevel, { 
  icon: typeof Info; 
  color: string; 
  bgColor: string;
  badgeColor: string;
}> = {
  Information: {
    icon: Info,
    color: 'text-blue-600 dark:text-blue-400',
    bgColor: 'bg-blue-500/10',
    badgeColor: 'bg-blue-500/20 text-blue-700 dark:text-blue-400 border-blue-500/40'
  },
  Warning: {
    icon: AlertTriangle,
    color: 'text-yellow-600 dark:text-yellow-400',
    bgColor: 'bg-yellow-500/10',
    badgeColor: 'bg-yellow-500/20 text-yellow-700 dark:text-yellow-400 border-yellow-500/40'
  },
  Error: {
    icon: XCircle,
    color: 'text-red-600 dark:text-red-400',
    bgColor: 'bg-red-500/10',
    badgeColor: 'bg-red-500/20 text-red-700 dark:text-red-400 border-red-500/40'
  },
  Critical: {
    icon: Skull,
    color: 'text-red-700 dark:text-red-300',
    bgColor: 'bg-red-600/10',
    badgeColor: 'bg-red-600/30 text-red-800 dark:text-red-300 border-red-600/50'
  },
  Verbose: {
    icon: FileText,
    color: 'text-muted-foreground',
    bgColor: 'bg-muted',
    badgeColor: 'bg-muted text-foreground border-border'
  },
  Unknown: {
    icon: HelpCircle,
    color: 'text-muted-foreground',
    bgColor: 'bg-muted',
    badgeColor: 'bg-muted text-foreground border-border'
  }
};

// Format date/time
function formatDateTime(dateString?: string): string {
  if (!dateString) return '-';
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return dateString;
  
  return formatUserDateTime(date, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function formatRelativeTime(dateString: string, translate: (key: string, options?: Record<string, unknown>) => string): string {
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return dateString;

  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / (1000 * 60));
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffMins < 1) return translate('eventViewer.time.justNow');
  if (diffMins < 60) return translate('eventViewer.time.minutesAgo', { count: diffMins });
  if (diffHours < 24) return translate('eventViewer.time.hoursAgo', { count: diffHours });
  if (diffDays < 7) return translate('eventViewer.time.daysAgo', { count: diffDays });
  return formatUserDate(date);
}

function truncateMessage(message: string, maxLength: number = 80): string {
  if (message.length <= maxLength) return message;
  return message.substring(0, maxLength) + '...';
}

/** The time as ISO with its zone; the device's own word when it is not a time. */
function isoTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

// Export to CSV
function exportToCsv(events: EventLogEntry[], filename: string): void {
  const headers = ['Record ID', 'Level', 'Date/Time', 'Source', 'Event ID', 'Category', 'Message'];
  const rows = events.map(e => [
    e.recordId,
    e.level,
    isoTime(e.timeCreated),
    e.source,
    String(e.eventId),
    e.category || '',
    e.message
  ]);

  // Neutralize spreadsheet-formula injection from agent-supplied fields
  // (source/category/message) before quoting.
  const csvContent = toCsv(headers, rows);
  void downloadBlob(new Blob([csvContent], { type: 'text/csv;charset=utf-8;' }), filename);
}

export default function EventViewer({
  deviceId,
  deviceName,
  platform = 'windows',
  logs: propLogs,
  selectedLog: initialSelectedLog,
  events: initialEvents,
  loading: externalLoading = false,
  loadError,
  onSelectLog,
  onQueryEvents,
  onReloadLogs,
  onGetEvent
}: EventViewerProps) {
  const { t } = useTranslation('remote');
  const isMacOS = platform === 'macos';
  const defaultLogs = isMacOS ? defaultMacOSLogs : defaultWindowsLogs;
  const logs = propLogs || defaultLogs;
  // State
  const [selectedLog, setSelectedLog] = useState<string>(initialSelectedLog || (isMacOS ? 'security' : 'System'));
  const [loadedEvents, setEvents] = useState<EventLogEntry[]>(initialEvents || []);
  /** The filter those events are the answer to; null while none were asked for. */
  const [eventsOf, setEventsOf] = useState<string | null>(null);
  const [querying, setQuerying] = useState<'all' | 'older' | null>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const loading = externalLoading || querying === 'all';
  const [hasMore, setHasMore] = useState(false);
  const [filterApplied, setFilterApplied] = useState(true);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<{ recordId: string; reason: string } | null>(null);
  const [knownSources, setKnownSources] = useState<Set<string>>(new Set());
  /** Why the events could not be read, and for which filter. */
  const [fetchError, setFetchError] = useState<{ of: string; reason: string } | null>(null);
  const [selectedEvent, setSelectedEvent] = useState<EventLogEntry | null>(null);
  const [detailPanelOpen, setDetailPanelOpen] = useState(false);
  
  // Filters
  const [query, setQuery] = useState('');
  const [levelFilters, setLevelFilters] = useState<Set<EventLevel>>(new Set());
  const [sourceFilter, setSourceFilter] = useState('');
  const [eventIdFilter, setEventIdFilter] = useState('');
  // What was last asked for: the box, once the typing stops.
  const [askedEventId, setAskedEventId] = useState('');
  const [dateRangeFilter, setDateRangeFilter] = useState<string>('all');
  const [showFilters, setShowFilters] = useState(false);
  
  // Pagination
  const [chosenPage, setCurrentPage] = useState(1);
  const pageSize = 25;
  
  // Auto-refresh
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [refreshInterval, setRefreshInterval] = useState(30);

  // One question to the device: the levels, source, event id and dates are its
  // to filter. The text search is not: the device cannot search the messages.
  const deviceFilter = useCallback((): EventFilter => {
    const filter: EventFilter = {};
    if (levelFilters.size > 0) filter.levels = Array.from(levelFilters);
    if (sourceFilter) filter.sources = [sourceFilter];
    if (EVENT_ID.test(askedEventId)) filter.eventId = parseInt(askedEventId, 10);
    const hours = RANGE_HOURS[dateRangeFilter];
    if (hours) filter.startDate = new Date(Date.now() - hours * 3_600_000).toISOString();
    return filter;
  }, [levelFilters, sourceFilter, askedEventId, dateRangeFilter]);

  // The same filter asked again is the same key: the range, not the time it starts at.
  const filterKey = JSON.stringify([Array.from(levelFilters).sort(), sourceFilter, askedEventId, dateRangeFilter]);
  // Events of another filter never show as the answer to this one.
  const events = useMemo(
    () => (eventsOf === null || eventsOf === filterKey ? loadedEvents : []),
    [eventsOf, filterKey, loadedEvents],
  );

  // Ask once the typing stops, not for every digit.
  useEffect(() => {
    const timer = setTimeout(() => setAskedEventId(eventIdFilter), eventIdFilter ? 400 : 0);
    return () => clearTimeout(timer);
  }, [eventIdFilter]);

  // Only the answer to the newest question counts: a slow one for another log
  // or filter must not replace it.
  const querySeq = useRef(0);

  const readEvents = useCallback(async (older?: { beforeRecordId: string }) => {
    if (!onQueryEvents) return;

    const seq = ++querySeq.current;
    setQuerying(older ? 'older' : 'all');
    setOlderError(null);
    try {
      const result = await onQueryEvents(selectedLog, { ...deviceFilter(), ...older });
      if (seq !== querySeq.current) return;
      setEvents((loaded) => (older ? [...loaded, ...result.events] : result.events));
      setEventsOf(filterKey);
      if (!older) setFetchError(null);
      setHasMore(result.hasMore);
      setFilterApplied(result.filterApplied);
      setKnownSources((known) => new Set([...known, ...result.events.map((event) => event.source).filter(Boolean)]));
    } catch (error) {
      console.error('Failed to fetch events:', error);
      if (seq !== querySeq.current) return;
      // Preserve the actual reason (e.g. the API's "The device is offline."
      // for a 503 device_offline response) instead of overwriting it with a
      // generic string — losing that reason is what made an offline device
      // indistinguishable from a genuinely empty log (#4935-style).
      const reason = error instanceof Error ? error.message : t('remoteToolsPage.errors.queryEvents');
      if (older) {
        setOlderError(reason);
      } else {
        setEvents([]);
        setHasMore(false);
        setFilterApplied(true);
        setFetchError({ of: filterKey, reason });
      }
    } finally {
      if (seq === querySeq.current) setQuerying(null);
    }
  }, [onQueryEvents, selectedLog, deviceFilter, filterKey, t]);

  const handleRefresh = useCallback(() => readEvents(), [readEvents]);

  // The events stay while the same question is asked again; only an answer replaces them.
  // Nor does a failure of another filter: this one is being asked.
  const failure = loadError || (fetchError?.of === filterKey ? fetchError.reason : null);
  const firstRead = loading && !failure && events.length === 0;
  const title = isMacOS
    ? t('eventViewer.eventsTitle', { name: selectedLog.charAt(0).toUpperCase() + selectedLog.slice(1) })
    : t('eventViewer.logTitle', { name: selectedLog });
  useListFocus(mainRef, title);
  const { retrying, startRetry } = useRetrying(loading);

  const handleLoadOlder = () => {
    const last = events[events.length - 1];
    if (last && !querying) void readEvents({ beforeRecordId: last.recordId });
  };

  // Retry reads what failed: the list of logs, the events, or both.
  const handleRetry = () => {
    if (loading) return;
    startRetry();
    if (loadError) onReloadLogs?.();
    void readEvents();
  };

  // Reset events when no query handler is set and no events are provided
  useEffect(() => {
    if (!initialEvents && !onQueryEvents) {
      setEvents([]);
    }
  }, [initialEvents, onQueryEvents, selectedLog]);

  // Auto-refresh effect
  useEffect(() => {
    if (!autoRefresh) return;

    const interval = setInterval(() => {
      void handleRefresh();
    }, refreshInterval * 1000);

    return () => clearInterval(interval);
  }, [autoRefresh, refreshInterval, handleRefresh]);

  useEffect(() => {
    if (!onQueryEvents) return;
    void handleRefresh();
  }, [handleRefresh, onQueryEvents]);

  // Handle log selection
  const handleSelectLog = useCallback((logName: string) => {
    if (logName !== selectedLog) {
      // Nothing of the earlier log stays under the name of this one.
      setEvents([]);
      setHasMore(false);
      setFilterApplied(true);
      setKnownSources(new Set());
      setSourceFilter('');
      // The same log is not read again by this, so its failure stands.
      setFetchError(null);
    }
    setSelectedLog(logName);
    setCurrentPage(1);
    setSelectedEvent(null);
    setDetailPanelOpen(false);
    onSelectLog?.(logName);

    if (!onQueryEvents) {
      setEvents([]);
    }
  }, [onSelectLog, onQueryEvents, selectedLog]);

  // Handle event selection
  const handleSelectEvent = useCallback(async (event: EventLogEntry) => {
    setSelectedEvent(event);
    setDetailError(null);
    setDetailPanelOpen(true);

    const stillOpen = (current: EventLogEntry | null) =>
      current?.recordId === event.recordId && current.logName === event.logName;
    if (onGetEvent) {
      try {
        const fullEvent = await onGetEvent(selectedLog, event.recordId);
        setSelectedEvent((current) => (stillOpen(current) ? fullEvent : current));
      } catch (error) {
        console.error('Failed to fetch event details:', error);
        const reason = error instanceof Error ? error.message : t('remoteToolsPage.errors.eventDetails');
        setDetailError({ recordId: event.recordId, reason });
      }
    }
  }, [onGetEvent, selectedLog, t]);

  // Toggle level filter
  const toggleLevelFilter = (level: EventLevel) => {
    const newFilters = new Set(levelFilters);
    if (newFilters.has(level)) {
      newFilters.delete(level);
    } else {
      newFilters.add(level);
    }
    setLevelFilters(newFilters);
    setCurrentPage(1);
  };

  // The sources seen so far in this log. Not only those in the list: with one
  // source chosen the device sends no other.
  const availableSources = useMemo(() => Array.from(knownSources).sort(), [knownSources]);

  // Search the loaded events. Everything else was filtered by the device.
  const filteredEvents = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    if (normalizedQuery.length === 0) return events;
    return events.filter(event =>
      event.message.toLowerCase().includes(normalizedQuery) ||
      event.source.toLowerCase().includes(normalizedQuery) ||
      String(event.eventId).includes(normalizedQuery)
    );
  }, [events, query]);

  // How far back the loaded events go: the last one that has a time.
  const oldestTime = useMemo(() => [...events].reverse().find(event => event.timeCreated)?.timeCreated, [events]);

  // Pagination
  const totalPages = Math.ceil(filteredEvents.length / pageSize);
  // A refresh can bring fewer events than the page that was open needs.
  const currentPage = Math.min(chosenPage, Math.max(totalPages, 1));
  const startIndex = (currentPage - 1) * pageSize;
  const paginatedEvents = filteredEvents.slice(startIndex, startIndex + pageSize);

  // Clear all filters
  const clearFilters = () => {
    setQuery('');
    setLevelFilters(new Set());
    setSourceFilter('');
    setEventIdFilter('');
    setDateRangeFilter('all');
    setCurrentPage(1);
  };

  const hasActiveFilters = query || levelFilters.size > 0 || sourceFilter || eventIdFilter || dateRangeFilter !== 'all';

  return (
    <div data-testid="two-panes" className="flex h-auto shrink-0 flex-col rounded-lg border bg-card shadow-xs overflow-hidden sm:h-full sm:shrink sm:flex-row sm:max-lg:min-h-fit lg:u-min-h-px-600">
      {/* Log List: beside the events, on a phone above them */}
      <div className="shrink-0 border-b bg-muted/30 flex flex-col sm:w-1/5 sm:min-w-[200px] sm:shrink sm:border-b-0 sm:border-r">
        <div className="p-4 border-b">
          <h3 className="font-semibold text-sm uppercase tracking-wide text-muted-foreground">
            {isMacOS ? t('eventViewer.categories') : t('eventViewer.eventLogs')}
          </h3>
          {deviceName && (
            <p className="text-xs text-muted-foreground mt-1 truncate" title={deviceName}>
              {deviceName}
            </p>
          )}
        </div>
        <nav className="max-h-48 overflow-y-auto p-2 sm:max-h-none sm:flex-1 sm:max-lg:basis-0">
          {logs.map((log) => (
            <button
              key={log.name}
              type="button"
              onClick={() => handleSelectLog(log.name)}
              className={cn(
                'w-full flex items-center gap-3 px-3 py-2.5 rounded-md text-left transition-colors',
                selectedLog === log.name
                  ? 'bg-primary/10 text-primary border border-primary/20'
                  : 'hover:bg-muted text-foreground'
              )}
            >
              <FileText className="h-4 w-4 shrink-0" />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium truncate">{log.displayName}</p>
                {log.recordCount !== undefined && (
                  <p className="text-xs text-muted-foreground">
                    {t('eventViewer.eventCount', { count: log.recordCount })}
                  </p>
                )}
              </div>
            </button>
          ))}
        </nav>
      </div>

      {/* Main Content */}
      <div ref={mainRef} className="flex-1 flex flex-col overflow-hidden sm:max-lg:u-min-h-px-600">
        {/* Toolbar */}
        <div className="p-4 border-b bg-muted/20">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="min-w-0 text-lg font-semibold wrap-break-word">{title}</h2>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              {/* Search */}
              <div className="relative">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="search"
                  placeholder={t('eventViewer.searchPlaceholder')}
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setCurrentPage(1);
                  }}
                  className="h-9 w-48 rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                />
              </div>

              {/* Filter toggle */}
              <button
                type="button"
                onClick={() => setShowFilters(!showFilters)}
                className={cn(
                  'flex items-center gap-2 h-9 px-3 rounded-md border text-sm font-medium transition-colors',
                  showFilters || hasActiveFilters
                    ? 'bg-primary/10 border-primary/40 text-primary'
                    : 'hover:bg-muted'
                )}
              >
                <Filter className="h-4 w-4" />
                {t('eventViewer.filters')}
                {hasActiveFilters && (
                  <span className="ml-1 px-1.5 py-0.5 rounded-full bg-primary text-primary-foreground text-xs">
                    {(levelFilters.size > 0 ? 1 : 0) + 
                     (sourceFilter ? 1 : 0) + 
                     (eventIdFilter ? 1 : 0) + 
                     (dateRangeFilter !== 'all' ? 1 : 0)}
                  </span>
                )}
              </button>

              {/* Refresh */}
              <button
                type="button"
                onClick={() => { if (!loading) void handleRefresh(); }}
                aria-disabled={loading || undefined}
                className="flex items-center gap-2 h-9 px-3 rounded-md border hover:bg-muted text-sm font-medium aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
                {t('common:actions.refresh')}
              </button>

              {/* Auto-refresh */}
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setAutoRefresh(!autoRefresh)}
                  className={cn(
                    'flex items-center gap-2 h-9 px-3 rounded-md border text-sm font-medium transition-colors',
                    autoRefresh
                      ? 'bg-green-500/10 border-green-500/40 text-green-700 dark:text-green-400'
                      : 'hover:bg-muted'
                  )}
                >
                  <Clock className="h-4 w-4" />
                  {autoRefresh ? refreshInterval + 's' : t('eventViewer.auto')}
                </button>
              </div>

              {/* Export */}
              <button
                type="button"
                onClick={() => exportToCsv(filteredEvents, orgFilename(deviceName || deviceId, orgFilename(selectedLog, `events-${fileDay()}.csv`)))}
                disabled={filteredEvents.length === 0}
                className="flex items-center gap-2 h-9 px-3 rounded-md border hover:bg-muted text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Download className="h-4 w-4" />
                {t('eventViewer.exportEvents', { count: filteredEvents.length })}
              </button>
            </div>
          </div>

          {/* Filter Panel */}
          {showFilters && (
            <div className="mt-4 p-4 rounded-md border bg-background">
              <div className="flex flex-wrap items-center gap-4">
                {/* Level filters */}
                <div>
                  <label className="text-xs font-medium text-muted-foreground mb-2 block">{t('eventViewer.fields.level')}</label>
                  <div className="flex flex-wrap items-center gap-1">
                    {FILTER_LEVELS.map((level) => {
                      const config = levelConfig[level];
                      const Icon = config.icon;
                      const isActive = levelFilters.has(level);
                      return (
                        <button
                          key={level}
                          type="button"
                          onClick={() => toggleLevelFilter(level)}
                          className={cn(
                            'flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border text-xs font-medium transition-colors',
                            isActive
                              ? config.badgeColor
                              : 'hover:bg-muted border-transparent'
                          )}
                        >
                          <Icon className={cn('h-3.5 w-3.5', isActive ? config.color : 'text-muted-foreground')} />
                          {t(/* i18n-dynamic */ `eventViewer.levels.${level.toLowerCase()}`)}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Source filter */}
                <div className="max-w-full">
                  <label className="text-xs font-medium text-muted-foreground mb-2 block">{t('eventViewer.fields.source')}</label>
                  <select
                    value={sourceFilter}
                    onChange={(e) => {
                      setSourceFilter(e.target.value);
                      setCurrentPage(1);
                    }}
                    className="h-8 max-w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  >
                    <option value="">{t('eventViewer.allSources')}</option>
                    {availableSources.map((source) => (
                      <option key={source} value={source}>{source}</option>
                    ))}
                  </select>
                </div>

                {/* Event ID filter */}
                <div>
                  <label className="text-xs font-medium text-muted-foreground mb-2 block">{t('eventViewer.fields.eventId')}</label>
                  <input
                    type="text"
                    placeholder={t('eventViewer.eventIdPlaceholder')}
                    value={eventIdFilter}
                    onChange={(e) => {
                      setEventIdFilter(e.target.value.replace(/\D/g, '').slice(0, 5));
                      setCurrentPage(1);
                    }}
                    className="h-8 w-24 rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                </div>

                {/* Date range filter */}
                <div>
                  <label className="text-xs font-medium text-muted-foreground mb-2 block">{t('eventViewer.dateRange')}</label>
                  <select
                    value={dateRangeFilter}
                    onChange={(e) => {
                      setDateRangeFilter(e.target.value);
                      setCurrentPage(1);
                    }}
                    className="h-8 rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  >
                    <option value="all">{t('eventViewer.ranges.allTime')}</option>
                    <option value="1h">{t('eventViewer.ranges.lastHour')}</option>
                    <option value="24h">{t('eventViewer.ranges.last24Hours')}</option>
                    <option value="7d">{t('eventViewer.ranges.last7Days')}</option>
                    <option value="30d">{t('eventViewer.ranges.last30Days')}</option>
                  </select>
                </div>

                {/* Clear filters */}
                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={clearFilters}
                    className="flex items-center gap-1 h-8 px-2 text-sm text-muted-foreground hover:text-foreground self-end"
                  >
                    <X className="h-4 w-4" />
                    {t('eventViewer.clearAll')}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Event Table */}
        <div className="max-h-96 flex-auto overflow-auto sm:max-h-none sm:flex-1 sm:max-lg:min-h-64 sm:max-lg:basis-0">
          {firstRead ? (
            <div className="flex items-center justify-center h-full">
              <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <table className="min-w-full divide-y" aria-busy={loading || undefined}>
              <thead className={STICKY_TABLE_HEAD}>
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3 w-24">{t('eventViewer.fields.level')}</th>
                  <th className="px-4 py-3 w-44">{t('eventViewer.fields.dateTime')}</th>
                  <th className="px-4 py-3 w-48">{t('eventViewer.fields.source')}</th>
                  <th className="px-4 py-3 w-20">{isMacOS ? 'ID' : t('eventViewer.fields.eventId')}</th>
                  <th className="px-4 py-3">{t('eventViewer.fields.message')}</th>
                </tr>
              </thead>
              <tbody className={cn('divide-y', loading && 'opacity-60')}>
                {failure ? null : paginatedEvents.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-12 text-center text-sm text-muted-foreground">
                      {!onQueryEvents
                        ? t('eventViewer.noHandler')
                        : hasActiveFilters
                          ? t('eventViewer.noMatches')
                          : t('eventViewer.noEvents')}
                    </td>
                  </tr>
                ) : (
                  paginatedEvents.map((event) => {
                    const normalized = normalizeLevel(event.level);
                    const config = levelConfig[normalized];
                    const Icon = config.icon;
                    const level = t(/* i18n-dynamic */ `eventViewer.levels.${normalized.toLowerCase()}`);
                    return (
                      <tr
                        key={event.recordId}
                        data-focus-row={event.recordId}
                        onClick={() => handleSelectEvent(event)}
                        className={cn(
                          'cursor-pointer transition hover:bg-muted/40',
                          selectedEvent?.recordId === event.recordId && 'bg-primary/5'
                        )}
                      >
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            data-testid="event-open"
                            aria-haspopup="dialog"
                            aria-label={t('eventViewer.showDetails', {
                              level,
                              source: event.source,
                              eventId: event.eventId,
                              time: formatDateTime(event.timeCreated),
                            })}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleSelectEvent(event);
                            }}
                            className={cn(
                              'inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-xs font-medium hover:underline',
                              config.bgColor,
                              config.color
                            )}
                          >
                            <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                            {level}
                          </button>
                          {event.levelText && <span className="mt-0.5 block text-xs text-muted-foreground">{event.levelText}</span>}
                        </td>
                        <td className="px-4 py-3 text-sm">
                          <div className="flex flex-col">
                            <span>{formatDateTime(event.timeCreated)}</span>
                            <span className="text-xs text-muted-foreground">
                              {formatRelativeTime(event.timeCreated, (key, options) => t(/* i18n-dynamic */ key, options))}
                            </span>
                          </div>
                        </td>
                        <td className="px-4 py-3 text-sm font-medium truncate max-w-[200px]" title={event.source}>
                          {event.source}
                        </td>
                        <td className="px-4 py-3 text-sm font-mono">
                          {event.eventId}
                        </td>
                        <td className="px-4 py-3 text-sm text-muted-foreground">
                          {truncateMessage(event.message)}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          )}
          {/* Always here, so that a failure is read out once, when it comes. */}
          <div role="status">
            {failure && (
              <div className="flex flex-col items-center gap-2 px-4 pt-12 text-center">
                <XCircle className="h-8 w-8 text-destructive" aria-hidden="true" />
                <p className={cn('text-sm', retrying ? 'text-muted-foreground' : 'text-destructive')}>{retrying ? t('common:states.loading') : failure}</p>
              </div>
            )}
          </div>
          {failure && (
            <div className="flex justify-center px-4 pb-12 pt-4">
              <button
                type="button"
                onClick={handleRetry}
                aria-disabled={loading || undefined}
                className="flex items-center gap-2 px-3 py-1.5 rounded-md border text-sm hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} aria-hidden="true" />
                {t('common:actions.retry')}
              </button>
            </div>
          )}
        </div>

        {/* What the list covers */}
        {!firstRead && !failure && onQueryEvents && (
          <div className="border-t bg-muted/20 px-4 py-3 text-sm text-muted-foreground">
            {events.length > 0 && (
              <p data-testid="events-coverage">
                {oldestTime
                  ? t('eventViewer.coverage.loadedSince', { count: events.length, date: formatDateTime(oldestTime) })
                  : t('eventViewer.coverage.loaded', { count: events.length })}
                {' '}
                {hasMore ? t('eventViewer.coverage.more') : filterApplied && t('eventViewer.coverage.all')}
                {query.trim() && <> {t('eventViewer.coverage.search', { count: filteredEvents.length })}</>}
              </p>
            )}
            {!filterApplied && (
              <p className="text-warning" data-testid="events-filter-ignored">{t('eventViewer.coverage.filterIgnored')}</p>
            )}
            {olderError && (
              <div className="mt-2">
                <ErrorState size="sm" title={t('eventViewer.coverage.olderFailed')} message={olderError} testId="events-older-error" />
              </div>
            )}
            {hasMore && events.length > 0 && (
              <button
                type="button"
                onClick={handleLoadOlder}
                aria-disabled={querying !== null || undefined}
                className="mt-2 flex h-9 items-center gap-2 rounded-md border bg-background px-3 text-sm font-medium text-foreground hover:bg-muted aria-disabled:opacity-50"
                data-testid="events-load-older"
              >
                {querying === 'older' && <Loader2 className="h-4 w-4 animate-spin" />}
                {t('eventViewer.coverage.loadOlder')}
              </button>
            )}
          </div>
        )}

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="p-4 border-t flex flex-wrap items-center justify-between gap-2 bg-muted/20">
            <p className="text-sm text-muted-foreground">
              {t('eventViewer.showing', { start: startIndex + 1, end: Math.min(startIndex + pageSize, filteredEvents.length), total: filteredEvents.length })}
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setCurrentPage(Math.max(1, currentPage - 1))}
                aria-disabled={currentPage === 1 || undefined}
                aria-label={t('common:actions.previousPage')}
                className="flex h-9 w-9 items-center justify-center rounded-md border hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="text-sm">
                {t('eventViewer.page', { current: currentPage, total: totalPages })}
              </span>
              <button
                type="button"
                onClick={() => setCurrentPage(Math.min(totalPages, currentPage + 1))}
                aria-disabled={currentPage === totalPages || undefined}
                aria-label={t('common:actions.nextPage')}
                className="flex h-9 w-9 items-center justify-center rounded-md border hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Event Detail Panel */}
      <Drawer
        open={detailPanelOpen && selectedEvent !== null}
        onClose={() => setDetailPanelOpen(false)}
        title={t('eventViewer.detailsTitle')}
        width="max-w-lg"
        dataTestId="event-detail"
      >
        {selectedEvent && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex items-center gap-3 border-b bg-muted/30 p-4">
              {(() => {
                const config = levelConfig[normalizeLevel(selectedEvent.level)];
                const Icon = config.icon;
                return (
                  <div className={cn('flex h-10 w-10 items-center justify-center rounded-full', config.bgColor)}>
                    <Icon className={cn('h-5 w-5', config.color)} />
                  </div>
                );
              })()}
              <p className="text-sm text-muted-foreground">{t('eventViewer.recordId', { id: selectedEvent.recordId })}</p>
            </div>

            {/* Panel Content */}
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              <div className="space-y-4">
                {detailError?.recordId === selectedEvent.recordId && (
                  <ErrorState
                    size="sm"
                    title={t('eventViewer.detailsFailed')}
                    hint={t('eventViewer.detailsFromList')}
                    message={detailError.reason}
                    onRetry={() => void handleSelectEvent(selectedEvent)}
                    testId="event-detail-error"
                  />
                )}
                {/* Summary */}
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">{t('eventViewer.fields.level')}</label>
                    {(() => {
                      const normalized = normalizeLevel(selectedEvent.level);
                      const cfg = levelConfig[normalized];
                      const LevelIcon = cfg.icon;
                      return (
                        <div className={cn(
                          'mt-1 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-sm font-medium',
                          cfg.bgColor,
                          cfg.color
                        )}>
                          <LevelIcon className="h-4 w-4" />
                          {t(/* i18n-dynamic */ `eventViewer.levels.${normalized.toLowerCase()}`)}
                        </div>
                      );
                    })()}
                  </div>
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">{t('eventViewer.fields.eventId')}</label>
                    <p className="mt-1 text-sm font-mono">{selectedEvent.eventId}</p>
                  </div>
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">{t('eventViewer.fields.dateTime')}</label>
                    <p className="mt-1 text-sm">{formatDateTime(selectedEvent.timeCreated)}</p>
                  </div>
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">{isMacOS ? t('eventViewer.fields.category') : t('eventViewer.fields.logName')}</label>
                    <p className="mt-1 text-sm">{isMacOS ? selectedEvent.category || selectedEvent.logName : selectedEvent.logName}</p>
                  </div>
                </div>

                <hr />

                {/* Source */}
                <div>
                  <label className="text-xs font-medium text-muted-foreground">{t('eventViewer.fields.source')}</label>
                  <p className="mt-1 text-sm">{selectedEvent.source}</p>
                </div>

                {/* Task Category */}
                {selectedEvent.taskCategory && (
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">{t('eventViewer.fields.taskCategory')}</label>
                    <p className="mt-1 text-sm">{selectedEvent.taskCategory}</p>
                  </div>
                )}

                {/* Computer */}
                {selectedEvent.computerName && (
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">{t('eventViewer.fields.computer')}</label>
                    <p className="mt-1 text-sm">{selectedEvent.computerName}</p>
                  </div>
                )}

                {/* Process/Thread ID */}
                {(selectedEvent.processId || selectedEvent.threadId) && (
                  <div className="grid grid-cols-2 gap-4">
                    {selectedEvent.processId && (
                      <div>
                        <label className="text-xs font-medium text-muted-foreground">{t('eventViewer.fields.processId')}</label>
                        <p className="mt-1 text-sm font-mono">{selectedEvent.processId}</p>
                      </div>
                    )}
                    {selectedEvent.threadId && (
                      <div>
                        <label className="text-xs font-medium text-muted-foreground">{t('eventViewer.fields.threadId')}</label>
                        <p className="mt-1 text-sm font-mono">{selectedEvent.threadId}</p>
                      </div>
                    )}
                  </div>
                )}

                {/* User */}
                {selectedEvent.userId && (
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">{t('common:labels.user')}</label>
                    <p className="mt-1 text-sm font-mono">{selectedEvent.userId}</p>
                  </div>
                )}

                <hr />

                {/* Message */}
                <div>
                  <label className="text-xs font-medium text-muted-foreground">{t('eventViewer.fields.message')}</label>
                  <div className="mt-2 p-3 rounded-md bg-muted/50 border">
                    <p className="text-sm whitespace-pre-wrap wrap-break-word">{selectedEvent.message}</p>
                  </div>
                </div>

                {/* Keywords */}
                {selectedEvent.keywords && selectedEvent.keywords.length > 0 && (
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">{t('eventViewer.fields.keywords')}</label>
                    <div className="mt-2 flex flex-wrap gap-1">
                      {selectedEvent.keywords.map((keyword, index) => (
                        <span
                          key={index}
                          className="inline-flex items-center px-2 py-0.5 rounded-full bg-muted text-xs"
                        >
                          {keyword}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {/* Raw XML (Windows) */}
                {selectedEvent.rawXml && (
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">{t('eventViewer.fields.rawXml')}</label>
                    <pre className="mt-2 p-3 rounded-md bg-muted/50 border text-xs overflow-x-auto">
                      {selectedEvent.rawXml}
                    </pre>
                  </div>
                )}

                {/* Details JSON (macOS) */}
                {selectedEvent.details && Object.keys(selectedEvent.details).length > 0 && (
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">{t('eventViewer.fields.details')}</label>
                    <pre className="mt-2 p-3 rounded-md bg-muted/50 border text-xs overflow-x-auto">
                      {JSON.stringify(selectedEvent.details, null, 2)}
                    </pre>
                  </div>
                )}
              </div>
            </div>

            {/* Panel Footer */}
            <div className="p-4 border-t bg-muted/30 flex items-center gap-2">
              {!isMacOS && (
                <a
                  href={'https://docs.microsoft.com/en-us/windows/win32/eventlog/event-identifiers?search=' + selectedEvent.eventId}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-2 px-3 py-2 rounded-md border hover:bg-muted text-sm"
                >
                  <ExternalLink className="h-4 w-4" />
                  {t('eventViewer.lookupEventId')}
                </a>
              )}
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard.writeText(selectedEvent.message);
                }}
                className="flex items-center gap-2 px-3 py-2 rounded-md border hover:bg-muted text-sm"
              >
                {t('eventViewer.copyMessage')}
              </button>
            </div>
          </div>
        )}
      </Drawer>
    </div>
  );
}
