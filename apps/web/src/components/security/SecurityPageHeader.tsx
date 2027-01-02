import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { RefreshCw } from "lucide-react";
import { PageHeader } from "../shared/PageHeader";
interface SecurityPageHeaderProps {
  title: string;
  subtitle?: string;
  loading?: boolean;
  onRefresh?: () => void;
}
/** The shared page header with Refresh. The way back to Security is the page's breadcrumb. */
export default function SecurityPageHeader({
  title,
  subtitle,
  loading,
  onRefresh,
}: SecurityPageHeaderProps) {
  const { t } = useTranslation("security");
  return (
    <PageHeader
      title={title}
      description={subtitle}
      actions={onRefresh && (
        <button
          type="button"
          // Not `disabled`: the button keeps its focus.
          aria-disabled={loading || undefined}
          aria-busy={loading || undefined}
          onClick={() => {
            if (!loading) onRefresh();
          }}
          className="inline-flex h-9 items-center gap-2 rounded-md border bg-background px-3 text-sm hover:bg-muted aria-disabled:opacity-60"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
          {t("securitySecurityPageHeader.refresh")}
        </button>
      )}
    />
  );
}
