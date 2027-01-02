import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

/**
 * Real nodemailer and real fetch against a small local server, so the test
 * covers what the transports really throw, not what a mock says they throw.
 */
const originalEnv = { ...process.env };
let server: Server | null = null;
const sockets = new Set<Socket>();
/** What the server got after DATA: proof that a message left Breeze. */
let received = '';

async function listen(onSocket: (socket: Socket) => void): Promise<number> {
  server = createServer((socket) => { sockets.add(socket); socket.on('error', () => {}); onSocket(socket); });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return (server!.address() as AddressInfo).port;
}
/** A mail server that answers every command, and does `end` when the whole message has arrived. */
const smtp = (answers: { greeting?: string; rcpt?: string; end?: (socket: Socket) => void }) => (socket: Socket) => {
  let inData = false;
  socket.write(`${answers.greeting ?? '220 test'}\r\n`);
  socket.on('data', (chunk) => {
    const text = chunk.toString();
    if (inData) {
      received += text;
      if (received.includes('\r\n.\r\n')) { inData = false; answers.end?.(socket); }
      return;
    }
    if (/^EHLO/i.test(text)) socket.write('250 test\r\n');
    else if (/^MAIL/i.test(text)) socket.write('250 ok\r\n');
    else if (/^RCPT/i.test(text)) socket.write(`${answers.rcpt ?? '250 ok'}\r\n`);
    else if (/^DATA/i.test(text)) { inData = true; socket.write('354 go\r\n'); }
    else socket.write('250 ok\r\n');
  });
};

async function failure(env: Record<string, string>): Promise<unknown> {
  vi.resetModules();
  for (const key of ['EMAIL_PROVIDER', 'RESEND_API_KEY', 'SMTP_USER', 'SMTP_PASS', 'MAILGUN_API_KEY', 'MAILGUN_DOMAIN']) delete process.env[key];
  Object.assign(process.env, { EMAIL_FROM: 'a@example.test', SMTP_FROM: 'a@example.test', MAILGUN_FROM: 'a@example.test' }, env);
  const { getEmailService } = await import('./email');
  try {
    await getEmailService()!.deliverRaw({ from: 'a@example.test', to: 'b@example.test', subject: 's', html: '<p>h</p>' });
  } catch (err) { return err; }
  throw new Error('the send was expected to fail');
}
const viaSmtp = (port: number) => failure({ EMAIL_PROVIDER: 'smtp', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(port), SMTP_TIMEOUT_MS: '1000' });
const viaMailgun = (port: number) => failure({ EMAIL_PROVIDER: 'mailgun', MAILGUN_API_KEY: 'k', MAILGUN_DOMAIN: 'mg.example.test',
  MAILGUN_BASE_URL: `http://127.0.0.1:${port}`, MAILGUN_TIMEOUT_MS: '1000' });
const refused = async (err: unknown) => (await import('./emailSendOutcome')).emailWasRefused(err);
async function closedPort(): Promise<number> {
  const port = await listen(() => {});
  await new Promise((resolve) => server!.close(resolve));
  server = null;
  return port;
}

beforeEach(() => { received = ''; });
afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  if (server) await new Promise((resolve) => server!.close(resolve));
  server = null;
  process.env = { ...originalEnv };
});

describe('nothing can have been sent', () => {
  it('SMTP: the server is not reachable', async () => {
    expect(await refused(await viaSmtp(await closedPort()))).toBe(true);
  });
  it('SMTP: the server never greets', async () => {
    expect(await refused(await viaSmtp(await listen(() => {})))).toBe(true);
  });
  it('SMTP: the server refuses at the greeting, the recipient, or the whole message', async () => {
    expect(await refused(await viaSmtp(await listen(smtp({ greeting: '421 busy' }))))).toBe(true);
    server!.close(); server = null;
    expect(await refused(await viaSmtp(await listen(smtp({ rcpt: '550 unknown' }))))).toBe(true);
    server!.close(); server = null;
    expect(await refused(await viaSmtp(await listen(smtp({ end: (s) => s.write('451 try later\r\n') }))))).toBe(true);
  });
  it('Mailgun: not reachable, or an answer that refuses the request', async () => {
    expect(await refused(await viaMailgun(await closedPort()))).toBe(true);
    const port = await listen((s) => s.on('data', () => s.end('HTTP/1.1 429 Too Many\r\ncontent-length: 0\r\n\r\n')));
    expect(await refused(await viaMailgun(port))).toBe(true);
  });
  it('a held send, and a partner lane that refused the message', async () => {
    const { EmailSendHeldError } = await import('./email');
    const { PartnerLaneSendFailure } = await import('./emailDomains/provider');
    expect(await refused(new EmailSendHeldError({ reason: 'over_cap', partnerId: 'p', purpose: 'invoice.sent', retryAt: new Date() }))).toBe(true);
    expect(await refused(new PartnerLaneSendFailure({ kind: 'message_rejected', detail: 'x' }))).toBe(true);
  });
});

describe('it may have been sent', () => {
  it('SMTP: the server took the message and never answered', async () => {
    const err = await viaSmtp(await listen(smtp({ end: () => {} })));
    expect(received).toContain('\r\n.\r\n');
    expect(await refused(err)).toBe(false);
  });
  it('SMTP: the connection broke after the message', async () => {
    const err = await viaSmtp(await listen(smtp({ end: (s) => s.destroy() })));
    expect(received).toContain('\r\n.\r\n');
    expect(await refused(err)).toBe(false);
  });
  it('Mailgun: no answer, a broken connection, a server error', async () => {
    expect(await refused(await viaMailgun(await listen(() => {})))).toBe(false);
    server!.close(); server = null;
    expect(await refused(await viaMailgun(await listen((s) => s.on('data', () => s.destroy()))))).toBe(false);
    server!.close(); server = null;
    const port = await listen((s) => s.on('data', () => s.end('HTTP/1.1 502 Bad\r\ncontent-length: 0\r\n\r\n')));
    expect(await refused(await viaMailgun(port))).toBe(false);
  });
  it('an unclear partner lane, a request timeout answer, and anything unknown', async () => {
    const { EmailTransportError } = await import('./email');
    const { PartnerLaneSendFailure } = await import('./emailDomains/provider');
    expect(await refused(new PartnerLaneSendFailure({ kind: 'ambiguous', detail: 'x' }))).toBe(false);
    expect(await refused(new EmailTransportError('x', { transport: 'mailgun', statusCode: 408 }))).toBe(false);
    // What the Resend SDK says when its request got no answer.
    expect(await refused(new EmailTransportError('x', { transport: 'resend', providerErrorName: 'application_error' }))).toBe(false);
    expect(await refused(new Error('unknown'))).toBe(false);
    expect(await refused(undefined)).toBe(false);
  });
});
