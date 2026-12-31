import { describe, expect, it } from 'vitest';
import { isStatementTimeoutError } from '../../db/requestStatementTimeout';
import { EmailTransportError } from '../email';
import { describeError, mailLinkError } from './errors';

/** As Drizzle wraps what the driver throws. */
const failedQuery = (cause: object) =>
  Object.assign(new Error('Failed query: insert into "mail_links" params: person@example.com', { cause }), { name: 'DrizzleQueryError' });
const pg = (code: string, message = 'nope person@example.com') => Object.assign(new Error(message), { name: 'PostgresError', code });

describe('describeError', () => {
  it.each([
    ['a database error behind a wrapper', failedQuery(pg('42501')), 'DrizzleQueryError (42501)'],
    ['a refused SMTP message', new EmailTransportError('550 person@example.com', { transport: 'smtp', smtpResponseCode: 550 }), 'EmailTransportError (550)'],
    ['a refused API key', new EmailTransportError('bad key', { transport: 'resend', statusCode: 401 }), 'EmailTransportError (401)'],
    ['a socket error', Object.assign(new Error('connect 10.0.0.1:25'), { code: 'ECONNREFUSED' }), 'Error (ECONNREFUSED)'],
    ['a code that is a sentence', Object.assign(new Error('x'), { code: 'mailbox person@example.com full' }), 'Error'],
    ['no error at all', 'person@example.com', 'unknown'],
  ])('names the class and the code of %s, and nothing it quotes', (_what, err, text) => {
    expect(describeError(err)).toBe(text);
  });
});

describe('mailLinkError', () => {
  it('keeps the code, and neither the message, the cause nor the stack of the original', () => {
    const error = mailLinkError('request not stored', failedQuery(pg('23505')));
    expect(error).toMatchObject({ code: '23505', message: '[mail-links] request not stored: DrizzleQueryError (23505)' });
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain('person@');
  });

  it('is still recognised as a statement timeout, and a statement ended on purpose is not', () => {
    const timeout = mailLinkError('read', failedQuery(pg('57014', 'canceling statement due to statement timeout')));
    expect(isStatementTimeoutError(timeout)).toBe(true);
    expect(isStatementTimeoutError(mailLinkError('read', failedQuery(pg('57014', 'canceling statement due to user request'))))).toBe(false);
  });
});
