// "Skip application caches" on the configuration policy's Backup tab (#14580).
// The list comes from the same shared constant the API appends to every file
// backup's exclusions, so what is shown here is what the agent receives.

import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { BACKUP_APP_CACHE_EXCLUSION_GROUPS } from "@breeze/shared";
import { i18n } from "@/lib/i18n";
import { ToggleRow } from "./backupTabPrimitives";
import { useFeatureReadOnly } from "./featureEditing";

export default function BackupAppCacheSetting({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  // A read-only viewer's disclosure button is disabled (fieldset), so the list
  // is shown open for them (#12469).
  const readOnly = useFeatureReadOnly();
  const listOpen = open || readOnly;
  return (
    <div className="space-y-2" data-testid="backup-skip-app-caches">
      <ToggleRow
        label={i18n.t("policies:configurationPolicies.featureTabs.backupTab.skipAppCaches")}
        description={
          checked
            ? i18n.t("policies:configurationPolicies.featureTabs.backupTab.skipAppCachesOnHelp")
            : i18n.t("policies:configurationPolicies.featureTabs.backupTab.skipAppCachesOffHelp")
        }
        checked={checked}
        onChange={onChange}
      />
      <div className="rounded-md border">
        <button
          type="button"
          aria-expanded={listOpen}
          onClick={() => setOpen((v) => !v)}
          className="flex w-full items-center justify-between gap-2 px-4 py-2 text-left text-xs font-medium transition hover:bg-muted/40 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          {i18n.t("policies:configurationPolicies.featureTabs.backupTab.skipAppCachesListToggle")}
          <ChevronDown
            className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform ${listOpen ? "rotate-180" : ""}`}
            aria-hidden
          />
        </button>
        {listOpen && (
          <div
            className="space-y-3 border-t px-4 py-3"
            data-testid="backup-app-cache-list"
          >
            <p className="text-xs text-muted-foreground">
              {i18n.t("policies:configurationPolicies.featureTabs.backupTab.skipAppCachesListIntro")}
            </p>
            <ul className="space-y-2">
              {BACKUP_APP_CACHE_EXCLUSION_GROUPS.map((group) => (
                <li key={group.id} data-group={group.id}>
                  <p className="text-xs font-medium">
                    {i18n.t(
                      /* i18n-dynamic */ `policies:configurationPolicies.featureTabs.backupTab.appCacheGroups.${group.id}`,
                      { defaultValue: group.label },
                    )}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {group.patterns.map((pattern) => (
                      <code
                        key={pattern}
                        data-pattern={pattern}
                        className="break-all rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground/80"
                      >
                        {pattern}
                      </code>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
