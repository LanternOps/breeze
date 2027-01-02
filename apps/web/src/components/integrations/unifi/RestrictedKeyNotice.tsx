// Persistent caution shown wherever a cloud Site Manager key is added or its
// consoles are mapped (#12264). A key limited to some sites of a multi-site
// console may cause devices from the hidden sites to be attributed to the
// mapped site's organization. The vendor behavior is unconfirmed, so this is a
// precaution rather than a blocking guard. It has no dismiss control on purpose.

import { TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";

const DOCS_URL =
  "https://docs.breezermm.com/features/unifi-integration/#restricted-site-manager-keys";

export default function RestrictedKeyNotice({
  className = "",
}: {
  className?: string;
}) {
  const { t } = useTranslation("integrations");
  return (
    <div
      role="note"
      data-testid="unifi-restricted-key-notice"
      className={`flex gap-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning-ink ${className}`}
    >
      <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <div>
        <p className="font-medium">
          {t("unifiIntegration.restrictedKeyNoticeTitle")}
        </p>
        <p>{t("unifiIntegration.restrictedKeyNoticeBody")}</p>
        <a
          href={DOCS_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-1 inline-block underline underline-offset-2 hover:no-underline"
          data-testid="unifi-restricted-key-notice-link"
        >
          {t("unifiIntegration.restrictedKeyNoticeLink")}
        </a>
      </div>
    </div>
  );
}
