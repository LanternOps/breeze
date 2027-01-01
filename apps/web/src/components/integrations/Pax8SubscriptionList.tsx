import { useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useOpensRecords } from "@/hooks/useOpensRecords";
import { formatNumber } from "@/lib/i18n/format";
import { fetchWithAuth } from "../../stores/auth";
import { formatMoney } from "../billing/shared/format";
import { EntityLink } from "../shared/EntityLink";
import { SearchBox } from "../shared/filter/SearchBox";
import { ObjectList, type ListColumn, type ListSource, type ObjectAction } from "../shared/list";
import { MissingValue, loadErrorFromStatus } from "../shared/states";
import type { OrgOption } from "./Pax8CompanyList";

export interface Pax8Subscription {
  id: string;
  pax8SubscriptionId: string;
  pax8CompanyId: string | null;
  pax8CompanyName: string | null;
  orgId: string | null;
  productId: string | null;
  productName: string | null;
  vendorName: string | null;
  status: string | null;
  billingTerm: string | null;
  quantity: number | null;
  /** False: Pax8 did not report one, and `quantity` holds a 0 in its place. */
  quantityKnown?: boolean;
  unitPrice: string | null;
  unitCost: string | null;
  currencyCode: string | null;
  contractLineId: string | null;
  syncEnabled: boolean | null;
}

const DEFAULT_COLUMNS = ["product", "company", "organization", "quantity", "unitCost", "observation"];
const nameOf = (sub: Pax8Subscription) => sub.productName ?? sub.productId ?? sub.pax8SubscriptionId;

/** One page of the partner's subscriptions, whatever organization is selected. */
async function readPage(query: string, signal: AbortSignal): Promise<{ rows: Pax8Subscription[]; total: number }> {
  const res = await fetchWithAuth(`/pax8/subscriptions?${query}`, { skipOrgIdInjection: true, signal });
  const json = (await res.json().catch(() => null)) as { data?: Pax8Subscription[]; pagination?: { total?: number } } | null;
  if (!res.ok || !Array.isArray(json?.data)) throw loadErrorFromStatus(res.ok ? 500 : res.status, json);
  return { rows: json.data, total: json.pagination?.total ?? json.data.length };
}

interface Props {
  /** A change reads the rows on screen again. */
  refreshToken: number;
  organizations: readonly OrgOption[];
  /** Opens the choice of a contract line, for a first link or for another one. */
  onLink(sub: Pax8Subscription): void;
  onToggle(sub: Pax8Subscription): Promise<void>;
  onUnlink(sub: Pax8Subscription): Promise<void>;
}

/** The license subscriptions of all customers, by page from the server, which has one order only. */
export function Pax8SubscriptionList({ refreshToken, organizations, onLink, onToggle, onUnlink }: Props) {
  const { t } = useTranslation("integrations");
  const opens = useOpensRecords();
  const orgNames = useMemo(() => new Map(organizations.map((org) => [org.id, org.name])), [organizations]);

  // An action is told the id of its row only: the rows as they were read last.
  const read = useRef(new Map<string, Pax8Subscription>());
  const source = useMemo<ListSource<Pax8Subscription, string>>(() => ({
    kind: "server",
    // No sort and no filter: the server takes neither.
    toServerQuery: ({ page, pageSize, search }) => {
      const params = new URLSearchParams({ page: String(page), limit: String(pageSize) });
      if (search.trim()) params.set("search", search.trim());
      return String(params);
    },
    load: async (query, signal) => {
      const page = await readPage(query, signal);
      if (!signal.aborted) read.current = new Map(page.rows.map((sub) => [sub.id, sub]));
      return page;
    },
  }), []);

  const columns: ListColumn<Pax8Subscription>[] = [
    {
      id: "product",
      label: t("pax8Integration.product"),
      locked: true,
      card: "title",
      cell: (sub) => (
        <div className="min-w-0">
          <div className="break-words font-medium">{nameOf(sub)}</div>
          {sub.vendorName && <div className="text-xs font-normal text-muted-foreground">{sub.vendorName}</div>}
        </div>
      ),
    },
    {
      id: "company",
      label: t("pax8Integration.company"),
      cell: (sub) => {
        const company = sub.pax8CompanyName ?? sub.pax8CompanyId;
        return company ? <span className="text-muted-foreground">{company}</span> : <MissingValue reason="notReported" />;
      },
    },
    {
      id: "organization",
      label: t("pax8Integration.breezeOrganization"),
      cell: (sub) => {
        if (sub.orgId === null) return <span className="text-muted-foreground">{t("pax8Integration.unmapped")}</span>;
        const name = orgNames.get(sub.orgId);
        return name ? <EntityLink kind="org" id={opens.org ? sub.orgId : ""} name={name} tone="muted" className="[&>span]:whitespace-normal [&>span]:break-words" /> : <MissingValue reason="unknown" />;
      },
    },
    {
      id: "quantity",
      label: t("pax8Integration.qty"),
      align: "right",
      cell: (sub) => (sub.quantity === null || sub.quantityKnown === false ? <MissingValue reason="notReported" /> : <span className="tabular-nums">{formatNumber(Number(sub.quantity))}</span>),
    },
    {
      id: "unitCost",
      label: t("pax8Integration.unitCost"),
      align: "right",
      cell: (sub) => {
        if (!sub.unitCost) return <MissingValue reason="notReported" />;
        if (sub.currencyCode) return <span className="tabular-nums">{formatMoney(sub.unitCost, sub.currencyCode)}</span>;
        // An amount without a currency is not shown as dollars.
        return (
          <span className="tabular-nums" title={t("pax8Integration.currencyNotReported")}>
            {formatNumber(Number(sub.unitCost), { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            <span className="sr-only"> {t("pax8Integration.currencyNotReported")}</span>
          </span>
        );
      },
    },
    {
      id: "observation",
      label: t("common:labels.status"),
      cell: (sub) => (sub.orgId !== null && sub.contractLineId ? (
        <span className={`text-xs ${sub.syncEnabled ? "text-success-ink" : "text-muted-foreground"}`}>
          {sub.syncEnabled ? t("pax8Integration.observingQuantity") : t("pax8Integration.observationPaused")}
        </span>
      ) : (
        <span className="text-xs text-muted-foreground">
          {sub.orgId === null ? t("pax8Integration.mapCompanyFirst") : t("pax8Integration.notLinked")}
        </span>
      )),
    },
  ];

  const isLinked = (sub: Pax8Subscription) => sub.orgId !== null && sub.contractLineId !== null;
  const action = (
    offer: Pick<ObjectAction<Pax8Subscription, string>, "id" | "label" | "primary" | "confirm" | "visibleFor">,
    act: (sub: Pax8Subscription) => void | Promise<void>,
  ): ObjectAction<Pax8Subscription, string> => ({
    ...offer,
    surfaces: ["row"],
    appliesTo: () => true,
    run: async (targets) => {
      const sub = targets.mode === "ids" ? read.current.get(targets.ids[0] ?? "") : undefined;
      if (sub) await act(sub);
    },
  });
  const actions = [
    action({ id: "link", label: t("pax8Integration.linkForObservation"), primary: true, visibleFor: (sub) => sub.orgId !== null && sub.contractLineId === null }, onLink),
    action({ id: "change", label: t("pax8Integration.changeLink"), visibleFor: isLinked }, onLink),
    action({ id: "pause", label: t("pax8Integration.pauseObservations"), visibleFor: (sub) => isLinked(sub) && !!sub.syncEnabled }, onToggle),
    action({ id: "resume", label: t("pax8Integration.resumeObservations"), visibleFor: (sub) => isLinked(sub) && !sub.syncEnabled }, onToggle),
    action({ id: "unlink", label: t("pax8Integration.unlink"), confirm: "destructive", visibleFor: isLinked }, onUnlink),
  ];

  return (
    <ObjectList<Pax8Subscription, string>
      listId="pax8-subscriptions"
      hashPrefix="subscriptions"
      label={t("pax8Integration.subscriptions")}
      object={t("pax8Integration.subscriptionsObject")}
      columns={columns}
      defaultColumns={DEFAULT_COLUMNS}
      source={source}
      refreshToken={refreshToken}
      getRowId={(sub) => sub.id}
      getRowLabel={nameOf}
      rowSelection={false}
      actions={actions}
      toolbar={(list) => (
        <SearchBox
          framed
          className="sm:w-80"
          value={list.search}
          onChange={list.setSearch}
          scope={t("pax8Integration.searchSubscriptions")}
          wait={false}
          maxLength={200}
          testId="pax8-subscriptions-search"
        />
      )}
      states={{
        empty: (
          <p className="text-sm text-muted-foreground" data-testid="pax8-subscriptions-empty">
            {t("pax8Integration.noSubscriptionsYetRunASyncToPull")}
          </p>
        ),
      }}
      testId="pax8-subscriptions"
    />
  );
}
