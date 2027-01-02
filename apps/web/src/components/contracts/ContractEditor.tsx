import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllSites, ListFetchError } from '../../lib/fetchAllSites';
import { fetchAllOrganizationsFrom } from '../../lib/fetchAllOrganizations';
import { navigateTo } from '@/lib/navigation';
import '@/lib/i18n';
import { runAction, handleActionError, ActionError } from '../../lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
// The billing save-grammar, shared rather than re-copied. The local copy this
// replaces had drifted to `ring-1 ring-warning` — a box-shadow signal the focus
// ring painted over on the field being edited, in a token documented at ~2.3:1
// (below the 3:1 non-text minimum). See shared/saveCues for the full rationale.
import { SrSaved, fieldRing } from '../billing/shared/saveCues';
import { hasText, isTyped, useUnsavedForm } from '../billing/shared/draftWork';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import {
  createContract,
  updateContract,
  addContractLine,
  removeContractLine,
  updateContractLine,
  contractTransition,
  getContractEstimate,
  type ContractBillingTiming,
  type ContractDetail,
  type ContractLine,
  type ContractLineType,
  type ContractEstimate,
  type ContractEstimateLine,
  type OverageMode,
  type RolloverPolicy,
  type UpdateContractLinePatch,
} from '../../lib/api/contracts';
import { CONTRACT_DECIMAL_RE } from '@breeze/shared';
import { contractQuantityIssue, type ContractQuantityIssue, isOnlyManualQuantityError, validationFieldErrors } from './manualQuantity';
import CatalogItemPicker, { type CatalogItemPickerHandle } from '../catalog/CatalogItemPicker';
import MissingFieldsHint from '../shared/MissingFieldsHint';
import { OrgChoice } from '../shared/OrgChoice';
import ReadFailed from '../shared/ReadFailed';
import HashLink from '../shared/HashLink';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import CatalogDistributorDrawer from '../settings/CatalogDistributorDrawer';
import Pax8CatalogDrawer from '../settings/Pax8CatalogDrawer';
import ContractPax8Drawer from './ContractPax8Drawer';
import { listCatalog, resolveCatalogPrice, type CatalogItem, type ResolvedCatalogPrice } from '../../lib/api/catalog';
import { ecExpressStatus, pax8Status } from '../../lib/api/distributors';
import { formatDate, formatMoney } from '../billing/invoiceTypes';
import { usePermissions } from '../../lib/permissions';
import { BILLABLE_DEVICE_ROLES, getDeviceRoleIcon, getDeviceRoleLabel, type DeviceRole } from '@/lib/deviceRoles';
import { LINE_TYPE_LABELS, AUTO_QTY_TYPES, ALLOWANCE_TYPES, SITE_SCOPED_TYPES, HOUR_BLOCK_TYPE } from './lineTypes';
import DeviceCoverageNotice from './DeviceCoverageNotice';
import RelatedContractsNotice, { ActivateOverlapConfirm, overlappingSiblings } from './RelatedContractsNotice';
import ContractAgreementsSection from './ContractAgreementsSection';
import type { StatusView } from '../agreements/SignedAgreementsPage';
import ContractDeliverablesSection from './ContractDeliverablesSection';
import DeleteDraftContract from './DeleteDraftContract';
import { LineGroup, LineSite } from './contractLinks';
import AllowanceCell, { OverageNotice } from './AllowanceCell';
import { useStableT } from '@/lib/i18n/useStableT';
import { focusLost } from '../shared/overlayFocus';
import { useListFocus } from '../shared/list/useListFocus';
import { EntityLink } from '@/components/shared/EntityLink';
import { localDateInputValue } from '@/lib/localDate';

interface Organization { id: string; name: string }
interface Site { id: string; name: string }

interface EditLineDraft {
  description: string;
  unitPrice: string;
  taxable: boolean;
  manualQuantity: string;
  siteId: string;
  deviceRoles: Exclude<DeviceRole, 'unknown'>[];
  deviceGroupId: string;
  catalogItemId: string | null;
  allowanceOn: boolean;
  includedQuantity: string;
  overageMode: OverageMode;
  overageUnitPrice: string;
  blockHours: string;
  blockPolicy: RolloverPolicy;
  blockCap: string;
  blockAlert: string;
}

function integerQuantityForInput(value: string | null): string {
  if (value === null) return '';
  const quantity = Number(value);
  return Number.isInteger(quantity) ? String(quantity) : value;
}

const hoursForInput = (v: string | null | undefined): string => (v == null ? '' : String(Number(v)));
const sameNumber = (a: string | null | undefined, b: string | null | undefined): boolean =>
  (a == null || a === '') ? (b == null || b === '') : (b != null && b !== '' && Number(a) === Number(b));

function draftFromLine(l: ContractLine): EditLineDraft {
  return {
    description: l.description,
    unitPrice: l.unitPrice,
    taxable: l.taxable,
    manualQuantity: l.manualQuantity ?? '0',
    siteId: l.siteId ?? '',
    deviceRoles: (l.deviceRoles ?? []) as Exclude<DeviceRole, 'unknown'>[],
    deviceGroupId: l.deviceGroupId ?? '',
    catalogItemId: l.catalogItemId,
    allowanceOn: l.includedQuantity != null && l.lineType !== 'hour_block',
    includedQuantity: integerQuantityForInput(l.includedQuantity),
    overageMode: l.overageMode ?? 'bill',
    overageUnitPrice: l.overageUnitPrice ?? '',
    blockHours: hoursForInput(l.includedQuantity),
    blockPolicy: (l.rolloverPolicy ?? 'none') as RolloverPolicy,
    blockCap: hoursForInput(l.rolloverCapHours),
    blockAlert: l.hourBlockAlertPct == null ? '' : String(l.hourBlockAlertPct),
  };
}

const sameRoleSet = (a: readonly string[], b: readonly string[] | null): boolean => {
  const other = b ?? [];
  return a.length === other.length && [...a].sort().join(',') === [...other].sort().join(',');
};

// The server's numeric(12,2) grammar, shared rather than re-copied (#10293).
const MONEY_RE = CONTRACT_DECIMAL_RE;
const POSITIVE_INTEGER_RE = /^[1-9]\d*$/;

function allowanceFieldsValid(includedQuantity: string, overageMode: OverageMode, overageUnitPrice: string): boolean {
  return POSITIVE_INTEGER_RE.test(includedQuantity)
    && (overageMode === 'flag' || MONEY_RE.test(overageUnitPrice));
}

/** The block fields' grammar, shared by the add form and the edit draft. Hours are
 *  decimals (2 dp), so MONEY_RE with > 0; the cap only matters under carry_forward. */
function blockFieldsValid(f: { hours: string; price: string; policy: RolloverPolicy; cap: string; alert: string }): boolean {
  const hours = f.hours.trim();
  if (!MONEY_RE.test(hours) || !(Number(hours) > 0)) return false;
  if (!MONEY_RE.test(f.price.trim())) return false;
  const cap = f.cap.trim();
  if (f.policy === 'carry_forward' && cap !== '' && !(MONEY_RE.test(cap) && Number(cap) > 0)) return false;
  const alert = f.alert.trim();
  if (alert !== '' && !(/^\d+$/.test(alert) && Number(alert) >= 1 && Number(alert) <= 100)) return false;
  return true;
}

function buildLinePatch(l: ContractLine, d: EditLineDraft): UpdateContractLinePatch {
  const patch: UpdateContractLinePatch = {};
  if (d.description.trim() !== l.description) patch.description = d.description.trim();

  if (l.catalogItemId !== null && d.catalogItemId === null) {
    patch.catalogItemId = null;
    patch.unitPrice = d.unitPrice;
    patch.taxable = d.taxable;
  } else {
    if (d.catalogItemId && d.catalogItemId !== l.catalogItemId) patch.catalogItemId = d.catalogItemId;
    if (d.catalogItemId === null && d.unitPrice !== l.unitPrice) patch.unitPrice = d.unitPrice;
    if (d.catalogItemId === null && d.taxable !== l.taxable) patch.taxable = d.taxable;
  }

  if (l.lineType === 'hour_block') {
    // overageMode is never sent (Open Decision 10); the generic allowance branch below
    // must not run for a block or a rename would send includedQuantity: null.
    if (!sameNumber(d.blockHours, l.includedQuantity)) patch.includedQuantity = d.blockHours.trim();
    if (!sameNumber(d.overageUnitPrice, l.overageUnitPrice)) patch.overageUnitPrice = d.overageUnitPrice.trim();
    if (d.blockPolicy !== (l.rolloverPolicy ?? 'none')) patch.rolloverPolicy = d.blockPolicy;
    const cap = d.blockPolicy === 'carry_forward' && d.blockCap.trim() !== '' ? d.blockCap.trim() : null;
    if (!sameNumber(cap, l.rolloverCapHours ?? null)) patch.rolloverCapHours = cap;
    const alert = d.blockAlert.trim() === '' ? null : Number(d.blockAlert);
    if (alert !== (l.hourBlockAlertPct ?? null)) patch.hourBlockAlertPct = alert;
    return patch;
  }

  if (l.lineType === 'manual' && d.manualQuantity !== (l.manualQuantity ?? '0')) patch.manualQuantity = d.manualQuantity;
  if (SITE_SCOPED_TYPES.has(l.lineType) && (d.siteId || null) !== l.siteId) patch.siteId = d.siteId || null;
  if (l.lineType === 'per_device_role' && !sameRoleSet(d.deviceRoles, l.deviceRoles)) patch.deviceRoles = d.deviceRoles;
  if (l.lineType === 'per_device_group' && d.deviceGroupId && d.deviceGroupId !== l.deviceGroupId) patch.deviceGroupId = d.deviceGroupId;
  if (l.includedQuantity != null && !d.allowanceOn) {
    // The persisted tuple is all-or-nothing. Clearing one key alone is an
    // INVALID_LINE_PATCH, just like unlinking a catalog item needs its tuple.
    patch.includedQuantity = null;
    patch.overageMode = null;
    patch.overageUnitPrice = null;
  } else if (d.allowanceOn) {
    if (d.includedQuantity !== integerQuantityForInput(l.includedQuantity)) patch.includedQuantity = d.includedQuantity;
    if (d.overageMode !== l.overageMode) patch.overageMode = d.overageMode;
    if (d.overageMode === 'flag') {
      if (l.overageUnitPrice !== null) patch.overageUnitPrice = null;
    } else if (d.overageUnitPrice !== l.overageUnitPrice) {
      patch.overageUnitPrice = d.overageUnitPrice;
    }
  }
  return patch;
}

function editDraftIncomplete(l: ContractLine, d: EditLineDraft): boolean {
  if (!d.description.trim()) return true;
  if (l.lineType === 'hour_block') {
    return !blockFieldsValid({ hours: d.blockHours, price: d.overageUnitPrice, policy: d.blockPolicy, cap: d.blockCap, alert: d.blockAlert })
      || (d.catalogItemId === null && !MONEY_RE.test(d.unitPrice));
  }
  if (l.lineType === 'per_device_role' && d.deviceRoles.length === 0) return true;
  if (l.lineType === 'per_device_group' && !d.deviceGroupId) return true;
  if (l.lineType === 'manual' && contractQuantityIssue(d.manualQuantity) !== null) return true;
  if (d.catalogItemId === null && !MONEY_RE.test(d.unitPrice)) return true;
  if (d.allowanceOn && !allowanceFieldsValid(d.includedQuantity, d.overageMode, d.overageUnitPrice)) return true;
  return false;
}

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

const INTERVAL_PRESETS = [
  { value: 1, label: 'contracts.shared.cadence.monthly' },
  { value: 3, label: 'contracts.shared.cadence.quarterly' },
  { value: 12, label: 'contracts.shared.cadence.annual' },
];

interface Props {
  autopayEnabled?: boolean;
  /** Present in edit mode (existing draft/active contract); absent when creating. */
  detail?: ContractDetail;
  /** Organization to start with when creating: the one of the link, else the one chosen at the top.
   *  It can arrive after the first render, and is taken until the person chooses one here. */
  presetOrgId?: string;
  /** Called after a successful mutation so the parent can reload. Answers whether the contract was read. */
  onChanged?: () => Promise<boolean> | void;
  /** The contract was created or its draft deleted: called before the page is left. */
  onDone?: () => void;
  /** Whether something typed here is being sent: a refusal would bring it back. */
  onSaving?: (saving: boolean) => void;
  /** A new value reads the list of signed agreements again (one was recorded from the header). */
  agreementsVersion?: number;
  /** The view that the list opens on: "pending" after sending one. */
  agreementsView?: StatusView;
}

export default function ContractEditor({ detail, presetOrgId, onChanged, onDone, onSaving, autopayEnabled = false, agreementsVersion = 0, agreementsView }: Props) {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { can } = usePermissions();
  const canWrite = can('contracts', 'write');
  const isCreate = !detail;
  const contract = detail?.contract;
  // Activated, and the contract on screen is still the draft from before it.
  const [activatedOn, setActivatedOn] = useState<typeof contract | null>(null);
  const isActivated = activatedOn != null && activatedOn === contract;
  // Schedule fields (billingTiming, intervalMonths, startDate) drive next_billing_at
  // and are draft-only server-side (PATCH 409s on a non-draft). Only offer them as
  // editable while creating or on a draft; otherwise render read-only.
  const scheduleEditable = isCreate || (contract?.status === 'draft' && !isActivated);

  const [busy, setBusy] = useState(false);
  // #9303: Activate confirms first when another live contract in the org bills
  // on the same cadence over an overlapping term (double-billing guard).
  const overlapping = useMemo(() => overlappingSiblings(detail?.relatedContracts), [detail?.relatedContracts]);
  const [activateOverlapOpen, setActivateOverlapOpen] = useState(false);

  // ---- header form ---------------------------------------------------------
  const [orgId, setOrgId] = useState(contract?.orgId ?? presetOrgId ?? '');
  const orgChosen = useRef(false);
  useEffect(() => {
    if (isCreate && presetOrgId && !orgChosen.current) setOrgId(presetOrgId);
  }, [isCreate, presetOrgId]);
  const [name, setName] = useState(contract?.name ?? '');
  const [billingTiming, setBillingTiming] = useState<ContractBillingTiming>(contract?.billingTiming ?? 'advance');
  const [intervalMonths, setIntervalMonths] = useState<number>(contract?.intervalMonths ?? 1);
  const [intervalCustom, setIntervalCustom] = useState(
    contract ? ![1, 3, 12].includes(contract.intervalMonths) : false,
  );
  // Raw string for the custom-interval input so it can be emptied (an empty field
  // reads as invalid → inline error, not a silent snap-back to 0).
  const [customMonths, setCustomMonths] = useState<string>(String(contract?.intervalMonths ?? 1));
  const [startDate, setStartDate] = useState(
    contract?.startDate ?? localDateInputValue(),
  );
  const [endDate, setEndDate] = useState(contract?.endDate ?? '');
  const [autopayExcluded, setAutopayExcluded] = useState(contract?.autopayExcluded ?? false);
  useEffect(() => { setAutopayExcluded(contract?.autopayExcluded ?? false); }, [contract?.autopayExcluded]);
  const [autoIssue, setAutoIssue] = useState(contract?.autoIssue ?? false);
  const [autoRenew, setAutoRenew] = useState<boolean>(contract?.autoRenew ?? false);
  const [renewalTermMonths, setRenewalTermMonths] = useState<string>(contract?.renewalTermMonths != null ? String(contract.renewalTermMonths) : '');
  // Why the term was not taken, until it is changed or sent again.
  const [renewalTermError, setRenewalTermError] = useState<string | null>(null);
  // The same for the notice.
  const [renewalNoticeError, setRenewalNoticeError] = useState<string | null>(null);
  // Auto-renew went off only because the end date is empty: a date field is, too, while another date is typed.
  const renewCleared = useRef(false);
  const [renewalNoticeDays, setRenewalNoticeDays] = useState<string>(contract?.renewalNoticeDays != null ? String(contract.renewalNoticeDays) : '30');
  const [notes, setNotes] = useState(contract?.notes ?? '');
  const [terms, setTerms] = useState(contract?.terms ?? '');
  const [liveEstimate, setLiveEstimate] = useState<ContractEstimate | null>(null);
  const [estimateFailed, setEstimateFailed] = useState(false);

  const inFlight = useRef<Set<string>>(new Set());
  // Unticked while the term or the notice was bringing "on": sent once that is answered.
  const [offWaiting, setOffWaiting] = useState(false);
  // Fields that were changed again while their save was under way: sent once it is answered.
  const again = useRef<Set<string>>(new Set());

  // Guard an in-progress edit from being clobbered by a server resync mid-type:
  // the flag is set on keystroke, cleared when the text is sent (on blur) or put
  // back, and set again when it is refused. So a read that lands late keeps what
  // the person typed, while a settled field re-adopts the server's canonical
  // (e.g. trimmed) value. Selects/checkboxes commit on the same event that
  // changes them and go back when that is refused.
  const nameEdited = useRef(false);
  const startEdited = useRef(false);
  const endEdited = useRef(false);
  const notesEdited = useRef(false);
  const termsEdited = useRef(false);
  const renewalTermEdited = useRef(false);
  const renewalNoticeEdited = useRef(false);
  const intervalEdited = useRef(false);
  useEffect(() => { if (contract && !nameEdited.current && !inFlight.current.has('name')) setName(contract.name); }, [contract?.name]);
  useEffect(() => { if (contract && !startEdited.current && !inFlight.current.has('startDate')) setStartDate(contract.startDate); }, [contract?.startDate]);
  useEffect(() => { if (contract && !endEdited.current && !inFlight.current.has('endDate')) setEndDate(contract.endDate ?? ''); }, [contract?.endDate]);
  useEffect(() => { if (contract && !notesEdited.current && !inFlight.current.has('notes')) setNotes(contract.notes ?? ''); }, [contract?.notes]);
  useEffect(() => { if (contract && !termsEdited.current && !inFlight.current.has('terms')) setTerms(contract.terms ?? ''); }, [contract?.terms]);
  useEffect(() => {
    if (contract && !renewalTermEdited.current && !inFlight.current.has('renewalTerm')) setRenewalTermMonths(contract.renewalTermMonths != null ? String(contract.renewalTermMonths) : '');
  }, [contract?.renewalTermMonths]);
  useEffect(() => {
    if (contract && !renewalNoticeEdited.current && !inFlight.current.has('renewalNotice')) setRenewalNoticeDays(contract.renewalNoticeDays != null ? String(contract.renewalNoticeDays) : '');
  }, [contract?.renewalNoticeDays]);
  useEffect(() => { if (contract) setAutoIssue(contract.autoIssue); }, [contract?.autoIssue]);
  useEffect(() => {
    // The box belongs to the term that is typed under it.
    if (contract && !renewalTermEdited.current && !offWaiting && !['autoRenew', 'renewalTerm', 'renewalNotice'].some((key) => inFlight.current.has(key))) setAutoRenew(contract.autoRenew);
  }, [contract?.autoRenew]);
  useEffect(() => { if (contract) setBillingTiming(contract.billingTiming); }, [contract?.billingTiming]);
  useEffect(() => {
    if (!contract || intervalEdited.current || inFlight.current.has('interval')) return;
    setIntervalMonths(contract.intervalMonths);
    const custom = ![1, 3, 12].includes(contract.intervalMonths);
    setIntervalCustom(custom);
    if (custom) setCustomMonths(String(contract.intervalMonths));
  }, [contract?.intervalMonths]);

  // ---- reference data ------------------------------------------------------
  const [orgs, setOrgs] = useState<Organization[]>([]);
  const [orgsStatus, setOrgsStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [sites, setSites] = useState<Site[]>([]);
  // With an unread list "All sites" is the only option, and the line would count
  // every device: the choice stays blocked until the sites were read.
  const [sitesStatus, setSitesStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [deviceGroupsList, setDeviceGroupsList] = useState<Array<{ id: string; name: string; type: 'static' | 'dynamic' }>>([]);
  const [deviceGroupsLoadFailed, setDeviceGroupsLoadFailed] = useState(false);
  const [catalogItems, setCatalogItems] = useState<CatalogItem[]>([]);
  // The last catalog read failed: the field then shows that instead of going missing.
  const [catalogFailed, setCatalogFailed] = useState(false);

  // ---- add-line form -------------------------------------------------------
  const [lineType, setLineType] = useState<ContractLineType>('flat');
  const [lineDesc, setLineDesc] = useState('');
  // The name that a picked item wrote into it: nobody's text.
  const filledDesc = useRef('');
  const [linePrice, setLinePrice] = useState('0.00');
  const [lineQty, setLineQty] = useState('1');
  // #10293: the API rejected the quantity this form sent; cleared on the next edit.
  const [lineQtyServerError, setLineQtyServerError] = useState(false);
  const [lineTaxable, setLineTaxable] = useState(false);
  const [lineSiteId, setLineSiteId] = useState('');
  const [lineRoles, setLineRoles] = useState<Exclude<DeviceRole, 'unknown'>[]>([]);
  // #3205 W04: the add-form allowance. Cleared whenever lineType changes, so an
  // allowance can never be smuggled onto a type the CHECK forbids it on.
  const [lineAllowanceOn, setLineAllowanceOn] = useState(false);
  const [lineIncludedQty, setLineIncludedQty] = useState('');
  const [lineOverageMode, setLineOverageMode] = useState<OverageMode>('bill');
  const [lineOveragePrice, setLineOveragePrice] = useState('');
  // #4547: block-hours add-form fields; reset whenever the line type changes.
  const [lineBlockHours, setLineBlockHours] = useState('');
  const [lineBlockRollover, setLineBlockRollover] = useState<RolloverPolicy>('none');
  const [lineBlockCap, setLineBlockCap] = useState('');
  const [lineBlockAlert, setLineBlockAlert] = useState('');
  const [lineGroupId, setLineGroupId] = useState('');
  const [editingLineId, setEditingLineId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<EditLineDraft | null>(null);
  const [editBase, setEditBase] = useState<ContractLine | null>(null);
  const editFirstControlRef = useRef<HTMLInputElement>(null);
  const editButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const returnFocusLineId = useRef<string | null>(null);
  // Linked catalog item (optional). A catalog line is priced by the SERVER in
  // the contract's currency (#3775 — price book, no conversion): the editor
  // shows that price read-only and never sends unitPrice/taxable for it.
  const [lineCatalogItem, setLineCatalogItem] = useState<CatalogItem | null>(null);
  // TD SYNNEX EC Express import, offered only when the integration is connected
  // (best-effort status check; stays hidden on any failure).
  const [ecActive, setEcActive] = useState(false);
  const [distributorOpen, setDistributorOpen] = useState(false);
  // Pax8 link entry — available once the partner's Pax8 integration is set up.
  const [pax8IntegrationId, setPax8IntegrationId] = useState<string | null>(null);
  const [pax8Open, setPax8Open] = useState(false);
  // Pax8 catalog import — distinct from subscription linking; needs only the integration.
  const [pax8CatalogOpen, setPax8CatalogOpen] = useState(false);
  const [pax8Active, setPax8Active] = useState(false);

  const lines: ContractLine[] = detail?.lines ?? [];

  useEffect(() => {
    if (editingLineId !== null) {
      editFirstControlRef.current?.focus();
      return;
    }
    const lineId = returnFocusLineId.current;
    if (lineId !== null) {
      // Not when the person went on elsewhere while the line was saved.
      if (focusLost()) editButtonRefs.current.get(lineId)?.focus();
      returnFocusLineId.current = null;
    }
  }, [editingLineId]);
  // After Remove: the next line.
  const linesRef = useRef<HTMLDivElement>(null);
  useListFocus(linesRef, t('contracts.contractEditor.lines.listName'));

  // Where the add-line form goes on: the control that was pressed is gone or switched off.
  const [addFocus, setAddFocus] = useState<{ on: 'quantity' | 'search' } | null>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const lineSearchRef = useRef<CatalogItemPickerHandle>(null);
  const lineDescRef = useRef<HTMLInputElement>(null);
  const lineTypeRef = useRef<HTMLSelectElement>(null);
  const linePriceRef = useRef<HTMLInputElement>(null);
  const lineQtyRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // Not when the person went on elsewhere while the line was sent.
    if (!addFocus || !(focusLost() || document.activeElement === addButtonRef.current)) return;
    if (addFocus.on === 'search') {
      (lineSearchRef.current ?? lineDescRef.current)?.focus();
      return;
    }
    // Only a manual line has a quantity of its own; the others go on with the price that the product brought.
    const field = lineQtyRef.current ?? linePriceRef.current;
    field?.focus();
    field?.select();
  }, [addFocus]);

  // Line removal is irreversible, so it goes through a confirm step (mirrors the
  // quote/invoice editors) instead of deleting outright.
  const [pendingRemove, setPendingRemove] = useState<ContractLine | null>(null);
  // Lines that are gone on the server and still on screen until the contract is read again.
  const removedLines = useRef(new WeakSet<ContractLine>());

  // Per-field scoped pending + a keyed "Saved" flash, so one in-flight field save
  // never freezes its siblings and each field can pulse green on its own. Keys:
  // 'name', 'timing', 'interval', 'startDate', 'endDate', 'autoIssue',
  // 'autoRenew', 'renewalTerm', 'renewalNotice', 'notes', 'terms',
  // `remove-<lineId>`. `pending` drives disabled styling; `inFlight` is the
  // synchronous double-submit guard (state updates are async).
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const isPending = useCallback((key: string) => pending.has(key), [pending]);

  const [savedKeys, setSavedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const savedTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  useEffect(() => () => { savedTimers.current.forEach((t) => clearTimeout(t)); }, []);
  const flashSaved = useCallback((key: string) => {
    setSavedKeys((s) => { const n = new Set(s); n.add(key); return n; });
    const existing = savedTimers.current.get(key);
    if (existing) clearTimeout(existing);
    savedTimers.current.set(key, setTimeout(() => {
      setSavedKeys((s) => { const n = new Set(s); n.delete(key); return n; });
      savedTimers.current.delete(key);
    }, 1500));
  }, []);
  const isSaved = useCallback((key: string) => savedKeys.has(key), [savedKeys]);

  // Run a scoped mutation: mark the key pending, run, surface failures via the
  // standard handleActionError path, and always clear the key. Returns whether
  // the mutation succeeded so callers can flash a quiet "Saved" cue.
  const runScoped = useCallback(
    async (key: string, fn: () => Promise<void>, errMsg: string): Promise<boolean> => {
      if (inFlight.current.has(key)) return false;
      inFlight.current.add(key);
      setPending((s) => { const n = new Set(s); n.add(key); return n; });
      try {
        await fn();
        return true;
      } catch (err) {
        handleActionError(err, errMsg);
        return false;
      } finally {
        inFlight.current.delete(key);
        setPending((s) => { const n = new Set(s); n.delete(key); return n; });
      }
    },
    [],
  );

  const loadOrgs = useCallback(async () => {
    setOrgsStatus('loading');
    try {
      setOrgs(await fetchAllOrganizationsFrom<Organization>('/orgs/organizations'));
      setOrgsStatus('ready');
    } catch (err) {
      if (err instanceof ListFetchError && err.status === 401) return UNAUTHORIZED();
      setOrgsStatus('error');
      // The create form says it beside the picker, with a retry.
      if (!isCreate) handleActionError(err, stableT('contracts.contractEditor.errors.loadOrganizations'));
    }
  }, [stableT, isCreate]);

  const loadCatalog = useCallback(async () => {
    try {
      const res = await listCatalog({ isActive: true, isBundle: false, limit: 200 });
      if (res.status === 401) return UNAUTHORIZED();
      const body = res.ok ? ((await res.json()) as { data?: CatalogItem[] } | null) : null;
      if (!Array.isArray(body?.data)) throw new Error('catalog read failed');
      setCatalogItems(body.data.filter((i) => !i.isBundle));
      setCatalogFailed(false);
    } catch {
      setCatalogFailed(true); // the link is optional, so the editor stays usable
    }
  }, []);

  const loadSites = useCallback(async (forOrg: string) => {
    if (!forOrg) { setSites([]); return; }
    setSitesStatus('loading');
    try {
      setSites(await fetchAllSites(`/orgs/sites?organizationId=${forOrg}`, undefined, { strictShape: true }));
      setSitesStatus('ready');
    } catch (err) {
      // 401 keeps its dedicated bail: the auth redirect owns it, a toast would
      // just talk over the navigation.
      if (err instanceof ListFetchError && err.status === 401) return UNAUTHORIZED();
      handleActionError(err, stableT('contracts.contractEditor.errors.loadSites'));
      setSites([]);
      setSitesStatus('error');
    }
  }, [stableT]);

  const estimateSeq = useRef(0);
  const loadEstimate = useCallback(async () => {
    if (!contract) return;
    // An older answer that comes late says nothing any more.
    const seq = ++estimateSeq.current;
    let res: Response;
    try {
      res = await getContractEstimate(contract.id);
    } catch {
      if (seq === estimateSeq.current) setEstimateFailed(true);
      return;
    }
    if (res.status === 401) return UNAUTHORIZED();
    if (seq !== estimateSeq.current) return;
    if (!res.ok) { setEstimateFailed(true); return; }
    const body = (await res.json().catch(() => null)) as { data?: ContractEstimate } | null;
    if (seq !== estimateSeq.current) return;
    setEstimateFailed(false);
    setLiveEstimate(body?.data ?? null);
  }, [contract]);

  // Load orgs in both modes: the create form needs the picker; the edit form
  // resolves the (immutable) org's display name for the read-only Schedule field.
  useEffect(() => { void loadOrgs(); }, [loadOrgs]);
  useEffect(() => { void loadCatalog(); }, [loadCatalog]);

  // Gate the distributor-import entry on a connected EC Express integration.
  // Depends on the precomputed `canWrite` boolean, not `can` itself: usePermissions()
  // hands back a fresh `can` closure on every render (not memoized), so depending
  // on `can` directly re-fires this effect on any unrelated re-render — that's #5878.
  useEffect(() => {
    if (!canWrite) return;
    void (async () => {
      try {
        const res = await ecExpressStatus();
        if (!res.ok) return;
        const body = (await res.json().catch(() => null)) as { data?: { configured?: boolean; enabled?: boolean } } | null;
        setEcActive(Boolean(body?.data?.configured && body?.data?.enabled));
      } catch { /* leave hidden */ }
    })();
  }, [canWrite]);

  // Pax8 link entry is offered only when the integration exists. The GET returns
  // the integration row (or null/404 when unconfigured); best-effort, stays hidden
  // on failure.
  useEffect(() => {
    if (!canWrite) return;
    void (async () => {
      try {
        const res = await fetchWithAuth('/pax8/integration');
        if (!res.ok) return;
        const body = (await res.json().catch(() => null)) as { data?: { id?: string } | null } | null;
        if (body?.data?.id) setPax8IntegrationId(body.data.id);
      } catch { /* leave hidden */ }
    })();
  }, [canWrite]);

  // Gate the Pax8 catalog-import entry on a connected + enabled Pax8 integration.
  useEffect(() => {
    if (!canWrite) return;
    void (async () => {
      try {
        const res = await pax8Status();
        if (!res.ok) return;
        const body = (await res.json().catch(() => null)) as { data?: { configured?: boolean; enabled?: boolean } } | null;
        setPax8Active(Boolean(body?.data?.configured && body?.data?.enabled));
      } catch { /* leave hidden */ }
    })();
  }, [canWrite]);

  // Importing a distributor item to the catalog then pre-fills a one-time manual
  // line linked to the freshly-created catalog item.
  const onDistributorImported = useCallback((item: CatalogItem) => {
    setLineType('manual');
    setLineDesc(item.name);
    filledDesc.current = item.name;
    setLineCatalogItem(item);
    void loadCatalog();
  }, [loadCatalog]);
  useEffect(() => { void loadSites(orgId); }, [orgId, loadSites]);
  useEffect(() => {
    let alive = true;
    const forOrg = orgId;
    setDeviceGroupsList([]);
    setDeviceGroupsLoadFailed(false);
    if (forOrg) {
      void (async () => {
        try {
          const res = await fetchWithAuth(`/device-groups?orgId=${forOrg}&limit=200`);
          if (!res.ok) throw new Error(`Device groups request failed (${res.status})`);
          const body = await res.json();
          if (!alive) return;
          const items = Array.isArray(body.data) ? body.data : [];
          setDeviceGroupsList(items.map((g: { id: string; name: string; type: 'static' | 'dynamic' }) => ({ id: g.id, name: g.name, type: g.type })));
        } catch {
          if (!alive) return;
          setDeviceGroupsList([]);
          setDeviceGroupsLoadFailed(true);
        }
      })();
    }
    return () => { alive = false; };
  }, [orgId]);
  useEffect(() => { if (!isCreate) void loadEstimate(); }, [isCreate, loadEstimate]);

  // Effective cadence in months: the custom text input when "Custom…" is chosen,
  // otherwise the selected preset. Validation covers the empty/non-integer/out-of-
  // range cases so the operator sees why, instead of a silently-disabled control.
  const effectiveMonths = intervalCustom ? Number(customMonths) : intervalMonths;
  const intervalValid = intervalCustom
    ? customMonths.trim() !== '' && Number.isInteger(effectiveMonths) && effectiveMonths >= 1 && effectiveMonths <= 60
    : intervalMonths >= 1 && intervalMonths <= 60;
  const intervalError = intervalCustom && !intervalValid ? t('contracts.contractEditor.validation.enterMonths') : null;
  // What "Create contract" still needs, by the labels of the form. An organization
  // that the list does not offer is not chosen: the field shows none for it.
  // While the list is not read, that is not something the person left out.
  const orgKnown = orgs.some((o) => o.id === orgId);
  const missingFields = [
    ...(orgKnown || orgsStatus !== 'ready' ? [] : [t('common:labels.organization')]),
    ...(name.trim() ? [] : [t('common:labels.name')]),
    ...(startDate ? [] : [t('contracts.contractEditor.schedule.startDate')]),
    ...(intervalValid ? [] : [t('contracts.contractEditor.schedule.intervalMonths')]),
    ...(autoRenew && !renewalTermMonths ? [t('contracts.contractEditor.renewal.renewalTermMonths')] : []),
  ];
  const canSaveHeader = orgKnown && missingFields.length === 0;
  const orgName = orgs.find((o) => o.id === orgId)?.name ?? orgId;

  // ---- live "Estimated this period" ----------------------------------------
  // flat/manual contribute qty×price; per_device/per_device_role/per_seat are resolved by the
  // generator from live counts, so we surface them as "auto" without a number.
  const estimate = useMemo(() => {
    let known = 0;
    let hasAuto = false;
    for (const l of lines) {
      if (l.lineType === 'hour_block' && l.hourBlockRetiredAt) continue;
      if (AUTO_QTY_TYPES.has(l.lineType)) { hasAuto = true; continue; }
      const qty = l.lineType === 'manual' ? Number(l.manualQuantity ?? '0') : 1;
      known += qty * Number(l.unitPrice);
    }
    return { known, hasAuto };
  }, [lines]);

  // Resolved live estimate per line — the whole line now, because AllowanceCell
  // needs counted/overage/overageMode as well as the base quantity (#3205 W04).
  const estByLine = useMemo(() => {
    const m = new Map<string, ContractEstimateLine>();
    for (const e of liveEstimate?.lines ?? []) m.set(e.lineId, e);
    return m;
  }, [liveEstimate]);

  // The linked catalog item's price as the SERVER resolves it for this
  // contract's org + currency (org override → price book → typed gap). The
  // editor never infers this from `item.prices`: the list aggregate only carries
  // the base book, so it can't see an org override (post-merge review #6). Add
  // is enabled only on `resolved`; pending/failed/gap all block.
  const contractCurrency = contract?.currencyCode;
  const contractOrgId = contract?.orgId ?? null;
  const [catalogResolution, setCatalogResolution] = useState<
    | { status: 'idle' }
    | { status: 'loading' }
    | { status: 'resolved'; price: ResolvedCatalogPrice }
    | { status: 'gap' }
    // #3775 review #2: the price-book row EXISTS but is wrong for this currency
    // (a legacy fractional amount in a zero-decimal currency). That is a gap the
    // operator has to fix in the catalog, never a transient failure — it gets its
    // own message carrying the server's actionable text, and no Retry.
    | { status: 'notRepresentable'; message: string | null }
    | { status: 'error' }
  >({ status: 'idle' });
  const resolveSeq = useRef(0);
  const resolveCatalogLine = useCallback(async () => {
    const seq = ++resolveSeq.current;
    if (!lineCatalogItem || !contractCurrency) { setCatalogResolution({ status: 'idle' }); return; }
    setCatalogResolution({ status: 'loading' });
    try {
      const res = await resolveCatalogPrice(lineCatalogItem.id, contractCurrency, contractOrgId);
      if (seq !== resolveSeq.current) return; // a newer pick/clear superseded this lookup
      if (res.status === 401) return UNAUTHORIZED();
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as { data?: ResolvedCatalogPrice } | null;
        if (seq !== resolveSeq.current) return;
        setCatalogResolution(body?.data ? { status: 'resolved', price: body.data } : { status: 'error' });
        return;
      }
      const body = (await res.json().catch(() => null)) as { code?: string; error?: string } | null;
      if (seq !== resolveSeq.current) return;
      if (res.status === 409 && body?.code === 'NO_PRICE_FOR_CURRENCY') { setCatalogResolution({ status: 'gap' }); return; }
      if (res.status === 409 && body?.code === 'PRICE_NOT_REPRESENTABLE') {
        setCatalogResolution({ status: 'notRepresentable', message: body.error?.trim() || null });
        return;
      }
      setCatalogResolution({ status: 'error' });
    } catch {
      if (seq === resolveSeq.current) setCatalogResolution({ status: 'error' });
    }
  }, [lineCatalogItem, contractCurrency, contractOrgId]);
  useEffect(() => { void resolveCatalogLine(); }, [resolveCatalogLine]);

  const catalogPrice = catalogResolution.status === 'resolved' ? catalogResolution.price : null;
  const catalogPriceGap = catalogResolution.status === 'gap';
  // Anything short of a server-resolved price blocks Add (the server would
  // refuse or — worse — a stale guess would mislead the preview).
  const catalogPriceUnresolved = lineCatalogItem != null && catalogPrice == null;
  // #3205: per_device_role requires at least one role picked before Add is allowed.
  const roleLineMissingRoles = lineType === 'per_device_role' && lineRoles.length === 0;
  // #10293: a manual line needs a quantity the server's grammar accepts (shared
  // contractQuantityIssue); a server-reported quantity error shows on the field too.
  const manualQtyIssue = lineType === 'manual' ? contractQuantityIssue(lineQty) : null;
  const manualQtyError: ContractQuantityIssue | null = manualQtyIssue
    ?? (lineType === 'manual' && lineQtyServerError ? 'format' : null);
  // The price has the grammar of the quantity: up to 2 decimals, at most 10 digits before them.
  const linePriceInvalid = !lineCatalogItem && contractQuantityIssue(linePrice) !== null;
  const quantityErrorText = (issue: ContractQuantityIssue): string => (issue === 'tooLarge'
    ? t('contracts.contractEditor.addLine.quantityTooLarge')
    : t('contracts.contractEditor.addLine.quantityInvalid'));
  // #3205 W04: an allowance needs a quantity, and a price when extras are billed.
  const allowanceOn = lineAllowanceOn && ALLOWANCE_TYPES.has(lineType);
  const allowanceIncomplete = allowanceOn
    && !allowanceFieldsValid(lineIncludedQty, lineOverageMode, lineOveragePrice);
  // #4547: the block branch of the add form. One live block per contract here; the
  // server's per-org unique index is the real guard (HOUR_BLOCK_EXISTS).
  const blockSelected = lineType === HOUR_BLOCK_TYPE;
  const liveBlockOnContract = lines.some((l) => l.lineType === 'hour_block' && !l.hourBlockRetiredAt);
  const blockIncomplete = blockSelected && !blockFieldsValid({
    hours: lineBlockHours, price: lineOveragePrice, policy: lineBlockRollover, cap: lineBlockCap, alert: lineBlockAlert,
  });
  const blockBlocked = blockSelected && (blockIncomplete || liveBlockOnContract);
  // #3205 W03: lines are editable on draft/active only (assertEditable). Remove
  // was gated on permission ALONE and 409'd on click for cancelled/expired.
  const linesEditable = canWrite && (contract?.status === 'draft' || contract?.status === 'active');
  const groupLineMissingGroup = lineType === 'per_device_group' && !lineGroupId;
  const siteLineUnread = SITE_SCOPED_TYPES.has(lineType) && sitesStatus !== 'ready';
  const effectiveLinePrice = lineCatalogItem ? (catalogPrice?.unitPrice ?? '0') : linePrice;

  const newLineEstimate = useMemo(() => {
    if (AUTO_QTY_TYPES.has(lineType)) return null;
    const qty = lineType === 'manual' ? Number(lineQty || '0') : 1;
    return qty * Number(effectiveLinePrice || '0');
  }, [lineType, lineQty, effectiveLinePrice]);

  const refresh = useCallback(() => { const read = onChanged?.(); void loadEstimate(); return read; }, [onChanged, loadEstimate]);
  // #9346 adopt re-files the sibling draft's deliverables onto this contract;
  // remount the deliverables section so its table re-reads them (#9958).
  const [adoptedTick, setAdoptedTick] = useState(0);
  const onAdopted = useCallback(() => { setAdoptedTick((n) => n + 1); refresh(); }, [refresh]);

  // ---- create flow ---------------------------------------------------------
  const saveCreate = useCallback(async () => {
    if (busy || !canSaveHeader) return;
    setBusy(true);
    try {
      const result = await runAction<{ data: { id: string } }>({
        request: () => createContract({
          orgId,
          name: name.trim(),
          billingTiming,
          intervalMonths: effectiveMonths,
          startDate,
          endDate: endDate || null,
          autoIssue,
          autoRenew,
          renewalTermMonths: autoRenew ? Number(renewalTermMonths) : null,
          renewalNoticeDays: autoRenew ? (renewalNoticeDays === '' ? null : Number(renewalNoticeDays)) : null,
          notes: notes.trim() || null,
          terms: terms.trim() || null,
        }),
        errorFallback: t('contracts.contractEditor.errors.createContract'),
        successMessage: t('contracts.contractEditor.toast.contractCreated'),
        onUnauthorized: UNAUTHORIZED,
      });
      const newId = result?.data?.id;
      if (newId) {
        onDone?.();
        void navigateTo(`/contracts/${newId}`);
      }
    } catch (err) {
      handleActionError(err, t('contracts.contractEditor.errors.createContract'));
    } finally {
      setBusy(false);
    }
  }, [busy, canSaveHeader, orgId, name, billingTiming, effectiveMonths, startDate, endDate, autoIssue, autoRenew, renewalTermMonths, renewalNoticeDays, notes, terms, onDone, t]);

  // ---- edit flow: per-field blur/change autosave ---------------------------
  // Each header field PATCHes independently (updateContractSchema is fully
  // partial). No per-field success toast — the amber→green ring + a single SR
  // "Saved" announcement are the feedback; failures fall through to
  // handleActionError. Selects/checkboxes commit on change; text/date/number
  // fields on blur (with the same guards the create/commit paths use).
  // Returns whether the PATCH landed so immediate-commit controls (selects /
  // checkboxes, which have no dirty ring) can roll their optimistic local state
  // back on failure — a rejected save must never leave a control displaying
  // unpersisted state.
  // What was saved since the contract on screen was read: until the next read
  // arrives, or when it fails, the contract still shows the old value.
  const shownContract = useRef(contract);
  shownContract.current = contract;
  const landed = useRef<{ on: typeof contract; patch: Record<string, unknown> }>({ on: contract, patch: {} });
  // `refused` runs before the field counts as settled, so that no read gets in between.
  const savePatch = useCallback(async (patch: Record<string, unknown>, key: string, refused?: (err: unknown) => void): Promise<boolean> => {
    if (!contract) return false;
    const ok = await runScoped(key, async () => {
      await runAction({
        request: () => updateContract(contract.id, patch),
        errorFallback: t('contracts.contractEditor.errors.saveContract'),
        onUnauthorized: UNAUTHORIZED,
      }).catch((err: unknown) => { refused?.(err); throw err; });
      void refresh();
      const shown = shownContract.current;
      landed.current = { on: shown, patch: { ...(landed.current.on === shown ? landed.current.patch : {}), ...patch } };
    }, t('contracts.contractEditor.errors.saveContract'));
    if (ok) flashSaved(key);
    return ok;
  }, [contract, runScoped, refresh, flashSaved, t]);

  // ---- what is typed here and not saved ------------------------------------
  // A change whose request is under way is not lost; a refused one is.
  const stored = (key: 'name' | 'startDate' | 'endDate' | 'intervalMonths' | 'autoRenew' | 'renewalTermMonths' | 'renewalNoticeDays' | 'notes' | 'terms') => {
    const value = landed.current.on === contract && key in landed.current.patch ? landed.current.patch[key] : contract?.[key];
    return String(value ?? '').trim();
  };
  // Per-field dirty cues: what stands in the field against what was saved last,
  // also while, or when, the contract could not be read after that.
  const nameDirty = !isCreate && name.trim() !== stored('name');
  const startDirty = !isCreate && startDate !== stored('startDate');
  const endDirty = !isCreate && endDate !== stored('endDate');
  const customMonthsDirty = !isCreate && intervalCustom && !sameNumber(customMonths, stored('intervalMonths'));
  const intervalDirty = customMonthsDirty && intervalValid;
  const notesDirty = !isCreate && notes.trim() !== stored('notes');
  const termsDirty = !isCreate && terms.trim() !== stored('terms');
  const renewalTermDirty = !isCreate && !sameNumber(renewalTermMonths, stored('renewalTermMonths'));
  const renewalNoticeDirty = !isCreate && !sameNumber(renewalNoticeDays, stored('renewalNoticeDays'));
  const headerDirty = !isCreate && canWrite && (
    (nameDirty && !isPending('name'))
    || (startDirty && !isPending('startDate'))
    || (endDirty && !isPending('endDate'))
    || (customMonthsDirty && !isPending('interval'))
    || (notesDirty && !isPending('notes'))
    || (termsDirty && !isPending('terms'))
    || offWaiting
    || (autoRenew && !isPending('autoRenew') && !isPending('renewalTerm') && !isPending('renewalNotice') && (String(autoRenew) !== stored('autoRenew') || renewalTermDirty))
    // The notice that the form proposes for a contract without one is nobody's text.
    || (autoRenew && renewalNoticeEdited.current && renewalNoticeDirty && !isPending('autoRenew') && !isPending('renewalNotice'))
  );
  const createForm = JSON.stringify([
    name.trim(), billingTiming, intervalCustom ? customMonths : intervalMonths, startDate, endDate, autoIssue,
    autoRenew, renewalTermMonths, renewalNoticeDays, notes.trim(), terms.trim(),
  ]);
  const openedForm = useRef(createForm);
  const createDirty = isCreate && (createForm !== openedForm.current || (orgChosen.current && orgId !== (presetOrgId ?? '')));
  // A type, a site or an item that was only picked is no text.
  const newLineDirty = !isCreate && !busy && (
    (hasText(lineDesc) && lineDesc.trim() !== filledDesc.current.trim())
    || (!lineCatalogItem && isTyped(linePrice, 0))
    || (lineType === 'manual' && isTyped(lineQty, 1))
    || (allowanceOn && hasText(lineIncludedQty, lineOveragePrice))
    || (blockSelected && hasText(lineBlockHours, lineOveragePrice, lineBlockCap, lineBlockAlert))
  );
  const openLine = lines.some((l) => l.id === editingLineId) ? editBase : null;
  const editedLineDirty = openLine !== null && editDraft !== null
    && Object.keys(buildLinePatch(openLine, editDraft)).length > 0 && !isPending(`edit-${openLine.id}`);
  const unsaved = headerDirty || createDirty || newLineDirty || editedLineDirty;
  useUnsavedForm(unsaved);
  // True: the field is being saved, and what stands in it now goes after that.
  const sendAgain = (key: string, edited: { current: boolean }) => {
    if (!inFlight.current.has(key)) return again.current.has(key);
    if (edited.current) again.current.add(key);
    return true;
  };

  const commitName = useCallback(() => {
    if (!canWrite || isCreate) return;
    if (sendAgain('name', nameEdited)) return;
    const next = name.trim();
    if (next === stored('name')) { nameEdited.current = false; return; }
    if (!next) { handleActionError(new Error('empty name'), t('contracts.contractEditor.validation.enterContractName')); return; }
    nameEdited.current = false; // committing — let the server value re-adopt next
    void savePatch({ name: next }, 'name', () => { nameEdited.current = true; });
  }, [canWrite, isCreate, name, contract, savePatch, t]);

  const commitStart = useCallback(() => {
    if (!canWrite || isCreate || !scheduleEditable) return;
    if (sendAgain('startDate', startEdited)) return;
    if (startDate === stored('startDate')) { startEdited.current = false; return; }
    if (!startDate) { handleActionError(new Error('empty start'), t('contracts.contractEditor.validation.enterStartDate')); return; }
    startEdited.current = false;
    void savePatch({ startDate }, 'startDate', () => { startEdited.current = true; });
  }, [canWrite, isCreate, scheduleEditable, startDate, contract, savePatch, t]);

  // Auto-renew is stored as off: a notice that was not taken is given up with it.
  const giveUpNotice = () => {
    if (renewalNoticeEdited.current) setRenewalNoticeDays(stored('renewalNoticeDays'));
    renewalNoticeEdited.current = false;
    setRenewalNoticeError(null);
  };

  const commitEnd = useCallback(() => {
    if (!canWrite || isCreate) return;
    if (sendAgain('endDate', endEdited)) return;
    endEdited.current = false;
    const norm = endDate || null;
    const renewed = norm === null && renewCleared.current;
    if (norm === null) renewCleared.current = false;
    if ((norm ?? '') === stored('endDate')) return;
    // Clearing the end date also disables auto-renew (which requires an end date).
    // On failure the date field keeps its amber ring (retry by re-blurring), and
    // the cascaded auto-renew flip, with the term under it, comes back.
    void savePatch(norm === null ? { endDate: null, autoRenew: false } : { endDate: norm }, 'endDate', () => { endEdited.current = true; })
      .then((ok) => {
        if (norm !== null) return;
        if (ok) { renewalTermEdited.current = false; setRenewalTermError(null); giveUpNotice(); }
        else setAutoRenew(renewed || stored('autoRenew') === 'true');
      });
  }, [canWrite, isCreate, endDate, contract, savePatch]);

  const commitInterval = useCallback(() => {
    if (!canWrite || isCreate || !scheduleEditable) return;
    if (!intervalValid) return; // inline error already tells the operator why
    if (String(effectiveMonths) === stored('intervalMonths')) { intervalEdited.current = false; return; }
    intervalEdited.current = false;
    const prevMonths = intervalMonths;
    setIntervalMonths(effectiveMonths);
    void savePatch({ intervalMonths: effectiveMonths }, 'interval', () => { intervalEdited.current = true; })
      .then((ok) => { if (!ok) setIntervalMonths(prevMonths); }); // custom input keeps its amber ring
  }, [canWrite, isCreate, scheduleEditable, intervalValid, effectiveMonths, intervalMonths, contract, savePatch]);

  // A refused term or notice stays as typed, and so does the box it stands under.
  const noticeRefused = useCallback((err: unknown) => {
    renewalNoticeEdited.current = true;
    setRenewalNoticeError(err instanceof ActionError ? err.message : t('contracts.contractEditor.errors.saveContract'));
  }, [t]);
  // Auto-renew goes with both: the reason stands under the field that the server names.
  const termRefused = useCallback((err: unknown) => {
    if (err instanceof ActionError && validationFieldErrors(err.body)?.renewalNoticeDays) { noticeRefused(err); return; }
    renewalTermEdited.current = true;
    setRenewalTermError(err instanceof ActionError ? err.message : t('contracts.contractEditor.errors.saveContract'));
  }, [noticeRefused, t]);
  // False: a notice that the server would refuse. It says so under the field.
  const noticeFits = useCallback((): boolean => {
    const n = Number(renewalNoticeDays);
    if (Number.isInteger(n) && n >= 0 && n <= 365) return true;
    renewalNoticeEdited.current = true;
    setRenewalNoticeError(t('contracts.contractEditor.validation.advanceNoticeRange'));
    handleActionError(new Error('invalid notice'), t('contracts.contractEditor.validation.advanceNoticeRange'));
    return false;
  }, [renewalNoticeDays, t]);

  const commitRenewalTerm = useCallback(() => {
    if (!canWrite || isCreate) return;
    if (sendAgain('renewalTerm', renewalTermEdited)) return;
    // A locally-on but not-yet-persisted auto-renew rides along with the term
    // (the toggle defers its PATCH until a term exists — see its onChange).
    const autoRenewPending = autoRenew && stored('autoRenew') !== 'true';
    if (sameNumber(renewalTermMonths, stored('renewalTermMonths')) && !autoRenewPending) {
      renewalTermEdited.current = false;
      setRenewalTermError(null);
      return;
    }
    const n = renewalTermMonths === '' ? null : Number(renewalTermMonths);
    if (n !== null && (!Number.isInteger(n) || n < 1 || n > 120)) {
      setRenewalTermError(t('contracts.contractEditor.validation.renewalTermRange'));
      handleActionError(new Error('invalid term'), t('contracts.contractEditor.validation.renewalTermRange'));
      return;
    }
    if (autoRenewPending && (n === null || !noticeFits())) return; // still waiting for a term, or for a notice that fits
    renewalTermEdited.current = false;
    setRenewalTermError(null);
    void savePatch(autoRenewPending ? { autoRenew: true, renewalTermMonths: n } : { renewalTermMonths: n }, 'renewalTerm', termRefused);
  }, [canWrite, isCreate, autoRenew, contract, renewalTermMonths, savePatch, noticeFits, termRefused, t]);

  const commitRenewalNotice = useCallback(() => {
    if (!canWrite || isCreate) return;
    if (sendAgain('renewalNotice', renewalNoticeEdited)) return;
    // As with the term: an auto-renew that is on here and not stored goes along,
    // unless the term or the box itself is bringing it there.
    const term = Number(renewalTermMonths);
    const autoRenewPending = autoRenew && stored('autoRenew') !== 'true'
      && Number.isInteger(term) && term >= 1 && term <= 120
      && !inFlight.current.has('renewalTerm') && !inFlight.current.has('autoRenew');
    if (sameNumber(renewalNoticeDays, stored('renewalNoticeDays')) && !autoRenewPending) {
      renewalNoticeEdited.current = false;
      setRenewalNoticeError(null);
      return;
    }
    if (!noticeFits()) return;
    const n = renewalNoticeDays === '' ? null : Number(renewalNoticeDays);
    renewalNoticeEdited.current = false;
    setRenewalNoticeError(null);
    if (!autoRenewPending) { void savePatch({ renewalNoticeDays: n }, 'renewalNotice', noticeRefused); return; }
    void savePatch({ autoRenew: true, renewalTermMonths: term, renewalNoticeDays: n }, 'renewalNotice', (err) => {
      renewalNoticeEdited.current = true;
      termRefused(err);
    }).then((ok) => { if (ok) { renewalTermEdited.current = false; setRenewalTermError(null); } });
  }, [canWrite, isCreate, autoRenew, renewalTermMonths, renewalNoticeDays, contract, savePatch, noticeFits, noticeRefused, termRefused]);

  const saveAutoRenewOff = () => void savePatch({ autoRenew: false }, 'autoRenew')
    .then((ok) => { if (ok) { renewalTermEdited.current = false; giveUpNotice(); } else setAutoRenew(true); });
  useEffect(() => {
    if (!offWaiting || pending.has('renewalTerm') || pending.has('renewalNotice')) return;
    setOffWaiting(false);
    saveAutoRenewOff();
  }, [offWaiting, pending]);

  const commitNotes = useCallback(() => {
    if (!canWrite || isCreate) return;
    if (sendAgain('notes', notesEdited)) return;
    notesEdited.current = false;
    const next = notes.trim();
    if (next === stored('notes')) return;
    void savePatch({ notes: next || null }, 'notes', () => { notesEdited.current = true; });
  }, [canWrite, isCreate, notes, contract, savePatch]);

  const commitTerms = useCallback(() => {
    if (!canWrite || isCreate) return;
    if (sendAgain('terms', termsEdited)) return;
    termsEdited.current = false;
    const next = terms.trim();
    if (next === stored('terms')) return;
    void savePatch({ terms: next || null }, 'terms', () => { termsEdited.current = true; });
  }, [canWrite, isCreate, terms, contract, savePatch]);

  useEffect(() => {
    const commits = {
      name: commitName, startDate: commitStart, endDate: commitEnd, notes: commitNotes, terms: commitTerms,
      renewalTerm: commitRenewalTerm, renewalNotice: commitRenewalNotice,
    };
    for (const [key, commit] of Object.entries(commits)) {
      if (!pending.has(key) && again.current.delete(key)) commit();
    }
  }, [pending]);
  // After the effect above, which may have sent a field once more.
  useEffect(() => {
    onSaving?.(busy || inFlight.current.size > 0);
    return () => onSaving?.(false);
  }, [busy, pending, onSaving]);

  const addLine = useCallback(async () => {
    if (busy || !contract || !linesEditable || !lineDesc.trim() || catalogPriceUnresolved || roleLineMissingRoles || groupLineMissingGroup || siteLineUnread || allowanceIncomplete || blockBlocked || manualQtyError || linePriceInvalid) return;
    setBusy(true);
    try {
      await runAction({
        request: () => addContractLine(contract.id, {
          lineType,
          description: lineDesc.trim(),
          // unitPrice/manualQuantity are money strings (see contractLineInputSchema);
          // omit absent optionals (undefined) rather than sending null, which the
          // string-typed schema rejects. A catalog line omits unitPrice AND
          // taxable: the server resolves both from the price book / item (#3775).
          unitPrice: lineCatalogItem ? undefined : linePrice,
          manualQuantity: lineType === 'manual' ? lineQty : undefined,
          siteId: SITE_SCOPED_TYPES.has(lineType) && lineSiteId ? lineSiteId : undefined,
          deviceRoles: lineType === 'per_device_role' ? lineRoles : undefined,
          deviceGroupId: lineType === 'per_device_group' ? lineGroupId : undefined,
          catalogItemId: lineCatalogItem?.id,
          taxable: lineCatalogItem ? undefined : lineTaxable,
          includedQuantity: blockSelected ? lineBlockHours.trim() : (allowanceOn ? lineIncludedQty : undefined),
          overageMode: blockSelected ? 'bill' : (allowanceOn ? lineOverageMode : undefined),
          overageUnitPrice: blockSelected
            ? lineOveragePrice.trim()
            : (allowanceOn && lineOverageMode === 'bill' ? lineOveragePrice : undefined),
          rolloverPolicy: blockSelected ? lineBlockRollover : undefined,
          rolloverCapHours: blockSelected && lineBlockRollover === 'carry_forward' && lineBlockCap.trim() !== '' ? lineBlockCap.trim() : undefined,
          hourBlockAlertPct: blockSelected && lineBlockAlert.trim() !== '' ? Number(lineBlockAlert) : undefined,
        }),
        errorFallback: t('contracts.contractEditor.errors.addLine'),
        friendly: (code) => ({
          NO_PRICE_FOR_CURRENCY: t('contracts.contractEditor.errors.noPriceForCurrency', { currency: contract.currencyCode }),
          HOUR_BLOCK_EXISTS: t('contracts.hourBlock.errors.exists'),
        } as Record<string, string>)[code],
        // #10293: a 400 that rejects only the quantity is shown on the field
        // (below), not as a toast of the raw Zod text.
        suppressErrorToast: (status, _code, body) => status === 400 && isOnlyManualQuantityError(body),
        successMessage: t('contracts.contractEditor.toast.lineAdded'),
        onUnauthorized: UNAUTHORIZED,
      });
      filledDesc.current = '';
      setLineDesc(''); setLinePrice('0.00'); setLineQty('1'); setLineQtyServerError(false);
      setLineRoles([]);
      setLineAllowanceOn(false); setLineIncludedQty(''); setLineOveragePrice(''); setLineOverageMode('bill');
      setLineBlockHours(''); setLineBlockRollover('none'); setLineBlockCap(''); setLineBlockAlert('');
      setLineGroupId('');
      setLineTaxable(false); setLineSiteId(''); setLineCatalogItem(null);
      setAddFocus({ on: 'search' });
      refresh();
    } catch (err) {
      if (err instanceof ActionError && err.status === 400 && validationFieldErrors(err.body)?.manualQuantity) {
        setLineQtyServerError(true);
        setAddFocus({ on: 'quantity' });
      }
      handleActionError(err, t('contracts.contractEditor.errors.addLine'));
    } finally {
      setBusy(false);
    }
  }, [busy, contract, linesEditable, lineType, lineDesc, linePrice, lineQty, lineSiteId, lineRoles, lineGroupId, lineCatalogItem, lineTaxable, lineAllowanceOn, lineIncludedQty, lineOverageMode, lineOveragePrice, lineBlockHours, lineBlockRollover, lineBlockCap, lineBlockAlert, blockSelected, blockBlocked, allowanceOn, allowanceIncomplete, catalogPriceUnresolved, roleLineMissingRoles, groupLineMissingGroup, siteLineUnread, manualQtyError, linePriceInvalid, refresh, t]);

  const removeLine = useCallback((lineId: string) =>
    runScoped(`remove-${lineId}`, async () => {
      if (!contract) return;
      await runAction<{ data?: { ok?: boolean; retired?: boolean } }>({
        request: () => removeContractLine(contract.id, lineId),
        errorFallback: t('contracts.contractEditor.errors.removeLine'),
        successMessage: (r) => (r?.data?.retired
          ? t('contracts.hourBlock.retire.toast')
          : t('contracts.contractEditor.toast.lineRemoved')),
        onUnauthorized: UNAUTHORIZED,
      });
      refresh();
    }, t('contracts.contractEditor.errors.removeLine')),
  [runScoped, contract, refresh, t]);

  const saveLine = useCallback((l: ContractLine, patch: UpdateContractLinePatch) =>
    runScoped(`edit-${l.id}`, async () => {
      if (!contract) return;
      await runAction({
        request: () => updateContractLine(contract.id, l.id, patch),
        errorFallback: t('contracts.contractEditor.errors.updateLine'),
        friendly: (code) => ({
          NO_PRICE_FOR_CURRENCY: t('contracts.contractEditor.errors.noPriceForCurrency', { currency: contract.currencyCode }),
          PRICE_NOT_REPRESENTABLE: t('contracts.contractEditor.errors.priceNotRepresentable', { currency: contract.currencyCode }),
          CATALOG_ITEM_NOT_FOUND: t('contracts.contractEditor.errors.catalogItemNotFound'),
          INVALID_STATE: t('contracts.contractEditor.errors.contractNotEditable'),
          LINE_NOT_FOUND: t('contracts.contractEditor.errors.lineNotFound'),
          SITE_NOT_IN_ORG: t('contracts.contractEditor.errors.siteNotInOrg'),
          GROUP_NOT_IN_ORG: t('contracts.contractEditor.errors.groupNotInOrg'),
          INVALID_LINE_PATCH: t('contracts.contractEditor.errors.invalidLinePatch'),
          HOUR_BLOCK_FIELD_LOCKED: t('contracts.hourBlock.errors.locked'),
          HOUR_BLOCK_EXISTS: t('contracts.hourBlock.errors.exists'),
        } as Record<string, string>)[code],
        successMessage: t('contracts.contractEditor.toast.lineUpdated'),
        onUnauthorized: UNAUTHORIZED,
      });
      returnFocusLineId.current = l.id;
      setEditingLineId(null);
      setEditDraft(null);
      setEditBase(null);
      refresh();
    }, t('contracts.contractEditor.errors.updateLine')),
  [runScoped, contract, refresh, t]);

  const [activeUnread, setActiveUnread] = useState(false);
  const readActivated = useCallback(async () => {
    if (await refresh() !== true) setActiveUnread(true);
  }, [refresh]);

  const activate = useCallback(async () => {
    if (busy || !contract || isActivated) return;
    setBusy(true);
    try {
      await runAction({
        request: () => contractTransition(contract.id, 'activate'),
        errorFallback: t('contracts.contractEditor.errors.activateContract'),
        successMessage: t('contracts.contractEditor.toast.contractActivated'),
        onUnauthorized: UNAUTHORIZED,
      });
      setActivatedOn(shownContract.current);
      setActiveUnread(false);
      void readActivated();
    } catch (err) {
      handleActionError(err, t('contracts.contractEditor.errors.activateContract'));
    } finally {
      setBusy(false);
    }
  }, [busy, contract, isActivated, readActivated, t]);

  const startActivation = () => {
    if (overlapping.length > 0) setActivateOverlapOpen(true);
    else void activate();
  };
  // The editor of a draft goes when the contract is active, and its text with it.
  const { requestClose: askToActivate, discardDialog: activateDialog } = useDiscardGuard({
    dirty: unsaved,
    holdsPage: false,
    busy,
    onClose: startActivation,
    question: {
      title: t('settings:discardChanges.title'),
      message: t('contracts.contractEditor.actions.activateUnsaved'),
      confirmLabel: t('contracts.contractEditor.actions.activateContract'),
    },
  });

  // A save that is under way may be refused, and the server takes some fields of
  // a draft only: activation waits for it. And which contracts bill for the same
  // time was worked out with the schedule as it was read: when that was saved
  // since, the contract is read first.
  const [activateAsked, setActivateAsked] = useState(false);
  const [activateReading, setActivateReading] = useState(false);
  const [activateUnread, setActivateUnread] = useState(false);
  useEffect(() => {
    if (!activateAsked || busy || activateReading || inFlight.current.size > 0) return;
    const { on, patch } = landed.current;
    if (on === contract && ['intervalMonths', 'startDate', 'endDate'].some((key) => key in patch)) {
      setActivateReading(true);
      void Promise.resolve(onChanged?.()).then((read) => {
        if (read !== true) { setActivateAsked(false); setActivateUnread(true); }
        setActivateReading(false);
      });
      return;
    }
    setActivateAsked(false);
    askToActivate();
  }, [activateAsked, activateReading, busy, pending]);

  // Shared field chrome. `transition-colors` pairs with fieldRing's border-color
  // cue (border-color is not in the shadow property set, so `transition-shadow`
  // would make the amber→green change snap); the `border` width is what lets a
  // color-only cue render at all. `disabled:opacity-60` renders the read-only
  // (no contracts:write) and non-draft schedule states.
  const baseInput = 'h-10 rounded-md border bg-background px-3 text-sm text-foreground transition-colors focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60';
  const dateInput = `${baseInput} dark:[color-scheme:dark] [&::-webkit-calendar-picker-indicator]:cursor-pointer [&::-webkit-calendar-picker-indicator]:opacity-60 hover:[&::-webkit-calendar-picker-indicator]:opacity-100`;
  const areaInput = 'rounded-md border bg-background px-3 py-2 text-sm text-foreground transition-colors focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60';
  const legendCls = 'mb-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground';

  return (
    <div className="space-y-6" data-testid="contract-editor">
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        {/* ── header form + lines ─────────────────────────────────────── */}
        <div className="min-w-0 space-y-6">
          <RelatedContractsNotice
            related={detail?.relatedContracts}
            adopt={contract && canWrite && (contract.status === 'draft' || contract.status === 'active')
              ? { contractId: contract.id, onAdopted }
              : undefined}
          />
          <div className="space-y-6 rounded-lg border bg-card p-4 shadow-xs" data-testid="contract-header-form" inert={isCreate && busy}>
            {/* Existing contracts blur-autosave per field; a single polite live
                region announces the "Saved" that the amber→green ring shows. */}
            <SrSaved show={!isCreate && savedKeys.size > 0} label={t('common:states.saved')} testId="contract-field-saved" />

            {/* ── Schedule ─────────────────────────────────────────────── */}
            <fieldset className="min-w-0" data-testid="contract-schedule-group">
              <legend className={legendCls}>{t('contracts.contractEditor.schedule.title')}</legend>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {isCreate ? (
                  <div className="space-y-2 sm:col-span-2">
                  <div className="flex flex-col gap-1">
                    <OrgChoice
                      id="contract-form-org"
                      label={t('common:labels.organization')}
                      labelClassName="text-xs text-muted-foreground"
                      options={orgs}
                      value={orgKnown || orgsStatus === 'loading' ? orgId : ''}
                      chosenName={orgsStatus === 'loading' ? t('common:states.loading') : undefined}
                      onChange={(id) => { orgChosen.current = true; setOrgId(id); }}
                      first={{ id: '', name: t('contracts.contractEditor.schedule.selectOrganization') }}
                      className={`${baseInput} w-full`}
                    />
                  </div>
                  {orgsStatus === 'error' && <ReadFailed testId="contract-form-org-error" message={t('contracts.contractEditor.errors.loadOrganizations')} onRetry={() => loadOrgs()} />}
                  </div>
                ) : (
                  // Org is fixed at creation — the API never re-parents a contract,
                  // so it's a read-only display here.
                  <div className="flex flex-col gap-1 text-xs text-muted-foreground sm:col-span-2">
                    {t('common:labels.organization')}
                    <span
                      data-testid="contract-form-org-readonly"
                      className="inline-flex h-10 items-center rounded-md border bg-muted/40 px-3 text-sm text-foreground"
                    >
                      {/* orgId can originate in the URL hash (ContractWorkspace's
                          presetOrgId), so it is DOM text flowing into an href —
                          encode the path segment. CodeQL js/xss-through-dom. */}
                      <EntityLink kind="org" id={orgId} name={orgName} />
                    </span>
                  </div>
                )}
                <label className="flex flex-col gap-1 text-xs text-muted-foreground sm:col-span-2">
                  {t('common:labels.name')}
                  <input
                    type="text" value={name} onChange={(e) => { setName(e.target.value); nameEdited.current = true; }} onBlur={commitName}
                    disabled={!canWrite}
                    placeholder={t('contracts.contractEditor.schedule.namePlaceholder')}
                    data-testid="contract-form-name"
                    className={`${baseInput} ${fieldRing(nameDirty, isSaved('name'))}`}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  {t('contracts.contractEditor.schedule.billingTiming')}
                  <select
                    value={billingTiming}
                    disabled={!canWrite || !scheduleEditable || isPending('timing')}
                    onChange={(e) => {
                      const v = e.target.value as ContractBillingTiming;
                      const prev = billingTiming;
                      setBillingTiming(v);
                      if (!isCreate) void savePatch({ billingTiming: v }, 'timing')
                        .then((ok) => { if (!ok) setBillingTiming(prev); });
                    }}
                    data-testid="contract-form-timing"
                    className={`${baseInput} ${fieldRing(false, isSaved('timing'))}`}
                  >
                    <option value="advance">{t('contracts.shared.billingTiming.advance')}</option>
                    <option value="arrears">{t('contracts.shared.billingTiming.arrears')}</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  {t('contracts.contractEditor.schedule.billingCadence')}
                  <select
                    value={intervalCustom ? 'custom' : String(intervalMonths)}
                    disabled={!canWrite || !scheduleEditable || isPending('interval')}
                    onChange={(e) => {
                      if (e.target.value === 'custom') { intervalEdited.current = true; setIntervalCustom(true); setCustomMonths(String(intervalMonths)); return; }
                      const prevMonths = intervalMonths;
                      const prevCustom = intervalCustom;
                      const prevEdited = intervalEdited.current;
                      intervalEdited.current = false;
                      setIntervalCustom(false);
                      const n = Number(e.target.value);
                      setIntervalMonths(n);
                      if (!isCreate) void savePatch({ intervalMonths: n }, 'interval', () => { intervalEdited.current = prevEdited; })
                        .then((ok) => { if (!ok) { setIntervalMonths(prevMonths); setIntervalCustom(prevCustom); } });
                    }}
                    data-testid="contract-form-interval"
                    className={`${baseInput} ${fieldRing(false, isSaved('interval'))}`}
                  >
                    {INTERVAL_PRESETS.map((p) => <option key={p.value} value={p.value}>{t(/* i18n-dynamic */ p.label)}</option>)}
                    <option value="custom">{t('contracts.contractEditor.schedule.customCadence')}</option>
                  </select>
                </label>
                {intervalCustom && (
                  <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    {t('contracts.contractEditor.schedule.intervalMonths')}
                    <input
                      type="number" min="1" max="60" value={customMonths}
                      onChange={(e) => { setCustomMonths(e.target.value); intervalEdited.current = true; }}
                      onBlur={commitInterval}
                      disabled={!canWrite || !scheduleEditable || isPending('interval')}
                      data-testid="contract-form-interval-custom"
                      className={`${baseInput} ${fieldRing(intervalDirty, isSaved('interval'))}`}
                    />
                    {intervalError && (
                      <span className="text-destructive" data-testid="contract-interval-error">{intervalError}</span>
                    )}
                  </label>
                )}
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  {t('contracts.contractEditor.schedule.startDate')}
                  <input
                    type="date" value={startDate} onChange={(e) => { setStartDate(e.target.value); startEdited.current = true; }} onBlur={commitStart}
                    disabled={!canWrite || !scheduleEditable}
                    data-testid="contract-form-start"
                    className={`${dateInput} ${fieldRing(startDirty, isSaved('startDate'))}`}
                  />
                </label>
              </div>
            </fieldset>

            {/* ── Renewal ──────────────────────────────────────────────── */}
            <fieldset className="min-w-0" data-testid="contract-renewal-group">
              <legend className={legendCls}>{t('contracts.contractEditor.renewal.title')}</legend>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  {t('contracts.contractEditor.renewal.endDateOptional')}
                  <input
                    type="date" value={endDate}
                    onChange={(e) => {
                      setEndDate(e.target.value);
                      endEdited.current = true;
                      if (!e.target.value) {
                        if (autoRenew) renewCleared.current = true;
                        setAutoRenew(false);
                      } else if (renewCleared.current) {
                        renewCleared.current = false;
                        setAutoRenew(true);
                      }
                    }}
                    onBlur={commitEnd}
                    disabled={!canWrite}
                    data-testid="contract-form-end"
                    className={`${dateInput} ${fieldRing(endDirty, isSaved('endDate'))}`}
                  />
                </label>
                {contract && autopayEnabled && ['draft', 'active'].includes(contract.status) && <label className="flex items-center gap-2 text-sm sm:col-span-2">
                  <input type="checkbox" data-testid="autopay-contract-excluded"
                    checked={autopayExcluded} disabled={!canWrite || isPending('autopayExcluded')}
                    onChange={event => {
                      const next = event.target.checked;
                      setAutopayExcluded(next);
                      void savePatch({ autopayExcluded: next }, 'autopayExcluded')
                        .then(ok => { if (!ok) setAutopayExcluded(!next); });
                    }} />
                  {t('autopay.excludeContract')}
                </label>}
                <label className="flex items-center gap-2 text-sm sm:col-span-2">
                  <input
                    type="checkbox" checked={autoIssue} disabled={!canWrite || isPending('autoIssue')}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setAutoIssue(next);
                      if (!isCreate) void savePatch({ autoIssue: next }, 'autoIssue')
                        .then((ok) => { if (!ok) setAutoIssue(!next); });
                    }}
                    data-testid="contract-form-auto-issue"
                  />
                  {t('contracts.contractEditor.renewal.autoIssue')}
                </label>
                <div className="sm:col-span-2">
                  <label className="flex items-center gap-2 text-sm" data-testid="contract-auto-renew-toggle">
                    <input
                      type="checkbox" checked={autoRenew} disabled={!canWrite || !endDate || isPending('autoRenew')}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setAutoRenew(checked);
                        setRenewalTermError(null);
                        if (isCreate) return;
                        // A checkbox has no dirty ring, so a failed PATCH rolls the
                        // optimistic flip back rather than showing unpersisted state.
                        // Taken: what was typed under the box was given up with it.
                        const bringsOn = inFlight.current.has('renewalTerm') || inFlight.current.has('renewalNotice');
                        setOffWaiting(!checked && bringsOn);
                        if (!checked) {
                          if (!bringsOn) saveAutoRenewOff();
                          return;
                        }
                        // The server requires a renewal term alongside autoRenew:true.
                        // With a term already entered, save both now; otherwise just
                        // reveal the fields — commitRenewalTerm carries autoRenew:true
                        // once a term is typed (an immediate PATCH would 400).
                        const term = renewalTermMonths === '' ? null : Number(renewalTermMonths);
                        if (term !== null && Number.isInteger(term) && term >= 1 && term <= 120 && noticeFits()) {
                          void savePatch({
                            autoRenew: true,
                            renewalTermMonths: term,
                            renewalNoticeDays: renewalNoticeDays === '' ? null : Number(renewalNoticeDays),
                          }, 'autoRenew', termRefused).then((ok) => {
                            if (!ok) return;
                            renewalTermEdited.current = false;
                            renewalNoticeEdited.current = false;
                            setRenewalNoticeError(null);
                          });
                        }
                      }}
                    />
                    <span>
                      {endDate
                        ? t('contracts.contractEditor.renewal.autoRenewAtEnd')
                        : t('contracts.contractEditor.renewal.autoRenewSetEndDate')}
                    </span>
                  </label>
                  {autoRenew && (
                    <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2" data-testid="contract-renewal-fields">
                      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                        {t('contracts.contractEditor.renewal.renewalTermMonths')}
                        <input
                          type="number" min={1} max={120} value={renewalTermMonths}
                          onChange={(e) => { setRenewalTermMonths(e.target.value); renewalTermEdited.current = true; setRenewalTermError(null); }}
                          onBlur={commitRenewalTerm}
                          disabled={!canWrite}
                          aria-invalid={renewalTermError ? true : undefined}
                          aria-describedby={renewalTermError ? 'contract-renewal-term-error' : undefined}
                          data-testid="contract-renewal-term"
                          className={`${baseInput} ${fieldRing(renewalTermDirty, isSaved('renewalTerm'))}`}
                        />
                        {renewalTermError && (
                          <span id="contract-renewal-term-error" className="text-destructive" data-testid="contract-renewal-term-error">{renewalTermError}</span>
                        )}
                      </label>
                      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                        {t('contracts.contractEditor.renewal.advanceNoticeDays')}
                        <input
                          type="number" min={0} max={365} value={renewalNoticeDays}
                          onChange={(e) => { setRenewalNoticeDays(e.target.value); renewalNoticeEdited.current = true; setRenewalNoticeError(null); }}
                          onBlur={commitRenewalNotice}
                          disabled={!canWrite}
                          aria-invalid={renewalNoticeError ? true : undefined}
                          aria-describedby={renewalNoticeError ? 'contract-renewal-notice-error' : undefined}
                          data-testid="contract-renewal-notice-days"
                          className={`${baseInput} ${fieldRing(renewalNoticeDirty, isSaved('renewalNotice'))}`}
                        />
                        {renewalNoticeError && (
                          <span id="contract-renewal-notice-error" className="text-destructive" data-testid="contract-renewal-notice-error">{renewalNoticeError}</span>
                        )}
                      </label>
                    </div>
                  )}
                </div>
              </div>
            </fieldset>

            {/* ── Content ──────────────────────────────────────────────── */}
            <fieldset className="min-w-0" data-testid="contract-content-group">
              <legend className={legendCls}>{t('contracts.contractEditor.content.title')}</legend>
              <div className="grid grid-cols-1 gap-3">
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  {t('contracts.contractEditor.content.notesOptional')}
                  <textarea
                    value={notes} onChange={(e) => { setNotes(e.target.value); notesEdited.current = true; }} onBlur={commitNotes}
                    disabled={!canWrite} rows={2}
                    data-testid="contract-form-notes"
                    className={`${areaInput} ${fieldRing(notesDirty, isSaved('notes'))}`}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  {t('contracts.contractEditor.content.termsOptional')}
                  <textarea
                    value={terms} onChange={(e) => { setTerms(e.target.value); termsEdited.current = true; }} onBlur={commitTerms}
                    disabled={!canWrite} rows={2}
                    data-testid="contract-form-terms"
                    placeholder={t('contracts.contractEditor.content.termsPlaceholder')}
                    className={`${areaInput} ${fieldRing(termsDirty, isSaved('terms'))}`}
                  />
                </label>
              </div>
            </fieldset>
          </div>

          {/* Lines (edit mode only — a contract needs an id before lines attach) */}
          {!isCreate && (
            <div className="space-y-4">
              {lines.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm" data-testid="contract-editor-lines-head">
                  <span className="text-muted-foreground" data-testid="contract-editor-lines-count">{t('contracts.contractEditor.lines.count', { count: lines.length })}</span>
                  {linesEditable && (
                    <HashLink
                      hash="contract-add-line"
                      // Not through the address: its hash holds the state of this page.
                      onClick={(e) => {
                        e.preventDefault();
                        // The form takes no focus while it saves.
                        const field = lineTypeRef.current;
                        if (busy || !field) return;
                        scrollWithinNearest(field, { block: 'center' });
                        field.focus({ preventScroll: true });
                      }}
                      aria-disabled={busy || undefined}
                      data-testid="contract-editor-go-add-line"
                      className="inline-flex min-h-[24px] items-center font-medium text-primary-ink underline aria-disabled:cursor-not-allowed aria-disabled:opacity-50 print:hidden"
                    >
                      {t('contracts.contractEditor.addLine.addLine')}
                    </HashLink>
                  )}
                </div>
              )}
              {/* The table scrolls in this box, not the page; `@container` gives the edit form the width of the box. */}
              <div ref={linesRef} className="@container overflow-x-auto rounded-lg border bg-card shadow-xs" data-testid="contract-editor-lines-scroll">
                <table className="w-full text-sm" data-testid="contract-editor-lines">
                  <thead>
                    <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                      <th className="px-3 py-2 font-medium">{t('common:labels.type')}</th>
                      <th className="px-3 py-2 font-medium">{t('common:labels.description')}</th>
                      <th className="px-3 py-2 text-right font-medium">{t('contracts.contractEditor.lines.unitPrice')}</th>
                      <th className="px-3 py-2 text-right font-medium">{t('contracts.contractEditor.lines.qty')}</th>
                      <th className="px-3 py-2 text-center font-medium">{t('contracts.contractEditor.lines.tax')}</th>
                      <th className="sticky right-0 bg-card px-3 py-2" />
                    </tr>
                  </thead>
                  <tbody>
                    {lines.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="px-3 py-8 text-center text-sm text-muted-foreground">
                          {t('contracts.contractEditor.lines.empty')}
                        </td>
                      </tr>
                    ) : (
                      lines.map((l, idx) => {
                        const editing = editingLineId === l.id;
                        const d = editing ? editDraft : null;
                        const base = editing ? editBase : null;
                        const patch = editing && d && base ? buildLinePatch(base, d) : null;
                        const saveDisabled = !d || !patch || Object.keys(patch).length === 0
                          || !base || editDraftIncomplete(base, d);
                        const savingLine = isPending(`edit-${l.id}`);
                        const editPriceInvalid = d !== null && d.catalogItemId === null && contractQuantityIssue(d.unitPrice) !== null;
                        const editQtyIssue = d && l.lineType === 'manual' ? contractQuantityIssue(d.manualQuantity) : null;
                        return (
                          <tr key={l.id} data-focus-row={l.id} className="border-t" data-testid={`line-row-${idx}`}>
                            {editing && d ? (
                              <td className="px-3 py-3" colSpan={6}>
                                <div className="sticky left-3 flex w-[calc(100cqw-1.5rem)] flex-col gap-3" data-testid={`line-edit-form-${idx}`}>
                                  <span className="text-xs text-muted-foreground" data-testid={`line-edit-type-locked-${idx}`}>
                                    {t(/* i18n-dynamic */ LINE_TYPE_LABELS[l.lineType])} — <span data-testid="line-edit-type-locked">{t('contracts.contractEditor.editLine.typeLocked')}</span>
                                  </span>
                                  {/* Not the buttons: an inert one would lose the focus. */}
                                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" inert={savingLine}>
                                    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                                      {t('common:labels.description')}
                                      <input
                                        ref={editFirstControlRef}
                                        value={d.description}
                                        onChange={(e) => setEditDraft({ ...d, description: e.target.value })}
                                        data-testid={`line-edit-desc-${idx}`}
                                        className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
                                      />
                                    </label>
                                    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                                      {t('contracts.contractEditor.lines.unitPrice')}
                                      <input
                                        value={d.unitPrice} disabled={d.catalogItemId !== null}
                                        onChange={(e) => setEditDraft({ ...d, unitPrice: e.target.value })}
                                        aria-invalid={editPriceInvalid ? true : undefined}
                                        aria-describedby={editPriceInvalid ? `line-edit-price-error-${idx}` : undefined}
                                        data-testid={`line-edit-price-${idx}`}
                                        className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-50"
                                      />
                                      {editPriceInvalid && (
                                        <span id={`line-edit-price-error-${idx}`} className="text-xs text-destructive" data-testid={`line-edit-price-error-${idx}`}>
                                          {t('contracts.contractEditor.addLine.priceInvalid')}
                                        </span>
                                      )}
                                      {d.catalogItemId !== null && (
                                        <span data-testid={`line-edit-price-source-${idx}`}>{t('contracts.contractEditor.editLine.priceFromCatalog')}</span>
                                      )}
                                      {d.catalogItemId === null && l.catalogItemId !== null && (
                                        <span className="text-warning-ink">{t('contracts.contractEditor.editLine.unlinkNeedsPrice')}</span>
                                      )}
                                    </label>
                                    {l.lineType === 'manual' && (
                                      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                                        {t('contracts.contractEditor.addLine.quantity')}
                                        <input
                                          value={d.manualQuantity}
                                          onChange={(e) => setEditDraft({ ...d, manualQuantity: e.target.value })}
                                          aria-invalid={editQtyIssue ? true : undefined}
                                          aria-describedby={editQtyIssue ? `line-edit-qty-error-${idx}` : undefined}
                                          data-testid={`line-edit-qty-${idx}`}
                                          className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
                                        />
                                        {editQtyIssue && (
                                          <span id={`line-edit-qty-error-${idx}`} className="text-xs text-destructive" data-testid={`line-edit-qty-error-${idx}`}>
                                            {quantityErrorText(editQtyIssue)}
                                          </span>
                                        )}
                                      </label>
                                    )}
                                    {SITE_SCOPED_TYPES.has(l.lineType) && (
                                      <div className="flex flex-col gap-1">
                                      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                                        {t('contracts.contractEditor.addLine.siteOptional')}
                                        <select
                                          disabled={sitesStatus !== 'ready'}
                                          value={d.siteId} onChange={(e) => setEditDraft({ ...d, siteId: e.target.value })}
                                          data-testid={`line-edit-site-${idx}`}
                                          className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
                                        >
                                          <option value="">{t('contracts.contractEditor.addLine.allSites')}</option>
                                          {/* A stored site that is not in the list must not read as "All sites". */}
                                          {d.siteId && !sites.some((s) => s.id === d.siteId) && <option value={d.siteId}>{t('common:states.unknown')}</option>}
                                          {sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                                        </select>
                                      </label>
                                      {sitesStatus === 'error' && <ReadFailed testId={`line-edit-site-error-${idx}`} message={t('contracts.contractEditor.addLine.sitesUnread')} onRetry={() => loadSites(orgId)} />}
                                      </div>
                                    )}
                                    {l.lineType === 'hour_block' && (
                                      <fieldset className="flex flex-col gap-2 text-xs text-muted-foreground" data-testid={`line-edit-block-fields-${idx}`}>
                                        {/* Open Decision 15: the close reads the line as it is, so an edit moves the open period's figures. */}
                                        <span data-testid={`line-edit-block-midperiod-${idx}`}>
                                          {liveEstimate?.hourBlock
                                            ? t('contracts.hourBlock.form.midPeriodEdit', { start: formatDate(liveEstimate.hourBlock.periodStart), end: formatDate(liveEstimate.hourBlock.periodEnd) })
                                            : t('contracts.hourBlock.form.midPeriodEditNoDates')}
                                        </span>
                                        <label className="flex flex-col gap-1">
                                          {t('contracts.hourBlock.form.hoursPerPeriod')}
                                          <input type="number" min="0.01" step="0.01" value={d.blockHours}
                                            onChange={(e) => setEditDraft({ ...d, blockHours: e.target.value })}
                                            data-testid={`line-edit-block-hours-${idx}`}
                                            className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring" />
                                        </label>
                                        <label className="flex flex-col gap-1">
                                          {t('contracts.hourBlock.form.extraRate')}
                                          <input type="number" min="0" step="0.01" value={d.overageUnitPrice}
                                            onChange={(e) => setEditDraft({ ...d, overageUnitPrice: e.target.value })}
                                            data-testid={`line-edit-block-extra-rate-${idx}`}
                                            className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring" />
                                        </label>
                                        <fieldset className="flex flex-col gap-1">
                                          <legend>{t('contracts.hourBlock.form.rolloverMode')}</legend>
                                          <div className="flex flex-wrap gap-3 text-sm text-foreground">
                                            <label className="inline-flex items-center gap-1.5">
                                              <input type="radio" name={`edit-rollover-${l.id}`} checked={d.blockPolicy === 'none'}
                                                onChange={() => setEditDraft({ ...d, blockPolicy: 'none', blockCap: '' })}
                                                data-testid={`line-edit-block-rollover-none-${idx}`} />
                                              {t('contracts.hourBlock.form.rolloverExpire')}
                                            </label>
                                            <label className="inline-flex items-center gap-1.5">
                                              <input type="radio" name={`edit-rollover-${l.id}`} checked={d.blockPolicy === 'carry_forward'}
                                                onChange={() => setEditDraft({ ...d, blockPolicy: 'carry_forward' })}
                                                data-testid={`line-edit-block-rollover-carry-${idx}`} />
                                              {t('contracts.hourBlock.form.rolloverCarry')}
                                            </label>
                                          </div>
                                        </fieldset>
                                        <label className="flex flex-col gap-1">
                                          {t('contracts.hourBlock.form.carryCap')}
                                          <input type="number" min="0.01" step="0.01" value={d.blockCap} disabled={d.blockPolicy !== 'carry_forward'}
                                            onChange={(e) => setEditDraft({ ...d, blockCap: e.target.value })}
                                            data-testid={`line-edit-block-cap-${idx}`}
                                            className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60" />
                                        </label>
                                        <label className="flex flex-col gap-1">
                                          {t('contracts.hourBlock.form.alertPct')}
                                          <input type="number" min="1" max="100" step="1" value={d.blockAlert}
                                            onChange={(e) => setEditDraft({ ...d, blockAlert: e.target.value })}
                                            data-testid={`line-edit-block-alert-${idx}`}
                                            className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring" />
                                        </label>
                                      </fieldset>
                                    )}
                                    {ALLOWANCE_TYPES.has(l.lineType) && (
                                      <fieldset className="flex flex-col gap-2 text-xs text-muted-foreground sm:col-span-2">
                                        <label className="flex items-center gap-2 text-sm text-foreground">
                                          <input
                                            type="checkbox" checked={d.allowanceOn}
                                            onChange={(e) => setEditDraft({
                                              ...d,
                                              allowanceOn: e.target.checked,
                                              includedQuantity: e.target.checked ? d.includedQuantity : '',
                                              overageMode: e.target.checked ? d.overageMode : 'bill',
                                              overageUnitPrice: e.target.checked ? d.overageUnitPrice : '',
                                            })}
                                            data-testid={`line-edit-allowance-toggle-${idx}`}
                                          />
                                          {t('contracts.contractEditor.addLine.allowanceToggle')}
                                        </label>
                                        {d.allowanceOn && (
                                          <>
                                            <span>{t('contracts.contractEditor.addLine.allowanceHint')}</span>
                                            <label className="flex flex-col gap-1">
                                              {t('contracts.contractEditor.addLine.includedQuantity')}
                                              <input
                                                type="number" min="1" step="1" value={d.includedQuantity}
                                                onChange={(e) => setEditDraft({ ...d, includedQuantity: e.target.value })}
                                                data-testid={`line-edit-included-qty-${idx}`}
                                                className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
                                              />
                                            </label>
                                            <fieldset
                                              className="flex flex-col gap-1"
                                              data-testid={`line-edit-overage-mode-group-${idx}`}
                                            >
                                              <legend>{t('contracts.contractEditor.addLine.overageMode')}</legend>
                                              <div className="flex flex-wrap gap-3 text-sm text-foreground">
                                              <label className="inline-flex items-center gap-1.5">
                                                <input
                                                  type="radio" name={`edit-overage-mode-${l.id}`} checked={d.overageMode === 'bill'}
                                                  onChange={() => setEditDraft({ ...d, overageMode: 'bill' })}
                                                  data-testid={`line-edit-overage-bill-${idx}`}
                                                />
                                                {t('contracts.contractEditor.addLine.overageBill')}
                                              </label>
                                              <label className="inline-flex items-center gap-1.5">
                                                <input
                                                  type="radio" name={`edit-overage-mode-${l.id}`} checked={d.overageMode === 'flag'}
                                                  onChange={() => setEditDraft({ ...d, overageMode: 'flag' })}
                                                  data-testid={`line-edit-overage-flag-${idx}`}
                                                />
                                                {t('contracts.contractEditor.addLine.overageFlag')}
                                              </label>
                                              </div>
                                            </fieldset>
                                            {d.overageMode === 'bill' && (
                                              <label className="flex flex-col gap-1">
                                                {t('contracts.contractEditor.addLine.overageUnitPrice')}
                                                <input
                                                  type="number" min="0" step="0.01" value={d.overageUnitPrice}
                                                  onChange={(e) => setEditDraft({ ...d, overageUnitPrice: e.target.value })}
                                                  data-testid={`line-edit-overage-price-${idx}`}
                                                  className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
                                                />
                                                {d.overageUnitPrice !== '' && !MONEY_RE.test(d.overageUnitPrice) && (
                                                  <span className="text-xs text-destructive" data-testid={`line-edit-overage-price-not-representable-${idx}`}>
                                                    {t('contracts.contractEditor.addLine.priceNotRepresentable', { currency: contractCurrency })}
                                                  </span>
                                                )}
                                              </label>
                                            )}
                                            {!allowanceFieldsValid(d.includedQuantity, d.overageMode, d.overageUnitPrice) && (
                                              <span className="text-warning-ink">
                                                {t('contracts.contractEditor.addLine.allowanceRequired')}
                                              </span>
                                            )}
                                          </>
                                        )}
                                      </fieldset>
                                    )}
                                    {l.lineType === 'per_device_group' && (
                                      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                                        {t('contracts.contractEditor.addLine.deviceGroup')}
                                        <select
                                          value={d.deviceGroupId} onChange={(e) => setEditDraft({ ...d, deviceGroupId: e.target.value })}
                                          data-testid={`line-edit-group-${idx}`}
                                          className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
                                        >
                                          <option value="">{t('contracts.contractEditor.addLine.selectGroup')}</option>
                                          {deviceGroupsList.map((g) => <option key={g.id} value={g.id} data-testid={`line-edit-group-option-${g.id}`}>{g.name}</option>)}
                                        </select>
                                        {deviceGroupsLoadFailed && <span className="text-destructive" data-testid={`line-edit-group-error-${idx}`}>{t('contracts.contractEditor.addLine.deviceGroupsLoadFailed')}</span>}
                                        {!d.deviceGroupId && !deviceGroupsLoadFailed && <span className="text-warning-ink">{t('contracts.contractEditor.addLine.deviceGroupRequired')}</span>}
                                      </label>
                                    )}
                                    {catalogItems.length > 0 && (
                                      <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                                        {t('contracts.contractEditor.addLine.linkCatalogItemOptional')}
                                        <CatalogItemPicker
                                          items={catalogItems}
                                          currencyCode={contractCurrency ?? ''}
                                          includeBundles={false}
                                          onSelect={(item) => setEditDraft({ ...d, catalogItemId: item.id })}
                                          testId={`line-edit-catalog-picker-${idx}`}
                                          placeholder={t('contracts.contractEditor.addLine.searchCatalog')}
                                        />
                                      </div>
                                    )}
                                    {catalogFailed && catalogItems.length === 0 && (
                                      <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                                        {t('contracts.contractEditor.addLine.linkCatalogItemOptional')}
                                        <ReadFailed testId={`line-edit-catalog-error-${idx}`} message={t('contracts.contractEditor.addLine.catalogUnread')} onRetry={() => loadCatalog()} />
                                      </div>
                                    )}
                                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                                      <input
                                        type="checkbox" checked={d.taxable} disabled={d.catalogItemId !== null}
                                        onChange={(e) => setEditDraft({ ...d, taxable: e.target.checked })}
                                        data-testid={`line-edit-taxable-${idx}`}
                                      />
                                      {t('contracts.contractEditor.lines.tax')}
                                    </label>
                                  </div>
                                  {l.lineType === 'per_device_role' && (
                                    <fieldset className="flex flex-col gap-1 text-xs text-muted-foreground" data-testid={`line-edit-roles-${idx}`} inert={savingLine}>
                                      <legend className="mb-1">{t('contracts.contractEditor.addLine.deviceRoles')}</legend>
                                      <div className="flex flex-wrap gap-2">
                                        {BILLABLE_DEVICE_ROLES.map((role) => {
                                          const checked = d.deviceRoles.includes(role);
                                          return (
                                            <label key={role} className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-sm ${checked ? 'border-primary bg-primary/10 text-foreground' : 'bg-background text-muted-foreground hover:text-foreground'}`}>
                                              <input
                                                type="checkbox" className="sr-only" checked={checked}
                                                onChange={() => setEditDraft({
                                                  ...d,
                                                  deviceRoles: checked ? d.deviceRoles.filter((r) => r !== role) : [...d.deviceRoles, role],
                                                })}
                                                data-testid={`line-edit-role-${role}-${idx}`}
                                              />
                                              {getDeviceRoleLabel(role)}
                                            </label>
                                          );
                                        })}
                                      </div>
                                      {d.deviceRoles.length === 0 && (
                                        <span className="text-warning-ink">{t('contracts.contractEditor.addLine.deviceRolesRequired')}</span>
                                      )}
                                    </fieldset>
                                  )}
                                  <div className="flex flex-wrap items-center gap-2">
                                    <button
                                      type="button" disabled={saveDisabled} aria-disabled={savingLine || undefined}
                                      onClick={() => { if (patch && !savingLine) void saveLine(l, patch); }}
                                      data-testid={`line-edit-save-${idx}`}
                                      className="inline-flex h-8 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                                    >
                                      {t('contracts.contractEditor.editLine.save')}
                                    </button>
                                    <button
                                      type="button" inert={savingLine} onClick={() => {
                                        returnFocusLineId.current = l.id;
                                        setEditingLineId(null);
                                        setEditDraft(null);
                                        setEditBase(null);
                                      }}
                                      data-testid={`line-edit-cancel-${idx}`}
                                      className="inline-flex h-8 items-center rounded-md border px-3 text-xs font-medium hover:bg-muted"
                                    >
                                      {t('contracts.contractEditor.editLine.cancel')}
                                    </button>
                                    {l.catalogItemId !== null && d.catalogItemId !== null && (
                                      <>
                                        <button
                                          type="button" aria-disabled={savingLine || undefined}
                                          onClick={() => { if (!savingLine) void saveLine(l, { ...(patch ?? {}), refreshCatalogPrice: true }); }}
                                          data-testid={`line-edit-refresh-${idx}`}
                                          className="inline-flex h-8 items-center rounded-md border px-3 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                                        >
                                          {t('contracts.contractEditor.editLine.refreshPrice')}
                                        </button>
                                        <button
                                          type="button" inert={savingLine} onClick={() => setEditDraft({ ...d, catalogItemId: null })}
                                          data-testid={`line-edit-unlink-${idx}`}
                                          className="inline-flex h-8 items-center rounded-md border px-3 text-xs font-medium hover:bg-muted"
                                        >
                                          {t('contracts.contractEditor.addLine.clearCatalogLink')}
                                        </button>
                                      </>
                                    )}
                                    {l.catalogItemId !== null && d.catalogItemId === null && (
                                      <button
                                        type="button" inert={savingLine}
                                        onClick={() => setEditDraft({ ...d, catalogItemId: l.catalogItemId })}
                                        data-testid={`line-edit-restore-catalog-${idx}`}
                                        className="inline-flex h-8 items-center rounded-md border px-3 text-xs font-medium hover:bg-muted"
                                      >
                                        {t('contracts.contractEditor.editLine.restoreCatalogLink')}
                                      </button>
                                    )}
                                    {patch && Object.keys(patch).length === 0 && (
                                      <span className="text-xs text-muted-foreground">{t('contracts.contractEditor.editLine.noChanges')}</span>
                                    )}
                                  </div>
                                </div>
                              </td>
                            ) : (
                              <>
                                <td className="px-3 py-2">
                                  {t(/* i18n-dynamic */ LINE_TYPE_LABELS[l.lineType])}
                                  {l.site && <LineSite line={l} testId={`line-site-${idx}`} />}
                                  {l.lineType === 'per_device_role' && l.deviceRoles
                                    ? <span className="block text-xs text-muted-foreground" data-testid={`line-roles-${idx}`}>{l.deviceRoles.map(getDeviceRoleLabel).join(', ')}</span>
                                    : null}
                                  <LineGroup line={l} testId={`line-group-${idx}`} />
                                  {l.lineType === 'hour_block'
                                    ? <span className="block text-xs text-muted-foreground" data-testid={`line-block-summary-${idx}`}>
                                        {l.hourBlockRetiredAt
                                          ? t('contracts.hourBlock.row.retiredBadge')
                                          : (l.hourBlockFirstPeriodStart ? t('contracts.hourBlock.row.startsOn', { date: formatDate(l.hourBlockFirstPeriodStart) }) : null)}
                                      </span>
                                    : null}
                                </td>
                                {/* A retired block has no buttons: after Remove the focus goes to its name. */}
                                <td className="px-3 py-2">
                                  {l.lineType === 'hour_block' && l.hourBlockRetiredAt
                                    ? <span tabIndex={-1} data-focus-first="">{l.description}</span> : l.description}
                                </td>
                                <td className="px-3 py-2 text-right">{formatMoney(l.unitPrice, contract?.currencyCode)}</td>
                                <td className="px-3 py-2 text-right tabular-nums" data-testid={`line-qty-${idx}`}>
                                  <AllowanceCell line={l} estimate={estByLine.get(l.id)} />
                                </td>
                                <td className="px-3 py-2 text-center">{l.taxable ? '✓' : '—'}</td>
                                {/* Stays in view while the other columns scroll. */}
                                <td className="sticky right-0 bg-card px-3 py-2 text-right" data-testid={`line-actions-${idx}`}>
                                  {linesEditable && !(l.lineType === 'hour_block' && l.hourBlockRetiredAt) && (
                                    <div className="flex flex-col justify-end gap-2 sm:flex-row">
                                      <button
                                        type="button"
                                        ref={(node) => {
                                          if (node) editButtonRefs.current.set(l.id, node);
                                          else editButtonRefs.current.delete(l.id);
                                        }}
                                        onClick={() => {
                                          if (removedLines.current.has(l)) return;
                                          const snapshot: ContractLine = {
                                            ...l,
                                            deviceRoles: l.deviceRoles ? [...l.deviceRoles] : null,
                                            site: l.site ? { ...l.site } : null,
                                            deviceGroup: l.deviceGroup ? { ...l.deviceGroup } : null,
                                          };
                                          setEditBase(snapshot);
                                          setEditDraft(draftFromLine(snapshot));
                                          setEditingLineId(l.id);
                                        }}
                                        disabled={editingLineId !== null || isPending(`edit-${l.id}`)}
                                        aria-disabled={removedLines.current.has(l) || undefined}
                                        aria-label={t('contracts.contractEditor.lines.editNamed', { item: l.description })}
                                        data-focus-first=""
                                        data-testid={`line-edit-${idx}`}
                                        className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                                      >
                                        {t('contracts.contractEditor.lines.edit')}
                                      </button>
                                      <button
                                        type="button" onClick={() => { if (!removedLines.current.has(l)) setPendingRemove(l); }} disabled={isPending(`remove-${l.id}`) || editingLineId !== null}
                                        aria-disabled={removedLines.current.has(l) || undefined}
                                        aria-label={t('contracts.contractEditor.lines.removeNamed', { item: l.description })}
                                        data-testid={`line-remove-${idx}`}
                                        className="rounded-md border border-destructive/40 px-2 py-1 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                                      >
                                        {t('common:actions.remove')}
                                      </button>
                                    </div>
                                  )}
                                </td>
                              </>
                            )}
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              {/* Add line */}
              <div id="contract-add-line" className="rounded-lg border bg-card p-4 shadow-xs">
                {/* Not the button: an inert one would lose the focus. */}
                <div data-testid="contract-add-line" inert={busy}>
                {can('contracts', 'write') && (ecActive || pax8Active || (pax8IntegrationId && orgId)) && (
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b pb-3">
                    <span className="text-xs text-muted-foreground">{t('contracts.contractEditor.addLine.integrationHint')}</span>
                    <div className="flex flex-wrap items-center gap-2">
                      {pax8IntegrationId && orgId && (
                        <button
                          type="button"
                          onClick={() => setPax8Open(true)}
                          className="inline-flex h-8 shrink-0 items-center rounded-md border px-3 text-xs font-medium transition hover:bg-muted"
                          data-testid="contract-link-pax8"
                        >
                          {t('contracts.contractEditor.addLine.linkPax8Subscription')}
                        </button>
                      )}
                      {pax8Active && (
                        <button
                          type="button"
                          onClick={() => setPax8CatalogOpen(true)}
                          className="inline-flex h-8 shrink-0 items-center rounded-md border px-3 text-xs font-medium transition hover:bg-muted"
                          data-testid="contract-import-pax8-catalog"
                        >
                          {t('contracts.contractEditor.addLine.addFromPax8Catalog')}
                        </button>
                      )}
                      {ecActive && (
                        <button
                          type="button"
                          onClick={() => setDistributorOpen(true)}
                          className="inline-flex h-8 shrink-0 items-center rounded-md border px-3 text-xs font-medium transition hover:bg-muted"
                          data-testid="contract-import-distributor"
                        >
                          {t('contracts.contractEditor.addLine.importFromTdSynnex')}
                        </button>
                      )}
                    </div>
                  </div>
                )}
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    {t('contracts.contractEditor.addLine.lineType')}
                    <select
                      ref={lineTypeRef}
                      value={lineType}
                      onChange={(e) => {
                        setLineType(e.target.value as ContractLineType);
                        setLineSiteId(''); setLineRoles([]); setLineGroupId(''); setLineQtyServerError(false);
                        setLineAllowanceOn(false); setLineIncludedQty(''); setLineOveragePrice(''); setLineOverageMode('bill');
                        setLineBlockHours(''); setLineBlockRollover('none'); setLineBlockCap(''); setLineBlockAlert('');
                      }}
                      data-testid="contract-line-type"
                      className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
                    >
                      {(Object.keys(LINE_TYPE_LABELS) as ContractLineType[]).map((type) => (
                        <option key={type} value={type}>{t(/* i18n-dynamic */ LINE_TYPE_LABELS[type])}</option>
                      ))}
                    </select>
                  </label>
                  <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    {t('common:labels.description')}
                    <input
                      ref={lineDescRef} type="text" value={lineDesc} onChange={(e) => setLineDesc(e.target.value)}
                      placeholder={t('contracts.contractEditor.addLine.descriptionPlaceholder')}
                      data-testid="contract-line-desc"
                      className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
                    />
                  </label>
                  <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                    <label className="flex flex-col gap-1">
                    {lineCatalogItem
                      ? t('contracts.contractEditor.addLine.priceFromCatalog', { currency: contractCurrency })
                      : t('contracts.contractEditor.addLine.unitPrice')}
                    {/* A catalog line's price comes from the price book in the contract
                        currency — read-only here; clear the link for a custom price. */}
                    <input
                      ref={linePriceRef} type="number" min="0" step="0.01"
                      value={lineCatalogItem ? (catalogPrice?.unitPrice ?? '') : linePrice}
                      readOnly={lineCatalogItem != null}
                      aria-readonly={lineCatalogItem != null}
                      onChange={(e) => { if (!lineCatalogItem) setLinePrice(e.target.value); }}
                      aria-invalid={linePriceInvalid ? true : undefined}
                      aria-describedby={linePriceInvalid ? 'contract-line-price-error' : 'contract-line-price-note'}
                      data-testid="contract-line-price"
                      className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring read-only:bg-muted/40 read-only:text-muted-foreground"
                    />
                    </label>
                    {linePriceInvalid && (
                      <span id="contract-line-price-error" className="text-xs text-destructive" data-testid="contract-line-price-error">
                        {t('contracts.contractEditor.addLine.priceInvalid')}
                      </span>
                    )}
                    <span id="contract-line-price-note" className="contents">
                    {catalogPriceGap && (
                      <span className="text-xs text-destructive" data-testid="contract-line-price-missing">
                        {t('contracts.contractEditor.addLine.noPriceInCurrency', { currency: contractCurrency })}
                      </span>
                    )}
                    {catalogResolution.status === 'notRepresentable' && (
                      <span className="text-xs text-destructive" data-testid="contract-line-price-not-representable">
                        {catalogResolution.message
                          ?? t('contracts.contractEditor.addLine.priceNotRepresentable', { currency: contractCurrency })}
                      </span>
                    )}
                    {catalogResolution.status === 'loading' && (
                      <span className="text-xs text-muted-foreground" data-testid="contract-line-price-resolving">
                        {t('contracts.contractEditor.addLine.resolvingPrice', { currency: contractCurrency })}
                      </span>
                    )}
                    {catalogResolution.status === 'error' && (
                      <span className="text-xs text-destructive" data-testid="contract-line-price-unavailable">
                        {t('contracts.contractEditor.addLine.priceLookupFailed', { currency: contractCurrency })}{' '}
                        <button type="button" onClick={() => void resolveCatalogLine()} data-testid="contract-line-price-retry" className="underline hover:text-foreground">{t('common:actions.retry')}</button>
                      </span>
                    )}
                    {catalogPrice?.source === 'org_override' && (
                      <span className="text-xs text-muted-foreground" data-testid="contract-line-price-source">
                        {t('contracts.contractEditor.addLine.priceSourceOrgOverride', { org: orgName })}
                      </span>
                    )}
                    </span>
                  </div>
                  {lineType === 'manual' && (
                    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                      <label className="flex flex-col gap-1">
                      {t('contracts.contractEditor.addLine.quantity')}
                      <input
                        ref={lineQtyRef} type="number" min="0" step="0.01" value={lineQty}
                        onChange={(e) => { setLineQty(e.target.value); setLineQtyServerError(false); }}
                        aria-invalid={manualQtyError ? true : undefined}
                        aria-describedby={manualQtyError ? 'contract-line-qty-error' : undefined}
                        data-testid="contract-line-qty"
                        className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
                      />
                      </label>
                      {manualQtyError && (
                        <span id="contract-line-qty-error" className="text-xs text-destructive" data-testid="contract-line-qty-error">
                          {quantityErrorText(manualQtyError)}
                        </span>
                      )}
                    </div>
                  )}
                  {lineType === 'per_device_role' && (
                    <fieldset className="flex flex-col gap-1 text-xs text-muted-foreground sm:col-span-2" data-testid="contract-line-roles">
                      <legend className="mb-1">{t('contracts.contractEditor.addLine.deviceRoles')}</legend>
                      <div className="flex flex-wrap gap-2">
                        {BILLABLE_DEVICE_ROLES.map((role) => {
                          const Icon = getDeviceRoleIcon(role);
                          const checked = lineRoles.includes(role);
                          return (
                            <label
                              key={role}
                              className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-sm ${checked ? 'border-primary bg-primary/10 text-foreground' : 'bg-background text-muted-foreground hover:text-foreground'}`}
                            >
                              <input
                                type="checkbox" className="sr-only" checked={checked}
                                onChange={() => setLineRoles((prev) => (checked ? prev.filter((r) => r !== role) : [...prev, role]))}
                                data-testid={`contract-line-role-${role}`}
                              />
                              <Icon className="h-3.5 w-3.5" />
                              {getDeviceRoleLabel(role)}
                            </label>
                          );
                        })}
                      </div>
                      {lineRoles.length === 0 && (
                        <span className="text-warning-ink">{t('contracts.contractEditor.addLine.deviceRolesRequired')}</span>
                      )}
                    </fieldset>
                  )}
                  {lineType === 'per_device_group' && (
                    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                      {t('contracts.contractEditor.addLine.deviceGroup')}
                      <select
                        value={lineGroupId} onChange={(e) => setLineGroupId(e.target.value)}
                        data-testid="contract-line-group"
                        className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
                      >
                        <option value="">{t('contracts.contractEditor.addLine.selectGroup')}</option>
                        {deviceGroupsList.map((g) => (
                          <option key={g.id} value={g.id}>
                            {g.name}{g.type === 'dynamic' ? ` (${t('contracts.shared.dynamicGroup')})` : ''}
                          </option>
                        ))}
                      </select>
                      {deviceGroupsLoadFailed
                        ? <span className="text-destructive" data-testid="contract-line-groups-load-failed">{t('contracts.contractEditor.addLine.deviceGroupsLoadFailed')}</span>
                        : !lineGroupId && <span className="text-warning-ink">{t('contracts.contractEditor.addLine.deviceGroupRequired')}</span>}
                    </label>
                  )}
                  {SITE_SCOPED_TYPES.has(lineType) && (
                    <div className="flex flex-col gap-1">
                    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                      {t('contracts.contractEditor.addLine.siteOptional')}
                      <select
                        disabled={sitesStatus !== 'ready'}
                        value={lineSiteId} onChange={(e) => setLineSiteId(e.target.value)}
                        data-testid="contract-line-site"
                        className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
                      >
                        <option value="">{t('contracts.contractEditor.addLine.allSites')}</option>
                        {sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                      </select>
                    </label>
                    {sitesStatus === 'error' && <ReadFailed testId="contract-line-site-error" message={t('contracts.contractEditor.addLine.sitesUnread')} onRetry={() => loadSites(orgId)} />}
                    </div>
                  )}
                  {blockSelected && (
                    <fieldset className="flex flex-col gap-2 text-xs text-muted-foreground sm:col-span-2" data-testid="contract-line-block-fields">
                      <span data-testid="contract-line-block-firstperiod">{t('contracts.hourBlock.form.firstPeriod')}</span>
                      {liveBlockOnContract && (
                        <span className="text-warning-ink" data-testid="contract-line-block-exists">
                          {t('contracts.hourBlock.form.onlyOne')}
                        </span>
                      )}
                      <label className="flex flex-col gap-1">
                        {t('contracts.hourBlock.form.hoursPerPeriod')}
                        <input type="number" min="0.01" step="0.01" value={lineBlockHours}
                          onChange={(e) => setLineBlockHours(e.target.value)} data-testid="contract-line-block-hours"
                          className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring" />
                      </label>
                      <label className="flex flex-col gap-1">
                        {t('contracts.hourBlock.form.extraRate')}
                        <input type="number" min="0" step="0.01" value={lineOveragePrice}
                          onChange={(e) => setLineOveragePrice(e.target.value)} data-testid="contract-line-block-extra-rate"
                          className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring" />
                        {lineOveragePrice !== '' && !MONEY_RE.test(lineOveragePrice.trim()) && (
                          <span className="text-xs text-destructive" data-testid="contract-line-block-extra-rate-invalid">
                            {t('contracts.contractEditor.addLine.priceNotRepresentable', { currency: contractCurrency })}
                          </span>
                        )}
                      </label>
                      <fieldset className="flex flex-col gap-1">
                        <legend>{t('contracts.hourBlock.form.rolloverMode')}</legend>
                        <div className="flex flex-wrap gap-3 text-sm text-foreground">
                          <label className="inline-flex items-center gap-1.5">
                            <input type="radio" name="block-rollover" checked={lineBlockRollover === 'none'}
                              onChange={() => { setLineBlockRollover('none'); setLineBlockCap(''); }}
                              data-testid="contract-line-block-rollover-none" />
                            {t('contracts.hourBlock.form.rolloverExpire')}
                          </label>
                          <label className="inline-flex items-center gap-1.5">
                            <input type="radio" name="block-rollover" checked={lineBlockRollover === 'carry_forward'}
                              onChange={() => setLineBlockRollover('carry_forward')} data-testid="contract-line-block-rollover-carry" />
                            {t('contracts.hourBlock.form.rolloverCarry')}
                          </label>
                        </div>
                      </fieldset>
                      <label className="flex flex-col gap-1">
                        {t('contracts.hourBlock.form.carryCap')}
                        <input type="number" min="0.01" step="0.01" value={lineBlockCap} disabled={lineBlockRollover !== 'carry_forward'}
                          onChange={(e) => setLineBlockCap(e.target.value)} data-testid="contract-line-block-cap"
                          className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60" />
                      </label>
                      <label className="flex flex-col gap-1">
                        {t('contracts.hourBlock.form.alertPct')}
                        <input type="number" min="1" max="100" step="1" value={lineBlockAlert}
                          onChange={(e) => setLineBlockAlert(e.target.value)} data-testid="contract-line-block-alert"
                          className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring" />
                      </label>
                      {blockIncomplete && (
                        <span className="text-warning-ink" data-testid="contract-line-block-required">{t('contracts.hourBlock.form.required')}</span>
                      )}
                    </fieldset>
                  )}
                  {ALLOWANCE_TYPES.has(lineType) && (
                    <fieldset className="flex flex-col gap-2 text-xs text-muted-foreground sm:col-span-2">
                      <label className="flex items-center gap-2 text-sm text-foreground">
                        <input
                          type="checkbox" checked={lineAllowanceOn}
                          onChange={(e) => setLineAllowanceOn(e.target.checked)}
                          data-testid="contract-line-allowance-toggle"
                        />
                        {t('contracts.contractEditor.addLine.allowanceToggle')}
                      </label>
                      {lineAllowanceOn && (
                        <>
                          <span>{t('contracts.contractEditor.addLine.allowanceHint')}</span>
                          <label className="flex flex-col gap-1">
                            {t('contracts.contractEditor.addLine.includedQuantity')}
                            <input
                              type="number" min="1" step="1" value={lineIncludedQty}
                              onChange={(e) => setLineIncludedQty(e.target.value)}
                              data-testid="contract-line-included-qty"
                              className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
                            />
                          </label>
                          <fieldset className="flex flex-col gap-1" data-testid="contract-line-overage-mode-group">
                            <legend>{t('contracts.contractEditor.addLine.overageMode')}</legend>
                            <div className="flex flex-wrap gap-3 text-sm text-foreground">
                            <label className="inline-flex items-center gap-1.5">
                              <input
                                type="radio" name="overage-mode" checked={lineOverageMode === 'bill'}
                                onChange={() => setLineOverageMode('bill')}
                                data-testid="contract-line-overage-bill"
                              />
                              {t('contracts.contractEditor.addLine.overageBill')}
                            </label>
                            <label className="inline-flex items-center gap-1.5">
                              <input
                                type="radio" name="overage-mode" checked={lineOverageMode === 'flag'}
                                onChange={() => setLineOverageMode('flag')}
                                data-testid="contract-line-overage-flag"
                              />
                              {t('contracts.contractEditor.addLine.overageFlag')}
                            </label>
                            </div>
                          </fieldset>
                          {lineOverageMode === 'bill' && (
                            <label className="flex flex-col gap-1">
                              {t('contracts.contractEditor.addLine.overageUnitPrice')}
                              <input
                                type="number" min="0" step="0.01" value={lineOveragePrice}
                                onChange={(e) => setLineOveragePrice(e.target.value)}
                                data-testid="contract-line-overage-price"
                                className="h-9 rounded-md border bg-background px-3 text-sm text-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
                              />
                              {lineOveragePrice !== '' && !MONEY_RE.test(lineOveragePrice) && (
                                <span className="text-xs text-destructive" data-testid="contract-line-overage-price-not-representable">
                                  {t('contracts.contractEditor.addLine.priceNotRepresentable', { currency: contractCurrency })}
                                </span>
                              )}
                            </label>
                          )}
                          {allowanceIncomplete && (
                            <span className="text-warning-ink">
                              {t('contracts.contractEditor.addLine.allowanceRequired')}
                            </span>
                          )}
                        </>
                      )}
                    </fieldset>
                  )}
                  {catalogItems.length > 0 && (
                    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                      {t('contracts.contractEditor.addLine.linkCatalogItemOptional')}
                      {lineCatalogItem ? (
                        <span className="inline-flex h-9 items-center gap-1.5 self-start rounded-md border bg-muted/40 px-2.5 text-sm text-foreground" data-testid="contract-line-catalog-picked">
                          <span className="font-medium">{lineCatalogItem.name}</span>
                          <button type="button" onClick={() => { setLineCatalogItem(null); setAddFocus({ on: 'search' }); }} aria-label={t('contracts.contractEditor.addLine.clearCatalogLink')} className="ml-1 text-muted-foreground hover:text-foreground">×</button>
                        </span>
                      ) : (
                        <CatalogItemPicker
                          ref={lineSearchRef}
                          items={catalogItems}
                          currencyCode={contractCurrency ?? ''}
                          includeBundles={false}
                          onSelect={(it) => {
                            // No client-side price copy: the server resolves the
                            // contract-currency price (and taxable) from the catalog.
                            setLineCatalogItem(it);
                            // The name of an item that was picked before is nobody's text.
                            if (!lineDesc.trim() || lineDesc.trim() === filledDesc.current.trim()) { setLineDesc(it.name); filledDesc.current = it.name; }
                            setAddFocus({ on: 'quantity' });
                          }}
                          testId="contract-line-catalog-picker"
                          placeholder={t('contracts.contractEditor.addLine.searchCatalog')}
                        />
                      )}
                    </div>
                  )}
                  {catalogFailed && catalogItems.length === 0 && (
                    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                      {t('contracts.contractEditor.addLine.linkCatalogItemOptional')}
                      <ReadFailed testId="contract-line-catalog-error" message={t('contracts.contractEditor.addLine.catalogUnread')} onRetry={() => loadCatalog()} />
                    </div>
                  )}
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={lineCatalogItem ? (catalogPrice?.taxable ?? lineCatalogItem.taxable) : lineTaxable}
                      disabled={lineCatalogItem != null}
                      onChange={(e) => { if (!lineCatalogItem) setLineTaxable(e.target.checked); }}
                      data-testid="contract-line-taxable"
                    />
                    {t('contracts.contractEditor.addLine.taxable')}
                  </label>
                </div>
                </div>
                <div className="mt-3 flex items-center justify-between">
                  <span className="text-xs text-muted-foreground">
                    {newLineEstimate === null
                      ? t('contracts.contractEditor.addLine.quantityResolvedAutomatically')
                      : t('contracts.contractEditor.addLine.lineTotal', { total: formatMoney(newLineEstimate, contract?.currencyCode) })}
                  </span>
                  {can('contracts', 'write') && (
                    <button
                      type="button" ref={addButtonRef} onClick={() => void addLine()} aria-disabled={busy || undefined} disabled={!linesEditable || !lineDesc.trim() || catalogPriceUnresolved || roleLineMissingRoles || groupLineMissingGroup || siteLineUnread || allowanceIncomplete || blockBlocked || manualQtyError !== null || linePriceInvalid}
                      data-testid="add-line-btn"
                      className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                    >
                      {t('contracts.contractEditor.addLine.addLine')}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* #9958: a writer sees a draft here, never in ContractDetail, so the
              deliverables owed under it (and the #9309 "Paused until the
              contract is activated" note) must render in the editor too. The
              create form has no contract id to attach deliverables to yet. */}
          {contract && <ContractAgreementsSection key={`${adoptedTick}-${agreementsVersion}`} contractId={contract.id} view={agreementsView} />}
          {contract && (
            <ContractDeliverablesSection
              key={adoptedTick}
              contractId={contract.id}
              orgId={contract.orgId}
              contractStartDate={contract.startDate}
              contractIsDraft={contract.status === 'draft'}
            />
          )}
        </div>

        {/* ── summary + actions ───────────────────────────────────────── */}
        <div className="space-y-4">
          <div className="rounded-lg border bg-card p-4 shadow-xs" data-testid="contract-estimate">
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('contracts.contractEditor.estimate.title')}</h3>
            {isCreate ? (
              <p className="text-sm text-muted-foreground">{t('contracts.contractEditor.estimate.saveFirst')}</p>
            ) : (
              <>
                <p className="text-2xl font-semibold tabular-nums" data-testid="contract-estimate-total">
                  {liveEstimate
                    ? formatMoney(liveEstimate.periodTotal, contract?.currencyCode)
                    : formatMoney(estimate.known, contract?.currencyCode)}
                  {!liveEstimate && estimate.hasAuto && (
                    <span className="ml-1 align-middle text-sm font-normal text-muted-foreground">{t('contracts.contractEditor.estimate.plusAuto')}</span>
                  )}
                </p>
                {liveEstimate && liveEstimate.lines.some((l) => l.live) && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t('contracts.contractEditor.estimate.includesLiveCounts')}
                  </p>
                )}
                <DeviceCoverageNotice uncovered={liveEstimate?.uncoveredDevices} orgId={orgId || null} />
                <OverageNotice overages={liveEstimate?.overages} />
                {!liveEstimate && estimateFailed && (
                  <p className="mt-1 text-xs text-warning-ink" data-testid="contract-estimate-stale">
                    {estimate.hasAuto
                      ? t('contracts.contractEditor.estimate.loadLiveCountsFailedWithAuto')
                      : t('contracts.contractEditor.estimate.loadLiveCountsFailed')}{' '}
                    <button type="button" onClick={() => void loadEstimate()} className="underline hover:text-foreground">{t('common:actions.retry')}</button>
                  </p>
                )}
              </>
            )}
          </div>

          <div className="space-y-2">
            {isCreate ? (
              can('contracts', 'write') && (
                <>
                <button
                  type="button" onClick={() => void saveCreate()} disabled={busy || !canSaveHeader}
                  aria-describedby={missingFields.length > 0 ? 'contract-create-missing' : undefined}
                  data-testid="save-contract-btn"
                  className="inline-flex w-full items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
                >
                  {t('contracts.contractEditor.actions.createContract')}
                </button>
                <MissingFieldsHint id="contract-create-missing" fields={missingFields} testId="contract-create-missing" />
                </>
              )
            ) : (
              <>
                {/* No whole-form Save button: existing contracts blur-autosave each
                    field. Status transitions (Activate) stay explicit. */}
                {can('contracts', 'manage') && contract?.status === 'draft' && (
                  <button
                    type="button"
                    onClick={() => { setActivateUnread(false); setActivateAsked(true); }}
                    disabled={busy || activateAsked || isActivated || lines.every((l) => removedLines.current.has(l))}
                    data-testid="activate-contract-btn"
                    className="inline-flex w-full items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
                  >
                    {t('contracts.contractEditor.actions.activateContract')}
                  </button>
                )}
                {activateUnread && (
                  <p role="alert" className="text-xs text-destructive" data-testid="contract-activate-unread">
                    {t('contracts.contractEditor.actions.activateUnread')}
                  </p>
                )}
                {isActivated && activeUnread && (
                  <ReadFailed testId="contract-active-unread" retryTestId="contract-active-unread-retry"
                    message={t('contracts.contractEditor.actions.activeUnread')} onRetry={readActivated} />
                )}
                {contract?.status === 'draft' && lines.length === 0 && (
                  <p className="text-center text-xs text-muted-foreground" data-testid="contract-activate-hint">
                    {t('contracts.contractEditor.actions.activateHint')}
                  </p>
                )}
                {contract && !isActivated && <DeleteDraftContract contract={contract} onChanged={() => void refresh()} onDeleted={onDone} />}
              </>
            )}
          </div>
        </div>
      </div>

      <CatalogDistributorDrawer
        open={distributorOpen}
        onClose={() => setDistributorOpen(false)}
        onImported={onDistributorImported}
      />

      <Pax8CatalogDrawer
        open={pax8CatalogOpen}
        onClose={() => setPax8CatalogOpen(false)}
        onImported={onDistributorImported}
      />

      {pax8IntegrationId && orgId && (
        <ContractPax8Drawer
          open={pax8Open}
          orgId={orgId}
          integrationId={pax8IntegrationId}
          onClose={() => setPax8Open(false)}
          onLinked={refresh}
        />
      )}

      {activateDialog}
      <ActivateOverlapConfirm
        open={activateOverlapOpen}
        siblings={overlapping}
        busy={busy}
        onClose={() => setActivateOverlapOpen(false)}
        onConfirm={() => { setActivateOverlapOpen(false); void activate(); }}
      />

      <ConfirmDialog
        open={pendingRemove !== null}
        onClose={() => setPendingRemove(null)}
        onConfirm={() => {
          const line = pendingRemove;
          if (!line) return;
          // Leave the dialog open on failure (already toasted) so the user can
          // retry; only close once the line is actually gone.
          void (async () => {
            if (!(await removeLine(line.id))) return;
            removedLines.current.add(line);
            setPendingRemove(null);
          })();
        }}
        isLoading={pendingRemove ? isPending(`remove-${pendingRemove.id}`) : false}
        title={pendingRemove?.lineType === 'hour_block' && pendingRemove.hourBlockHasHistory
          ? t('contracts.hourBlock.retire.title') : t('contracts.contractEditor.removeLineConfirm.title')}
        message={
          pendingRemove
            ? (pendingRemove.lineType === 'hour_block' && pendingRemove.hourBlockHasHistory
                ? t('contracts.hourBlock.retire.message', { description: pendingRemove.description })
                : t('contracts.contractEditor.removeLineConfirm.message', { description: pendingRemove.description || t('contracts.contractEditor.removeLineConfirm.thisLine') }))
            : ''
        }
        confirmLabel={pendingRemove?.lineType === 'hour_block' && pendingRemove.hourBlockHasHistory
          ? t('contracts.hourBlock.retire.confirm') : t('contracts.contractEditor.removeLineConfirm.confirm')}
        confirmTestId="contract-line-remove-confirm"
      />
    </div>
  );
}
