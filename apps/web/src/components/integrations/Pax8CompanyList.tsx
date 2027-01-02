import { useCallback, useMemo } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import type { FilterFieldDefinition } from "@breeze/shared";
import { oneValuePerField, valueOfField } from "../patches/oneValueFilter";
import { FilterBar, type QuickFilter } from "../shared/filter";
import { ObjectList, type ListColumn, type ListQueryState, type ListSource } from "../shared/list";
import { MissingValue, type LoadError } from "../shared/states";
import { SuggestionChip } from "./matching/SuggestionChip";
import type { Pax8CompanySuggestion } from "./matching/pax8Suggestions";
import { useKeptRows } from "./useKeptRows";
import { useMappingMove, type MappedThing } from "./useMappingMove";

export interface Pax8Company {
  pax8CompanyId: string;
  pax8CompanyName: string | null;
  status: string | null;
  mappedOrgId: string | null;
  mappedOrgName: string | null;
  ignored: boolean;
  lastSeenAt: string | null;
  updatedAt: string | null;
  firstSeenAt?: string | null;
  suggestion?: Pax8CompanySuggestion | null;
}

export interface OrgOption {
  id: string;
  name: string;
}

const FILTER_VALUES = { mapping: ["unmapped", "suggested", "mapped"] };
const DEFAULT_COLUMNS = ["company", "status", "organization"];
const nameOf = (company: Pax8Company) => company.pax8CompanyName ?? company.pax8CompanyId;

const asThing = (company: Pax8Company): MappedThing => ({
  id: company.pax8CompanyId,
  name: nameOf(company),
  orgId: company.mappedOrgId,
  orgName: company.mappedOrgName,
});

/** As the server counts them in the summary above the list (`summarizePax8Companies`). */
function isMapping(company: Pax8Company, value: string): boolean {
  if (value === "mapped") return company.mappedOrgId !== null;
  if (company.mappedOrgId !== null || company.ignored) return false;
  return value === "unmapped" || company.suggestion?.status === "match";
}

/** Ambiguous rows only offer their candidates; the organization a company is mapped to stays selectable. */
function optionsFor(company: Pax8Company, organizations: readonly OrgOption[]): OrgOption[] {
  const suggestion = company.suggestion;
  const allowed = suggestion?.status === "ambiguous"
    ? new Set([...suggestion.candidates.map((c) => c.orgId), company.mappedOrgId])
    : null;
  const options = organizations.filter((org) => !allowed || allowed.has(org.id));
  // Without the organizations, or for one that is not among them, the field would read "Unmapped".
  return company.mappedOrgId && !options.some((org) => org.id === company.mappedOrgId)
    ? [{ id: company.mappedOrgId, name: company.mappedOrgName ?? company.mappedOrgId }, ...options]
    : options;
}

export function pax8CompanyFilterFields(t: TFunction): FilterFieldDefinition[] {
  return [{
    key: "mapping", label: t("pax8Integration.mapping"), category: "pax8Company", categoryLabel: t("pax8Integration.companyMapping"),
    type: "enum", operators: ["equals"], enumValues: [...FILTER_VALUES.mapping],
    enumLabels: { unmapped: t("pax8Integration.unmapped"), suggested: t("pax8Integration.withSuggestion"), mapped: t("pax8Integration.mapped") },
  }];
}

interface Props {
  companies: Pax8Company[];
  /** The first read still runs. */
  loading: boolean;
  error: LoadError | null;
  onRetry(): void;
  /** Reads the companies again and returns them; null when they cannot be read. */
  onRead(): Promise<Pax8Company[] | null>;
  organizations: readonly OrgOption[];
  /** The companies whose mapping is being saved. */
  savingIds: ReadonlySet<string>;
  /** True when the mapping was changed. */
  onMap(company: Pax8Company, orgId: string | null, source?: "suggestion"): Promise<boolean>;
}

/** The companies of Pax8 and the organization each is mapped to. The server sends all of them. */
export function Pax8CompanyList({ companies, loading, error, onRetry, onRead, organizations, savingIds, onMap }: Props) {
  const { t } = useTranslation("integrations");
  const { keep, keeps } = useKeptRows();

  const map = (company: Pax8Company, orgId: string | null, source?: "suggestion") => {
    // Mapped under "Unmapped": the row stays, with its result.
    keep(company.pax8CompanyId);
    return onMap(company, orgId, source);
  };
  const byId = (id: string) => companies.find((company) => company.pax8CompanyId === id);
  const mappingMove = useMappingMove({
    current: (id) => {
      const company = byId(id);
      return company && asThing(company);
    },
    orgName: (id) => organizations.find((org) => org.id === id)?.name,
    isSaving: (id) => savingIds.has(id),
    read: async () => (await onRead())?.map(asThing) ?? null,
    send: async (id, orgId, source) => {
      const company = byId(id);
      return company ? map(company, orgId, source === "suggestion" ? source : undefined) : false;
    },
    moveText: (names) => t("mappingMove.pax8Move", { ...names }),
    unmapText: (names) => t("mappingMove.pax8Unmap", { ...names }),
    testId: "pax8-company",
  });

  const chip = (company: Pax8Company) => {
    const s = company.suggestion;
    if (!s || company.mappedOrgId) return null;
    const testId = `pax8-company-suggestion-${company.pax8CompanyId}`;
    const detail = t("externalMatch.matchedOn", { key: s.matchKey });
    return (
      <div className="mb-1">
        {s.status === "match" && (
          <SuggestionChip
            testId={testId}
            label={t("externalMatch.suggested", { target: s.orgName })}
            detail={detail}
            disabled={mappingMove.busy(company.pax8CompanyId)}
            onAccept={() => mappingMove.ask(asThing(company), s.orgId, "suggestion")}
          />
        )}
        {s.status === "ambiguous" && (
          <SuggestionChip testId={testId} label={t("externalMatch.possibleMatches", { count: s.candidates.length })} detail={detail} />
        )}
        {s.status === "contested" && (
          <SuggestionChip
            testId={testId}
            label={t("externalMatch.alsoMatches", { names: s.contestedWith.map((w) => w.pax8CompanyName ?? w.pax8CompanyId).join(", ") })}
            detail={detail}
          />
        )}
      </div>
    );
  };

  const columns: ListColumn<Pax8Company>[] = [
    {
      id: "company",
      label: t("pax8Integration.pax8Company"),
      locked: true,
      card: "title",
      sortKey: "company",
      exportValue: nameOf,
      cell: (company) => <span className="break-words font-medium">{nameOf(company)}</span>,
    },
    {
      id: "status",
      label: t("common:labels.status"),
      sortKey: "status",
      exportValue: (company) => company.status,
      cell: (company) => (company.status ? <span className="text-muted-foreground">{company.status}</span> : <MissingValue reason="notReported" />),
    },
    {
      id: "organization",
      label: t("pax8Integration.breezeOrganization"),
      locked: true,
      sortKey: "organization",
      exportValue: (company) => company.mappedOrgName,
      cell: (company) => (
        <div>
          {chip(company)}
          <select
            value={company.mappedOrgId ?? ""}
            disabled={mappingMove.busy(company.pax8CompanyId)}
            onChange={(e) => mappingMove.ask(asThing(company), e.target.value || null)}
            className="h-9 w-full rounded-md border bg-background px-2 text-sm outline-hidden focus:ring-2 focus:ring-primary/30 disabled:opacity-50"
            data-testid={`pax8-company-map-${company.pax8CompanyId}`}
            aria-label={t("pax8Integration.mapCompany", { company: nameOf(company) })}
          >
            <option value="">{t("pax8Integration.unmapped")}</option>
            {optionsFor(company, organizations).map((org) => (
              <option key={org.id} value={org.id}>{org.name}</option>
            ))}
          </select>
        </div>
      ),
    },
  ];

  const supports = useMemo(() => oneValuePerField(FILTER_VALUES, t("pax8Integration.filterNotHere")), [t]);
  const fields = useMemo(() => pax8CompanyFilterFields(t), [t]);
  const quickFilters = useMemo<QuickFilter[]>(() => [
    { id: "unmapped", label: t("pax8Integration.unmapped"), condition: { field: "mapping", operator: "equals", value: "unmapped" }, excludes: ["suggested"] },
    { id: "suggested", label: t("pax8Integration.withSuggestion"), condition: { field: "mapping", operator: "equals", value: "suggested" }, excludes: ["unmapped"] },
  ], [t]);
  const matches = useCallback((company: Pax8Company, state: ListQueryState) => {
    // Asked first: it notes what the list shows now.
    if (keeps(company.pax8CompanyId, state)) return true;
    const mapping = valueOfField(state.filter, "mapping");
    if (mapping !== null && !isMapping(company, mapping)) return false;
    const needle = state.search.trim().toLowerCase();
    return needle === "" || [nameOf(company), company.mappedOrgName].some((text) => text?.toLowerCase().includes(needle));
  }, [keeps]);
  const source: ListSource<Pax8Company, never> = { kind: "static", whole: true, rows: companies, supports, matches, loading, error, onRetry };

  return (
    <>
    <ObjectList<Pax8Company, never>
      listId="pax8-companies"
      hashPrefix="companies"
      label={t("pax8Integration.companyMapping")}
      object={t("pax8Integration.companiesObject")}
      columns={columns}
      defaultColumns={DEFAULT_COLUMNS}
      source={source}
      getRowId={(company) => company.pax8CompanyId}
      getRowLabel={nameOf}
      rowSelection={false}
      toolbar={(list) => (
        <FilterBar
          state={list}
          fields={fields}
          supports={supports}
          advanced={false}
          quickFilters={quickFilters}
          search={{ scope: t("pax8Integration.searchCompanies"), wait: false }}
          testId="pax8-companies-filter"
        />
      )}
      states={{
        empty: (
          <p className="text-sm text-muted-foreground" data-testid="pax8-companies-empty">
            {t("pax8Integration.noPax8CompaniesYetRunASyncTo")}
          </p>
        ),
      }}
      testId="pax8-companies"
    />
    {mappingMove.question}
    </>
  );
}
