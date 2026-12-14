import { HTTPException } from 'hono/http-exception';
import { isStatementTimeoutError } from '../../db/requestStatementTimeout';
import { findDbSaturationError } from '../../middleware/dbSaturationResponse';
import { TicketServiceError } from '../ticketService';

export function redactAssistError(error: unknown, label: string): never {
  if (findDbSaturationError(error) || isStatementTimeoutError(error)
    || error instanceof TicketServiceError || error instanceof HTTPException) throw error;

  // Drizzle and its driver can both carry private text. Keep only diagnostic fields.
  const safe: Record<string, string> = {};
  const seen = new Set<object>();
  let current = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const node = current as Record<string, unknown>;
    for (const key of ['name', 'code', 'constraint_name', 'severity', 'routine']) {
      const value = node[key];
      if (typeof value === 'string' && (key !== 'code' || /^[0-9A-Z]{5}$/.test(value))) {
        safe[key] = value;
      }
    }
    current = node.cause;
  }
  throw new Error(label, { cause: safe });
}
