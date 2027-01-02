import { once } from 'node:events';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import nodemailer from 'nodemailer';
import { afterAll, describe, expect, it } from 'vitest';
import { INVITE_TOKEN_TTL_SECONDS } from '../../routes/auth/schemas';
import { INVITE_TTL_SECONDS, RESET_TTL_SECONDS, SELF_REGISTER_TTL_SECONDS } from '../../routes/portal/schemas';
import { EmailSendHeldError, EmailTransportError } from '../email';
import { classifyMailFailure, lifetimeStartsAtMail, MAIL_LINK_LIFETIME_SECONDS, mailUntilSeconds } from './policy';

describe('mail link figures', () => {
  it('keeps every link as long as its mail and its page say', () => {
    expect(MAIL_LINK_LIFETIME_SECONDS).toEqual({
      password_reset: 3600,
      signup: 3600,
      staff_invite: INVITE_TOKEN_TTL_SECONDS,
      portal_invite: INVITE_TTL_SECONDS,
      portal_password_reset: RESET_TTL_SECONDS,
      portal_self_register: SELF_REGISTER_TTL_SECONDS,
    });
  });

  it('never owes a mail longer than its link works, nor longer than a day', () => {
    expect(mailUntilSeconds('portal_self_register')).toBe(1800);
    expect(mailUntilSeconds('password_reset')).toBe(3600);
    expect(mailUntilSeconds('staff_invite')).toBe(86_400);
  });

  it('counts the hour of a sign-up from the sign-up, not from a late mail', () => {
    expect(lifetimeStartsAtMail('signup')).toBe(false);
    expect(lifetimeStartsAtMail('password_reset')).toBe(true);
  });
});

const servers: Server[] = [];
afterAll(() => { for (const server of servers) server.close(); });

describe('classifyMailFailure', () => {
  const smtp = (smtpResponseCode?: number) => new EmailTransportError('x', { transport: 'smtp', smtpResponseCode });
  const http = (statusCode: number) => new EmailTransportError('x', { transport: 'mailgun', statusCode });

  it.each([
    ['a mailbox that does not exist', smtp(550), 'permanent'],
    ['a message the provider rejects', http(422), 'permanent'],
    ['a temporary SMTP refusal', smtp(451), 'refused'],
    ['a refused SMTP login', smtp(535), 'refused'],
    ['a wrong API key', http(401), 'refused'],
    ['a rate limit', http(429), 'refused'],
    ['a server error of the provider', http(502), 'unknown'],
    ['a lost SMTP connection', smtp(), 'unknown'],
    ['a timeout', new Error('Mailgun request timed out after 120000ms'), 'unknown'],
    ['a refused connection', Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), 'refused'],
    ['a refused connection inside fetch', new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ENOTFOUND' }) }), 'refused'],
    ['something that is not an error', 'oops', 'unknown'],
  ])('%s', (_name, err, kind) => {
    expect(classifyMailFailure(err).kind).toBe(kind);
  });

  // The library's own errors, because the most common outage, a mail server that
  // does not answer, must not use up the two mails of a request.
  it('knows from real SMTP errors that nothing left before the server greeted, and that a lost session is unsure', async () => {
    const attempt = async (port: number) => {
      // The greeting limit comes first: on loopback, equal limits would end at the same moment.
      const transport = nodemailer.createTransport({ host: '127.0.0.1', port, connectionTimeout: 300, greetingTimeout: 300, socketTimeout: 600, ignoreTLS: true });
      return transport.sendMail({ from: 'a@example.com', to: 'b@example.com', subject: 's', text: 't' }).then(
        () => { throw new Error('sent'); },
        (err: Error) => classifyMailFailure(new EmailTransportError(err.message, { transport: 'smtp' }, { cause: err })).kind,
      );
    };
    const serve = async (onConnection: (socket: Socket) => void) => {
      const server = createServer(onConnection).listen(0, '127.0.0.1');
      await once(server, 'listening');
      servers.push(server);
      return (server.address() as AddressInfo).port;
    };

    const silent = await serve(() => undefined);
    expect(await attempt(silent)).toBe('refused');

    // Takes the message and never confirms it.
    const vanishing = await serve((socket) => {
      socket.write('220 ready\r\n');
      let inData = false;
      socket.on('data', (chunk) => {
        if (inData) return;
        const line = chunk.toString();
        inData = line.startsWith('DATA');
        socket.write(inData ? '354 go\r\n' : '250 ok\r\n');
      });
    });
    expect(await attempt(vanishing)).toBe('unknown');

    const closed = await serve(() => undefined);
    await new Promise((resolve) => { servers.pop()!.close(resolve); });
    expect(await attempt(closed)).toBe('refused');
  });

  it('keeps the time at which a held mail may go', () => {
    const retryAt = new Date('2027-01-01T00:00:00Z');
    expect(classifyMailFailure(new EmailSendHeldError({ reason: 'daily_cap' as never, partnerId: 'p', purpose: 'x', retryAt })))
      .toEqual({ kind: 'refused', retryAt });
  });
});
