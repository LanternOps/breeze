import { useState, useEffect, useCallback, useId } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Plus, Pencil, Trash2, Search, Settings, ChevronDown } from 'lucide-react';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useFleetOrgOwner } from '../../hooks/useFleetOrgOwner';
import { ErrorState, LoadingState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { FilterSelect } from '../shared/FilterSelect';
import { getJwtClaims } from '../../lib/authScope';
import { useDefaultOwnerScope, type OwnerScope } from '../../hooks/useDefaultOwnerScope';
import type { CustomFieldDefinition, CustomFieldType, CustomFieldOptions } from '@breeze/shared';
import { asList } from '@/lib/asList';
import HelpTooltip from '../shared/HelpTooltip';
import RmmCustomFieldImport from '../devices/RmmCustomFieldImport';
import { runAction, ActionError } from '@/lib/runAction';
import { showToast } from '../shared/Toast';

interface CustomField extends Omit<CustomFieldDefinition, 'createdAt' | 'updatedAt'> {
  createdAt: string | Date;
  updatedAt: string | Date;
}

type ModalMode = 'closed' | 'create' | 'edit' | 'delete';

const FIELD_TYPES: Array<{ value: CustomFieldType; labelKey: string; descriptionKey: string }> = [
  { value: 'text', labelKey: 'customFieldsPage.fieldTypes.text.label', descriptionKey: 'customFieldsPage.fieldTypes.text.description' },
  { value: 'number', labelKey: 'customFieldsPage.fieldTypes.number.label', descriptionKey: 'customFieldsPage.fieldTypes.number.description' },
  { value: 'boolean', labelKey: 'customFieldsPage.fieldTypes.boolean.label', descriptionKey: 'customFieldsPage.fieldTypes.boolean.description' },
  { value: 'dropdown', labelKey: 'customFieldsPage.fieldTypes.dropdown.label', descriptionKey: 'customFieldsPage.fieldTypes.dropdown.description' },
  { value: 'date', labelKey: 'customFieldsPage.fieldTypes.date.label', descriptionKey: 'customFieldsPage.fieldTypes.date.description' }
];

const DEVICE_TYPE_OPTIONS = [
  { value: 'windows', labelKey: 'customFieldsPage.deviceTypes.windows' },
  { value: 'macos', labelKey: 'customFieldsPage.deviceTypes.macos' },
  { value: 'linux', labelKey: 'customFieldsPage.deviceTypes.linux' }
];

export default function CustomFieldsPage() {
  const { t } = useTranslation('settings');
  const uid = useId();
  const [fields, setFields] = useState<CustomField[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<LoadError | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<CustomFieldType | ''>('');

  // Modal state
  const [modalMode, setModalMode] = useState<ModalMode>('closed');
  const [showRmmImport, setShowRmmImport] = useState(false);
  const [selectedField, setSelectedField] = useState<CustomField | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Form state
  const [formName, setFormName] = useState('');
  const [formFieldKey, setFormFieldKey] = useState('');
  const [formType, setFormType] = useState<CustomFieldType>('text');
  const [formRequired, setFormRequired] = useState(false);
  const [formScriptWrite, setFormScriptWrite] = useState(false);
  const [formDefaultValue, setFormDefaultValue] = useState<unknown>(null);
  const [formDeviceTypes, setFormDeviceTypes] = useState<string[]>([]);
  const [formOptions, setFormOptions] = useState<CustomFieldOptions>({});
  // `valueTouched`: Value was hand-edited (or loaded from a saved choice), so
  // it stops following the Label (#9677).
  const [dropdownChoices, setDropdownChoices] = useState<
    Array<{ label: string; value: string; valueTouched?: boolean }>
  >([]);

  // Partner-wide ownership (#2135 step 6). A partner-scope tech whose token
  // never resolved partner-wide capability (orgAccess='selected') got a 403
  // from this very modal: the form never sent an ownership key, so every
  // create fell through to the route's partner-wide branch, which
  // canManagePartnerWidePolicies then refused. Absent canManagePartnerWide
  // means a session persisted before the field existed — treat as capable,
  // matching the server (which still gates every write regardless).
  const { isPartnerScope, defaultOwnerScope } = useDefaultOwnerScope();
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);
  // #7122: org names for the Organization column, so an org-owned field is
  // attributable when several orgs' fields are listed together.
  const orgNameById = new Map((organizations ?? []).map((o) => [o.id, o.name]));
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const showOwnerScope = isPartnerScope && canManagePartnerWide;
  const [formOwnerScope, setFormOwnerScope] = useState<OwnerScope>(defaultOwnerScope);
  // The organization an org-owned field is created for: the open one, or, with
  // all organizations in view, the one picked in the form.
  const fleet = useFleetOrgOwner();
  const createsForOneOrg = isPartnerScope && !(showOwnerScope && formOwnerScope === 'partner');
  // Only a user who may manage partner-wide state can edit/delete a
  // partner-wide row — routes/customFields.ts canEditField refuses
  // otherwise, and an unconditional button just trades a create 403 for a
  // delete 403.
  const canMutateField = (field: CustomField) =>
    field.orgId !== null || canManagePartnerWide;

  const fetchFields = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      // The server returns every field; search and type filter what is loaded.
      const response = await fetchWithAuth('/custom-fields');
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        setError(loadErrorFromStatus(response.status, data));
        return;
      }
      setFields(asList(data));
      setLoaded(true);
    } catch (err) {
      setError(loadErrorFromThrown(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchFields();
  }, [fetchFields]);

  const filteredFields = fields.filter((field) => {
    if (searchQuery) {
      const query = searchQuery.toLowerCase();
      if (
        !field.name.toLowerCase().includes(query) &&
        !field.fieldKey.toLowerCase().includes(query)
      ) {
        return false;
      }
    }
    if (typeFilter && field.type !== typeFilter) {
      return false;
    }
    return true;
  });

  const resetForm = () => {
    setFormName('');
    setFormFieldKey('');
    setFormType('text');
    setFormRequired(false);
    setFormScriptWrite(false);
    setFormDefaultValue(null);
    setFormDeviceTypes([]);
    setFormOptions({});
    setDropdownChoices([]);
    setFormError(null);
  };

  const handleOpenCreate = () => {
    resetForm();
    setSelectedField(null);
    setFormOwnerScope(defaultOwnerScope);
    fleet.setOrgId('');
    setModalMode('create');
  };

  const handleOpenEdit = (field: CustomField) => {
    setSelectedField(field);
    setFormName(field.name);
    setFormFieldKey(field.fieldKey);
    setFormType(field.type as CustomFieldType);
    setFormRequired(field.required);
    setFormScriptWrite(field.scriptWrite);
    setFormDefaultValue(field.defaultValue);
    setFormDeviceTypes(field.deviceTypes ?? []);
    setFormOptions((field.options as CustomFieldOptions) ?? {});
    setDropdownChoices(
      normalizeChoices((field.options as CustomFieldOptions | null)?.choices)
    );
    setFormError(null);
    setModalMode('edit');
  };

  const handleOpenDelete = (field: CustomField) => {
    setSelectedField(field);
    setModalMode('delete');
  };

  const handleCloseModal = () => {
    setModalMode('closed');
    setSelectedField(null);
    resetForm();
  };

  // Rows created before the shared {label,value} shape existed — or via the
  // API directly — may still store choices as a bare string[] (the route's
  // customFieldChoiceSchema union still accepts it for exactly this reason).
  // Opening such a row for edit without normalizing left every choice input
  // blank (reading .label/.value off a string), and the length-only guard at
  // submit didn't catch it, so saving silently wiped the dropdown's choices
  // (options.choices = dropdownChoices.filter(c => c.label && c.value) => []).
  const normalizeChoices = (
    raw: unknown
  ): Array<{ label: string; value: string; valueTouched: boolean }> => {
    if (!Array.isArray(raw)) return [];
    return raw.map((entry) =>
      typeof entry === 'string'
        ? { label: entry, value: entry, valueTouched: true }
        : {
            label: (entry as { label?: string })?.label ?? '',
            value: (entry as { value?: string })?.value ?? '',
            valueTouched: true
          }
    );
  };

  const generateFieldKey = (name: string): string => {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '');
  };

  const handleNameChange = (name: string) => {
    setFormName(name);
    if (modalMode === 'create') {
      setFormFieldKey(generateFieldKey(name));
    }
  };

  const handleAddDropdownChoice = () => {
    setDropdownChoices([...dropdownChoices, { label: '', value: '' }]);
  };

  const handleRemoveDropdownChoice = (index: number) => {
    setDropdownChoices(dropdownChoices.filter((_, i) => i !== index));
  };

  const handleDropdownChoiceChange = (
    index: number,
    field: 'label' | 'value',
    newValue: string
  ) => {
    const updated = [...dropdownChoices];
    const current = updated[index];
    updated[index] = {
      label: current?.label ?? '',
      value: current?.value ?? '',
      valueTouched: current?.valueTouched ?? false,
      [field]: newValue
    };
    if (field === 'value') {
      updated[index].valueTouched = true;
    } else if (!updated[index].valueTouched) {
      // Keep Value tracking the Label until the user edits Value by hand.
      updated[index].value = generateFieldKey(newValue);
    }
    setDropdownChoices(updated);
  };

  const handleToggleDeviceType = (deviceType: string) => {
    setFormDeviceTypes((prev) =>
      prev.includes(deviceType)
        ? prev.filter((t) => t !== deviceType)
        : [...prev, deviceType]
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    const trimmedName = formName.trim();
    const trimmedKey = formFieldKey.trim();

    if (!trimmedName) {
      setFormError(t('customFieldsPage.errors.nameRequired'));
      return;
    }

    if (!trimmedKey) {
      setFormError(t('customFieldsPage.errors.keyRequired'));
      return;
    }

    if (!/^[a-z][a-z0-9_]*$/.test(trimmedKey)) {
      setFormError(t('customFieldsPage.errors.keyFormat'));
      return;
    }

    // A row without a label or a value is not saved, so it does not count either.
    const completeChoices = dropdownChoices.filter((c) => c.label.trim() && c.value.trim());
    if (formType === 'dropdown' && completeChoices.length < 2) {
      setFormError(t('customFieldsPage.errors.dropdownChoices'));
      return;
    }

    const largerThan = (low?: number, high?: number) => low !== undefined && high !== undefined && low > high;
    if (
      (formType === 'number' && largerThan(formOptions.min, formOptions.max))
      || (formType === 'text' && largerThan(formOptions.minLength, formOptions.maxLength))
    ) {
      setFormError(t('customFieldsPage.errors.limitsContradict'));
      return;
    }

    if (modalMode === 'create' && createsForOneOrg && !fleet.bodyOrgId) {
      // The picker is there only with all organizations in view. Without it the
      // open organization is not known (yet), and there is nothing to choose.
      setFormError(fleet.isFleetScope
        ? t('customFieldsPage.errors.organizationRequired')
        : t('customFieldsPage.errors.organizationUnknown'));
      return;
    }

    setSubmitting(true);
    setFormError(null);

    try {
      const options: CustomFieldOptions = {};
      if (formType === 'dropdown') {
        options.choices = completeChoices.map(({ label, value }) => ({ label, value }));
      }
      if (formType === 'number') {
        if (formOptions.min !== undefined) options.min = formOptions.min;
        if (formOptions.max !== undefined) options.max = formOptions.max;
      }
      if (formType === 'text') {
        if (formOptions.minLength !== undefined) options.minLength = formOptions.minLength;
        if (formOptions.maxLength !== undefined) options.maxLength = formOptions.maxLength;
        if (formOptions.pattern) options.pattern = formOptions.pattern;
      }

      // Exactly one ownership key on create, never both — the route 400s on
      // both. A partner-scope user always gets one: the selector's choice
      // when they may manage partner-wide state, otherwise this org
      // (defaulting a non-capable tech to org-owned is the actual fix for
      // the 403 above — omitting the key here would fall through to the
      // route's partner-wide branch and reproduce it). An org-scope user
      // sends neither; the route derives orgId from their own auth context.
      // With no organization to name, the submit stopped above: a request
      // without one would create the field for every organization. ownerScope
      // says which was meant, so the route can refuse that too.
      const ownerKey =
        modalMode === 'create' && isPartnerScope
          ? createsForOneOrg
            ? { ownerScope: 'organization', orgId: fleet.bodyOrgId }
            : { ownerScope: 'partner', partnerId: getJwtClaims().partnerId }
          : {};

      const payload = {
        name: trimmedName,
        fieldKey: trimmedKey,
        type: formType,
        required: formRequired,
        scriptWrite: formScriptWrite,
        defaultValue: formDefaultValue,
        deviceTypes: formDeviceTypes.length > 0 ? formDeviceTypes : null,
        options: Object.keys(options).length > 0 ? options : null,
        ...ownerKey
      };

      const url = modalMode === 'edit' && selectedField
        ? `/custom-fields/${selectedField.id}`
        : '/custom-fields';
      const method = modalMode === 'edit' ? 'PATCH' : 'POST';

      await runAction({
        request: () => fetchWithAuth(url, { method, body: JSON.stringify(payload) }),
        errorFallback: t('customFieldsPage.errors.save'),
        successMessage: modalMode === 'edit'
          ? t('customFieldsPage.toasts.updated')
          : t('customFieldsPage.toasts.created'),
      });

      await fetchFields();
      handleCloseModal();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: err instanceof Error ? err.message : t('customFieldsPage.errors.save') });
      }
      setFormError(err instanceof Error ? err.message : t('customFieldsPage.errors.save'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedField) return;

    setSubmitting(true);
    setFormError(null);

    try {
      await runAction({
        request: () => fetchWithAuth(`/custom-fields/${selectedField.id}`, { method: 'DELETE' }),
        errorFallback: t('customFieldsPage.errors.delete'),
        successMessage: t('customFieldsPage.toasts.deleted'),
      });

      await fetchFields();
      handleCloseModal();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: err instanceof Error ? err.message : t('customFieldsPage.errors.delete') });
      }
      setFormError(err instanceof Error ? err.message : t('customFieldsPage.errors.delete'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('customFieldsPage.title')}</h1>
          <p className="text-muted-foreground">
            {t('customFieldsPage.description')}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="custom-field-import-rmm"
            onClick={() => setShowRmmImport(true)}
            className="inline-flex h-10 items-center gap-2 rounded-md border px-4 text-sm font-medium hover:bg-muted"
          >
            {t('customFieldsPage.actions.importFromRmm')}
          </button>
          <button
            type="button"
            data-testid="custom-field-add"
            onClick={handleOpenCreate}
            className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <Plus className="h-4 w-4" />
            {t('customFieldsPage.actions.add')}
          </button>
        </div>
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            aria-label={t('customFieldsPage.searchPlaceholder')}
            data-testid="custom-field-search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t('customFieldsPage.searchPlaceholder')}
            className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>
        <FilterSelect
          label={t('customFieldsPage.typeFilterLabel')}
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value as CustomFieldType | '')}
          className="h-10"
        >
          <option value="">{t('customFieldsPage.allTypes')}</option>
          {FIELD_TYPES.map((type) => (
            <option key={type.value} value={type.value}>
              {t(/* i18n-dynamic */ type.labelKey)}
            </option>
          ))}
        </FilterSelect>
      </div>

      <StateRegion label={t('customFieldsPage.title')} className="space-y-4">
      {error && (
        <ErrorState
          testId="custom-fields-error"
          size={loaded ? 'sm' : undefined}
          title={t('customFieldsPage.errors.fetch')}
          message={error.message}
          onRetry={error.retryable ? () => void fetchFields() : undefined}
          busy={loading}
        />
      )}
      {!loaded ? (
        !error && <LoadingState layout="rows" columns={6} rows={5} testId="custom-fields-loading" />
      ) : filteredFields.length === 0 ? (
        <div className="rounded-lg border bg-card p-8 text-center">
          <Settings className="mx-auto h-12 w-12 text-muted-foreground" />
          <p className="mt-4 text-sm text-muted-foreground">
            {searchQuery || typeFilter
              ? t('customFieldsPage.empty.filtered')
              : t('customFieldsPage.empty.none')}
          </p>
          {!searchQuery && !typeFilter && (
            <button
              type="button"
              onClick={handleOpenCreate}
              className="mt-4 inline-flex h-9 items-center gap-2 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              <Plus className="h-4 w-4" />
              {t('customFieldsPage.actions.addFirst')}
            </button>
          )}
        </div>
      ) : (
        <div className="rounded-lg border bg-card">
          <table className="w-full">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3">{t('common:labels.name')}</th>
                {isPartnerScope && <th className="px-4 py-3">{t('common:labels.organization')}</th>}
                <th className="px-4 py-3">{t('customFieldsPage.columns.key')}</th>
                <th className="px-4 py-3">{t('common:labels.type')}</th>
                <th className="px-4 py-3">{t('common:labels.required')}</th>
                <th className="px-4 py-3">{t('customFieldsPage.columns.scriptWrite')}</th>
                <th className="px-4 py-3">{t('customFieldsPage.columns.deviceTypes')}</th>
                <th className="px-4 py-3 text-right">{t('common:labels.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {filteredFields.map((field) => (
                <tr key={field.id} className="hover:bg-muted/20">
                  <td className="px-4 py-3">
                    <div className="font-medium">
                      {field.name}
                    </div>
                  </td>
                  {isPartnerScope && (
                    <td className="px-4 py-3" data-testid="custom-field-org">
                      {field.orgId === null
                        ? t('customFieldsPage.allOrganizations')
                        : (orgNameById.get(field.orgId) ?? field.orgId)}
                    </td>
                  )}
                  <td className="px-4 py-3">
                    <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                      {field.fieldKey}
                    </code>
                  </td>
                  <td className="px-4 py-3">
                    <span className="rounded-full border px-2 py-0.5 text-xs capitalize">
                      {field.type}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs ${
                        field.required
                          ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400'
                          : 'bg-muted text-muted-foreground'
                      }`}
                    >
                      {field.required ? t('common:labels.required') : t('common:labels.optional')}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    {field.scriptWrite ? (
                      <span className="rounded-full bg-blue-100 px-2 py-0.5 text-xs text-blue-700 dark:bg-blue-900/30 dark:text-blue-400">
                        {t('customFieldsPage.columns.scriptWrite')}
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    {field.deviceTypes && field.deviceTypes.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {field.deviceTypes.map((dt) => (
                          <span
                            key={dt}
                            className="rounded bg-muted px-1.5 py-0.5 text-xs capitalize"
                          >
                            {dt}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">{t('common:labels.all')}</span>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center justify-end gap-1">
                      {canMutateField(field) && (
                        <>
                          <button
                            type="button"
                            data-testid="custom-field-edit"
                            onClick={() => handleOpenEdit(field)}
                            className="inline-flex h-8 w-8 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                            title={t('common:actions.edit')}
                          >
                            <Pencil className="h-4 w-4" />
                          </button>
                          <button
                            type="button"
                            data-testid="custom-field-delete"
                            onClick={() => handleOpenDelete(field)}
                            className="inline-flex h-8 w-8 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-destructive"
                            title={t('common:actions.delete')}
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      </StateRegion>

      {/* Create/Edit Modal */}
      {(modalMode === 'create' || modalMode === 'edit') && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 px-4 py-8 overflow-y-auto">
          <div className="w-full max-w-2xl my-8 rounded-lg border bg-card p-6 shadow-lg">
            <h2 className="text-lg font-semibold">
              {modalMode === 'create' ? t('customFieldsPage.modal.addTitle') : t('customFieldsPage.modal.editTitle')}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {modalMode === 'create'
                ? t('customFieldsPage.modal.addDescription')
                : t('customFieldsPage.modal.editDescription')}
            </p>

            <form onSubmit={handleSubmit} className="mt-6 space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="text-sm font-medium" htmlFor={`${uid}-displayName`}>{t('customFieldsPage.form.displayName')}</label>
                  <input
                    id={`${uid}-displayName`}
                    type="text"
                    data-testid="custom-field-name"
                    value={formName}
                    onChange={(e) => handleNameChange(e.target.value)}
                    className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    placeholder={t('customFieldsPage.form.displayNamePlaceholder')}
                  />
                </div>
                <div>
                  <label className="flex items-center gap-1 text-sm font-medium" htmlFor={`${uid}-fieldKey`}>
                    {t('customFieldsPage.form.fieldKey')}
                    <HelpTooltip
                      text={t('customFieldsPage.form.fieldKeyScriptHelp')}
                      ariaLabel={t('customFieldsPage.form.fieldKeyScriptHelpAriaLabel')}
                    />
                  </label>
                  <input
                    id={`${uid}-fieldKey`}
                    type="text"
                    data-testid="custom-field-key"
                    value={formFieldKey}
                    onChange={(e) => setFormFieldKey(e.target.value)}
                    disabled={modalMode === 'edit'}
                    className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
                    placeholder={t('customFieldsPage.form.fieldKeyPlaceholder')}
                  />
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t('customFieldsPage.form.fieldKeyHelp')}
                  </p>
                </div>
              </div>

              {modalMode === 'create' && showOwnerScope && (
                <fieldset className="space-y-2 rounded-md border p-3" data-testid="custom-field-owner">
                  <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">
                    {t('customFieldsPage.ownerScope.legend')}
                  </legend>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name="ownerScope"
                      value="partner"
                      data-testid="custom-field-owner-partner"
                      checked={formOwnerScope === 'partner'}
                      onChange={() => setFormOwnerScope('partner')}
                    />
                    {t('customFieldsPage.ownerScope.allOrganizations')}
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name="ownerScope"
                      value="organization"
                      data-testid="custom-field-owner-org"
                      checked={formOwnerScope === 'organization'}
                      onChange={() => setFormOwnerScope('organization')}
                    />
                    {fleet.isFleetScope
                      ? t('customFieldsPage.ownerScope.oneOrganizationOnly')
                      : t('customFieldsPage.ownerScope.thisOrganizationOnly')}
                  </label>
                </fieldset>
              )}

              {modalMode === 'create' && createsForOneOrg && fleet.isFleetScope && (
                <div>
                  <label className="text-sm font-medium" htmlFor={`${uid}-ownerOrg`}>{t('common:labels.organization')}</label>
                  <select
                    id={`${uid}-ownerOrg`}
                    data-testid="custom-field-owner-org-select"
                    value={fleet.orgId}
                    onChange={(e) => fleet.setOrgId(e.target.value)}
                    className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  >
                    <option value="">{t('customFieldsPage.ownerScope.chooseOrganization')}</option>
                    {fleet.organizations.map((org) => (
                      <option key={org.id} value={org.id}>{org.name}</option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label className="text-sm font-medium">{t('customFieldsPage.form.fieldType')}</label>
                <div className="mt-2 grid gap-2 sm:grid-cols-3">
                  {FIELD_TYPES.map((type) => (
                    <button
                      key={type.value}
                      type="button"
                      onClick={() => {
                        setFormType(type.value);
                        setFormDefaultValue(null);
                        setFormOptions({});
                        setDropdownChoices([]);
                      }}
                      disabled={modalMode === 'edit'}
                      className={`rounded-md border p-3 text-left transition disabled:opacity-60 ${
                        formType === type.value
                          ? 'border-primary bg-primary/10'
                          : 'hover:bg-muted'
                      }`}
                    >
                      <div className="font-medium text-sm">{t(/* i18n-dynamic */ type.labelKey)}</div>
                      <div className="text-xs text-muted-foreground">
                        {t(/* i18n-dynamic */ type.descriptionKey)}
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              {/* Type-specific options */}
              {formType === 'dropdown' && (
                <div>
                  <label className="text-sm font-medium">{t('customFieldsPage.form.dropdownChoices')}</label>
                  <div className="mt-2 space-y-2">
                    {dropdownChoices.map((choice, index) => (
                      <div key={index} className="flex items-center gap-2">
                        <input
                          type="text"
                          value={choice.label}
                          onChange={(e) =>
                            handleDropdownChoiceChange(index, 'label', e.target.value)
                          }
                          placeholder={t('customFieldsPage.form.choiceLabel')}
                          className="h-9 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                        />
                        <input
                          type="text"
                          value={choice.value}
                          onChange={(e) =>
                            handleDropdownChoiceChange(index, 'value', e.target.value)
                          }
                          placeholder={t('customFieldsPage.form.choiceValue')}
                          className="h-9 w-32 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                        />
                        <button
                          type="button"
                          onClick={() => handleRemoveDropdownChoice(index)}
                          className="h-9 w-9 rounded-md text-muted-foreground hover:bg-muted hover:text-destructive"
                        >
                          <Trash2 className="h-4 w-4 mx-auto" />
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={handleAddDropdownChoice}
                      className="inline-flex h-9 items-center gap-1 rounded-md border px-3 text-sm font-medium hover:bg-muted"
                    >
                      <Plus className="h-4 w-4" />
                      {t('customFieldsPage.actions.addChoice')}
                    </button>
                  </div>
                </div>
              )}

              {formType === 'number' && (
                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <label className="text-sm font-medium" htmlFor={`${uid}-minValue`}>{t('customFieldsPage.form.minValue')}</label>
                    <input
                      id={`${uid}-minValue`}
                      type="number"
                      value={formOptions.min ?? ''}
                      onChange={(e) =>
                        setFormOptions({
                          ...formOptions,
                          min: e.target.value ? Number(e.target.value) : undefined
                        })
                      }
                      className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    />
                  </div>
                  <div>
                    <label className="text-sm font-medium" htmlFor={`${uid}-maxValue`}>{t('customFieldsPage.form.maxValue')}</label>
                    <input
                      id={`${uid}-maxValue`}
                      type="number"
                      value={formOptions.max ?? ''}
                      onChange={(e) =>
                        setFormOptions({
                          ...formOptions,
                          max: e.target.value ? Number(e.target.value) : undefined
                        })
                      }
                      className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    />
                  </div>
                </div>
              )}

              {formType === 'text' && (
                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <label className="text-sm font-medium" htmlFor={`${uid}-minLength`}>{t('customFieldsPage.form.minLength')}</label>
                    <input
                      id={`${uid}-minLength`}
                      type="number"
                      value={formOptions.minLength ?? ''}
                      onChange={(e) =>
                        setFormOptions({
                          ...formOptions,
                          minLength: e.target.value ? Number(e.target.value) : undefined
                        })
                      }
                      className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    />
                  </div>
                  <div>
                    <label className="text-sm font-medium" htmlFor={`${uid}-maxLength`}>{t('customFieldsPage.form.maxLength')}</label>
                    <input
                      id={`${uid}-maxLength`}
                      type="number"
                      value={formOptions.maxLength ?? ''}
                      onChange={(e) =>
                        setFormOptions({
                          ...formOptions,
                          maxLength: e.target.value ? Number(e.target.value) : undefined
                        })
                      }
                      className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    />
                  </div>
                  <div>
                    <label className="text-sm font-medium" htmlFor={`${uid}-pattern`}>{t('customFieldsPage.form.pattern')}</label>
                    <input
                      id={`${uid}-pattern`}
                      type="text"
                      value={formOptions.pattern ?? ''}
                      onChange={(e) =>
                        setFormOptions({
                          ...formOptions,
                          pattern: e.target.value || undefined
                        })
                      }
                      placeholder={t('customFieldsPage.form.patternPlaceholder')}
                      className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="text-sm font-medium">{t('customFieldsPage.form.deviceTypes')}</label>
                <p className="text-xs text-muted-foreground">
                  {t('customFieldsPage.form.deviceTypesHelp')}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {DEVICE_TYPE_OPTIONS.map((dt) => (
                    <label
                      key={dt.value}
                      className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-sm cursor-pointer transition ${
                        formDeviceTypes.includes(dt.value)
                          ? 'border-primary bg-primary/10 text-primary'
                          : 'hover:bg-muted'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={formDeviceTypes.includes(dt.value)}
                        onChange={() => handleToggleDeviceType(dt.value)}
                        className="sr-only"
                      />
                      {t(/* i18n-dynamic */ dt.labelKey)}
                    </label>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-2">
                <input
                  type="checkbox"
                  id="required"
                  checked={formRequired}
                  onChange={(e) => setFormRequired(e.target.checked)}
                  className="h-4 w-4 rounded border-muted"
                />
                <label htmlFor="required" className="text-sm font-medium">
                  {t('customFieldsPage.form.requiredField')}
                </label>
              </div>

              <div>
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    id="scriptWrite"
                    data-testid="custom-field-script-write"
                    checked={formScriptWrite}
                    onChange={(e) => setFormScriptWrite(e.target.checked)}
                    className="h-4 w-4 rounded border-muted"
                  />
                  <label htmlFor="scriptWrite" className="text-sm font-medium">
                    {t('customFieldsPage.form.scriptWrite')}
                  </label>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('customFieldsPage.form.scriptWriteHelp')}
                </p>
              </div>

              {formError && (
                <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  {formError}
                </div>
              )}

              <div className="flex justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={handleCloseModal}
                  className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground hover:text-foreground"
                >
                  {t('common:actions.cancel')}
                </button>
                <button
                  type="submit"
                  data-testid="custom-field-submit"
                  disabled={submitting}
                  className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
                >
                  {submitting
                    ? t('common:states.saving')
                    : modalMode === 'create'
                      ? t('customFieldsPage.actions.createField')
                      : t('customFieldsPage.actions.saveChanges')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {modalMode === 'delete' && selectedField && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 px-4">
          <div className="w-full max-w-md rounded-lg border bg-card p-6 shadow-lg">
            <h2 className="text-lg font-semibold">{t('customFieldsPage.delete.title')}</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              {t('customFieldsPage.delete.messagePrefix')}{' '}
              <span className="font-medium text-foreground">{selectedField.name}</span>?
              {t('customFieldsPage.delete.messageSuffix')}
            </p>

            {formError && (
              <div className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {formError}
              </div>
            )}

            <div className="mt-6 flex justify-end gap-3">
              <button
                type="button"
                onClick={handleCloseModal}
                className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground hover:text-foreground"
              >
                {t('common:actions.cancel')}
              </button>
              <button
                type="button"
                onClick={handleDelete}
                disabled={submitting}
                className="h-10 rounded-md bg-destructive px-4 text-sm font-medium text-destructive-foreground hover:opacity-90 disabled:opacity-60"
              >
                {submitting ? t('customFieldsPage.actions.deleting') : t('customFieldsPage.actions.deleteField')}
              </button>
            </div>
          </div>
        </div>
      )}

      {showRmmImport && (
        <RmmCustomFieldImport
          organizationId={currentOrgId}
          onClose={() => {
            setShowRmmImport(false);
            // The wizard writes its own step hash (#import-definitions /
            // #import-values) while open; leaving it wound up would make the
            // settings URL misleadingly point at a closed wizard's step.
            window.location.hash = '';
            void fetchFields();
          }}
        />
      )}
    </div>
  );
}
