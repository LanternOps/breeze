import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type AddressInfo, type Server, type Socket } from 'net';

/**
 * SMTP_REQUIRE_TLS against a real nodemailer transport and a local SMTP
 * server that never offers STARTTLS. Nothing leaves the loopback interface.
 */

vi.mock('./sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

type PlainSmtp = { server: Server; port: number; commands: string[]; sockets: Set<Socket> };

/** A minimal plain-text SMTP server: greets, offers AUTH but never STARTTLS, accepts one message. */
async function startPlainSmtp(): Promise<PlainSmtp> {
  const commands: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.setEncoding('utf8');
    let buffered = '';
    let inData = false;
    socket.write('220 plain.test ESMTP\r\n');
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      if (inData) {
        const end = buffered.indexOf('\r\n.\r\n');
        if (end === -1) return;
        buffered = buffered.slice(end + 5);
        inData = false;
        commands.push('<message>');
        socket.write('250 queued\r\n');
      }
      let newline: number;
      while (!inData && (newline = buffered.indexOf('\r\n')) !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 2);
        const verb = line.split(' ')[0]!.toUpperCase();
        commands.push(verb);
        if (verb === 'EHLO') socket.write('250-plain.test\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n');
        else if (verb === 'AUTH') socket.write('235 authenticated\r\n');
        else if (verb === 'HELO' || verb === 'MAIL' || verb === 'RCPT' || verb === 'RSET' || verb === 'NOOP') socket.write('250 ok\r\n');
        else if (verb === 'DATA') { inData = true; socket.write('354 go ahead\r\n'); }
        else if (verb === 'QUIT') { socket.end('221 bye\r\n'); }
        else socket.write('502 not implemented\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port, commands, sockets };
}

const originalEnv = { ...process.env };
let smtp: PlainSmtp;

function useSmtp(extra: Record<string, string> = {}) {
  for (const key of Object.keys(process.env)) {
    if (/^(EMAIL_|SMTP_|RESEND_|MAILGUN_)/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    EMAIL_PROVIDER: 'smtp',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(smtp.port),
    SMTP_FROM: 'noreply@example.test',
    SMTP_TIMEOUT_MS: '5000',
    ...extra,
  });
}

async function send() {
  const { getEmailService } = await import('./email');
  const service = getEmailService();
  expect(service).not.toBeNull();
  return service!.sendEmail({
    to: ['user@example.test'],
    subject: 'Require TLS',
    html: '<p>hello</p>',
    purpose: 'ops.alert',
  });
}

describe('SMTP_REQUIRE_TLS', () => {
  beforeEach(async () => {
    vi.resetModules();
    smtp = await startPlainSmtp();
  });

  afterEach(async () => {
    for (const socket of smtp.sockets) socket.destroy();
    await new Promise<void>((resolve) => smtp.server.close(() => resolve()));
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('when true, refuses a server that does not offer STARTTLS and sends nothing', async () => {
    useSmtp({ SMTP_REQUIRE_TLS: 'true' });
    await expect(send()).rejects.toThrow();
    expect(smtp.commands).toContain('EHLO');
    expect(smtp.commands).not.toContain('MAIL');
    expect(smtp.commands).not.toContain('<message>');
  });

  it('when true, sends no credentials to a server that does not offer STARTTLS', async () => {
    useSmtp({ SMTP_REQUIRE_TLS: 'true', SMTP_USER: 'mailer', SMTP_PASS: 'not-a-real-password' });
    await expect(send()).rejects.toThrow();
    expect(smtp.commands).toContain('EHLO');
    expect(smtp.commands).not.toContain('AUTH');
    expect(smtp.commands).not.toContain('MAIL');
  });

  it('left unset, authenticates and delivers to that server as before', async () => {
    useSmtp({ SMTP_USER: 'mailer', SMTP_PASS: 'not-a-real-password' });
    await send();
    expect(smtp.commands).toContain('AUTH');
    expect(smtp.commands).toContain('<message>');
  });

  it('left unset, still delivers to that server as before', async () => {
    useSmtp();
    await send();
    expect(smtp.commands).toContain('MAIL');
    expect(smtp.commands).toContain('<message>');
  });

  it('set to false, still delivers to that server', async () => {
    useSmtp({ SMTP_REQUIRE_TLS: 'false' });
    await send();
    expect(smtp.commands).toContain('<message>');
  });

  it('an unrecognised value leaves email unconfigured rather than guessing', async () => {
    useSmtp({ SMTP_REQUIRE_TLS: 'sometimes' });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { getEmailService } = await import('./email');
    expect(getEmailService()).toBeNull();
    expect(smtp.commands).toEqual([]);
  });
});
