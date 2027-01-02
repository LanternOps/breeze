import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { Loader2, RefreshCw } from "lucide-react";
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
          onClick={onRefresh}
          className="inline-flex h-9 items-center gap-2 rounded-md border bg-background px-3 text-sm hover:bg-muted"
          disabled={loading}
        >
          {loading ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <RefreshCw className="h-4 w-4" />
          )}
          {t("securitySecurityPageHeader.refresh")}
        </button>
      )}
    />
  );
}
