import { scrollWithinNearest } from '@/lib/scrollWithin';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PlusCircle } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useLive } from '@/hooks/useLive';
import { formatNumber } from '@/lib/i18n/format';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { oneValuePerField, valueOfField } from '../patches/oneValueFilter';
import { CHIP_TONE } from '../shared/chipTones';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EntityLink } from '../shared/EntityLink';
import { FilterBar } from '../shared/filter';
import { ObjectList, type ListColumn, type ListQueryState, type ListSource, type ObjectAction } from '../shared/list';
import { EmptyState, LoadErrorState, MissingValue, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';

type TemplateRow = {
  id: string;
  /** Null for a built-in template, which every organization has. */
  orgId: string | null;
  name: string;
  vendor: string;
  deviceType: string;
  oidCount: number;
  /** Null when the usage could not be read, or belongs to no chosen organization. */
  usageCount: number | null;
  source: 'builtin' | 'custom';
};

type Props = {
  selectedTemplateId?: string;
  onSelectTemplate?: (templateId: string) => void;
  onCreateTemplate?: () => void;
  onTemplateDeleted?: (templateId: string) => void;
  refreshToken?: number;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function normalizeTemplate(raw: Record<string, unknown>, usageMap: Map<string, number> | null): TemplateRow {
  const id = String(raw.id ?? '');
  const source = String(raw.source ?? '').toLowerCase() === 'builtin' ? 'builtin' : 'custom';
  return {
    id,
    orgId: typeof raw.orgId === 'string' ? raw.orgId : null,
    name: String(raw.name ?? ''),
    vendor: String(raw.vendor ?? ''),
    deviceType: String(raw.deviceClass ?? raw.deviceType ?? ''),
    oidCount: Number(raw.oidCount ?? (Array.isArray(raw.oids) ? raw.oids.length : 0)),
    usageCount: usageMap ? usageMap.get(id) ?? 0 : null,
    source
  };
}

/** The answer names only the templates that a device uses. Throws when it carries no usage at all. */
function parseTemplateUsage(payload: unknown): Map<string, number> {
  const usageRows = asRecord(asRecord(payload)?.data)?.templateUsage;
  if (!Array.isArray(usageRows)) throw new Error('No template usage in the answer of /snmp/dashboard');
  const map = new Map<string, number>();
  usageRows.forEach((item) => {
    const row = asRecord(item);
    const id = row?.templateId;
    const count = row?.deviceCount;
    if (typeof id === 'string') {
      map.set(id, Number(count ?? 0));
    }
  });
  return map;
}

/** One read of the page: its parsed answer, or why there is none. A null failure is an ended session. */
type Read<T> = { ok: true; value: T } | { ok: false; status?: number; error: LoadError | null };

async function read<T>(url: string, parse: (payload: unknown) => T): Promise<Read<T>> {
  try {
    const response = await fetchWithAuth(url);
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) return { ok: false, status: response.status, error: loadErrorFromStatus(response.status, payload) };
    return { ok: true, value: parse(payload) };
  } catch (err) {
    return { ok: false, error: loadErrorFromThrown(err) };
  }
}

function parseTemplates(payload: unknown): Record<string, unknown>[] {
  const root = asRecord(payload);
  const rows = root?.data ?? root?.templates;
  if (!Array.isArray(rows)) throw new Error('No list in the answer of /snmp/templates');
  return rows.map(asRecord).filter((row): row is Record<string, unknown> => row !== null);
}

const SOURCES = ['builtin', 'custom'] as const;
const FILTER_VALUES = { source: SOURCES };
const DEFAULT_COLUMNS = ['name', 'organization', 'vendor', 'deviceType', 'oids', 'usage'];
const BY_NAME = { key: 'name', dir: 'asc' } as const;
const NO_TEMPLATES: TemplateRow[] = [];

function matchesTemplate(template: TemplateRow, { filter, search }: ListQueryState): boolean {
  const source = valueOfField(filter, 'source');
  if (source !== null && template.source !== source) return false;
  const needle = search.trim().toLowerCase();
  return needle === '' || [template.name, template.vendor, template.deviceType].some((text) => text.toLowerCase().includes(needle));
}

function scrollToEditor() {
  const editor = document.getElementById('snmp-template-editor');
  if (editor) scrollWithinNearest(editor, { block: 'start', behavior: 'smooth' });
}

/** What the list can be filtered by, as its filter bar names it. */
export function snmpTemplateFilterFields(t: TFunction): FilterFieldDefinition[] {
  return [{
    key: 'source', label: t('longTail.snmp.SNMPTemplateList.source'), category: 'snmpTemplate', categoryLabel: t('longTail.snmp.SNMPTemplateList.title'),
    type: 'enum', operators: ['equals'], enumValues: [...SOURCES],
    enumLabels: { builtin: t('longTail.snmp.SNMPTemplateList.builtIn'), custom: t('longTail.snmp.SNMPTemplateList.custom') },
  }];
}

export default function SNMPTemplateList({
  selectedTemplateId,
  onSelectTemplate,
  onCreateTemplate,
  onTemplateDeleted,
  refreshToken = 0
}: Props = {}) {
  const { t } = useTranslation(['common', 'networkAssets']);
  const { currentOrgId, organizations } = useOrgStore();
  const { can } = usePermissions();
  const mayWrite = can('devices', 'write');
  // Null until a read of the templates answered.
  const [templates, setTemplates] = useState<TemplateRow[] | null>(null);
  const templatesRef = useRef(templates);
  templatesRef.current = templates;
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [usageError, setUsageError] = useState<LoadError | null>(null);
  // Without the usage the delete waits: it was not read, or it is counted for one organization and none is chosen.
  const [usageHint, deleteHeld] = currentOrgId
    ? [t('longTail.snmp.SNMPTemplateList.usageUnknown'), t('longTail.snmp.SNMPTemplateList.deleteHeld')]
    : [t('networkAssets:pages.chooseOrgForUse'), t('networkAssets:pages.useUnknown')];
  const readSeq = useRef(0);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TemplateRow | null>(null);

  const rowsOrg = useRef(currentOrgId);

  const live = useLive();
  const fetchTemplates = useCallback(async () => {
    if (!live.current) return;
    const seq = ++readSeq.current;
    // The usage is counted per organization: another organization's numbers do not stand in.
    if (rowsOrg.current !== currentOrgId) {
      rowsOrg.current = currentOrgId;
      templatesRef.current = null;
      setTemplates(null);
    }
    // Rows that could not be read again say so until they could.
    if (!templatesRef.current) setLoadError(null);
    setUsageError(null);

    const [rows, usage] = await Promise.all([
      read('/snmp/templates', parseTemplates),
      currentOrgId ? read(`/snmp/dashboard?orgId=${encodeURIComponent(currentOrgId)}`, parseTemplateUsage) : null
    ]);
    if (seq !== readSeq.current) return;

    if ((!rows.ok && rows.status === 401) || (usage && !usage.ok && usage.status === 401)) {
      void navigateTo('/login', { replace: true });
      return;
    }

    const usageMap = usage?.ok ? usage.value : null;
    if (!rows.ok) {
      setLoadError(rows.error);
      if (rows.error && !rows.error.retryable) {
        setTemplates(null);
        return;
      }
      // The rows stay, but not their old usage: it must not free a delete.
      setTemplates((prev) => prev && prev.map((row) => ({ ...row, usageCount: usageMap ? usageMap.get(row.id) ?? 0 : null })));
      return;
    }
    setLoadError(null);
    if (usage && !usage.ok) setUsageError(usage.error);
    setTemplates(rows.value.map((row) => normalizeTemplate(row, usageMap)).filter((row) => row.id));
  }, [currentOrgId, live]);

  useEffect(() => {
    void fetchTemplates();
  }, [fetchTemplates, refreshToken]);

  const handleSelectTemplate = useCallback((templateId: string) => {
    onSelectTemplate?.(templateId);
    scrollToEditor();
  }, [onSelectTemplate]);

  const handleCreateTemplate = useCallback(() => {
    if (onCreateTemplate) {
      onCreateTemplate();
    } else {
      onSelectTemplate?.('');
    }
    scrollToEditor();
  }, [onCreateTemplate, onSelectTemplate]);

  const handleConfirmDelete = async () => {
    const template = deleteTarget;
    if (!template) return;

    setDeleteTarget(null);
    setDeletingId(template.id);
    try {
      await runAction({
        request: () => fetchWithAuth(`/snmp/templates/${template.id}`, { method: 'DELETE' }),
        successMessage: t('longTail.snmp.SNMPTemplateList.toasts.templateDeleted', { name: template.name }),
        errorFallback: t('longTail.snmp.SNMPTemplateList.errors.deleteTemplate'),
        friendly: (code) => (code === 'TEMPLATE_IN_USE'
          ? t('longTail.snmp.SNMPTemplateList.errors.templateInUse', { name: template.name })
          : undefined),
      });
      await fetchTemplates();
      onTemplateDeleted?.(template.id);
    } catch (err) {
      handleActionError(err, t('longTail.snmp.SNMPTemplateList.errors.deleteTemplate'));
      // In use: the usage in the list was old, or a device was added since. Gone: somebody else deleted it.
      if (err instanceof ActionError && (err.status === 409 || err.status === 404)) await fetchTemplates();
    } finally {
      setDeletingId(null);
    }
  };

  const columns = useMemo<ListColumn<TemplateRow>[]>(() => {
    const orgName = (orgId: string) => organizations.find(({ id }) => id === orgId)?.name ?? t('common:labels.organization');
    return [
      {
        id: 'name', label: t('common:labels.name'), locked: true, card: 'title', sortKey: 'name', exportValue: (row) => row.name,
        cell: (row) => (
          <span className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => handleSelectTemplate(row.id)}
              className="break-words text-left font-medium text-primary-ink hover:underline"
            >
              {row.name}
            </button>
            {row.source === 'builtin' && (
              <span className={`inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-xs ${CHIP_TONE.neutral}`}>
                {t('longTail.snmp.SNMPTemplateList.builtIn')}
              </span>
            )}
          </span>
        ),
      },
      {
        // A built-in template is of no organization.
        id: 'organization', label: t('common:labels.organization'), available: ({ scope }) => scope === 'all',
        sortKey: 'organization', exportValue: (row) => (row.orgId ? orgName(row.orgId) : null),
        cell: (row) => (row.orgId ? <EntityLink kind="org" id={row.orgId} name={orgName(row.orgId)} tone="muted" /> : <MissingValue reason="notApplicable" />),
      },
      {
        id: 'vendor', label: t('longTail.snmp.SNMPTemplateList.vendor'), sortKey: 'vendor', exportValue: (row) => row.vendor || null,
        cell: (row) => (row.vendor ? <span className="text-muted-foreground">{row.vendor}</span> : <MissingValue reason="notReported" />),
      },
      {
        id: 'deviceType', label: t('longTail.snmp.SNMPTemplateList.deviceType'), sortKey: 'deviceType', exportValue: (row) => row.deviceType || null,
        cell: (row) => row.deviceType || <MissingValue reason="notReported" />,
      },
      { id: 'oids', label: t('longTail.snmp.SNMPTemplateList.oidCount'), sortKey: 'oids', exportValue: (row) => row.oidCount, cell: (row) => formatNumber(row.oidCount) },
      {
        id: 'usage', label: t('longTail.snmp.SNMPTemplateList.usage'), sortKey: 'usage', exportValue: (row) => row.usageCount,
        cell: (row) => (row.usageCount === null
          ? <MissingValue reason="unknown" hint={usageHint} />
          : <span className="text-muted-foreground">{formatNumber(row.usageCount)}</span>),
      },
    ];
  }, [t, organizations, handleSelectTemplate, usageHint]);

  const rows = templates ?? NO_TEMPLATES;
  const rowOf = (ids: string[]) => rows.find(({ id }) => id === ids[0]);
  const actions: ObjectAction<TemplateRow, never>[] = [
    {
      id: 'open',
      label: t('common:actions.view'),
      // A built-in template cannot be changed: it opens to be read.
      rowLabel: (row) => (mayWrite && row.source === 'custom' ? t('common:actions.edit') : t('common:actions.view')),
      primary: true,
      surfaces: ['row'],
      appliesTo: () => true,
      run: async (targets) => {
        if (targets.mode === 'ids') handleSelectTemplate(targets.ids[0]!);
      },
    },
    {
      id: 'delete',
      label: t('common:actions.delete'),
      permission: 'devices:write',
      confirm: 'destructive',
      surfaces: ['row'],
      visibleFor: (row) => row.source === 'custom',
      // The usage tells whether the template can go, so without it the delete waits.
      appliesTo: (row) => {
        if (deletingId === row.id) return { reason: t('states.processing') };
        return row.usageCount === null ? { reason: deleteHeld } : true;
      },
      run: async (targets) => {
        const row = targets.mode === 'ids' ? rowOf(targets.ids) : undefined;
        if (row) setDeleteTarget(row);
      },
    },
  ];

  const supports = useMemo(() => oneValuePerField(FILTER_VALUES, t('longTail.snmp.SNMPTemplateList.filterNotHere')), [t]);
  const fields = useMemo(() => snmpTemplateFilterFields(t), [t]);
  const failure = loadError && (
    <LoadErrorState
      error={loadError}
      onRetry={() => void fetchTemplates()}
      title={t('longTail.snmp.SNMPTemplateList.errors.loadTemplates')}
      testId="snmp-templates-load-error"
    />
  );
  const source: ListSource<TemplateRow, never> = {
    kind: 'static', whole: true, rows, supports, matches: matchesTemplate,
    loading: templates === null,
    error: templates === null ? loadError : null,
    staleError: templates === null ? null : loadError,
    onRetry: fetchTemplates,
  };

  return (
    <>
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold">{t('longTail.snmp.SNMPTemplateList.title')}</h2>
          {templates && (
            <p className="text-sm text-muted-foreground">{t('longTail.snmp.SNMPTemplateList.templatesAvailable', { count: templates.length })}</p>
          )}
          {rows.some(({ source }) => source === 'builtin') && (
            <p className="text-sm text-muted-foreground" data-testid="snmp-templates-builtin-note">{t('longTail.snmp.SNMPTemplateList.builtInNote')}</p>
          )}
        </div>
        {mayWrite && (
          <button
            type="button"
            onClick={handleCreateTemplate}
            className="inline-flex shrink-0 items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-xs"
          >
            <PlusCircle className="h-4 w-4" aria-hidden="true" />
            {t('longTail.snmp.SNMPTemplateList.addTemplate')}
          </button>
        )}
      </div>

      {/* Without the usage the rows stay, and say what is missing. */}
      {templates && usageError && (
        <StateRegion label={t('longTail.snmp.SNMPTemplateList.title')} className="mt-6">
          <LoadErrorState
            error={usageError}
            onRetry={() => void fetchTemplates()}
            title={t('longTail.snmp.SNMPTemplateList.errors.loadUsage')}
            size="sm"
            testId="snmp-templates-usage-error"
          />
        </StateRegion>
      )}
      <div className="mt-6">
        <ObjectList<TemplateRow, never>
          listId="snmp-templates"
          hashPrefix="templates"
          label={t('longTail.snmp.SNMPTemplateList.title')}
          object={t('longTail.snmp.SNMPTemplateList.object')}
          columns={columns}
          defaultColumns={DEFAULT_COLUMNS}
          defaultSort={BY_NAME}
          source={source}
          getRowId={(row) => row.id}
          getRowLabel={(row) => row.name}
          isCurrentRow={(row) => row.id === selectedTemplateId}
          rowSelection={false}
          actions={actions}
          toolbar={(list) => (
            <FilterBar
              state={list}
              fields={fields}
              supports={supports}
              advanced={false}
              search={{ scope: t('longTail.snmp.SNMPTemplateList.searchPlaceholder'), wait: false }}
              testId="snmp-templates-filter"
            />
          )}
          states={{
            empty: <EmptyState size="sm" title={t('longTail.snmp.SNMPTemplateList.empty')} testId="snmp-templates-empty" />,
            error: failure,
            timeout: failure,
            forbidden: failure,
          }}
          testId="snmp-templates"
        />
      </div>
    </div>
    <ConfirmDialog
      open={deleteTarget !== null}
      onClose={() => setDeleteTarget(null)}
      onConfirm={() => void handleConfirmDelete()}
      title={t('longTail.snmp.SNMPTemplateList.deleteDialog.title')}
      message={t('longTail.snmp.SNMPTemplateList.deleteDialog.message', { name: deleteTarget?.name })}
      confirmLabel={t('longTail.snmp.SNMPTemplateList.deleteDialog.confirmLabel')}
      variant="destructive"
      isLoading={deletingId !== null}
    />
    </>
  );
}
