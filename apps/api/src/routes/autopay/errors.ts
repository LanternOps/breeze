import type { ErrorHandler } from 'hono';
import { InvoiceServiceError } from '../../services/invoiceTypes';

/** Shared by staff, public-link and portal autopay routers. */
export const autopayErrorHandler: ErrorHandler = (err, c) => {
  if (err instanceof InvoiceServiceError) {
    // details carries a refusal's reason (e.g. payment_processing) the client must tell apart.
    const retryAfter = err.details?.retryAfterSeconds;
    if (err.status === 503 && typeof retryAfter === 'number') c.header('Retry-After', String(retryAfter));
    return c.json({ error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) }, err.status);
  }
  throw err;
};
