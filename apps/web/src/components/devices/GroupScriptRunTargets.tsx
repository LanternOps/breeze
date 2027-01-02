import { useTranslation } from "react-i18next";
import type { ScriptRunGroupPreview } from "@breeze/shared";
import { GroupExecutionNotice } from "../filters/GroupExecutionNotice";
import type { ScriptRunGroup } from "./GroupScriptRun";

/**
 * What a script run on device groups takes, as the server counted it: the
 * devices of each group, and what each group leaves out and why.
 */
export function GroupScriptRunTargets({ groups, preview }: { groups: ScriptRunGroup[]; preview: ScriptRunGroupPreview }) {
  const { t } = useTranslation("devices");
  const byId = new Map(preview.groups.map((group) => [group.groupId, group]));
  const overlap = preview.groups.reduce((sum, group) => sum + group.count, 0) > preview.count;

  return (
    <>
      <ul className="max-h-60 divide-y overflow-y-auto rounded-md border text-sm">
        {groups.map((group) => {
          const counted = byId.get(group.id);
          return (
            <li key={group.id} data-testid={`group-script-group-${group.id}`} className="px-3 py-2">
              <div className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 break-words">
                  {group.name}
                  {group.owner && <span className="block text-xs text-muted-foreground">{group.owner}</span>}
                </span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {t("deviceGroupsPage.deviceCount", { count: counted?.count ?? 0 })}
                </span>
              </div>
              <GroupExecutionNotice verdict={counted} reviewable={!group.partnerWide} className="mt-1" />
              {counted?.refused && counted.execution.memberCount > 0 && (
                <p className="text-xs text-warning-ink">
                  {t("deviceGroupsPage.scriptRun.groupDevicesLeftOut", { count: counted.execution.memberCount })}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      {overlap && <p className="mt-2 text-xs text-muted-foreground">{t("deviceGroupsPage.scriptRun.countedOnce")}</p>}
      {preview.outsideSites > 0 && (
        <p className="mt-2 text-xs text-warning-ink">
          {t("deviceGroupsPage.scriptRun.outsideSites", { count: preview.outsideSites })}
        </p>
      )}
    </>
  );
}
