import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { z } from 'zod';
import { formatZodError, optionalJsonValidator, zValidator } from './validation';

describe('zValidator wrapper (issue #2201)', () => {
  const schema = z
    .object({
      name: z.string().min(1, 'Name is required'),
      email: z.string().email('Invalid email'),
    })
    .strict();

  function makeApp() {
    const app = new Hono();
    app.post('/things', zValidator('json', schema), (c) => {
      const body = c.req.valid('json');
      return c.json({ ok: true, name: body.name });
    });
    return app;
  }

  it('returns a readable string-first 400 body with field paths and messages', async () => {
    const app = makeApp();
    const res = await app.request('/things', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '', email: 'not-an-email' }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();

    // String-first contract: `error` is a string, never a serialized ZodError.
    expect(typeof body.error).toBe('string');
    expect(body.error).toContain('name: Name is required');
    expect(body.error).toContain('email: Invalid email');
    expect(body.success).toBeUndefined();

    // Structured details for programmatic consumers.
    expect(body.details.fieldErrors).toEqual({
      name: ['Name is required'],
      email: ['Invalid email'],
    });
    expect(body.details.formErrors).toEqual([]);
  });

  it('surfaces unrecognized keys from strict schemas as formErrors', async () => {
    const app = makeApp();
    const res = await app.request('/things', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'a', email: 'a@b.co', maxUses: 5 }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    // The offending key name must be visible to the caller (see
    // enrollmentKeys_strict.test.ts / issue #945).
    expect(body.error).toContain('maxUses');
    expect(body.details.formErrors.join(' ')).toContain('maxUses');
  });

  it('passes validated data through on success', async () => {
    const app = makeApp();
    const res = await app.request('/things', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Widget', email: 'a@b.co' }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, name: 'Widget' });
  });

  it('lets a custom hook Response win (orgs.ts /partners/me pattern)', async () => {
    const app = new Hono();
    app.post(
      '/custom',
      zValidator('json', schema, (result, c) => {
        if (!result.success && result.error.issues.some((i) => i.path[0] === 'email')) {
          return c.json({ error: 'custom email error' }, 422);
        }
      }),
      (c) => c.json({ ok: true })
    );

    const res = await app.request('/custom', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'a', email: 'nope' }),
    });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe('custom email error');
  });

  it('awaits an async custom hook so its Response wins', async () => {
    const app = new Hono();
    app.post(
      '/custom',
      zValidator('json', schema, async (result, c) => {
        await Promise.resolve();
        if (!result.success) return c.json({ error: 'async hook error' }, 422);
      }),
      (c) => c.json({ ok: true })
    );

    const res = await app.request('/custom', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '', email: 'a@b.co' }),
    });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe('async hook error');
  });

  it('honors the base package {response: Response} hook return shape', async () => {
    const app = new Hono();
    app.post(
      '/custom',
      zValidator('json', schema, (result, c) => {
        // The base @hono/zod-validator honors this wrapper shape even on
        // SUCCESSFUL validation — dropping it would let the request proceed.
        if (result.success && result.data.name === 'forbidden') {
          return { response: c.json({ error: 'forbidden name' }, 403) } as unknown as Response;
        }
      }),
      (c) => c.json({ ok: true })
    );

    const res = await app.request('/custom', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'forbidden', email: 'a@b.co' }),
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('forbidden name');
  });

  it('falls through to the readable default when a custom hook returns nothing', async () => {
    const app = new Hono();
    app.post(
      '/custom',
      zValidator('json', schema, (result, c) => {
        if (!result.success && result.error.issues.some((i) => i.path[0] === 'email')) {
          return c.json({ error: 'custom email error' }, 422);
        }
      }),
      (c) => c.json({ ok: true })
    );

    const res = await app.request('/custom', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '', email: 'a@b.co' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('name: Name is required');
    expect(body.details.fieldErrors).toEqual({ name: ['Name is required'] });
  });

  it('validates non-json targets (query) with the same contract', async () => {
    const app = new Hono();
    app.get(
      '/list',
      zValidator('query', z.object({ orgId: z.string().uuid('Invalid org id') })),
      (c) => c.json({ ok: true })
    );

    const res = await app.request('/list?orgId=nope');
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('orgId: Invalid org id');
  });
});

describe('formatZodError', () => {
  it('joins nested paths with dots and groups repeated fields', () => {
    const result = formatZodError({
      issues: [
        { path: ['contacts', 0, 'email'], message: 'Invalid email' },
        { path: ['contacts', 0, 'email'], message: 'Too short' },
        { path: [], message: 'Unrecognized key: "extra"' },
      ],
    });
    expect(result.error).toBe(
      'Unrecognized key: "extra"; contacts.0.email: Invalid email; Too short'
    );
    expect(result.details).toEqual({
      formErrors: ['Unrecognized key: "extra"'],
      fieldErrors: { 'contacts.0.email': ['Invalid email', 'Too short'] },
    });
  });

  it('carries an error code named by a custom issue as `code`', () => {
    const schema = z.object({
      rule: z.unknown().superRefine((_v, ctx) => {
        ctx.addIssue({ code: 'custom', message: 'A filter may hold at most 500 conditions', params: { code: 'FILTER_TOO_LARGE' } });
      }),
    });
    const result = schema.safeParse({ rule: {} });
    expect(result.success).toBe(false);
    expect(formatZodError(result.error!)).toEqual({
      error: 'rule: A filter may hold at most 500 conditions',
      code: 'FILTER_TOO_LARGE',
      details: { formErrors: [], fieldErrors: { rule: ['A filter may hold at most 500 conditions'] } },
    });
  });

  it('sends the first named code when several issues name one', () => {
    const coded = (code: string) => z.unknown().superRefine((_v, ctx) => {
      ctx.addIssue({ code: 'custom', message: code, params: { code } });
    });
    const result = z.object({ a: coded('FILTER_TOO_LARGE'), b: coded('TOO_MANY_DEVICES') }).safeParse({ a: 1, b: 1 });
    expect(formatZodError(result.error!).code).toBe('FILTER_TOO_LARGE');
  });

  it('adds no `code` when no issue names one', () => {
    const result = z.object({ a: z.string() }).safeParse({ a: 1 });
    expect(formatZodError(result.error!)).not.toHaveProperty('code');
  });

  it('falls back to a generic message when there are no issues', () => {
    expect(formatZodError({ issues: [] }).error).toBe('Validation failed');
  });

  it('recurses into invalid_union branch errors instead of emitting bare "Invalid input"', async () => {
    // Wire-level check: zod v4 buries union branch failures in a nested
    // `errors` array and the union issue's own message is just "Invalid
    // input" — the 400 body must surface the actionable branch messages.
    const app = new Hono();
    app.post(
      '/union',
      zValidator(
        'json',
        z.object({
          target: z.union([
            z.object({ kind: z.literal('device'), deviceId: z.string().min(1) }),
            z.object({ kind: z.literal('org'), orgId: z.string().min(1) }),
          ]),
        })
      ),
      (c) => c.json({ ok: true })
    );

    const res = await app.request('/union', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: { kind: 'device' } }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    // Branch detail (the missing deviceId / wrong literal) must be present,
    // not just the union's own generic message.
    expect(body.error).not.toBe('target: Invalid input');
    expect(JSON.stringify(body.details.fieldErrors)).toContain('target.deviceId');
  });

  it('never surfaces a regex pattern from a message-less .regex() (#8369)', () => {
    // zod v4's default regex message is "Invalid string: must match pattern
    // /^.../" — the raw pattern is an implementation detail, not user copy.
    // Many schemas still call .regex() without a message, so the formatter
    // scrubs it centrally; explicit messages pass through untouched.
    const schema = z.object({
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
      batchSize: z.union([z.number().positive(), z.string().regex(/^\d+%$/)]),
      slug: z.string().regex(/^[a-z]+$/, 'Use lowercase letters only'),
    });
    const parsed = schema.safeParse({ color: 'red', batchSize: '25pct', slug: 'ABC' });
    expect(parsed.success).toBe(false);
    const result = formatZodError(parsed.error!);
    const wire = JSON.stringify(result);
    expect(wire).not.toContain('/^');
    expect(wire).not.toMatch(/must match pattern/i);
    expect(result.details.fieldErrors.color).toEqual(['Invalid format']);
    expect(result.details.fieldErrors.slug).toEqual(['Use lowercase letters only']);
  });

  it('leaves non-regex format messages alone (#8369)', () => {
    const parsed = z.object({ email: z.string().email() }).safeParse({ email: 'nope' });
    expect(parsed.success).toBe(false);
    const original = parsed.error!.issues[0]!.message;
    expect(original).not.toBe('Invalid format');
    expect(formatZodError(parsed.error!).details.fieldErrors.email).toEqual([original]);
  });

  it('collapses duplicate messages produced by identical union branches', () => {
    const result = formatZodError({
      issues: [
        {
          path: ['value'],
          message: 'Invalid input',
          code: 'invalid_union',
          errors: [
            [{ path: [], message: 'Too small' }],
            [{ path: [], message: 'Too small' }],
          ],
        },
      ],
    });
    expect(result.details.fieldErrors).toEqual({ value: ['Too small'] });
    expect(result.error).toBe('value: Too small');
  });
});

describe('optionalJsonValidator (#2777)', () => {
  const schema = z
    .object({
      count: z.unknown().optional(),
      ttlMinutes: z.number().int().min(1).max(525_600).optional(),
    })
    .strict();

  function makeApp() {
    const app = new Hono();
    app.post('/tokens', optionalJsonValidator(schema), (c) => {
      const body = c.req.valid('json');
      return c.json({ ok: true, ttlMinutes: body.ttlMinutes ?? 60 });
    });
    return app;
  }

  // The regression this helper exists for: fetchWithAuth sets
  // `Content-Type: application/json` on EVERY request, so a bodyless POST
  // (first-run guided setup) hits Hono's json validator with an empty body
  // and gets a plain-text 400 "Malformed JSON in request body".
  it('treats a bodyless POST with a JSON content-type as {}', async () => {
    const res = await makeApp().request('/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ttlMinutes: 60 });
  });

  it('treats an empty-string body as {}', async () => {
    const res = await makeApp().request('/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ttlMinutes: 60 });
  });

  it('treats a whitespace-only body as {}', async () => {
    const res = await makeApp().request('/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '   \n ',
    });
    expect(res.status).toBe(200);
  });

  it('parses and validates a real body', async () => {
    const res = await makeApp().request('/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttlMinutes: 1440 }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ttlMinutes: 1440 });
  });

  it('still rejects a schema violation with the readable string-first body', async () => {
    const res = await makeApp().request('/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttlMinutes: 525_601 }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(typeof body.error).toBe('string');
    expect(body.details.fieldErrors.ttlMinutes).toBeDefined();
  });

  it('still rejects unrecognized keys from a strict schema', async () => {
    const res = await makeApp().request('/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nope: 1 }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('nope');
  });

  // Hono's own validator throws HTTPException here, whose response is
  // text/plain — a client doing `await res.json()` on the error path gets a
  // SyntaxError instead of the reason. Ours stays JSON.
  it('rejects a genuinely malformed body with a JSON (not text/plain) 400', async () => {
    const res = await makeApp().request('/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = await res.json();
    expect(body.error).toBe('Malformed JSON in request body');
    expect(body.details.formErrors).toEqual(['Malformed JSON in request body']);
  });

  // Mirrors Hono's gate: a non-JSON content-type means the json target simply
  // isn't populated (no error), so the schema's defaults apply.
  it('ignores a body sent under a non-JSON content-type', async () => {
    const res = await makeApp().request('/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'ttlMinutes=9',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ttlMinutes: 60 });
  });

  it('accepts a charset-qualified JSON content-type', async () => {
    const res = await makeApp().request('/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ ttlMinutes: 30 }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ttlMinutes: 30 });
  });
});
