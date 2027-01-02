import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { claimSamePageHashClick } from "../../lib/samePageHashClick";
type Variant = "default" | "success" | "warning" | "danger";
const variantStyles: Record<Variant, string> = {
  default: "text-foreground",
  success: "text-success-ink",
  warning: "text-warning-ink",
  danger: "text-destructive-ink",
};
interface SecurityStatCardProps {
  icon: LucideIcon;
  label: string;
  value: string | number;
  variant?: Variant;
  detail?: string;
  /** Calm skeleton while the stat is being fetched — distinct from the
   *  "—" placeholder, which callers reserve for missing/failed data. */
  loading?: boolean;
  /** Hover affordance for cards wrapped in a button (filter shortcuts).
   *  Purely visual — the wrapping button owns focus/aria semantics. */
  interactive?: boolean;
  /** Selected treatment when the card's filter preset is currently applied. */
  active?: boolean;
  /** The list of exactly what the number counts: the card is then a link to it. */
  href?: string;
  /** Stable E2E hook on the card root. */
  testId?: string;
}
export default function SecurityStatCard({
  icon: Icon,
  label,
  value,
  variant = "default",
  detail,
  loading = false,
  interactive = false,
  active = false,
  href,
  testId,
}: SecurityStatCardProps) {
  const card = (
    <div
      className={cn(
        "h-full rounded-lg border bg-card p-4 shadow-xs",
        (interactive || href) && "transition hover:shadow-sm",
        (interactive || href) && !active && "hover:border-primary/40",
        active && "border-primary bg-primary/5",
      )}
      data-active={active || undefined}
      data-testid={testId}
    >
      <div className="flex items-center gap-3">
        <div className="shrink-0 rounded-full border bg-muted/30 p-2">
          <Icon className="h-4 w-4 text-muted-foreground" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="hyphens-auto wrap-break-word text-xs text-muted-foreground">{label}</p>
          {loading ? (
            <div
              className="py-1.5"
              aria-hidden="true"
              data-testid="stat-card-skeleton"
            >
              <div className="h-5 w-10 rounded bg-muted motion-safe:animate-pulse" />
            </div>
          ) : (
            <>
              <p
                className={cn("text-xl font-semibold", variantStyles[variant])}
              >
                {value}
              </p>
              {detail && (
                <p className="text-xs text-muted-foreground">{detail}</p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
  if (!href) return card;
  return (
    <a
      href={href}
      onClick={(event) => claimSamePageHashClick(event)}
      className="block h-full rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {card}
    </a>
  );
}
