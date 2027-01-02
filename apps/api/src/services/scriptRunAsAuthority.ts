/**
 * Who may choose the identity a saved script runs as.
 *
 * `runAs` is part of the script: its author decides whether it runs with the
 * agent's own rights or as the logged-in user. Naming another identity is an
 * edit of what the script does, so it needs `scripts:write`. Whoever may only
 * run scripts runs them as saved.
 *
 * A run that starts now may name the saved identity, which changes nothing
 * ({@link choosesAnotherRunAs}):
 *  - a direct run (scriptExecution.ts) and a fleet remediation
 *    (fleetFindings/dispatch.ts), when it is requested;
 *  - the assistant's and MCP `run_script`, in `checkToolPermission`, so it is
 *    asked again when the request is approved and released, and once more in
 *    the handler (aiToolsScripts.ts).
 *
 * A definition that runs a script later must not name one at all, because the
 * author may change the script in between ({@link newRunAsChoices}):
 *  - an automation, and an automation in a configuration policy
 *    (configPolicyCodeAuthoring.ts);
 *  - the responses of a monitor (monitors/monitorService.ts);
 *  - a flow step, when the flow is enabled (flows/runAsChoices.ts).
 */
import { and, eq, isNull } from 'drizzle-orm';
import { db, getCurrentDbAccessContext, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { scripts } from '../db/schema/scripts';
import type { AuthContext } from '../middleware/auth';
import { isAutomationPrincipal } from '../middleware/principalKind';
import { getUserPermissions, hasPermission, PERMISSIONS, type UserPermissions } from './permissions';

export const RUN_AS_CHOICE_CODE = 'RUN_AS_REQUIRES_SCRIPTS_WRITE';
export const RUN_AS_CHOICE_MESSAGE =
  'Choosing the identity a script runs as requires the scripts:write permission. Leave runAs out to run the script as saved.';

/**
 * Whether `requested` names another identity than the saved one. `system` for
 * a script saved as `elevated` does not: it never has more rights than
 * `elevated`, neither runs as the logged-in user, and the run dialogs send it
 * for such a script because `elevated` cannot be asked for in a run request.
 */
export function choosesAnotherRunAs(requested: unknown, saved: string | null | undefined): boolean {
  if (requested === undefined || requested === null) return false;
  if (requested === saved) return false;
  return !(requested === 'system' && saved === 'elevated');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What a `run_script` action runs and as whom; null for one that names no identity. */
function runAsActionKey(action: unknown): string | null {
  if (!isRecord(action) || action.type !== 'run_script' || action.runAs === undefined || action.runAs === null) return null;
  const parameters = isRecord(action.parameters) ? action.parameters : {};
  return JSON.stringify([
    action.scriptId ?? action.script_id, action.runAs, Object.keys(parameters).sort().map((key) => [key, parameters[key]]),
  ]);
}

/**
 * Whether these actions hold an identity that is not already stored. One that
 * is stored with the same script and parameters is somebody's earlier choice,
 * so keeping it needs nothing more: otherwise nobody without the permission
 * could change anything else beside it.
 */
export function newRunAsChoices(actions: readonly unknown[], stored: readonly unknown[] = []): boolean {
  const kept = new Set(stored.map(runAsActionKey));
  return actions.map(runAsActionKey).some((key) => key !== null && !kept.has(key));
}

/** Permissions that were not resolved do not allow the choice. */
export function mayChooseRunAs(permissions: UserPermissions | null | undefined): boolean {
  return !!permissions
    && hasPermission(permissions, PERMISSIONS.SCRIPTS_WRITE.resource, PERMISSIONS.SCRIPTS_WRITE.action);
}

/** {@link mayChooseRunAs} for the person behind a tool call, on their live role. An agent or flow run has none. */
export async function callerMayChooseRunAs(auth: AuthContext): Promise<boolean> {
  if (isAutomationPrincipal(auth)) return false;
  return mayChooseRunAs(await getUserPermissions(auth.user.id, {
    partnerId: auth.partnerId || undefined,
    orgId: auth.orgId || undefined,
    scope: auth.scope,
  }));
}

/**
 * The saved identity of a script; null when there is none to compare with.
 * Read in system context: the caller learns only whether a choice is refused,
 * and one for a script that cannot be read is refused like any other.
 */
export async function savedRunAs(scriptId: unknown): Promise<string | null> {
  if (typeof scriptId !== 'string') return null;
  const read = () => db.select({ runAs: scripts.runAs }).from(scripts)
    .where(and(eq(scripts.id, scriptId), isNull(scripts.deletedAt))).limit(1);
  // Approving a request asks from inside a system context: no second connection beside it.
  const [row] = getCurrentDbAccessContext()?.scope === 'system'
    ? await read()
    : await runOutsideDbContext(() => withSystemDbAccessContext(read, 'scriptRunAsAuthority.savedRunAs'));
  return row?.runAs ?? null;
}
