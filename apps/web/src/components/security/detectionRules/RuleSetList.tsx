import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useOrgStore } from "@/stores/orgStore";
import { EmptyState } from "../../shared/EmptyState";
import { ENTITY_LINK_CLASS } from "../../shared/EntityLink";
import HashLink from "../../shared/HashLink";
import { FilterBar } from "../../shared/filter/FilterBar";
import { ObjectList, type ListColumn, type ListLoadError, type ListSource, type ListToolbarApi } from "../../shared/list";
import { MissingValue } from "../../shared/states";
import { RowOrganization } from "../RowOrganization";
import { ownerKind, type YaraRuleSetSummary } from "./ruleSetsApi";
import RuleSetBadges from "./RuleSetBadges";
import { matchesRuleSet, ownersIn, ruleSetFilterFields, ruleSetFilterSupports, ruleSetQuickFilters } from "./ruleSetFilter";

export function useOwnerLabel() {
  const { t } = useTranslation("security");
  const organizations = useOrgStore((s) => s.organizations);
  return (set: Pick<YaraRuleSetSummary, "isBuiltin" | "orgId">): string => {
    const kind = ownerKind(set);
    if (kind === "builtin") return t("detectionRules.owner.builtin");
    if (kind === "partner") return t("detectionRules.owner.allOrgs");
    return organizations.find((o) => o.id === set.orgId)?.name ?? t("detectionRules.owner.organization");
  };
}

/** The shared filter bar with the organizations that own a set of the list. */
function RuleSetFilterBar({ list, sets, supports }: {
  list: ListToolbarApi;
  sets: readonly YaraRuleSetSummary[];
  supports: ReturnType<typeof ruleSetFilterSupports>;
}) {
  const { t } = useTranslation(["security", "common"]);
  const organizations = useOrgStore((s) => s.organizations);
  const fields = useMemo(() => ruleSetFilterFields(t).map((field) => {
    if (field.key !== "owner") return field;
    const names = new Map(organizations.map((org) => [org.id.toLowerCase(), org.name]));
    // What the filter names stays in the choice as it is written there, so that it can be taken out.
    const held = [...new Set(ownersIn(list.filter))];
    const heldIds = new Set(held.map((id) => id.toLowerCase()));
    const owners = [...new Set(sets.flatMap((set) => (set.orgId ? [set.orgId.toLowerCase()] : [])))]
      .filter((id) => names.has(id) && !heldIds.has(id))
      .sort((a, b) => names.get(a)!.localeCompare(names.get(b)!));
    const ids = [...owners, ...held];
    return {
      ...field,
      enumValues: [...field.enumValues!, ...ids],
      enumLabels: {
        ...field.enumLabels,
        ...Object.fromEntries(ids.map((id) => [id, names.get(id.toLowerCase()) ?? t("detectionRules.filters.ownerNotKnown")])),
      },
    };
  }), [t, organizations, sets, list.filter]);
  const quickFilters = useMemo(() => ruleSetQuickFilters(t), [t]);
  return (
    <FilterBar
      state={list}
      fields={fields}
      quickFilters={quickFilters}
      supports={supports}
      // The rows are here already: the list follows each key.
      search={{ scope: t("detectionRules.filters.searchScope"), wait: false }}
      testId="rule-set-filter"
    />
  );
}

const DEFAULT_COLUMNS = ["name", "owner", "rules", "published"];

export default function RuleSetList({
  sets,
  loading,
  error,
  onRetry,
  onOpen,
  emptyAction,
}: {
  sets: YaraRuleSetSummary[];
  loading: boolean;
  error: ListLoadError | null;
  onRetry: () => void;
  /** Before the address of a set replaces the one of the list. */
  onOpen: () => void;
  emptyAction?: ReactNode;
}) {
  const { t } = useTranslation(["security", "common"]);
  const ownerLabel = useOwnerLabel();
  const supports = useMemo(() => ruleSetFilterSupports(t), [t]);

  const columns: ListColumn<YaraRuleSetSummary>[] = [
    {
      id: "name",
      label: t("detectionRules.columns.name"),
      cell: (set) => (
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <HashLink hash={encodeURIComponent(set.id)} onClick={onOpen} className={`${ENTITY_LINK_CLASS} break-words font-medium`}>
              {set.name}
            </HashLink>
            <RuleSetBadges set={set} />
          </div>
          {set.description && <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">{set.description}</p>}
        </div>
      ),
      sortKey: "name",
      exportValue: (set) => set.name,
      locked: true,
      card: "title",
    },
    {
      id: "owner",
      label: t("detectionRules.columns.owner"),
      cell: (set) =>
        ownerKind(set) === "organization" ? <RowOrganization orgId={set.orgId} /> : <span className="text-muted-foreground">{ownerLabel(set)}</span>,
      sortKey: "owner",
      exportValue: ownerLabel,
    },
    {
      id: "rules",
      label: t("detectionRules.columns.rules"),
      cell: (set) => set.ruleCount,
      sortKey: "rules",
      exportValue: (set) => set.ruleCount,
    },
    {
      id: "published",
      label: t("detectionRules.columns.published"),
      cell: (set) =>
        set.publishedVersion > 0 ? t("detectionRules.publishedVersion", { version: set.publishedVersion }) : <MissingValue reason="none" />,
      sortKey: "published",
      exportValue: (set) => set.publishedVersion,
    },
  ];
  const source: ListSource<YaraRuleSetSummary, never> = { kind: "static", rows: sets, loading, error, onRetry, supports, matches: matchesRuleSet };

  return (
    <ObjectList<YaraRuleSetSummary, never>
      listId="security.detection-rules"
      label={t("detectionRules.title")}
      object={t("common:stateParts.objects.ruleSets")}
      columns={columns}
      defaultColumns={DEFAULT_COLUMNS}
      source={source}
      getRowId={(set) => set.id}
      getRowLabel={(set) => set.name}
      rowSelection={false}
      openRowOnEnter
      toolbar={(list) => (
        <div className="min-w-0 flex-1 basis-3xl">
          <RuleSetFilterBar list={list} sets={sets} supports={supports} />
        </div>
      )}
      states={{ empty: <EmptyState title={t("detectionRules.empty")} testId="rule-set-list-empty" action={emptyAction} /> }}
      testId="rule-set-list"
    />
  );
}
