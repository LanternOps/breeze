import { i18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { runAction, handleActionError } from '../../lib/runAction';
import { findMade, holds } from '../../lib/findMade';
import { isUnknownOutcome, requireApiAnswer } from '../../lib/unknownOutcome';
import { isLostAnswer, useLostAnswer } from '../../lib/useLostAnswer';
import { HELD_BUTTON, heldBy, LostAnswerFields, LostAnswerNotice } from '../shared/LostAnswerNotice';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext, useJwtClaims } from '../../lib/authScope';
import { usePermissions } from '../../lib/permissions';
import { useOrgStore } from '@/stores/orgStore';
import { fetchWithAuth } from '../../stores/auth';
import { currencyLabel, currencyOptions } from '@/lib/currencies';
import { usePartnerCurrency } from '../../lib/usePartnerCurrency';
import { catalogBillingFrequencySchema, catalogBillingTypeSchema } from '@breeze/shared';
import {
  createCatalogItem, updateCatalogItem, getCatalogItem, setBundleComponents,
  setOrgPriceOverride, removeOrgPriceOverride, setItemPrice, removeItemPrice,
  uploadCatalogItemImage, importCatalogItemImageFromUrl, catalogItemImagePath, deleteCatalogItemImageRequest,
  computeMargin, formatMargin, marginTone,
  CATALOG_TYPE_ORDER, CATALOG_PAGE_LIMIT, listCatalog,
  type CatalogItem, type CatalogItemType, type CatalogItemDetail, type OrgPriceOverride,
  type CatalogBillingType, type CatalogBillingFrequency,
  type PriceBookEntry, type EnrichResult, type EnrichmentProvenance,
} from '../../lib/api/catalog';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { Drawer } from '../shared/Drawer';
import { formatMoney } from '../billing/shared/format';
import CatalogEnrichButton from '../catalog/CatalogEnrichButton';
import PolishButton from '../catalog/PolishButton';
import { OrgName } from './OrgName';
import { SortedList } from './SortedList';
import { useUnsavedForm } from './unsavedForms';
import { useDiscardGuard } from './useDiscardGuard';

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

// A bundle component as edited in the form (quantity kept as a string for free typing).
interface ComponentDraft {
  componentItemId: string;
  quantity: string;
  showOnInvoice: boolean;
}

// A price-book row as edited in the form (amount kept as a string for free typing).
interface PriceDraft {
  currencyCode: string;
  unitPrice: string;
}

/** The org list payload carries `currencyCode` (organizations.currency_code,
 *  wave 1) but the org store's `Organization` type predates it. */
function orgCurrencyOf(org: unknown): string | null {
  const code = (org as { currencyCode?: unknown } | null)?.currencyCode;
  return typeof code === 'string' && code.trim() ? code.trim().toUpperCase() : null;
}

interface Props {
  open: boolean;
  /** The item being edited, or null to create a new one. */
  item: CatalogItem | null;
  onClose: () => void;
  /** Called once the item is stored, and again after its prices and components, so the host reloads. */
  onSaved: () => void;
}

/** Why the server refused the components, by its code. */
const BUNDLE_REFUSED: Record<string, string> = {
  BUNDLE_NESTED: 'catalogItemEditorDrawer.bundleRefused.nested',
  BUNDLE_SELF_REFERENCE: 'catalogItemEditorDrawer.bundleRefused.selfReference',
  BUNDLE_CROSS_PARTNER: 'catalogItemEditorDrawer.bundleRefused.crossPartner',
  BUNDLE_COMPONENT_NOT_FOUND: 'catalogItemEditorDrawer.bundleRefused.notFound',
  BUNDLE_DUPLICATE_COMPONENT: 'catalogItemEditorDrawer.bundleRefused.duplicate',
  NOT_A_BUNDLE: 'catalogItemEditorDrawer.bundleRefused.notABundle',
};

/** The API's default for an item that is created without `taxable` (`createCatalogItemSchema`). */
const NEW_ITEM_TAXABLE = true;

const samePrices = (rows: PriceDraft[], base: PriceBookEntry[]) =>
  rows.length === base.length && rows.every((r, i) => r.currencyCode === base[i]?.currencyCode && r.unitPrice === base[i]?.unitPrice);

/** The same amounts for the same currencies, however they are written and in whatever order. */
const sameAmounts = (rows: PriceDraft[], base: PriceBookEntry[]) =>
  rows.length === base.length && rows.every((r) => {
    const stored = base.find((p) => p.currencyCode === r.currencyCode);
    return !!stored && r.unitPrice.trim() !== '' && Number(r.unitPrice) === Number(stored.unitPrice);
  });

const samePriceBook = (stored: PriceBookEntry[], sent: Array<{ currencyCode: string; unitPrice: number }>) =>
  stored.length === sent.length && sent.every((s) =>
    stored.some((p) => p.currencyCode === s.currencyCode && Math.round(Number(p.unitPrice) * 100) === Math.round(s.unitPrice * 100)));

const sameComponents = (a: ComponentDraft[], b: ComponentDraft[]) =>
  a.length === b.length && a.every((c, i) => c.componentItemId === b[i]?.componentItemId
    && c.quantity === b[i]?.quantity && c.showOnInvoice === b[i]?.showOnInvoice);

interface ComponentChoices { items: CatalogItem[]; error: LoadError | null; unauthorized: boolean }

/** All active items that can be part of a bundle, page after page. */
async function listComponentChoices(): Promise<ComponentChoices> {
  const items: CatalogItem[] = [];
  let cursor: string | undefined;
  try {
    do {
      const res = await listCatalog({ isActive: true, isBundle: false, limit: CATALOG_PAGE_LIMIT, cursor });
      if (res.status === 401) return { items: [], error: null, unauthorized: true };
      const body = (await res.json().catch(() => null)) as { data?: CatalogItem[]; nextCursor?: string | null } | null;
      if (!res.ok || !body?.data) {
        return { items: [], error: loadErrorFromStatus(res.ok ? 500 : res.status, body), unauthorized: false };
      }
      items.push(...body.data);
      cursor = body.nextCursor ?? undefined;
    } while (cursor);
  } catch (err) {
    return { items: [], error: loadErrorFromThrown(err), unauthorized: false };
  }
  items.sort((a, b) => a.name.localeCompare(b.name));
  return { items, error: null, unauthorized: false };
}

/** The most characters the catalog searches by; a name can be longer. */
const MAX_SEARCH = 200;

export default function CatalogItemEditorDrawer({ open, item, onClose, onSaved }: Props) {
  const { t } = useTranslation('settings');
  const editId = item?.id ?? null;

  const { can } = usePermissions();
  const canWrite = can('catalog', 'write');
  // Per-org overrides are a partner surface (an MSP pricing a customer). Detect
  // partner scope from the JWT claims — useOrgStore().partners is only populated
  // from a system-scope-only endpoint, so a real partner-scope user gets an empty
  // array and the section would never render (#1368).
  const { organizations } = useOrgStore();
  const jwt = useJwtClaims();
  const isPartnerScope = jwt.status === 'resolved' && jwt.claims.scope === 'partner' && !!jwt.claims.partnerId;
  // Partner currency drives the default price-book row, the cost currency
  // default and the margin preview. Null until GET /orgs/partners/me resolves —
  // never assumed (a USD default would mint USD rows for a non-USD partner).
  const { currency: partnerCurrency, failed: partnerCurrencyFailed, retry: retryPartnerCurrency } = usePartnerCurrency(open, 'catalog');

  const [itemType, setItemType] = useState<CatalogItemType>('service');
  // Billing axis (#8339). Frequency stays non-null in state and is sent as null for a
  // one-time item, so "recurring with no frequency" can't be saved from here.
  const [billingType, setBillingType] = useState<CatalogBillingType>('one_time');
  const [billingFrequency, setBillingFrequency] = useState<CatalogBillingFrequency>('monthly');
  const [commitmentTermMonths, setCommitmentTermMonths] = useState('');
  // Options come from the shared validators, so the drawer offers exactly what the API accepts.
  // Typed as Records so a value added there fails to compile here until it has a label.
  const billingTypeLabels: Record<CatalogBillingType, string> = {
    one_time: t('catalogItemEditorDrawer.billingOneTime'),
    recurring: t('catalogItemEditorDrawer.billingRecurring'),
  };
  const billingFrequencyLabels: Record<CatalogBillingFrequency, string> = {
    monthly: t('catalogItemEditorDrawer.frequencyMonthly'),
    annual: t('catalogItemEditorDrawer.frequencyAnnual'),
  };
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [sku, setSku] = useState('');
  // Price book: one row per currency. `basePrices` is the last-known persisted
  // set (seeded from the list row, refreshed from the detail load) so an edit
  // save can diff rows into setItemPrice / removeItemPrice calls.
  const [priceRows, setPriceRows] = useState<PriceDraft[]>([]);
  const [basePrices, setBasePrices] = useState<PriceBookEntry[]>([]);
  const basePricesRef = useRef<PriceBookEntry[]>([]);
  basePricesRef.current = basePrices;
  const [costBasis, setCostBasis] = useState('');
  const [costCurrency, setCostCurrency] = useState('');
  const [isBundle, setIsBundle] = useState(false);
  // `baseTaxable` is what the server has, or would give a new item: only another value is sent.
  const [taxable, setTaxable] = useState(NEW_ITEM_TAXABLE);
  const [baseTaxable, setBaseTaxable] = useState(NEW_ITEM_TAXABLE);
  // Since the drawer opened: whether the box was used, and whether the item was saved.
  const taxableTouched = useRef(false);
  const itemSaved = useRef(false);
  const [components, setComponents] = useState<ComponentDraft[]>([]);
  // What the server has, to tell an edited bundle from an untouched one.
  const [baseComponents, setBaseComponents] = useState<ComponentDraft[]>([]);
  const [componentNames, setComponentNames] = useState<Record<string, string>>({});
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<LoadError | null>(null);
  // True when the detail load (components + overrides) failed for an existing
  // item. Empty `components` is then "we couldn't load them", NOT "this item has
  // none" — so the bundle save path must be blocked to avoid wiping the bundle.
  const [detailLoadFailed, setDetailLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  // Per-org price overrides (#1368). Loaded for an existing item and edited as a
  // sub-resource — each set/remove applies immediately (the item already exists),
  // independent of the main Save.
  const [overrides, setOverrides] = useState<OrgPriceOverride[]>([]);
  const [newOverrideOrgId, setNewOverrideOrgId] = useState('');
  const [newOverridePrice, setNewOverridePrice] = useState('');
  const [newOverrideCurrency, setNewOverrideCurrency] = useState('');
  const [overrideBusy, setOverrideBusy] = useState(false);
  // Once a *new* item is created we hold its id, so a retry after a partial
  // failure (item saved, components failed) PATCHes instead of creating a dupe.
  const [committedId, setCommittedId] = useState<string | null>(null);
  // AI-enrichment provenance, stashed when the user auto-fills a NEW item and
  // persisted under attributes.enrichment on create. Null for plain/edited items.
  const [enrichment, setEnrichment] = useState<EnrichmentProvenance | null>(null);
  const effectiveId = editId ?? committedId;

  // Product image (one per item; manual upload, shown on quotes). Only available
  // once the item is persisted (effectiveId). `imageVersion` bumps to refetch the
  // preview after an upload/remove.
  const [imageBusy, setImageBusy] = useState(false);
  const [imageVersion, setImageVersion] = useState(0);
  const [imageUrl, setImageUrl] = useState('');
  const imageInputRef = useRef<HTMLInputElement>(null);

  // Bundle components + per-org prices of a saved item. Until they are read,
  // nothing is said about them: "no own prices" and "empty bundle" are answers.
  const detailSeq = useRef(0);
  const loadDetail = useCallback(async (id: string) => {
    const seq = ++detailSeq.current;
    const current = () => seq === detailSeq.current;
    setDetailLoading(true);
    const fail = (error: LoadError | null) => {
      setDetailError(error);
      setDetailLoadFailed(true);
      setDetailLoading(false);
    };
    try {
      const res = await getCatalogItem(id);
      if (!current()) return;
      if (res.status === 401) return UNAUTHORIZED();
      const body = (await res.json().catch(() => null)) as { data?: CatalogItemDetail } | null;
      if (!current()) return;
      if (!res.ok || !body?.data) return fail(loadErrorFromStatus(res.ok ? 500 : res.status, body));
      const rows = body.data.components ?? [];
      const stored = rows.map((r) => ({
        componentItemId: r.componentItemId,
        quantity: r.quantity,
        showOnInvoice: r.showOnInvoice,
      }));
      setComponents(stored);
      setBaseComponents(stored);
      setComponentNames(Object.fromEntries(rows.flatMap((r) => (r.componentName ? [[r.componentItemId, r.componentName]] : []))));
      setOverrides(body.data.overrides ?? []);
      const detailPrices = (body.data.prices ?? []).map((p) => ({ currencyCode: p.currencyCode, unitPrice: p.unitPrice }));
      // A retry must not take back a price typed while the detail was missing.
      setPriceRows((rows) => (samePrices(rows, basePricesRef.current) ? detailPrices : rows));
      setBasePrices(detailPrices);
      // The row of the list can be older than the item, and this answer older than a save.
      const storedTaxable = body.data.item?.taxable;
      if (storedTaxable !== undefined && !itemSaved.current) {
        if (!taxableTouched.current) setTaxable(storedTaxable);
        setBaseTaxable(storedTaxable);
      }
      setDetailError(null);
      setDetailLoadFailed(false);
      setDetailLoading(false);
    } catch (err) {
      if (current()) fail(loadErrorFromThrown(err));
    }
  }, []);

  /** A new item whose save got no answer: a second one would be a copy in every picker. */
  const lostItem = useLostAnswer();
  const { clear: clearLostItem, begin: beginLostItem, press: pressItem } = lostItem;

  // ---- hydrate form when opened -------------------------------------------
  useEffect(() => {
    clearLostItem();
    if (!open) return;
    taxableTouched.current = false;
    itemSaved.current = false;
    setCommittedId(null);
    setSaving(false);
    setEnrichment(null);
    setOverrides([]);
    setNewOverrideOrgId('');
    setNewOverridePrice('');
    setNewOverrideCurrency('');
    setImageUrl('');
    setBaseComponents([]);
    setDetailLoadFailed(false);
    setDetailError(null);
    if (item) {
      setItemType(item.itemType);
      setBillingType(item.billingType);
      setBillingFrequency(item.billingFrequency ?? 'monthly');
      setCommitmentTermMonths(item.commitmentTermMonths != null ? String(item.commitmentTermMonths) : '');
      setName(item.name);
      setDescription(item.description ?? '');
      setSku(item.sku ?? '');
      // The list row already carries the aggregated price book; the detail
      // load refreshes it below.
      const listPrices = (item.prices ?? []).map((p) => ({ currencyCode: p.currencyCode, unitPrice: p.unitPrice }));
      setPriceRows(listPrices);
      setBasePrices(listPrices);
      setCostBasis(item.costBasis ?? '');
      setCostCurrency(item.costCurrency ?? '');
      setIsBundle(item.isBundle);
      setTaxable(item.taxable);
      setBaseTaxable(item.taxable);
      setComponents([]);
      setComponentNames({});
      // Existing items carry sub-resources (bundle components + per-org price
      // overrides) — load the detail once and hydrate both.
      void loadDetail(item.id);
    } else {
      setItemType('service');
      setBillingType('one_time');
      setBillingFrequency('monthly');
      setCommitmentTermMonths('');
      setName('');
      setDescription('');
      setSku('');
      // Seeded with a single partner-currency row once that currency is known
      // (effect below) — never a hard-coded 'USD'.
      setPriceRows([]);
      setBasePrices([]);
      setCostBasis('');
      setCostCurrency('');
      setIsBundle(false);
      setTaxable(NEW_ITEM_TAXABLE);
      setBaseTaxable(NEW_ITEM_TAXABLE);
      setComponents([]);
      setComponentNames({});
      detailSeq.current += 1;
      setDetailLoading(false);
    }
  }, [open, item, loadDetail]);

  // Partner currency arrives asynchronously: seed the create form's single
  // price row and default the cost currency once it is known. Existing rows /
  // an explicit cost currency are left alone.
  useEffect(() => {
    if (!open || !partnerCurrency) return;
    if (!item) setPriceRows((rows) => (rows.length === 0 ? [{ currencyCode: partnerCurrency, unitPrice: '' }] : rows));
    setCostCurrency((cur) => cur || partnerCurrency);
  }, [open, item, partnerCurrency]);

  // ---- unsaved changes -----------------------------------------------------
  const pricesEdited = effectiveId
    ? !sameAmounts(priceRows, basePrices)
    : priceRows.length > 1 || priceRows.some((r) => r.unitPrice.trim() !== '');
  const dirty = open && canWrite && (
    itemType !== (item?.itemType ?? 'service')
    || billingType !== (item?.billingType ?? 'one_time')
    || billingFrequency !== (item?.billingFrequency ?? 'monthly')
    || commitmentTermMonths !== String(item?.commitmentTermMonths ?? '')
    || name !== (item?.name ?? '')
    || description !== (item?.description ?? '')
    || sku !== (item?.sku ?? '')
    || costBasis !== (item?.costBasis ?? '')
    || costCurrency !== (item?.costCurrency || (costCurrency && partnerCurrency) || '')
    || isBundle !== (item?.isBundle ?? false)
    || taxable !== baseTaxable
    || pricesEdited
    || !sameComponents(components, baseComponents)
    || newOverrideOrgId !== '' || newOverridePrice.trim() !== ''
    || imageUrl.trim() !== ''
  );
  useUnsavedForm(dirty);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy: saving, onClose });

  // ---- bundle component editing -------------------------------------------
  const selectedIds = useMemo(() => new Set(components.map((c) => c.componentItemId)), [components]);

  // Every active item, read when the bundle builder is open: the catalog list
  // behind this drawer holds one filtered page only.
  const [componentChoices, setComponentChoices] = useState<CatalogItem[]>([]);
  const [choicesError, setChoicesError] = useState<LoadError | null>(null);
  const [choicesLoading, setChoicesLoading] = useState(false);
  const choicesSeq = useRef(0);
  const loadChoices = useCallback(async () => {
    const seq = ++choicesSeq.current;
    setChoicesLoading(true);
    const result = await listComponentChoices();
    if (seq !== choicesSeq.current) return;
    setChoicesLoading(false);
    if (result.unauthorized) return UNAUTHORIZED();
    setChoicesError(result.error);
    setComponentChoices(result.items);
  }, []);
  useEffect(() => {
    if (open && isBundle && canWrite) void loadChoices();
    return () => { choicesSeq.current += 1; };
  }, [open, isBundle, canWrite, loadChoices]);

  // Items eligible to add as a component: active, not a bundle, not this item.
  const eligible = useMemo(
    () => componentChoices.filter((i) => i.isActive && !i.isBundle && i.id !== effectiveId),
    [componentChoices, effectiveId],
  );

  const itemName = useCallback(
    (id: string) => componentNames[id] ?? componentChoices.find((i) => i.id === id)?.name ?? t('catalogItemEditorDrawer.unknownItem'),
    [componentNames, componentChoices, t],
  );

  const addComponent = () => setComponents((cs) => [...cs, { componentItemId: '', quantity: '1', showOnInvoice: false }]);

  // ---- price book editing --------------------------------------------------
  const usedCurrencies = useMemo(() => new Set(priceRows.map((r) => r.currencyCode)), [priceRows]);
  // Currency choices: the curated list, plus the partner's own code should it
  // ever be off-list (currencyOptions never drops a stored code).
  const allCurrencyOptions = useMemo(() => currencyOptions(partnerCurrency ?? ''), [partnerCurrency]);
  const addableCurrencies = useMemo(
    () => allCurrencyOptions.filter((code) => !usedCurrencies.has(code)),
    [allCurrencyOptions, usedCurrencies],
  );
  const addPriceRow = (currencyCode: string) => {
    if (!currencyCode || usedCurrencies.has(currencyCode)) return;
    setPriceRows((rows) => [...rows, { currencyCode, unitPrice: '' }]);
  };
  const removePriceRow = (currencyCode: string) =>
    setPriceRows((rows) => rows.filter((r) => r.currencyCode !== currencyCode));
  const patchPriceRow = (idx: number, patch: Partial<PriceDraft>) =>
    setPriceRows((rows) => rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  const removeComponent = (idx: number) => setComponents((cs) => cs.filter((_, i) => i !== idx));
  const patchComponent = (idx: number, patch: Partial<ComponentDraft>) =>
    setComponents((cs) => cs.map((c, i) => (i === idx ? { ...c, ...patch } : c)));

  // ---- per-org price overrides (#1368) ------------------------------------
  const orgNameFor = useCallback(
    (orgId: string) => organizations.find((o) => o.id === orgId)?.name ?? orgId,
    [organizations],
  );
  const overriddenOrgIds = useMemo(() => new Set(overrides.map((o) => o.orgId)), [overrides]);
  const orgsWithoutOverride = useMemo(
    () => organizations.filter((o) => !overriddenOrgIds.has(o.id)),
    [organizations, overriddenOrgIds],
  );
  // Org pricing only applies to a persisted, non-bundle item (a bundle's price
  // derives from its components), for a partner-scope user who can write.
  const showOrgPricing = !!effectiveId && !isBundle && isPartnerScope && canWrite;

  // Picking an org defaults the override currency to that org's currency
  // (organizations.currency_code), falling back to the partner's.
  const pickOverrideOrg = (orgId: string) => {
    setNewOverrideOrgId(orgId);
    const org = organizations.find((o) => o.id === orgId);
    setNewOverrideCurrency(orgCurrencyOf(org) ?? partnerCurrency ?? '');
  };

  const addOverride = useCallback(async () => {
    if (overrideBusy || !effectiveId) return;
    if (!newOverrideOrgId) { showToast({ message: t('catalogItemEditorDrawer.pickAnOrganization'), type: 'error' }); return; }
    const price = Number(newOverridePrice);
    if (newOverridePrice.trim() === '' || !Number.isFinite(price) || price < 0) {
      showToast({ message: t('catalogItemEditorDrawer.enterAValidOverridePrice'), type: 'error' });
      return;
    }
    setOverrideBusy(true);
    try {
      const saved = await runAction<{ data: OrgPriceOverride }>({
        request: () => setOrgPriceOverride(effectiveId, newOverrideOrgId, price, newOverrideCurrency || undefined),
        errorFallback: t('catalogItemEditorDrawer.couldNotSetTheOverrideRetry'),
        successMessage: t('catalogItemEditorDrawer.overrideSaved'),
        onUnauthorized: UNAUTHORIZED,
      });
      setOverrides((cur) => [...cur.filter((o) => o.orgId !== newOverrideOrgId), saved.data]);
      setNewOverrideOrgId('');
      setNewOverridePrice('');
      setNewOverrideCurrency('');
    } catch (err) {
      handleActionError(err, t('catalogItemEditorDrawer.couldNotSetTheOverrideRetry'));
    } finally {
      setOverrideBusy(false);
    }
  }, [overrideBusy, effectiveId, newOverrideOrgId, newOverridePrice, newOverrideCurrency]);

  const deleteOverride = useCallback(async (orgId: string) => {
    if (overrideBusy || !effectiveId) return;
    setOverrideBusy(true);
    try {
      await runAction({
        request: () => removeOrgPriceOverride(effectiveId, orgId),
        errorFallback: t('catalogItemEditorDrawer.couldNotRemoveTheOverrideRetry'),
        successMessage: t('catalogItemEditorDrawer.overrideRemoved'),
        onUnauthorized: UNAUTHORIZED,
      });
      setOverrides((cur) => cur.filter((o) => o.orgId !== orgId));
    } catch (err) {
      handleActionError(err, t('catalogItemEditorDrawer.couldNotRemoveTheOverrideRetry'));
    } finally {
      setOverrideBusy(false);
    }
  }, [overrideBusy, effectiveId]);

  // ---- product image (#5) --------------------------------------------------
  const uploadImage = useCallback(async (file: File) => {
    if (!effectiveId || imageBusy) return;
    setImageBusy(true);
    try {
      await runAction({
        request: () => uploadCatalogItemImage(effectiveId, file),
        errorFallback: t('catalogItemEditorDrawer.couldNotUploadTheImageRetry'),
        successMessage: t('catalogItemEditorDrawer.imageUploaded'),
        onUnauthorized: UNAUTHORIZED,
      });
      setImageVersion((v) => v + 1);
    } catch (err) {
      handleActionError(err, t('catalogItemEditorDrawer.couldNotUploadTheImageRetry'));
    } finally {
      setImageBusy(false);
      if (imageInputRef.current) imageInputRef.current.value = '';
    }
  }, [effectiveId, imageBusy]);

  const importFromUrl = useCallback(async () => {
    if (!effectiveId || imageBusy) return;
    const url = imageUrl.trim();
    if (!url) { showToast({ message: t('catalogItemEditorDrawer.enterAnImageURL'), type: 'error' }); return; }
    setImageBusy(true);
    try {
      await runAction({
        request: () => importCatalogItemImageFromUrl(effectiveId, url),
        errorFallback: t('catalogItemEditorDrawer.couldNotImportTheImageFromThatURLRetry'),
        successMessage: t('catalogItemEditorDrawer.imageImported'),
        onUnauthorized: UNAUTHORIZED,
      });
      setImageVersion((v) => v + 1);
      setImageUrl('');
    } catch (err) {
      handleActionError(err, t('catalogItemEditorDrawer.couldNotImportTheImageFromThatURLRetry'));
    } finally {
      setImageBusy(false);
    }
  }, [effectiveId, imageBusy, imageUrl]);

  const removeImage = useCallback(async () => {
    if (!effectiveId || imageBusy) return;
    setImageBusy(true);
    try {
      await runAction({
        request: () => deleteCatalogItemImageRequest(effectiveId),
        errorFallback: t('catalogItemEditorDrawer.couldNotRemoveTheImageRetry'),
        successMessage: t('catalogItemEditorDrawer.imageRemoved'),
        onUnauthorized: UNAUTHORIZED,
      });
      setImageVersion((v) => v + 1);
    } catch (err) {
      handleActionError(err, t('catalogItemEditorDrawer.couldNotRemoveTheImageRetry'));
    } finally {
      setImageBusy(false);
    }
  }, [effectiveId, imageBusy]);

  // ---- save ----------------------------------------------------------------
  const priceRowValid = (r: PriceDraft) => {
    const n = Number(r.unitPrice);
    return !!r.currencyCode && r.unitPrice.trim() !== '' && Number.isFinite(n) && n >= 0;
  };
  // At least one priced currency (PRICE_REQUIRED server-side), every row valid.
  const pricesValid = priceRows.length > 0 && priceRows.every(priceRowValid);
  const partnerPrice = partnerCurrency
    ? priceRows.find((r) => r.currencyCode === partnerCurrency)?.unitPrice ?? null
    : null;
  const marginPreview = computeMargin(partnerPrice, costBasis, partnerCurrency, costCurrency);
  const costCurrencyMismatch = costBasis.trim() !== '' && !!costCurrency && !!partnerCurrency && costCurrency !== partnerCurrency;
  // Block saving a bundle whose components never loaded — an empty save would
  // wipe the real components (#1944). Also block until the partner currency is
  // known: the price-book default row and the cost currency depend on it.
  const canSave = !saving && name.trim() !== '' && pricesValid && !!partnerCurrency && !(isBundle && (detailLoadFailed || detailLoading));

  const save = useCallback(() => {
    if (saving) return;
    if (!name.trim()) { showToast({ message: t('catalogItemEditorDrawer.enterAnItemName'), type: 'error' }); return; }
    if (!partnerCurrency) { showToast({ message: t('catalogItemEditorDrawer.partnerCurrencyUnavailable'), type: 'error' }); return; }
    if (priceRows.length === 0) { showToast({ message: t('catalogItemEditorDrawer.noPricesYet'), type: 'error' }); return; }
    if (!pricesValid) { showToast({ message: t('catalogItemEditorDrawer.enterAValidUnitPrice'), type: 'error' }); return; }
    // If the detail load failed, our `components` state is unknown — not empty.
    // Saving a bundle would overwrite its real components with this stale/empty
    // set, wiping the bundle (#1944). Block until the user reopens and reloads.
    if (isBundle && (detailLoadFailed || detailLoading)) {
      showToast({
        message: t('catalogItemEditorDrawer.thisBundleSComponentsCouldNotBeLoadedReopenTheItemToRetr'),
        type: 'error',
      });
      return;
    }

    const comps = isBundle ? components : [];
    for (const c of comps) {
      if (!c.componentItemId) { showToast({ message: t('catalogItemEditorDrawer.pickAnItemForEveryBundleComponent'), type: 'error' }); return; }
      const q = Number(c.quantity);
      if (c.quantity.trim() === '' || !Number.isFinite(q) || q <= 0) {
        showToast({ message: t('catalogItemEditorDrawer.componentQuantityMustBeGreaterThan0'), type: 'error' });
        return;
      }
    }

    // Bounded by the shared validator (int 1-120); check here so a typo is a toast rather
    // than a 400 after the price rows have already been diffed.
    const term = commitmentTermMonths.trim();
    if (billingType === 'recurring' && term !== '') {
      const months = Number(term);
      if (!Number.isInteger(months) || months < 1 || months > 120) {
        showToast({ message: t('catalogItemEditorDrawer.commitmentTermRange'), type: 'error' });
        return;
      }
    }

    const prices = priceRows.map((r) => ({ currencyCode: r.currencyCode, unitPrice: Number(r.unitPrice) }));
    const body = {
      itemType,
      billingType,
      // Cleared for a one-time item so switching type cannot leave a stale frequency behind.
      billingFrequency: billingType === 'recurring' ? billingFrequency : null,
      commitmentTermMonths: billingType === 'recurring' && term !== '' ? Number(term) : null,
      name: name.trim(),
      description: description.trim() || null,
      sku: sku.trim() || null,
      costBasis: costBasis.trim() ? Number(costBasis) : null,
      costCurrency: costCurrency || partnerCurrency,
      isBundle,
      ...(taxable !== baseTaxable ? { taxable } : {}),
      // Persist AI provenance only for auto-filled new items (enrichment resets
      // to null when the drawer opens for an existing item). A bundle-retry PATCH
      // may still carry it, which is fine — the item was just created this session.
      ...(enrichment ? { attributes: { enrichment } } : {}),
    };

    const send = async () => {
      setSaving(true);
      let moreSaved = false;
      const targetId = effectiveId;
      const pressedAt = Date.now();
      /** The item is stored now, whatever becomes of its prices and components. */
      const noteStored = (id: string) => {
        // Remember the id so a component-step retry edits rather than re-creates.
        if (!editId) setCommittedId(id);
        setBaseTaxable(taxable);
        itemSaved.current = true;
        clearLostItem();
        onSaved();
      };
      /** Its components go in a request of their own, which was never sent. */
      const sayBundle = (bundle: string) => showToast({ type: 'warning', message: t('catalogItemEditorDrawer.lostBundleFound', { name: bundle }) });
      /** A create carries its whole price book. */
      const notePrices = () => setBasePrices(prices.map((p) => ({ currencyCode: p.currencyCode, unitPrice: p.unitPrice.toFixed(2) })));
      try {
        // Create carries the whole price book in the POST (no deprecated
        // unitPrice); edit PATCHes the non-price fields and diffs the rows below.
        const saved = await runAction<{ data: CatalogItem }>({
          request: () => (targetId ? updateCatalogItem(targetId, body) : createCatalogItem({ ...body, prices })),
          errorFallback: targetId
            ? t('catalogItemEditorDrawer.updateFailedRetry')
            : t('catalogItemEditorDrawer.itemCreationFailedRetry'),
          onUnauthorized: UNAUTHORIZED,
          ...(targetId ? {} : {
            suppressErrorToast: isUnknownOutcome,
            parseSuccess: (data) => requireApiAnswer(data) as { data: CatalogItem },
          }),
        }).catch((err: unknown) => {
          if (targetId || !isLostAnswer(err)) throw err;
          beginLostItem(async () => {
            const made = await findMade<CatalogItem>({
              pressedAt,
              read: (page, limit) => listCatalog({ search: body.name.slice(0, MAX_SEARCH), limit, page }),
              // The next save of a bundle edits this row: it must not be the one of a colleague.
              fits: (row) => row.name === body.name
                && holds(row, { description: body.description })
                && (row.sku ?? null) === body.sku
                && row.itemType === body.itemType
                && row.isBundle === body.isBundle
                && row.billingType === body.billingType
                && (row.billingFrequency ?? null) === body.billingFrequency
                && (row.commitmentTermMonths ?? null) === body.commitmentTermMonths
                && samePriceBook(row.prices, prices),
            });
            return made && {
              name: made.name,
              // The drawer edits it from here on, as after an answer whose components failed.
              keep: () => { noteStored(made.id); notePrices(); if (isBundle) sayBundle(made.name); },
              changes: () => true,
              close: () => { if (!isBundle) showToast({ type: 'success', message: t('common:lostAnswer.found', { name: made.name }) }); onClose(); },
              done: () => {
                noteStored(made.id);
                notePrices();
                if (isBundle) {
                  sayBundle(made.name);
                  return;
                }
                showToast({ type: 'success', message: t('common:lostAnswer.found', { name: made.name }) });
                onClose();
              },
            };
          }, () => {
            showToast({ type: 'warning', message: t('common:lostAnswer.closed', { name: body.name }) });
            onSaved();
          });
          return null;
        });
        if (!saved) return;
        const savedId = saved.data.id;
        noteStored(savedId);

        if (targetId) {
          // Upserts first, removals last, so the item never transiently loses its
          // only row. Each success is folded into basePrices so a retry after a
          // partial failure only replays what is still pending.
          const baseByCode = new Map(basePrices.map((p) => [p.currencyCode, p.unitPrice]));
          for (const row of prices) {
            const prev = baseByCode.get(row.currencyCode);
            if (prev !== undefined && Number(prev) === row.unitPrice) continue;
            await runAction({
              request: () => setItemPrice(savedId, row.currencyCode, row.unitPrice),
              errorFallback: t('catalogItemEditorDrawer.priceCouldNotBeSavedRetry', { currency: row.currencyCode }),
              onUnauthorized: UNAUTHORIZED,
            });
            moreSaved = true;
            setBasePrices((cur) => [
              ...cur.filter((p) => p.currencyCode !== row.currencyCode),
              { currencyCode: row.currencyCode, unitPrice: row.unitPrice.toFixed(2) },
            ]);
          }
          const keep = new Set(prices.map((p) => p.currencyCode));
          for (const base of basePrices) {
            if (keep.has(base.currencyCode)) continue;
            await runAction({
              request: () => removeItemPrice(savedId, base.currencyCode),
              errorFallback: t('catalogItemEditorDrawer.priceCouldNotBeRemovedRetry', { currency: base.currencyCode }),
              onUnauthorized: UNAUTHORIZED,
            });
            moreSaved = true;
            setBasePrices((cur) => cur.filter((p) => p.currencyCode !== base.currencyCode));
          }
        } else {
          notePrices();
        }

        if (isBundle) {
          await runAction({
            request: () => setBundleComponents(savedId, comps.map((c) => ({
              componentItemId: c.componentItemId,
              quantity: Number(c.quantity),
              showOnInvoice: c.showOnInvoice,
            }))),
            errorFallback: t('catalogItemEditorDrawer.bundleComponentsCouldNotBeSavedRetry'),
            friendly: (code) => (BUNDLE_REFUSED[code] ? t(/* i18n-dynamic */ BUNDLE_REFUSED[code]) : undefined),
            onUnauthorized: UNAUTHORIZED,
          });
          moreSaved = true;
        }

        showToast({
          message: editId
            ? t('catalogItemEditorDrawer.itemUpdated')
            : t('catalogItemEditorDrawer.itemCreated', { name: body.name }),
          type: 'success'
        });
        if (moreSaved) onSaved();
        onClose();
      } catch (err) {
        handleActionError(err, t('catalogItemEditorDrawer.saveFailedRetry'));
      } finally {
        setSaving(false);
      }
    };
    void pressItem(send);
  }, [saving, name, description, pricesValid, priceRows, basePrices, partnerCurrency, isBundle, taxable, baseTaxable, detailLoadFailed, components, itemType, billingType, billingFrequency, commitmentTermMonths, sku, costBasis, costCurrency, enrichment, effectiveId, editId, onSaved, onClose, clearLostItem, beginLostItem, pressItem]);

  // Auto-fill a NEW item from the web: fill the fields this form actually edits
  // (name + type) and stash provenance. Price is never auto-set — the button shows
  // a guidance hint and the user enters the real price. The AI's acquisition-cost
  // estimate pre-fills an EMPTY cost basis (internal field, feeds the margin
  // preview) but never overwrites one the user already typed.
  const applyEnrichment = useCallback((result: EnrichResult) => {
    setName(result.draft.name);
    if (result.draft.description) setDescription(result.draft.description);
    setItemType(result.draft.itemType);
    if (result.estimatedCost != null) {
      setCostBasis((cur) => (cur.trim() === '' ? result.estimatedCost!.toFixed(2) : cur));
    }
    setEnrichment(result.provenance);
  }, []);

  if (!open) return null;

  const fieldCls = 'w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring';

  return (
    <>
      <Drawer
        open
        onClose={requestClose}
        title={editId ? t('catalogItemEditorDrawer.editItem') : t('catalogItemEditorDrawer.newItem')}
        dataTestId="catalog-item-editor"
        closeDisabled={saving}
      >
        {/* Body (scrolls) */}
        <StateRegion className="flex-1 space-y-4 overflow-y-auto px-5 py-5" label={t('catalogItemEditorDrawer.itemDetails')}>
          <LostAnswerFields
            lost={lostItem}
            content={() => [itemType, billingType, billingFrequency, commitmentTermMonths, name, description, sku, priceRows, costBasis, costCurrency, taxable, isBundle, components]}
            noticeId="catalog-form-lost" className="space-y-4">
          {detailLoadFailed && item && (
            <ErrorState
              title={t('catalogItemEditorDrawer.detailNotRead')}
              message={detailError?.message}
              onRetry={!detailError || detailError.retryable ? () => void loadDetail(item.id) : undefined}
              busy={detailLoading}
              testId="catalog-detail-error"
            />
          )}
          {/* AI auto-fill — new items only */}
          {!editId && canWrite && (
            <div className="rounded-md border border-dashed p-3" data-testid="catalog-form-enrich">
              <p className="mb-2 text-xs font-medium text-muted-foreground">{t('catalogItemEditorDrawer.autoFillANewItemFromTheWeb')}</p>
              <CatalogEnrichButton idSuffix="drawer" hint={itemType} onApply={applyEnrichment} />
            </div>
          )}
          {/* Type — segmented */}
          <div>
            <span className="mb-1.5 block text-xs font-medium text-muted-foreground">{t('catalogItemEditorDrawer.type')}</span>
            <div className="grid grid-cols-3 gap-1 rounded-md border bg-muted/40 p-1" role="group" aria-label={t('catalogItemEditorDrawer.itemType')}>
              {CATALOG_TYPE_ORDER.map((catalogType) => (
                <button
                  key={catalogType}
                  type="button"
                  onClick={() => setItemType(catalogType)}
                  aria-pressed={itemType === catalogType}
                  className={`rounded px-2 py-1.5 text-sm font-medium transition ${
                    itemType === catalogType ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
                  }`}
                  data-testid={`catalog-form-type-${catalogType}`}
                >
                  {t(/* i18n-dynamic */ `catalogItemsTab.typeLabel.${catalogType}`)}
                </button>
              ))}
            </div>
          </div>

          {/* Billing — type, and for a recurring item its frequency and commitment term (#8339) */}
          <div className="space-y-2" data-testid="catalog-form-billing">
            <span className="mb-1.5 block text-xs font-medium text-muted-foreground">{t('catalogItemEditorDrawer.billing')}</span>
            <div className="grid grid-cols-2 gap-1 rounded-md border bg-muted/40 p-1" role="group" aria-label={t('catalogItemEditorDrawer.billing')}>
              {catalogBillingTypeSchema.options.map((bt) => (
                <button
                  key={bt}
                  type="button"
                  onClick={() => setBillingType(bt)}
                  aria-pressed={billingType === bt}
                  className={`rounded px-2 py-1.5 text-sm font-medium transition ${
                    billingType === bt ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
                  }`}
                  data-testid={`catalog-form-billing-${bt}`}
                >
                  {billingTypeLabels[bt]}
                </button>
              ))}
            </div>
            {billingType === 'recurring' && (
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-muted-foreground" htmlFor="catalog-form-billing-frequency">
                    {t('catalogItemEditorDrawer.billingFrequency')}
                  </label>
                  <select
                    id="catalog-form-billing-frequency"
                    value={billingFrequency}
                    onChange={(e) => setBillingFrequency(e.target.value as CatalogBillingFrequency)}
                    className={fieldCls}
                    data-testid="catalog-form-billing-frequency"
                  >
                    {catalogBillingFrequencySchema.options.map((f) => (
                      <option key={f} value={f}>{billingFrequencyLabels[f]}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-muted-foreground" htmlFor="catalog-form-commitment-term">
                    {t('catalogItemEditorDrawer.commitmentTerm')}
                  </label>
                  <input
                    id="catalog-form-commitment-term"
                    type="number"
                    min={1}
                    max={120}
                    value={commitmentTermMonths}
                    onChange={(e) => setCommitmentTermMonths(e.target.value)}
                    className={fieldCls}
                    placeholder={t('catalogItemEditorDrawer.commitmentTermPlaceholder')}
                    data-testid="catalog-form-commitment-term"
                  />
                </div>
              </div>
            )}
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-muted-foreground" htmlFor="catalog-form-name-input">{t('catalogItemEditorDrawer.name')}</label>
            <input
              id="catalog-form-name-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className={fieldCls}
              placeholder={t('catalogItemEditorDrawer.eGManagedWorkstation')}
              data-testid="catalog-form-name"
            />
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-muted-foreground" htmlFor="catalog-form-description-input">{t('catalogItemEditorDrawer.description')}<span className="font-normal opacity-70">{t('catalogItemEditorDrawer.optional')}</span></label>
            <textarea
              id="catalog-form-description-input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={3}
              className={`${fieldCls} resize-y`}
              placeholder={t('catalogItemEditorDrawer.customerFacingDetailsShownOnQuotesAndInvoices')}
              data-testid="catalog-form-description"
            />
            {canWrite && (name.trim() || description.trim()) && (
              <div className="mt-2 flex items-center gap-2">
                <PolishButton
                  idSuffix="catalog"
                  getText={() => ({ name, description })}
                  onApply={(r) => {
                    if (r.name !== null) setName(r.name);
                    if (r.description !== null) setDescription(r.description);
                  }}
                />
                <span className="text-xs text-muted-foreground">{t('catalogItemEditorDrawer.cleansUpWordingAmpFormattingYourNumbersAmpSpecsStayYouRe')}</span>
              </div>
            )}
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-muted-foreground" htmlFor="catalog-form-sku-input">{t('catalogItemEditorDrawer.sKU')}<span className="font-normal opacity-70">{t('catalogItemEditorDrawer.optional')}</span></label>
            <input
              id="catalog-form-sku-input"
              value={sku}
              onChange={(e) => setSku(e.target.value)}
              className={`${fieldCls} font-mono`}
              placeholder={t('catalogItemEditorDrawer.sKU001')}
              data-testid="catalog-form-sku"
            />
          </div>

          {/* Price book — one sell price per currency; a missing currency is a
              gap the server reports (NO_PRICE_FOR_CURRENCY), never a conversion. */}
          <div className="space-y-2 rounded-md border p-3" data-testid="catalog-form-price-book">
            <span className="text-xs font-medium text-muted-foreground">{t('catalogItemEditorDrawer.priceBook')}</span>
            {partnerCurrency == null ? (
              partnerCurrencyFailed ? (
                <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive" data-testid="catalog-form-price-book-error">
                  {t('catalogItemEditorDrawer.partnerCurrencyUnavailable')}{' '}
                  <button type="button" onClick={retryPartnerCurrency} className="underline hover:text-foreground">{t('catalogItemEditorDrawer.retry')}</button>
                </p>
              ) : (
                <p className="py-2 text-center text-xs text-muted-foreground" data-testid="catalog-form-price-book-loading">
                  {t('catalogItemEditorDrawer.loadingPartnerCurrency')}</p>
              )
            ) : (
              <>
                {priceRows.length === 0 ? (
                  <p className="py-2 text-center text-xs text-muted-foreground" data-testid="catalog-form-price-book-empty">
                    {t('catalogItemEditorDrawer.noPricesYet')}</p>
                ) : (
                  <ul className="space-y-1.5">
                    {priceRows.map((r, idx) => (
                      <li key={r.currencyCode} className="flex items-center gap-2" data-testid={`catalog-form-price-row-${r.currencyCode}`}>
                        <select
                          value={r.currencyCode}
                          onChange={(e) => patchPriceRow(idx, { currencyCode: e.target.value })}
                          aria-label={t('catalogItemEditorDrawer.priceCurrency')}
                          className="h-9 w-40 rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                          data-testid={`catalog-form-price-currency-${idx}`}
                        >
                          {allCurrencyOptions
                            .filter((code) => code === r.currencyCode || !usedCurrencies.has(code))
                            .map((code) => (
                              <option key={code} value={code}>{currencyLabel(code, i18n.language)}</option>
                            ))}
                        </select>
                        <input
                          value={r.unitPrice}
                          onChange={(e) => patchPriceRow(idx, { unitPrice: e.target.value })}
                          inputMode="decimal"
                          aria-label={t('catalogItemEditorDrawer.unitPriceIn', { currency: r.currencyCode })}
                          className={`${fieldCls} flex-1 text-right tabular-nums`}
                          placeholder="0.00"
                          data-testid={`catalog-form-price-${idx}`}
                        />
                        {canWrite && (
                          <button
                            type="button"
                            onClick={() => removePriceRow(r.currencyCode)}
                            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-destructive"
                            aria-label={t('catalogItemEditorDrawer.removePrice', { currency: r.currencyCode })}
                            data-testid={`catalog-form-price-remove-${r.currencyCode}`}
                          >
                            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M3 6h18M8 6V4h8v2m-9 0v14a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {canWrite && addableCurrencies.length > 0 && (
                  <select
                    value=""
                    onChange={(e) => addPriceRow(e.target.value)}
                    aria-label={t('catalogItemEditorDrawer.addCurrencyPrice')}
                    className="h-9 w-full rounded-md border bg-background px-2 text-sm text-muted-foreground focus:outline-hidden focus:ring-2 focus:ring-ring"
                    data-testid="catalog-form-price-add"
                  >
                    <option value="">{t('catalogItemEditorDrawer.addCurrencyPrice')}</option>
                    {addableCurrencies.map((code) => (
                      <option key={code} value={code}>{currencyLabel(code, i18n.language)}</option>
                    ))}
                  </select>
                )}
              </>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-muted-foreground" htmlFor="catalog-form-cost-input">{t('catalogItemEditorDrawer.costBasis')}<span className="font-normal opacity-70">{t('catalogItemEditorDrawer.optional')}</span></label>
              <input
                id="catalog-form-cost-input"
                value={costBasis}
                onChange={(e) => setCostBasis(e.target.value)}
                inputMode="decimal"
                className={`${fieldCls} text-right tabular-nums`}
                placeholder="0.00"
                data-testid="catalog-form-cost"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-muted-foreground" htmlFor="catalog-form-cost-currency-input">{t('catalogItemEditorDrawer.costCurrency')}</label>
              <select
                id="catalog-form-cost-currency-input"
                value={costCurrency}
                onChange={(e) => setCostCurrency(e.target.value)}
                disabled={partnerCurrency == null && !costCurrency}
                className={`${fieldCls} disabled:opacity-50`}
                data-testid="catalog-form-cost-currency"
              >
                {!costCurrency && <option value="">{t('catalogItemEditorDrawer.loadingPartnerCurrency')}</option>}
                {currencyOptions(costCurrency || partnerCurrency || '').map((code) => (
                  <option key={code} value={code}>{currencyLabel(code, i18n.language)}</option>
                ))}
              </select>
            </div>
          </div>

          {/* Live margin preview — partner-currency price vs cost, only when the
              cost is in that same currency (never computed across currencies). */}
          <div className="flex items-center justify-between gap-3 rounded-md border bg-muted/30 px-3 py-2 text-sm" data-testid="catalog-form-margin">
            <span className="text-muted-foreground">{t('catalogItemEditorDrawer.margin')}</span>
            <span className={`text-right font-medium tabular-nums ${marginTone(marginPreview)}`}>
              {marginPreview != null
                ? formatMargin(marginPreview)
                : costCurrencyMismatch
                  ? t('catalogItemEditorDrawer.marginUnavailableCostIn', { currency: costCurrency })
                  : costBasis.trim() === ''
                    ? t('catalogItemEditorDrawer.addACostBasisToSeeMargin')
                    : '—'}
            </span>
          </div>

          <label className="flex items-center gap-2.5 rounded-md border px-3 py-2.5 text-sm">
            <input
              type="checkbox"
              checked={taxable}
              onChange={(e) => {
                taxableTouched.current = true;
                setTaxable(e.target.checked);
              }}
              aria-describedby="catalog-form-taxable-hint"
              className="h-4 w-4"
              data-testid="catalog-form-taxable"
            />
            <span>
              <span className="font-medium">{t('catalogItemEditorDrawer.taxable')}</span>
              <span
                id="catalog-form-taxable-hint"
                className="block text-xs text-muted-foreground"
                data-testid="catalog-form-taxable-hint"
              >
                {isBundle ? t('catalogItemEditorDrawer.taxableBundleHint') : t('catalogItemEditorDrawer.taxableHint')}
              </span>
            </span>
          </label>

          {/* Product image (#5) — manual upload, shown on quotes */}
          {canWrite && (
            <div className="space-y-2 rounded-md border p-3" data-testid="catalog-form-image">
              <span className="text-xs font-medium text-muted-foreground">{t('catalogItemEditorDrawer.productImage')}</span>
              {effectiveId ? (
                <>
                  <p className="text-xs text-muted-foreground">{t('catalogItemEditorDrawer.savedAtOnce')}</p>
                  <CatalogImagePreview itemId={effectiveId} version={imageVersion} />
                  <div className="flex items-center gap-2">
                    <input
                      ref={imageInputRef}
                      type="file"
                      accept="image/png,image/jpeg"
                      aria-label={t('catalogItemEditorDrawer.productImage')}
                      disabled={imageBusy}
                      onChange={(e) => { const f = e.target.files?.[0]; if (f) void uploadImage(f); }}
                      className="block w-full text-xs file:mr-2 file:rounded-md file:border file:bg-muted file:px-2 file:py-1 file:text-xs file:font-medium disabled:opacity-50"
                      data-testid="catalog-form-image-input"
                    />
                    <button
                      type="button"
                      onClick={() => void removeImage()}
                      disabled={imageBusy}
                      className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                      data-testid="catalog-form-image-remove"
                    >
                      {t('catalogItemEditorDrawer.remove')}</button>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="url"
                      value={imageUrl}
                      onChange={(e) => setImageUrl(e.target.value)}
                      disabled={imageBusy}
                      aria-label={t('catalogItemEditorDrawer.productImageUrl')}
                      placeholder={t('catalogItemEditorDrawer.httpsExampleComProductPng')}
                      className={`${fieldCls} text-xs disabled:opacity-50`}
                      data-testid="catalog-form-image-url"
                    />
                    <button
                      type="button"
                      onClick={() => void importFromUrl()}
                      disabled={imageBusy || imageUrl.trim() === ''}
                      className="shrink-0 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                      data-testid="catalog-form-image-url-btn"
                    >
                      {t('catalogItemEditorDrawer.importFromURL')}</button>
                  </div>
                  <p className="chart-legend-xs text-muted-foreground">{t('catalogItemEditorDrawer.pNGJPEGOrWebPUpTo5MB')}</p>
                </>
              ) : (
                <p className="text-xs text-muted-foreground" data-testid="catalog-form-image-hint">
                  {t('catalogItemEditorDrawer.saveTheItemFirstThenAddAProductImage')}</p>
              )}
            </div>
          )}

          {/* Bundle toggle */}
          <label className="flex items-center gap-2.5 rounded-md border px-3 py-2.5 text-sm">
            <input
              type="checkbox"
              checked={isBundle}
              onChange={(e) => setIsBundle(e.target.checked)}
              className="h-4 w-4"
              data-testid="catalog-form-bundle"
            />
            <span>
              <span className="font-medium">{t('catalogItemEditorDrawer.thisItemIsABundle')}</span>
              <span className="block text-xs text-muted-foreground">{t('catalogItemEditorDrawer.groupsOtherCatalogItemsSoldTogether')}</span>
            </span>
          </label>

          {/* Bundle component builder */}
          {isBundle && (
            <div className="space-y-2 rounded-md border p-3" data-testid="catalog-bundle-builder">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-muted-foreground">{t('catalogItemEditorDrawer.itemsIncludedInThisBundle')}</span>
                {canWrite && !detailLoading && !detailLoadFailed && (
                  <button
                    type="button"
                    onClick={addComponent}
                    className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
                    data-testid="catalog-bundle-add"
                  >
                    {t('catalogItemEditorDrawer.addComponent')}</button>
                )}
              </div>

              {choicesError && (
                <ErrorState
                  size="sm"
                  title={t('catalogItemEditorDrawer.choicesNotRead')}
                  message={choicesError.message}
                  onRetry={choicesError.retryable ? () => void loadChoices() : undefined}
                  busy={choicesLoading}
                  testId="catalog-bundle-choices-error"
                />
              )}

              {detailLoading ? (
                <p className="py-2 text-center text-xs text-muted-foreground">{t('catalogItemEditorDrawer.loadingComponents')}</p>
              ) : detailLoadFailed ? (
                <p
                  className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-center text-xs text-destructive"
                  data-testid="catalog-bundle-load-error"
                >
                  {t('catalogItemEditorDrawer.couldNotLoadThisBundleSComponentsReopenTheItemToRetrySav')}</p>
              ) : components.length === 0 ? (
                <p className="py-2 text-center text-xs text-muted-foreground" data-testid="catalog-bundle-empty">
                  {t('catalogItemEditorDrawer.noComponentsYetAddTheItemsThisBundleIncludes')}</p>
              ) : (
                <ul className="space-y-2">
                  {components.map((c, idx) => {
                    // Options: eligible items not already chosen, plus this row's own choice.
                    const opts = eligible.filter((e) => !selectedIds.has(e.id) || e.id === c.componentItemId);
                    const rowNumber = t('catalogItemEditorDrawer.componentNumber', { number: idx + 1 });
                    const rowName = c.componentItemId ? itemName(c.componentItemId) : rowNumber;
                    return (
                      <li key={idx} className="space-y-1.5 rounded-md border bg-background p-2" data-testid={`catalog-bundle-row-${idx}`}>
                        <div className="flex items-center gap-2">
                          <select
                            value={c.componentItemId}
                            onChange={(e) => patchComponent(idx, { componentItemId: e.target.value })}
                            aria-label={rowNumber}
                            className="h-9 min-w-0 flex-1 rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                            data-testid={`catalog-bundle-item-${idx}`}
                          >
                            <option value="">{t('catalogItemEditorDrawer.selectItem')}</option>
                            {c.componentItemId && !opts.some((o) => o.id === c.componentItemId) && (
                              <option value={c.componentItemId}>{itemName(c.componentItemId)}</option>
                            )}
                            {opts.map((o) => (
                              <option key={o.id} value={o.id}>{o.name}</option>
                            ))}
                          </select>
                          <input
                            value={c.quantity}
                            onChange={(e) => patchComponent(idx, { quantity: e.target.value })}
                            inputMode="decimal"
                            aria-label={t('catalogItemEditorDrawer.quantityOf', { item: rowName })}
                            className="h-9 w-16 rounded-md border bg-background px-2 text-right text-sm tabular-nums focus:outline-hidden focus:ring-2 focus:ring-ring"
                            data-testid={`catalog-bundle-qty-${idx}`}
                          />
                          {canWrite && (
                            <button
                              type="button"
                              onClick={() => removeComponent(idx)}
                              className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-destructive"
                              aria-label={t('catalogItemEditorDrawer.removeComponentNamed', { item: rowName })}
                              data-testid={`catalog-bundle-remove-${idx}`}
                            >
                              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                <path d="M3 6h18M8 6V4h8v2m-9 0v14a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6" strokeLinecap="round" strokeLinejoin="round" />
                              </svg>
                            </button>
                          )}
                        </div>
                        <label className="flex items-center gap-2 text-xs text-muted-foreground">
                          <input
                            type="checkbox"
                            checked={c.showOnInvoice}
                            onChange={(e) => patchComponent(idx, { showOnInvoice: e.target.checked })}
                            aria-label={t('catalogItemEditorDrawer.showThisLineOnTheInvoiceOf', { item: rowName })}
                            data-testid={`catalog-bundle-showoninvoice-${idx}`}
                          />
                          {t('catalogItemEditorDrawer.showThisLineOnTheInvoice')}</label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          {/* Per-organization price overrides (#1368) */}
          {showOrgPricing && (
            <div className="space-y-2 rounded-md border p-3" data-testid="catalog-org-pricing">
              <span className="text-xs font-medium text-muted-foreground">{t('catalogItemEditorDrawer.perOrganizationPricing')}</span>
              <p className="text-xs text-muted-foreground">
                {t('catalogItemEditorDrawer.overrideTheBaseUnitPriceForASpecificCustomerEveryoneElse')}{' '}
                {t('catalogItemEditorDrawer.savedAtOnce')}</p>

              {detailLoading ? (
                <LoadingState layout="block" rows={2} testId="catalog-org-pricing-loading" />
              ) : detailLoadFailed ? (
                <p className="py-2 text-center text-xs text-muted-foreground" data-testid="catalog-org-pricing-unknown">
                  {t('catalogItemEditorDrawer.orgPricesUnknown')}</p>
              ) : overrides.length === 0 ? (
                <p className="py-2 text-center text-xs text-muted-foreground" data-testid="catalog-org-pricing-empty">
                  {t('catalogItemEditorDrawer.noOverridesEveryOrganizationIsBilledTheBasePrice')}</p>
              ) : (
                <SortedList rows={overrides} testId="catalog-overrides" inAddress={false}
                  valueOf={{ organization: (o) => orgNameFor(o.orgId) }} labels={{ organization: t('common:labels.organization') }}>
                  {(shown) => (
                    <ul className="space-y-1.5">
                      {shown.map((o) => (
                        <li
                          key={o.orgId}
                          className="flex items-center gap-2 rounded-md border bg-background p-2 text-sm"
                          data-testid={`catalog-override-row-${o.orgId}`}
                        >
                          <span className="flex min-w-0 flex-1"><OrgName id={o.orgId} name={orgNameFor(o.orgId)} /></span>
                          <span className="tabular-nums" data-testid={`catalog-override-price-${o.orgId}`}>{formatMoney(o.unitPrice, o.currencyCode)}</span>
                          <button
                            type="button"
                            onClick={() => void deleteOverride(o.orgId)}
                            disabled={overrideBusy}
                            aria-label={t('catalogItemEditorDrawer.removeOverride', { organization: orgNameFor(o.orgId) })}
                            data-testid={`catalog-override-remove-${o.orgId}`}
                            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-destructive disabled:opacity-50"
                          >
                            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M3 6h18M8 6V4h8v2m-9 0v14a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </SortedList>
              )}

              {!detailLoading && !detailLoadFailed && (
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={newOverrideOrgId}
                  onChange={(e) => pickOverrideOrg(e.target.value)}
                  aria-label={t('catalogItemEditorDrawer.overrideOrganization')}
                  className="h-9 min-w-0 flex-1 basis-28 rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  data-testid="catalog-override-org"
                >
                  <option value="">{t('catalogItemEditorDrawer.selectOrganization')}</option>
                  {orgsWithoutOverride.map((o) => (
                    <option key={o.id} value={o.id}>{o.name}</option>
                  ))}
                </select>
                <select
                  value={newOverrideCurrency}
                  onChange={(e) => setNewOverrideCurrency(e.target.value)}
                  aria-label={t('catalogItemEditorDrawer.overrideCurrency')}
                  className="h-9 w-20 rounded-md border bg-background px-1 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  data-testid="catalog-override-currency"
                >
                  {!newOverrideCurrency && <option value="">—</option>}
                  {currencyOptions(newOverrideCurrency || partnerCurrency || '').map((code) => (
                    <option key={code} value={code}>{code}</option>
                  ))}
                </select>
                <input
                  value={newOverridePrice}
                  onChange={(e) => setNewOverridePrice(e.target.value)}
                  inputMode="decimal"
                  aria-label={t('catalogItemEditorDrawer.overridePrice')}
                  placeholder="0.00"
                  className="h-9 w-20 rounded-md border bg-background px-2 text-right text-sm tabular-nums focus:outline-hidden focus:ring-2 focus:ring-ring"
                  data-testid="catalog-override-price-input"
                />
                <button
                  type="button"
                  onClick={() => void addOverride()}
                  disabled={overrideBusy || !newOverrideOrgId}
                  className="rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
                  data-testid="catalog-override-add"
                >
                  {t('catalogItemEditorDrawer.set')}</button>
              </div>
              )}
              {organizations.length > 0 && orgsWithoutOverride.length === 0 && (
                <p className="text-center chart-legend-xs text-muted-foreground">{t('catalogItemEditorDrawer.allOrganizationsHaveAnOverride')}</p>
              )}
            </div>
          )}
          </LostAnswerFields>
        </StateRegion>

        {lostItem.state && (
          <div className="border-t px-5 pt-4">
            <LostAnswerNotice lost={lostItem} id="catalog-form-lost" testId="catalog-form-lost" />
          </div>
        )}
        {/* Footer (sticky) */}
        <div className="flex items-center justify-end gap-2 border-t px-5 py-4">
          <button
            type="button"
            onClick={requestClose}
            disabled={saving}
            className="rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50"
            data-testid="catalog-form-cancel"
          >
            {t('catalogItemEditorDrawer.cancel')}</button>
          {canWrite && (
            <button
              type="button"
              onClick={save}
              disabled={!canSave}
              {...heldBy(lostItem, 'catalog-form-lost')}
              className={`rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50 ${HELD_BUTTON}`}
              data-testid="catalog-form-save"
            >
              {saving ? t('catalogItemEditorDrawer.saving') : editId ? t('catalogItemEditorDrawer.saveChanges') : t('catalogItemEditorDrawer.createItem')}
            </button>
          )}
        </div>
      </Drawer>
      {discardDialog}
    </>
  );
}

// Product-image preview. GET /catalog/:id/image needs the Bearer auth header, so a
// bare <img src> would 401 — fetchWithAuth → blob → object URL (mirrors
// QuoteImagePreview). 404 means the item simply has no image yet. `version` bumps
// to refetch after an upload/remove.
function CatalogImagePreview({ itemId, version }: { itemId: string; version: number }) {
  const [url, setUrl] = useState<string>();
  const [state, setState] = useState<'loading' | 'none' | 'error' | 'ok'>('loading');

  useEffect(() => {
    let objectUrl: string | undefined;
    let cancelled = false;
    setState('loading');
    void (async () => {
      try {
        const res = await fetchWithAuth(catalogItemImagePath(itemId));
        if (res.status === 404) { if (!cancelled) setState('none'); return; }
        if (!res.ok) { if (!cancelled) setState('error'); return; }
        const blob = await res.blob();
        if (cancelled) return;
        objectUrl = window.URL.createObjectURL(blob);
        setUrl(objectUrl);
        setState('ok');
      } catch {
        if (!cancelled) setState('error');
      }
    })();
    return () => { cancelled = true; if (objectUrl) window.URL.revokeObjectURL(objectUrl); };
  }, [itemId, version]);

  if (state === 'loading') return <div className="h-32 w-full animate-pulse rounded border bg-muted" data-testid="catalog-image-loading" />;
  if (state === 'none') return <p className="rounded border border-dashed py-6 text-center text-xs text-muted-foreground" data-testid="catalog-image-empty">{i18n.t('settings:catalogItemEditorDrawer.noImageYet')}</p>;
  if (state === 'error' || !url) return <p className="text-xs text-muted-foreground">{i18n.t('settings:catalogItemEditorDrawer.imagePreviewUnavailable')}</p>;
  return <img src={url} alt={i18n.t('settings:catalogItemEditorDrawer.product')} className="max-h-40 rounded border" data-testid="catalog-image-preview" />;
}
