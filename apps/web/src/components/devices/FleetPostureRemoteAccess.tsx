import { useId } from "react";
import { ChevronDown, ChevronRight, ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";

import { usePrinting } from "../../hooks/usePrinting";
import { STATUS_BADGE } from "../../lib/postureCategories";
import { EntityLink } from "../shared/EntityLink";
import { postureStatusLabel } from "./fleetPostureList";

export type RemoteAccessFinding = {
  orgId: string;
  orgName: string;
  category: string;
  product: string;
  status: string;
  deviceCount: number;
};

type Props = {
  found: RemoteAccessFinding[];
  linkOrgs: boolean;
  /** The products that are open, held by the page: this box goes while the report is read again. */
  opened: ReadonlySet<string>;
  onOpenedChange: (opened: ReadonlySet<string>) => void;
};

/** The separately installed remote-access products: a line for each, which opens the organizations it was found at. */
export function FleetPostureRemoteAccess({ found, linkOrgs, opened, onOpenedChange }: Props) {
  const { t } = useTranslation("devices");
  const printing = usePrinting();
  const id = useId();
  const toggle = (product: string) => {
    const next = new Set(opened);
    if (!next.delete(product)) next.add(product);
    onOpenedChange(next);
  };

  const byProduct = new Map<string, RemoteAccessFinding[]>();
  for (const f of found) byProduct.set(f.product, [...(byProduct.get(f.product) ?? []), f]);
  const products = [...byProduct].sort(([a], [b]) => a.localeCompare(b));

  return (
    <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-4" data-testid="posture-orphan-callout">
      <div className="flex items-center gap-2 font-medium">
        <ShieldAlert className="h-5 w-5 text-amber-600" />
        {t("fleetPosture.securityTitle")}
      </div>
      <p className="mt-1 text-sm text-muted-foreground">{t("fleetPosture.securityBody")}</p>
      <ul className="mt-2 space-y-1 text-sm">
        {products.map(([product, rows], i) => {
          const open = printing || opened.has(product);
          const Chevron = open ? ChevronDown : ChevronRight;
          return (
            <li key={product}>
              <button
                type="button"
                onClick={() => toggle(product)}
                aria-expanded={open}
                aria-controls={open ? `${id}-${i}` : undefined}
                className="flex min-h-8 w-full items-center gap-1 rounded-sm text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="posture-orphan-product"
              >
                <Chevron aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground print:hidden" />
                <span>
                  <span className="mr-1 font-medium">{product}</span>
                  <span className="text-muted-foreground">
                    · {t("fleetPosture.deviceCount", { count: rows.reduce((sum, r) => sum + r.deviceCount, 0) })} ·{" "}
                    {t("fleetPosture.orgCount", { count: new Set(rows.map((r) => r.orgId)).size })}
                  </span>
                </span>
              </button>
              {open && (
                <ul id={`${id}-${i}`} className="mb-2 mt-1 space-y-1 pl-5">
                  {[...rows]
                    .sort((a, b) => a.orgName.localeCompare(b.orgName) || a.orgId.localeCompare(b.orgId))
                    .map((r) => (
                      <li key={`${r.orgId}-${r.category}-${r.status}`} className="flex flex-wrap items-center gap-2">
                        <span className={`rounded border px-1.5 py-0.5 text-xs ${STATUS_BADGE[r.status as keyof typeof STATUS_BADGE] ?? STATUS_BADGE.unknown}`}>
                          {postureStatusLabel(t, r.status)}
                        </span>
                        <span className="flex min-w-0 items-center gap-1 text-muted-foreground">
                          <EntityLink kind="org" id={linkOrgs ? r.orgId : ""} name={r.orgName} tone="muted" /> ·{" "}
                          {t("fleetPosture.deviceCount", { count: r.deviceCount })}
                        </span>
                      </li>
                    ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
