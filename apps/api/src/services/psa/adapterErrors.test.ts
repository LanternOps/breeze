/**
 * What every adapter reports when the PSA answers with something other than the
 * expected JSON: the status, and the text when it reads as an error message.
 * Credentials of the connection are masked in it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PSA_PROVIDERS, type PsaProviderId } from '@breeze/shared';

vi.mock('./http', async (importActual) => ({
  ...(await importActual<typeof import('./http')>()),
  psaFetch: vi.fn(),
}));

import { psaFetch } from './http';
import { createPSAProvider } from './index';
import { PSA_ADAPTER_ERROR_BODY_MAX, isOrgImportCapableProvider } from './types';

const psaFetchMock = vi.mocked(psaFetch);
const basic = (pair: string) => Buffer.from(pair).toString('base64');

interface AdapterCase {
  vendor: string;
  credentials: Record<string, string>;
  /** Everything of the connection that must never come back, encoded forms included. */
  secrets: string[];
  /** The vendor's own answer to a wrong key, and the text a technician needs from it. */
  wrongKey: { body: unknown; text: string };
}

const CASES: Record<PsaProviderId, AdapterCase> = {
  jira: {
    vendor: 'Jira',
    credentials: { baseUrl: 'https://acme.example.com', email: 'agent@example.com', apiToken: 'jira-token-1' },
    secrets: ['agent@example.com', 'jira-token-1', basic('agent@example.com:jira-token-1')],
    wrongKey: {
      body: { errorMessages: ['You do not have permission to view this.'], errors: { project: 'project is required' } },
      text: 'You do not have permission to view this.; project: project is required',
    },
  },
  servicenow: {
    vendor: 'ServiceNow',
    credentials: { baseUrl: 'https://acme.example.com', username: 'svc-breeze', password: 'pass word+1' },
    secrets: ['svc-breeze', 'pass word+1', 'pass%20word%2B1', basic('svc-breeze:pass word+1')],
    wrongKey: {
      body: { error: { message: 'User Not Authenticated', detail: 'Required to provide Auth information' }, status: 'failure' },
      text: 'User Not Authenticated; Required to provide Auth information',
    },
  },
  connectwise: {
    vendor: 'ConnectWise',
    credentials: {
      baseUrl: 'https://acme.example.com', companyId: 'acmeco', publicKey: 'pub-key-1', privateKey: 'priv-key-1', clientId: 'client-id-1',
    },
    secrets: ['acmeco', 'pub-key-1', 'priv-key-1', 'client-id-1', basic('acmeco+pub-key-1:priv-key-1')],
    wrongKey: { body: { code: 'Unauthorized', message: 'Username or password incorrect' }, text: 'Username or password incorrect' },
  },
  autotask: {
    vendor: 'Autotask',
    credentials: { baseUrl: 'https://acme.example.com', username: 'api-user-1', secret: 'at-secret-1', integrationCode: 'int-code-1' },
    secrets: ['api-user-1', 'at-secret-1', 'int-code-1'],
    wrongKey: { body: { errors: ['The logged in Resource is locked out.'] }, text: 'The logged in Resource is locked out.' },
  },
  freshservice: {
    vendor: 'Freshservice',
    credentials: { baseUrl: 'https://acme.example.com', apiKey: 'fs-api-key-1' },
    secrets: ['fs-api-key-1', basic('fs-api-key-1:X')],
    wrongKey: {
      body: { code: 'invalid_credentials', message: 'You have to be logged in to perform this action.' },
      text: 'You have to be logged in to perform this action.',
    },
  },
  zendesk: {
    vendor: 'Zendesk',
    credentials: { baseUrl: 'https://acme.example.com', email: 'agent@example.com', apiToken: 'zd-token-1' },
    secrets: ['agent@example.com', 'zd-token-1', basic('agent@example.com/token:zd-token-1')],
    wrongKey: { body: { error: "Couldn't authenticate you" }, text: "Couldn't authenticate you" },
  },
};

const answer = (status: number, contentType: string | null, body: string) => {
  const response = new Response(body, { status });
  if (contentType === null) response.headers.delete('content-type');
  else response.headers.set('content-type', contentType);
  return response;
};
const JSON_TYPE = 'application/json; charset=utf-8';

beforeEach(() => psaFetchMock.mockReset());

describe.each(PSA_PROVIDERS)('%s: answers other than the expected JSON', (provider) => {
  const { vendor, credentials, secrets, wrongKey } = CASES[provider];
  const adapter = () => createPSAProvider(provider, credentials, {});
  const testWith = async (response: Response) => {
    psaFetchMock.mockResolvedValueOnce(response);
    const result = await adapter().testConnection();
    expect(result.success).toBe(false);
    return result.message;
  };

  it('tells a wrong key from a wrong address', async () => {
    expect(await testWith(answer(401, JSON_TYPE, JSON.stringify(wrongKey.body))))
      .toBe(`${vendor} API error (401): ${wrongKey.text}`);
    expect(await testWith(answer(404, 'text/html', '<html><title>Not here</title></html>')))
      .toBe(`${vendor} API error (404)`);
    expect(await testWith(answer(404, 'text/plain', '404 page not found\n')))
      .toBe(`${vendor} API error (404): 404 page not found`);
  });

  it.each([
    ['JSON that is no error message', JSON_TYPE, '{"AccessKeyId":"AKIA-1","value":"internal"}'],
    ['a JSON list', JSON_TYPE, '["internal","values"]'],
    ['JSON that does not parse', JSON_TYPE, '{"message":"internal'],
    ['an HTML page', 'text/html', '<h1>internal</h1>'],
    ['XML', 'application/xml', '<error>internal</error>'],
    ['no content type', null, '{"message":"internal"}'],
    ['a plain-text document', 'text/plain', 'instance-id\nami-id\ninternal'],
    ['plain-text settings', 'text/plain', 'internal=1'],
    ['one long plain-text token', 'text/plain', 'internal'.repeat(8)],
  ])('reports only the status for %s', async (_label, contentType, body) => {
    expect(await testWith(answer(500, contentType, body))).toBe(`${vendor} API error (500)`);
  });

  it('removes the credentials of the connection, also when they arrive encoded or escaped', async () => {
    const message = await testWith(answer(400, JSON_TYPE, JSON.stringify({ message: `Bad request for ${secrets.join(' and ')}` })));
    expect(message).toContain(`${vendor} API error (400): Bad request for`);
    for (const secret of secrets) expect(message).not.toContain(secret);

    // `&#x2d;` is `-`: an escaped echo must not be put together again.
    const escaped = secrets[secrets.length > 1 ? 1 : 0]!.replace(/-/g, '&#x2d;');
    const second = await testWith(answer(400, JSON_TYPE, JSON.stringify({ message: `Unknown user ${escaped}` })));
    for (const secret of secrets) expect(second).not.toContain(secret);
  });

  it('cuts a long message', async () => {
    const message = await testWith(answer(400, JSON_TYPE, JSON.stringify({ message: 'word '.repeat(500) })));
    expect(PSA_ADAPTER_ERROR_BODY_MAX).toBe(200);
    expect(message.length).toBeLessThanOrEqual(`${vendor} API error (400): `.length + PSA_ADAPTER_ERROR_BODY_MAX);
    expect(message).toContain('word word');
  });

  it('does not quote a success answer that is not JSON', async () => {
    const message = await testWith(answer(200, 'text/html', '<!DOCTYPE html><p>internal page</p>'));
    expect(message).toContain(`${vendor} returned an unreadable`);
    expect(message).toContain('200');
    expect(message).not.toMatch(/DOCTYPE|internal|Unexpected token/);
  });

  it('applies outside the connection test as well', async () => {
    psaFetchMock.mockResolvedValueOnce(answer(500, JSON_TYPE, '{"value":"internal"}'));
    // Jira lists no companies.
    const call = isOrgImportCapableProvider(provider) ? adapter().getCompanies() : adapter().getTicket('BRZ-1');
    await expect(call).rejects.toThrow(new RegExp(`^${vendor} API error \\(500\\)$`));
  });
});

describe('jira: the name in the success message', () => {
  const connect = (body: string, status = 200) => {
    psaFetchMock.mockResolvedValueOnce(status === 204 ? new Response(null, { status }) : answer(status, JSON_TYPE, body));
    return createPSAProvider('jira', CASES.jira.credentials, {}).testConnection();
  };

  it('shows the name, cut to 100 characters', async () => {
    expect(await connect('{"displayName":"  Ada Lovelace "}')).toMatchObject({ success: true, message: 'Connected as Ada Lovelace' });
    const { success, message } = await connect(JSON.stringify({ displayName: 'n'.repeat(5000) }));
    expect(success).toBe(true);
    expect(message).toBe(`Connected as ${'n'.repeat(100)}`);
  });

  it.each(['{}', '{"displayName":""}', '{"displayName":"  "}', '{"displayName":{"internal":1}}', '{"displayName":7}', '["internal"]', 'null', '"internal"'])(
    'fails for an answer without a name: %s', async (body) => {
      const unreadable = await connect('<p>internal</p>');
      expect(unreadable.message).toContain('Jira returned an unreadable answer (200)');
      expect(await connect(body)).toEqual({ success: false, message: unreadable.message });
    });

  it('fails for an empty answer', async () => {
    const { success, message } = await connect('', 204);
    expect(success).toBe(false);
    expect(message).toContain('Jira returned an unreadable answer');
  });
});

describe('field names in error messages', () => {
  const failWith = async (provider: PsaProviderId, body: unknown) => {
    psaFetchMock.mockResolvedValueOnce(answer(400, JSON_TYPE, JSON.stringify(body)));
    return (await createPSAProvider(provider, CASES[provider].credentials, {}).testConnection()).message;
  };

  it('keeps every field of a Jira error, also one called like a text key', async () => {
    expect(await failWith('jira', { errorMessages: [], errors: { description: 'Description is required.', project: 'project is required' } }))
      .toBe('Jira API error (400): description: Description is required.; project: project is required');
  });

  it('reads the details of a Zendesk error by field', async () => {
    expect(await failWith('zendesk', {
      error: 'RecordInvalid', description: 'Record validation errors',
      details: { subject: [{ description: 'cannot be blank', error: 'BlankValue' }], priority: 'is not valid' },
    })).toBe('Zendesk API error (400): RecordInvalid; Record validation errors; subject: BlankValue; subject: cannot be blank; priority: is not valid');
  });

  it('puts the field of a Freshservice error in front of its text', async () => {
    expect(await failWith('freshservice', {
      description: 'Validation failed', errors: [{ field: 'priority', message: 'It should be a Number', code: 'datatype_mismatch' }],
    })).toBe('Freshservice API error (400): priority: It should be a Number; Validation failed');
  });

  it('does not put a name in front of the text of a nested message', async () => {
    expect(await failWith('zendesk', { errors: { message: 'Not allowed' } })).toBe('Zendesk API error (400): Not allowed');
  });

  it('does not read details without an error text beside them', async () => {
    expect(await failWith('zendesk', { details: { region: 'internal', role: ['internal'] } })).toBe('Zendesk API error (400)');
  });
});

describe('changed forms of a credential', () => {
  // Characters that differ between base64 and base64url, and that JSON escapes.
  const password = 'Pa"ss\\Wo/rd???';
  const credentials = { baseUrl: 'https://acme.example.com', username: 'svc-breeze', password };
  const header = basic(`svc-breeze:${password}`);
  it('uses a password whose two base64 alphabets differ', () => {
    expect(Buffer.from(password).toString('base64url')).not.toBe(basic(password).replace(/=+$/, ''));
  });
  const unicode = [...password].map((char) => `\\u${char.codePointAt(0)!.toString(16).padStart(4, '0')}`).join('');

  it('shows only the status when escapes are nested deeper than in any message', async () => {
    psaFetchMock.mockResolvedValueOnce(answer(400, JSON_TYPE, JSON.stringify({ message: `Unknown \\u005c${'u005c'.repeat(5000)}` })));
    expect((await createPSAProvider('servicenow', credentials, {}).testConnection()).message).toBe('ServiceNow API error (400)');
  });

  it.each([
    ['upper case', password.toUpperCase()],
    ['lower case', password.toLowerCase()],
    ['an upper-case user name', 'SVC-BREEZE'],
    ['base64url', Buffer.from(password).toString('base64url')],
    ['the header value in base64url', Buffer.from(`svc-breeze:${password}`).toString('base64url')],
    ['base64 without padding', header.replace(/=+$/, '')],
    ['lower-case percent encoding', encodeURIComponent(password).replace(/%../g, (hex) => hex.toLowerCase())],
    ['JSON escapes', JSON.stringify(password).slice(1, -1)],
    ['JSON escapes with an escaped slash', JSON.stringify(password).slice(1, -1).replace('/', '\\/')],
    ['unicode escapes', unicode],
    ['upper-case unicode escapes', unicode.replace(/[0-9a-f]{4}/g, (hex) => hex.toUpperCase())],
    ['escapes that are escaped again', JSON.stringify(JSON.stringify(password).slice(1, -1)).slice(1, -1)],
  ])('masks %s', async (_label, form) => {
    for (const [type, body] of [
      ['text/plain', `Unknown value ${form} given`],
      [JSON_TYPE, JSON.stringify({ message: `Unknown value ${form} given` })],
    ] as const) {
      psaFetchMock.mockResolvedValueOnce(answer(400, type, body));
      const { message } = await createPSAProvider('servicenow', credentials, {}).testConnection();
      // A plain text with a word this long is not shown at all.
      if (type === 'text/plain' && form.length > 40) expect(message).toBe('ServiceNow API error (400)');
      else expect(message).toBe('ServiceNow API error (400): Unknown value ******** given');
    }
  });
});

it('removes credentials that a stored base URL carries', async () => {
  psaFetchMock.mockResolvedValueOnce(answer(400, JSON_TYPE, JSON.stringify({ message: 'No route for urluser urlpass%21 urlpass! key-in-query' })));
  const provider = createPSAProvider('zendesk', {
    ...CASES.zendesk.credentials, baseUrl: 'https://urluser:urlpass%21@acme.example.com/?k=key-in-query',
  }, {});
  const { message } = await provider.testConnection();
  expect(message).toContain('No route for');
  expect(message).not.toMatch(/urluser|urlpass|key-in-query/);
});

it('leaves no part of an escaped credential with a space at the cut', async () => {
  const { credentials } = CASES.servicenow;
  // `&#x70;` is `p`. The cut at 200 characters falls inside the credential.
  const echo = credentials.password!.replace('p', '&#x70;');
  psaFetchMock.mockResolvedValueOnce(answer(400, JSON_TYPE, JSON.stringify({ message: `${'w '.repeat(96)}${echo} and more` })));
  const { message } = await createPSAProvider('servicenow', credentials, {}).testConnection();
  expect(message).toContain('w w w');
  expect(message).not.toContain('pass');
});
