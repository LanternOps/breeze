import { useState } from "react";
import { useTranslation } from "react-i18next";
import { usePermissions } from "@/lib/permissions";
import { EntityLink } from "../shared/EntityLink";
import type { BackupProfile } from "./backupProfileDraft";

const SHOWN_AT_FIRST = 3;

/** How many configuration policies use a profile, and which ones. The number also counts those the person may not see. */
export function BackupProfilePolicies({ profile }: { profile: BackupProfile }) {
  const { t } = useTranslation("backup");
  // What the page of a configuration policy asks for.
  const mayOpen = usePermissions().can("devices", "read");
  const [all, setAll] = useState(false);
  const named = profile.policies ?? [];
  const shown = all ? named : named.slice(0, SHOWN_AT_FIRST);
  const more = profile.inUseByPolicies - shown.length;
  return (
    <div className="min-w-0 max-w-sm">
      <span>{t("profiles.inUseCount", { count: profile.inUseByPolicies })}</span>
      {shown.length > 0 && (
        <div data-testid={`backup-profile-policies-${profile.id}`} className="flex flex-wrap items-center gap-x-3 text-xs">
          {shown.map((policy) => (mayOpen
            ? <EntityLink key={policy.id} kind="policy" id={policy.id} name={policy.name} tone="muted" />
            : <span key={policy.id} className="text-muted-foreground">{policy.name}</span>
          ))}
          {more > 0 && (shown.length < named.length ? (
            <button type="button" data-print="keep" onClick={() => setAll(true)} className="min-h-6 text-primary hover:underline">
              {t("profiles.morePolicies", { count: more })}
            </button>
          ) : (
            <span className="text-muted-foreground">{t("profiles.morePolicies", { count: more })}</span>
          ))}
        </div>
      )}
    </div>
  );
}
