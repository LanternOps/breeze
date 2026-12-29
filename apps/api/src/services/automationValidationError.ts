/**
 * An automation definition that cannot be saved as given (a bad action, a bad
 * trigger). Routes and tools answer it with 400 and its message.
 *
 * Its own module so a light caller (the config-policy trigger list,
 * services/configPolicyAutomationTriggers.ts) can extend it without loading
 * the automation runtime; automationRuntime.ts re-exports it, so every
 * existing import and `instanceof` check sees the same class.
 */
export class AutomationValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AutomationValidationError';
  }
}
