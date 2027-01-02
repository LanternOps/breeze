import { useState, useEffect, useCallback, useId, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Plus, Trash2, Settings, ChevronDown } from 'lucide-react';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useDialogReturnFocus } from '../../hooks/useDialogReturnFocus';
import { useFleetOrgOwner } from '../../hooks/useFleetOrgOwner';
import { ErrorState, LoadingState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { FilterSelect } from '../shared/FilterSelect';
import { SearchBox } from '../shared/filter/SearchBox';
import { EntityLink } from '../shared/EntityLink';
import { ObjectList, type ListColumn, type ListSource } from '../shared/list';
import type { ListQueryState, ObjectAction } from '../shared/list/types';
import { usePermissions } from '@/lib/permissions';
import { useCloseWhenSiteLimited, useSiteLimit } from '@/lib/siteLimit';
import { setDevicesDialogHash } from '../devices/devicesDialogHash';
import { getJwtClaims } from '../../lib/authScope';
import { useDefaultOwnerScope, type OwnerScope } from '../../hooks/useDefaultOwnerScope';
import type { CustomFieldDefinition, CustomFieldType, CustomFieldOptions } from '@breeze/shared';
import { asList, hasList } from '@/lib/asList';
import { readJsonBody } from '@/lib/readJsonBody';
import HelpTooltip from '../shared/HelpTooltip';
import RmmCustomFieldImport from '../devices/RmmCustomFieldImport';
import { runAction, ActionError } from '@/lib/runAction';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { PageHeader } from '../shared/PageHeader';
import SiteLimitNotice from '../shared/SiteLimitNotice';
import { useDiscardGuard } from './useDiscardGuard';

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
const isFieldType = (value: string | null | undefined): value is string => FIELD_TYPES.some((type) => type.value === value);

const DEVICE_TYPE_OPTIONS = [
  { value: 'windows', labelKey: 'customFieldsPage.deviceTypes.windows' },
  { value: 'macos', labelKey: 'customFieldsPage.deviceTypes.macos' },
  { value: 'linux', labelKey: 'customFieldsPage.deviceTypes.linux' }
];

/** Why the form was refused. `told`: a toast has read it out already. */
interface FormError {
  message: string;
  field?: 'name' | 'key' | 'choices' | 'limits' | 'organization';
  told?: boolean;
}
/** `id` tells the rows apart: with the place as the key, the last row would go in place of the removed one. */
interface DropdownChoice {
  id: number;
  label: string;
  value: string;
  valueTouched?: boolean;
}

const ERROR_BOX = 'rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive';
const DEFAULT_COLUMNS = ['name', 'organization', 'key', 'type', 'required', 'scriptWrite', 'deviceTypes'];
const fieldId = (field: CustomField) => field.id;
const fieldName = (field: CustomField) => field.name;

export default function CustomFieldsPage() {
  const { t } = useTranslation('settings');
  const uid = useId();
  const [fields, setFields] = useState<CustomField[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<LoadError | null>(null);

  // Modal state
  const [modalMode, setModalMode] = useState<ModalMode>('closed');
  const [showRmmImport, setShowRmmImport] = useState(false);
  const [selectedField, setSelectedField] = useState<CustomField | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<FormError | null>(null);
  // Counts the refusals: the same reason drawn anew is read out again.
  const [refusals, setRefusals] = useState(0);
  const refuse = (message: string, field?: FormError['field']) => {
    setFormError({ message, field });
    setRefusals((count) => count + 1);
  };
  /** A change of these fields answers their reason; that of another field stays. */
  const answer = (...fields: FormError['field'][]) => {
    if (formError?.field && fields.includes(formError.field)) setFormError(null);
  };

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
  const [dropdownChoices, setDropdownChoices] = useState<DropdownChoice[]>([]);
  const choiceIds = useRef(0);
  const addChoiceRef = useRef<HTMLButtonElement>(null);
  const removeChoiceRefs = useRef(new Map<number, HTMLButtonElement>());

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
  const orgNameById = useMemo(() => new Map((organizations ?? []).map((o) => [o.id, o.name])), [organizations]);
  const { can } = usePermissions();
  // What POST, PATCH and DELETE /custom-fields and both imports ask for. The values of a
  // field belong to a device, so importing them stays open to who is limited to some sites.
  const permitted = can('devices', 'write');
  // A field holds for the whole organization.
  const siteLimited = useSiteLimit() === 'limited' && permitted;
  const canWrite = permitted && !siteLimited;
  const canOpenOrg = isPartnerScope && can('organizations', 'read');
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
    canWrite && (field.orgId !== null || canManagePartnerWide);

  // An older answer never replaces a newer one.
  const readRef = useRef(0);
  const fetchFields = useCallback(async () => {
    const read = ++readRef.current;
    try {
      setLoading(true);
      setError(null);
      // The server returns every field; search and type filter what is loaded.
      const response = await fetchWithAuth('/custom-fields');
      if (!response.ok) {
        const refusal = loadErrorFromStatus(response.status, await response.json().catch(() => null));
        if (read === readRef.current) setError(refusal);
        return;
      }
      const data = await readJsonBody(response);
      if (read !== readRef.current) return;
      if (!hasList(data)) throw new Error('GET /custom-fields answered without a list');
      setFields(asList(data));
      setLoaded(true);
    } catch (err) {
      if (read === readRef.current) setError(loadErrorFromThrown(err));
    } finally {
      if (read === readRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchFields();
  }, [fetchFields]);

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

  useCloseWhenSiteLimited(siteLimited, modalMode !== 'closed', handleCloseModal);

  // The form as it was opened, to tell whether closing it loses anything. The id of a choice is not part of it.
  const formState = JSON.stringify([formName, formFieldKey, formType, formRequired, formScriptWrite, formDefaultValue,
    formDeviceTypes, formOptions, dropdownChoices.map(({ id: _id, ...choice }) => choice), formOwnerScope, fleet.orgId]);
  const latestForm = useRef(formState);
  latestForm.current = formState;
  const [openedForm, setOpenedForm] = useState<string | null>(null);
  const formOpen = modalMode === 'create' || modalMode === 'edit';
  useEffect(() => { setOpenedForm(formOpen ? latestForm.current : null); }, [formOpen]);
  const formDirty = formOpen && openedForm !== null && formState !== openedForm;
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: formDirty,
    busy: submitting,
    onClose: handleCloseModal,
  });

  // Rows created before the shared {label,value} shape existed — or via the
  // API directly — may still store choices as a bare string[] (the route's
  // customFieldChoiceSchema union still accepts it for exactly this reason).
  // Opening such a row for edit without normalizing left every choice input
  // blank (reading .label/.value off a string), and the length-only guard at
  // submit didn't catch it, so saving silently wiped the dropdown's choices
  // (options.choices = dropdownChoices.filter(c => c.label && c.value) => []).
  const normalizeChoices = (raw: unknown): DropdownChoice[] => {
    if (!Array.isArray(raw)) return [];
    return raw.map((entry) =>
      typeof entry === 'string'
        ? { id: ++choiceIds.current, label: entry, value: entry, valueTouched: true }
        : {
            id: ++choiceIds.current,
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
    answer('name');
    if (modalMode === 'create') {
      answer('key');
      setFormFieldKey(generateFieldKey(name));
    }
  };

  const handleAddDropdownChoice = () => {
    setDropdownChoices([...dropdownChoices, { id: ++choiceIds.current, label: '', value: '' }]);
  };

  const handleRemoveDropdownChoice = (index: number) => {
    setDropdownChoices(dropdownChoices.filter((_, i) => i !== index));
    // The bin goes with its row: on to the bin of the next one, or to "Add" after the last.
    const next = dropdownChoices[index + 1];
    ((next && removeChoiceRefs.current.get(next.id)) ?? addChoiceRef.current)?.focus();
  };

  const handleDropdownChoiceChange = (
    index: number,
    field: 'label' | 'value',
    newValue: string
  ) => {
    const updated = [...dropdownChoices];
    const current = updated[index];
    updated[index] = {
      id: current?.id ?? ++choiceIds.current,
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
    answer('choices');
  };

  const setLimit = (limit: 'min' | 'max' | 'minLength' | 'maxLength', text: string) => {
    setFormOptions({ ...formOptions, [limit]: text ? Number(text) : undefined });
    answer('limits');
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
    // Save keeps the focus while it is sent, so it can be pressed again.
    if (submitting) return;

    const trimmedName = formName.trim();
    const trimmedKey = formFieldKey.trim();

    if (!trimmedName) {
      refuse(t('customFieldsPage.errors.nameRequired'), 'name');
      return;
    }

    if (!trimmedKey) {
      refuse(t('customFieldsPage.errors.keyRequired'), 'key');
      return;
    }

    if (!/^[a-z][a-z0-9_]*$/.test(trimmedKey)) {
      refuse(t('customFieldsPage.errors.keyFormat'), 'key');
      return;
    }

    // A row without a label or a value is not saved, so it does not count either.
    const completeChoices = dropdownChoices.filter((c) => c.label.trim() && c.value.trim());
    if (formType === 'dropdown' && completeChoices.length < 2) {
      refuse(t('customFieldsPage.errors.dropdownChoices'), 'choices');
      return;
    }

    const largerThan = (low?: number, high?: number) => low !== undefined && high !== undefined && low > high;
    if (
      (formType === 'number' && largerThan(formOptions.min, formOptions.max))
      || (formType === 'text' && largerThan(formOptions.minLength, formOptions.maxLength))
    ) {
      refuse(t('customFieldsPage.errors.limitsContradict'), 'limits');
      return;
    }

    if (modalMode === 'create' && createsForOneOrg && !fleet.bodyOrgId) {
      // The picker is there only with all organizations in view. Without it the
      // open organization is not known (yet), and there is nothing to choose.
      if (fleet.isFleetScope) refuse(t('customFieldsPage.errors.organizationRequired'), 'organization');
      else refuse(t('customFieldsPage.errors.organizationUnknown'));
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

      const saved = await runAction<{ data?: Partial<CustomField> }>({
        request: () => fetchWithAuth(url, { method, body: JSON.stringify(payload) }),
        errorFallback: t('customFieldsPage.errors.save'),
      });

      // The window goes, the row shows what was saved, then the message; the list is read behind them.
      const edited = modalMode === 'edit' ? selectedField : null;
      handleCloseModal();
      const row = saved?.data;
      if (edited) setFields((shown) => shown.map((field) => (field.id === edited.id ? { ...field, ...(payload as Partial<CustomField>), ...row } : field)));
      else if (row?.id) setFields((shown) => [...shown.filter(({ id }) => id !== row.id), row as CustomField]);
      showToast({
        type: 'success',
        message: edited ? t('customFieldsPage.toasts.updated') : t('customFieldsPage.toasts.created'),
      });
      void fetchFields();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: err instanceof Error ? err.message : t('customFieldsPage.errors.save') });
      }
      setFormError({ message: err instanceof Error ? err.message : t('customFieldsPage.errors.save'), told: true });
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
      });

      // The question and the row go at once; the list is read behind them.
      handleCloseModal();
      setFields((shown) => shown.filter((field) => field.id !== selectedField.id));
      showToast({ type: 'success', message: t('customFieldsPage.toasts.deleted') });
      void fetchFields();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: err instanceof Error ? err.message : t('customFieldsPage.errors.delete') });
      }
      setFormError({ message: err instanceof Error ? err.message : t('customFieldsPage.errors.delete') });
    } finally {
      setSubmitting(false);
    }
  };

  const matches = useCallback((field: CustomField, state: ListQueryState) => {
    const wanted = state.search.trim().toLowerCase();
    return (field.name.toLowerCase().includes(wanted) || field.fieldKey.toLowerCase().includes(wanted))
      && (!isFieldType(state.cls) || field.type === state.cls);
  }, []);
  const source = useMemo<ListSource<CustomField, never>>(() => ({ kind: 'static', rows: fields, matches }), [fields, matches]);

  const columns = useMemo<ListColumn<CustomField>[]>(() => {
    // A type without a label is shown as the server stores it.
    const typeLabel = (field: CustomField) => {
      const known = FIELD_TYPES.find((type) => type.value === field.type);
      return known ? t(/* i18n-dynamic */ known.labelKey) : field.type;
    };
    const deviceTypeLabel = (value: string) => {
      const known = DEVICE_TYPE_OPTIONS.find((option) => option.value === value);
      return known ? t(/* i18n-dynamic */ known.labelKey) : value;
    };
    const deviceTypesText = (field: CustomField) =>
      field.deviceTypes?.length ? field.deviceTypes.map(deviceTypeLabel).join(', ') : t('common:labels.all');
    const requiredText = (field: CustomField) => (field.required ? t('common:labels.required') : t('common:labels.optional'));
    const orgText = (field: CustomField) =>
      field.orgId === null ? t('customFieldsPage.allOrganizations') : (orgNameById.get(field.orgId) ?? field.orgId);
    const organization: ListColumn<CustomField> = {
      id: 'organization',
      label: t('common:labels.organization'),
      cell: (field) => {
        const name = field.orgId === null ? undefined : orgNameById.get(field.orgId);
        return field.orgId && name && canOpenOrg
          ? <EntityLink kind="org" id={field.orgId} name={name} tone="muted" />
          : orgText(field);
      },
      sortKey: 'organization',
      exportValue: orgText,
      card: 'subtitle',
    };
    return [
      { id: 'name', label: t('common:labels.name'), cell: fieldName, sortKey: 'name', exportValue: fieldName, locked: true, card: 'title' },
      ...(isPartnerScope ? [organization] : []),
      {
        id: 'key',
        label: t('customFieldsPage.columns.key'),
        cell: (field) => <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{field.fieldKey}</code>,
        sortKey: 'key',
        exportValue: (field) => field.fieldKey,
      },
      { id: 'type', label: t('common:labels.type'), cell: typeLabel, sortKey: 'type', exportValue: typeLabel },
      { id: 'required', label: t('common:labels.required'), cell: requiredText, sortKey: 'required', exportValue: requiredText },
      {
        id: 'scriptWrite',
        label: t('customFieldsPage.columns.scriptWrite'),
        cell: (field) => (field.scriptWrite ? t('common:labels.yes') : '—'),
        sortKey: 'scriptWrite',
        exportValue: (field) => (field.scriptWrite ? 1 : 0),
      },
      { id: 'deviceTypes', label: t('customFieldsPage.columns.deviceTypes'), cell: deviceTypesText, sortKey: 'deviceTypes', exportValue: deviceTypesText },
    ];
  }, [t, isPartnerScope, canOpenOrg, orgNameById]);

  const on = (act: (field: CustomField) => void): ObjectAction<CustomField, never>['run'] => async (targets) => {
    const field = targets.mode === 'ids' ? fields.find((row) => row.id === targets.ids[0]) : undefined;
    if (field) act(field);
  };
  const actions: ObjectAction<CustomField, never>[] = [
    { id: 'edit', label: t('common:actions.edit'), accessibleName: (field) => `${t('common:actions.edit')}: ${field.name}`, visibleFor: canMutateField, appliesTo: () => true, run: on(handleOpenEdit), surfaces: ['row'], primary: true },
    { id: 'delete', label: t('common:actions.delete'), confirm: 'destructive', visibleFor: canMutateField, appliesTo: () => true, run: on(handleOpenDelete), surfaces: ['row'] },
  ];

  const errorId = `${uid}-form-error`;
  const refusal = (field: FormError['field']) =>
    (formError?.field === field ? { 'aria-invalid': true, 'aria-describedby': errorId } : {});
  const asksDelete = modalMode === 'delete' && selectedField !== null;
  const notePressed = useDialogReturnFocus(asksDelete, asksDelete);

  return (
    <div className="space-y-6" onClickCapture={notePressed}>
      <PageHeader
        title={t('customFieldsPage.title')}
        description={t('customFieldsPage.description')}
        actions={permitted && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="custom-field-import-rmm"
              onClick={() => setShowRmmImport(true)}
              className="inline-flex h-10 items-center gap-2 rounded-md border px-4 text-sm font-medium hover:bg-muted"
            >
              {t('customFieldsPage.actions.importFromRmm')}
            </button>
            {canWrite && <button
              type="button"
              data-testid="custom-field-add"
              onClick={handleOpenCreate}
              className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              <Plus className="h-4 w-4" />
              {t('customFieldsPage.actions.add')}
            </button>}
          </div>
        )}
      />

      {siteLimited && <SiteLimitNotice about="customFields" />}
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
      ) : (
        <ObjectList<CustomField, never>
          listId="settings.custom-fields"
          label={t('customFieldsPage.title')}
          object={t('customFieldsPage.object')}
          columns={columns}
          defaultColumns={DEFAULT_COLUMNS}
          source={source}
          getRowId={fieldId}
          getRowLabel={fieldName}
          rowSelection={false}
          actions={actions}
          toolbar={(api) => (
            <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
              <SearchBox framed className="sm:w-96" value={api.search} onChange={api.setSearch} scope={t('customFieldsPage.searchPlaceholder')} testId="custom-field-search" />
              <FilterSelect
                label={t('customFieldsPage.typeFilterLabel')}
                value={isFieldType(api.cls) ? api.cls : ''}
                onChange={(e) => api.setClass(e.target.value || null)}
                className="w-full sm:w-44"
              >
                <option value="">{t('customFieldsPage.allTypes')}</option>
                {FIELD_TYPES.map((type) => (
                  <option key={type.value} value={type.value}>
                    {t(/* i18n-dynamic */ type.labelKey)}
                  </option>
                ))}
              </FilterSelect>
            </div>
          )}
          states={{
            empty: (
              <div className="p-8 text-center">
                <Settings className="mx-auto h-12 w-12 text-muted-foreground" />
                <p className="mt-4 text-sm text-muted-foreground">{canWrite ? t('customFieldsPage.empty.none') : t('customFieldsPage.empty.noneReadOnly')}</p>
                {canWrite && (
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
            ),
          }}
          testId="custom-fields"
        />
      )}

      </StateRegion>

      {/* Create/Edit Modal */}
      {!siteLimited && (modalMode === 'create' || modalMode === 'edit') && (
        <Dialog open onClose={requestClose} title={t('customFieldsPage.title')} labelledBy={`${uid}-heading`} maxWidth="2xl" alignTop className="p-6">
            <h2 id={`${uid}-heading`} className="text-lg font-semibold">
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
                    {...refusal('name')}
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
                    {...refusal('key')}
                    onChange={(e) => { setFormFieldKey(e.target.value); answer('key'); }}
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
                      onChange={() => { setFormOwnerScope('partner'); answer('organization'); }}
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
                      onChange={() => { setFormOwnerScope('organization'); answer('organization'); }}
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
                    {...refusal('organization')}
                    onChange={(e) => { fleet.setOrgId(e.target.value); answer('organization'); }}
                    className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  >
                    <option value="">{t('customFieldsPage.ownerScope.chooseOrganization')}</option>
                    {fleet.organizations.map((org) => (
                      <option key={org.id} value={org.id}>{org.name}</option>
                    ))}
                  </select>
                </div>
              )}

              <div role="group" aria-labelledby={`${uid}-type`}>
                <span id={`${uid}-type`} className="text-sm font-medium">{t('customFieldsPage.form.fieldType')}</span>
                <div className="mt-2 grid gap-2 sm:grid-cols-3">
                  {FIELD_TYPES.map((type) => (
                    <button
                      key={type.value}
                      type="button"
                      aria-pressed={formType === type.value}
                      onClick={() => {
                        // The chosen type pressed again keeps what was entered for it.
                        if (formType === type.value) return;
                        answer('choices', 'limits');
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
                <div
                  role="group"
                  aria-labelledby={`${uid}-choices`}
                  aria-describedby={formError?.field === 'choices' ? errorId : undefined}
                >
                  <span id={`${uid}-choices`} className="text-sm font-medium">{t('customFieldsPage.form.dropdownChoices')}</span>
                  <div className="mt-2 space-y-2">
                    {dropdownChoices.map((choice, index) => (
                      <div key={choice.id} className="flex items-center gap-2">
                        <input
                          type="text"
                          value={choice.label}
                          onChange={(e) =>
                            handleDropdownChoiceChange(index, 'label', e.target.value)
                          }
                          placeholder={t('customFieldsPage.form.choiceLabel')}
                          aria-label={t('customFieldsPage.form.choiceLabelNumbered', { number: index + 1 })}
                          className="h-9 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                        />
                        <input
                          type="text"
                          value={choice.value}
                          onChange={(e) =>
                            handleDropdownChoiceChange(index, 'value', e.target.value)
                          }
                          placeholder={t('customFieldsPage.form.choiceValue')}
                          aria-label={t('customFieldsPage.form.choiceValueNumbered', { number: index + 1 })}
                          className="h-9 w-32 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                        />
                        <button
                          type="button"
                          ref={(el) => {
                            if (el) removeChoiceRefs.current.set(choice.id, el);
                            else removeChoiceRefs.current.delete(choice.id);
                          }}
                          onClick={() => handleRemoveDropdownChoice(index)}
                          aria-label={[t('customFieldsPage.actions.removeChoice', { number: index + 1 }), choice.label.trim()].filter(Boolean).join(': ')}
                          className="h-9 w-9 rounded-md text-muted-foreground hover:bg-muted hover:text-destructive"
                        >
                          <Trash2 className="h-4 w-4 mx-auto" aria-hidden="true" />
                        </button>
                      </div>
                    ))}
                    <button
                      ref={addChoiceRef}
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
                      {...refusal('limits')}
                      onChange={(e) => setLimit('min', e.target.value)}
                      className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    />
                  </div>
                  <div>
                    <label className="text-sm font-medium" htmlFor={`${uid}-maxValue`}>{t('customFieldsPage.form.maxValue')}</label>
                    <input
                      id={`${uid}-maxValue`}
                      type="number"
                      value={formOptions.max ?? ''}
                      {...refusal('limits')}
                      onChange={(e) => setLimit('max', e.target.value)}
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
                      {...refusal('limits')}
                      onChange={(e) => setLimit('minLength', e.target.value)}
                      className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    />
                  </div>
                  <div>
                    <label className="text-sm font-medium" htmlFor={`${uid}-maxLength`}>{t('customFieldsPage.form.maxLength')}</label>
                    <input
                      id={`${uid}-maxLength`}
                      type="number"
                      value={formOptions.maxLength ?? ''}
                      {...refusal('limits')}
                      onChange={(e) => setLimit('maxLength', e.target.value)}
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

              <div role="group" aria-labelledby={`${uid}-deviceTypes`} aria-describedby={`${uid}-deviceTypesHelp`}>
                <span id={`${uid}-deviceTypes`} className="text-sm font-medium">{t('customFieldsPage.form.deviceTypes')}</span>
                <p id={`${uid}-deviceTypesHelp`} className="text-xs text-muted-foreground">
                  {t('customFieldsPage.form.deviceTypesHelp')}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {DEVICE_TYPE_OPTIONS.map((dt) => (
                    <label
                      key={dt.value}
                      className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-sm cursor-pointer transition has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${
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

              <div>
                {/* In the page before the text comes, or it would not be read out. */}
                <div role="alert">
                  {formError && !formError.told && <p key={refusals} id={errorId} className={ERROR_BOX}>{formError.message}</p>}
                </div>
                {formError?.told && <p className={ERROR_BOX}>{formError.message}</p>}

                <div className="mt-4 flex justify-end gap-3">
                  <button
                    type="button"
                    data-testid="custom-field-cancel"
                    onClick={requestClose}
                    className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground hover:text-foreground"
                  >
                    {t('common:actions.cancel')}
                  </button>
                  <button
                    type="submit"
                    data-testid="custom-field-submit"
                    aria-disabled={submitting}
                    className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                  >
                    {submitting
                      ? t('common:states.saving')
                      : modalMode === 'create'
                        ? t('customFieldsPage.actions.createField')
                        : t('customFieldsPage.actions.saveChanges')}
                  </button>
                </div>
              </div>
            </form>
        </Dialog>
      )}
      {discardDialog}

      <ConfirmDialog
        open={!siteLimited && asksDelete}
        onClose={() => { if (!submitting) handleCloseModal(); }}
        onConfirm={() => void handleDelete()}
        isLoading={submitting}
        title={t('customFieldsPage.delete.title')}
        message={t('customFieldsPage.delete.message', { name: selectedField?.name ?? '' })}
        confirmLabel={t('customFieldsPage.actions.deleteField')}
        confirmTestId="custom-field-delete-confirm"
        dialogTestId="custom-field-delete-dialog"
      >
        {/* The toast reads it out. */}
        {formError && <p className="text-sm text-destructive">{formError.message}</p>}
      </ConfirmDialog>

      {showRmmImport && (
        <RmmCustomFieldImport
          organizationId={currentOrgId}
          onClose={() => {
            setShowRmmImport(false);
            // The wizard writes its step into the hash while open. Only that
            // leaves it: the search, sorting and page of the list stay.
            setDevicesDialogHash(null);
            void fetchFields();
          }}
        />
      )}
    </div>
  );
}
