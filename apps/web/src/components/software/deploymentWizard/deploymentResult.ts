/** What `POST /software/deployments` answered. */
export interface DeploymentResult {
  id?: string;
  status?: string;
  message?: string;
  /** One per platform when the API split a mixed Windows and macOS deployment. */
  deployments?: unknown[];
  warnings: string[];
}

export function parseDeploymentResult(data: unknown): DeploymentResult {
  const raw = data as { data?: unknown; deployments?: unknown[]; warnings?: unknown };
  const d = raw?.data ?? data;
  return {
    ...((d ?? {}) as { id?: string; status?: string; message?: string }),
    deployments: raw?.deployments,
    warnings: Array.isArray(raw?.warnings) ? raw.warnings.filter((w): w is string => typeof w === "string") : [],
  };
}

/**
 * A deploy POST returns HTTP 200 even when the server fails the deployment up front
 * (built-in EDR packages: target org unmapped / integration disconnected). runAction's
 * isApiFailure does NOT treat a `{ status: 'failed' }` body as a failure, so callers
 * must check explicitly. Returns the user-facing message, or null on success.
 */
export function extractDeployFailure(
  result:
    | {
        status?: string;
        message?: string;
        [key: string]: unknown;
      }
    | null
    | undefined,
): string | null {
  if (result?.status === "failed") return result.message ?? "Deployment failed";
  return null;
}
