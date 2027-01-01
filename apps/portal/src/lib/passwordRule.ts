import { z } from 'zod';

/**
 * The rule for a new password: the server's own (`isPasswordStrong` in
 * `apps/api/src/services/password.ts`), so that a form refuses what the server would.
 */
export const passwordRule = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128, 'Password must be at most 128 characters')
  .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
  .regex(/[a-z]/, 'Password must contain at least one lowercase letter')
  .regex(/[0-9]/, 'Password must contain at least one number');
