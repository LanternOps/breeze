import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { fetchWithAuth } from "../../../stores/auth";
import ReadFailed from "../../shared/ReadFailed";
import { readBody, useRead, type Read } from "../../shared/states";

/** The policy a feature tab links to, for its read-only card. Never the answer for an earlier choice. */
export function useLinkedPolicySummary<T extends { name: string }>(
  fetchUrl: string | null | undefined,
  policyId: string | null,
): Read<T> {
  return useRead<T>(policyId && fetchUrl ? `${fetchUrl}/${policyId}` : null, async (url) => {
    const body = await readBody<{ data?: T } | T | null>(await fetchWithAuth(url));
    const policy = (body as { data?: T } | null)?.data ?? (body as T | null);
    if (typeof policy?.name !== "string") throw new Error("The linked policy came without its name");
    return policy;
  });
}

/** Said where the card of the chosen policy would be. */
export function LinkedPolicyReadFailed({ read }: { read: Read<unknown> }) {
  const { t } = useTranslation(["policies", "common"]);
  if (!read.error) return null;
  const message = t("policies:configurationPolicies.featureTabs.linkedPolicyFailed");
  if (!read.error.retryable) {
    return (
      <p role="alert" className="text-xs text-muted-foreground" data-testid="linked-policy-denied">
        {message}
        {read.error.kind === "forbidden" && <> {t("common:shared.accessDenied.message")}</>}
      </p>
    );
  }
  return <ReadFailed message={message} onRetry={read.reload} testId="linked-policy-failed" />;
}
