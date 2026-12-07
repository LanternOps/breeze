import type { MiddlewareHandler } from 'hono';
import type { HelperPrincipalRow } from '../services/helperPrincipalTokens';

declare module 'hono' {
  interface ContextVariableMap {
    allowAssistPrincipal: boolean;
    helperPrincipal: Pick<HelperPrincipalRow, 'id' | 'principalKey' | 'principalKind' | 'displayUsername'> | null;
  }
}

// Only the core personal routes opt into this credential. Extension routes
// invoke helperAuth independently and retain their own credential contract.
export const allowAssistPrincipal: MiddlewareHandler = async (c, next) => {
  c.set('allowAssistPrincipal', true);
  await next();
};

export const requireAssistPrincipal: MiddlewareHandler = async (c, next) => {
  if (!c.get('helperPrincipal') && c.get('helperDevice').assistIdentityEnforcedAt) {
    return c.json({ code: 'principal_required' }, 401);
  }
  await next();
};
