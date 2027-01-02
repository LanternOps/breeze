import { ClipboardCopy, Download, ExternalLink } from "lucide-react";
import { useTranslation } from "react-i18next";
import { DOCS_BASE_URL } from "@breeze/shared";
import "@/lib/i18n";
import { fetchWithAuth } from "../../stores/auth";
import { rebaseDocsUrl } from "../../stores/helpStore";
import { ReadRegion, readBody, useRead } from "../shared/states";
import { showToast } from "../shared/Toast";

/** Row shape of GET /client-ai/admin/addin-manifests. */
interface AddinManifest {
  app: "excel" | "word" | "powerpoint" | "outlook";
  /** Null while the operator of the server has set no address. */
  url: string | null;
}

const APP_NAMES: Record<AddinManifest["app"], string> = {
  excel: "Excel",
  word: "Word",
  powerpoint: "PowerPoint",
  outlook: "Outlook",
};

const DOCS_PATH = "/features/ai-for-office/#give-the-add-ins-to-the-people";
const BUTTON =
  "inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm hover:bg-muted pointer-coarse:min-h-11";

/** The manifest of each of the four add-ins, for the Microsoft 365 admin center. */
export default function AddinManifestFiles() {
  const { t } = useTranslation("ai");
  const read = useRead("/client-ai/admin/addin-manifests", async (url, signal) =>
    (await readBody<{ data: AddinManifest[] }>(await fetchWithAuth(url, { signal }))).data);

  const copy = async (app: string, url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      showToast({ type: "success", message: t("orgsTab.messages.addinCopied", { app }) });
    } catch {
      showToast({ type: "error", message: t("orgsTab.errors.copyAddin") });
    }
  };

  const docsLink = (
    <a
      href={rebaseDocsUrl(`${DOCS_BASE_URL}${DOCS_PATH}`)}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
      data-testid="ai-office-addins-docs"
    >
      {t("orgsTab.wizard.addins.docs")}
      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
    </a>
  );

  return (
    <ReadRegion
      read={read}
      label={t("orgsTab.wizard.addins.label")}
      errorTitle={t("orgsTab.errors.loadAddins")}
      layout="block"
      size="sm"
      testId="ai-office-addins"
    >
      {(files) => {
        if (files.every(({ url }) => url === null)) {
          return (
            <div className="rounded-md border bg-muted/40 px-3 py-2 text-sm" data-testid="ai-office-addins-unset">
              <p>{t("orgsTab.wizard.addins.notSet")}</p>
              {docsLink}
            </div>
          );
        }
        return (
          <div className="space-y-2">
            <ul className="divide-y rounded-md border">
              {files.map(({ app, url }) => {
                const name = APP_NAMES[app];
                return (
                  <li
                    key={app}
                    className="flex flex-col gap-2 px-3 py-2 sm:flex-row sm:items-center"
                    data-testid={`ai-office-addin-${app}`}
                  >
                    <span className="w-24 shrink-0 text-sm font-medium">{name}</span>
                    {url === null ? (
                      <span className="text-sm text-muted-foreground">{t("orgsTab.wizard.addins.notSet")}</span>
                    ) : (
                      <>
                        <code className="min-w-0 flex-1 break-all text-xs">{url}</code>
                        <div className="flex shrink-0 gap-2">
                          <button
                            type="button"
                            onClick={() => void copy(name, url)}
                            aria-label={`${t("common:actions.copy")} ${name}`}
                            className={BUTTON}
                          >
                            <ClipboardCopy className="h-4 w-4" aria-hidden="true" />
                            {t("common:actions.copy")}
                          </button>
                          <a
                            href={url}
                            // Another address: a browser saves the file only when that
                            // server says so, and else opens it. Hence the new tab.
                            download={`breeze-ai-${app}.xml`}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={`${t("common:actions.download")} ${name}`}
                            className={BUTTON}
                          >
                            <Download className="h-4 w-4" aria-hidden="true" />
                            {t("common:actions.download")}
                          </a>
                        </div>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
            <p className="text-xs text-muted-foreground">{t("orgsTab.wizard.addins.downloadHint")}</p>
            {files.some(({ url }) => url === null) && docsLink}
          </div>
        );
      }}
    </ReadRegion>
  );
}
