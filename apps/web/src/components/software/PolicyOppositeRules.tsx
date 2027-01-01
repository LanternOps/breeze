import { useEffect, useId, useMemo, useState } from "react";
import { Plus } from "lucide-react";
import { useFieldArray, type UseFormReturn } from "react-hook-form";
import type { SoftwarePolicyRuleMode } from "@breeze/shared";
import { i18n } from "@/lib/i18n";
import { formatNumber } from "@/lib/i18n/format";
import { SearchBox } from "../shared/filter/SearchBox";
import { lastPage, ListPager } from "../shared/list/ListPager";
import type { PolicyFormValues } from "./PolicyForm";
import { PolicyRuleRow, useRuleRowFocus } from "./PolicyRuleRow";
import { rulesToRows, type OppositeRuleList } from "./policyRuleRows";

const PAGE_SIZE = 25;
/** From this many titles on, the list has a search. */
const SEARCH_FROM = 10;
const TEXTS = {
  approved: {
    title: "policies:software.oppositeRules.approvedTitle",
    help: "policies:software.oppositeRules.approvedHelp",
    add: "policies:software.oppositeRules.addApproved",
    none: "policies:software.oppositeRules.noApproved",
  },
  denied: {
    title: "policies:software.oppositeRules.deniedTitle",
    help: "policies:software.oppositeRules.deniedHelp",
    add: "policies:software.oppositeRules.addDenied",
    none: "policies:software.oppositeRules.noDenied",
  },
} as const;

/**
 * The list beside the software rules: the approved titles of a blocklist, or the
 * denied titles of an allowlist. Mount it with the list as its `key`. The search
 * and the pages work in a form that only shows the policy, so this stays outside
 * of the form's disabled fieldset.
 */
export function PolicyOppositeRules({
  form,
  list,
  mode,
  modeChanged,
  canArmRemoval,
  catalogOptions,
  readOnly,
  saving,
  reveal,
}: {
  form: UseFormReturn<PolicyFormValues>;
  list: OppositeRuleList;
  mode: SoftwarePolicyRuleMode;
  modeChanged: boolean;
  canArmRemoval: boolean;
  catalogOptions: (linked?: string) => Array<{ id: string; label: string }>;
  readOnly: boolean;
  /** A save is on its way: the rows stay in sight and do not change. */
  saving: boolean;
  /** A row to bring into view and focus; a new object asks again. */
  reveal: { list: OppositeRuleList; index: number } | null;
}) {
  const { control, getValues, watch, clearErrors, formState: { errors } } = form;
  const { fields, append, remove } = useFieldArray({ control, name: list });
  const { container, focusRule } = useRuleRowFocus<HTMLElement>();
  const headingId = useId();
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const texts = TEXTS[list];

  // Judged when the search or the rows change, not while a row is typed in: it
  // would vanish under the cursor.
  const matches = useMemo(() => {
    const wanted = query.trim().toLowerCase();
    const rows = getValues(list) ?? [];
    return fields
      .map((_, index) => index)
      .filter((index) => !wanted || `${rows[index]?.name ?? ""}\n${rows[index]?.vendor ?? ""}`.toLowerCase().includes(wanted));
  }, [fields, query, list, getValues]);
  const shownPage = Math.min(page, lastPage(matches.length, PAGE_SIZE));
  const drawn = matches.slice((shownPage - 1) * PAGE_SIZE, shownPage * PAGE_SIZE);

  const show = (index: number) => {
    setQuery("");
    setPage(Math.floor(index / PAGE_SIZE) + 1);
    focusRule({ row: index });
  };
  useEffect(() => {
    if (reveal?.list === list) show(reveal.index);
    // Only a new request moves the page and the focus.
  }, [reveal]);

  const errorOf = (index: number) => {
    const error = errors[list]?.[index]?.name;
    return error && (error.type === "server" ? error.message : i18n.t("policies:software.oppositeRules.nameMissing"));
  };
  const removeLabel = (name: string) =>
    name.trim()
      ? i18n.t("policies:software.oppositeRules.remove", { name, interpolation: { escapeValue: false } })
      : i18n.t("policies:software.oppositeRules.removeUnnamed");

  return (
    <section ref={container} aria-labelledby={headingId} className="space-y-2" data-testid={`policy-${list}-rules`}>
      <div className="flex items-center justify-between gap-2">
        <h3 id={headingId} className="text-sm font-semibold">
          {i18n.t(/* i18n-dynamic */ texts.title)}
          <span className="ml-2 text-xs font-normal text-muted-foreground">({formatNumber(fields.length)})</span>
        </h3>
        {!readOnly && (
          <button
            type="button"
            data-rule-add=""
            disabled={saving}
            data-testid={`policy-${list}-add`}
            onClick={() => {
              append(rulesToRows([{}]).map(({ stored: _none, ...blank }) => blank), { shouldFocus: false });
              show(fields.length);
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-60"
          >
            <Plus className="h-3 w-3" aria-hidden="true" />
            {i18n.t(/* i18n-dynamic */ texts.add)}
          </button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{i18n.t(/* i18n-dynamic */ texts.help)}</p>

      {(fields.length > SEARCH_FROM || query !== "") && (
        // Enter in a field of a form would save the policy.
        <div
          className="flex rounded-md border bg-background px-3 py-1.5"
          onKeyDown={(event) => event.key === "Enter" && event.preventDefault()}
        >
          <SearchBox
            value={query}
            onChange={(next) => { setQuery(next); setPage(1); }}
            scope={i18n.t("policies:software.oppositeRules.search")}
            wait={false}
            testId={`policy-${list}-search`}
          />
        </div>
      )}

      {drawn.length > 0 ? (
        <fieldset disabled={readOnly || saving} className="min-w-0 space-y-2">
          {drawn.map((index, place) => {
            const rule = watch(`${list}.${index}`);
            return (
              <PolicyRuleRow
                key={fields[index]!.id}
                form={form}
                list={list}
                index={index}
                mode={mode}
                modeChanged={modeChanged}
                rule={rule ?? fields[index]!}
                canArmRemoval={canArmRemoval}
                catalogOptions={catalogOptions}
                error={errorOf(index)}
                onEdit={() => errors[list]?.[index]?.name?.type === "server" && clearErrors(`${list}.${index}.name`)}
                removeLabel={removeLabel(rule?.name ?? "")}
                onRemove={readOnly ? undefined : () => {
                  remove(index);
                  focusRule({ afterRemoved: place });
                }}
              />
            );
          })}
        </fieldset>
      ) : (
        <p className="rounded-md border border-dashed p-4 text-center text-sm text-muted-foreground">
          {query.trim() ? i18n.t("policies:software.oppositeRules.noMatch") : i18n.t(/* i18n-dynamic */ texts.none)}
        </p>
      )}
      {matches.length > PAGE_SIZE && (
        <ListPager
          page={shownPage}
          pageSize={PAGE_SIZE}
          pageSizes={[PAGE_SIZE]}
          total={matches.length}
          pageRowCount={drawn.length}
          onPageChange={setPage}
          onPageSizeChange={() => {}}
          testId={`policy-${list}-pager`}
        />
      )}
    </section>
  );
}
