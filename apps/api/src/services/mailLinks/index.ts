export { deliverMailLink, settleFailedSend, type EmailService, type MailLinkHandler, type MailLinkHandlers, type MailPlan } from './deliver';
export { describeError, mailLinkError, MailTakenOverError } from './errors';
export { hashMailLinkToken } from './payload';
export { enqueueMailLink, isMailLinkJob, type MailLinkJobData } from './queue';
export {
  adoptMailLink,
  attachToken,
  createMailLink,
  mailCooldownUntil,
  markMailLinkUsed,
  peekMailLink,
  replacedSince,
  requestMailLink,
  settleMail,
  takeMailLink,
  type MailClaim,
  type MailLinkRead,
} from './store';
