import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AGENT_SESSION_HEADER,
  COMMAND_RECONCILE_CAPABILITY,
  RECONCILE_LIMITS,
  RECONCILE_PROTOCOL,
  RECONCILE_STATES,
  reconcileAnswerSchema,
  reconcileHelloSchema,
  reconcileRequestSchema,
  redeliveryOfSchema,
} from './index';

// The same files are read by agent/internal/websocket/reconcile_frames_test.go.
const FIXTURES = resolve(__dirname, '../../../../agent/internal/websocket/testdata/reconcile');
const fixture = (name: string) => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8'));
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const FRAMES = [
  ['hello', reconcileHelloSchema],
  ['request', reconcileRequestSchema],
  ['answer', reconcileAnswerSchema],
] as const;

describe('command reconcile wire shapes (#14621)', () => {
  it('names every fixture file, so none goes unread', () => {
    const files = readdirSync(FIXTURES).filter((f) => f.endsWith('.json')).sort();
    expect(files).toEqual(['answer.json', 'constants.json', 'hello.json', 'request.json', 'resend.json']);
  });

  it.each(FRAMES)('the %s fixture parses with the Zod schema, unchanged', (name, schema) => {
    expect(schema.parse(fixture(name))).toEqual(fixture(name));
  });

  it('the constants equal the ones the agent is tested against', () => {
    expect({
      capability: COMMAND_RECONCILE_CAPABILITY,
      sessionHeader: AGENT_SESSION_HEADER,
      protocol: RECONCILE_PROTOCOL,
      states: [...RECONCILE_STATES],
      limits: { ...RECONCILE_LIMITS },
    }).toEqual(fixture('constants'));
  });

  // An agent runs any frame with a non-empty `id` as a command, and Go matches
  // JSON names without regard to case.
  it.each(FRAMES)('the %s frame has no id field and refuses one', (name, schema) => {
    const frame = fixture(name);
    expect(Object.keys(frame).filter((k) => k.toLowerCase() === 'id')).toEqual([]);
    for (const key of ['id', 'ID', 'Id']) {
      expect(schema.safeParse({ ...frame, [key]: uuid(1) }).success, key).toBe(false);
    }
  });

  it.each(FRAMES)('the %s frame refuses another frame type', (name, schema) => {
    expect(schema.safeParse({ ...fixture(name), type: 'ack' }).success).toBe(false);
  });

  it('the re-send is a command frame that carries the id and the request it answers', () => {
    const frame = fixture('resend');
    expect(Object.keys(frame).sort()).toEqual(['id', 'payload', 'redeliveryOf', 'type']);
    expect(redeliveryOfSchema.parse(frame.redeliveryOf)).toBe(fixture('request').requestId);
    for (const bad of ['', 'not-a-uuid', null, undefined]) {
      expect(redeliveryOfSchema.safeParse(bad).success, String(bad)).toBe(false);
    }
  });

  describe('hello', () => {
    const hello = fixture('hello');
    const ok = (patch: object) => reconcileHelloSchema.safeParse({ ...hello, ...patch }).success;

    it.each(['protocol', 'storeId', 'sessionId', 'lineage', 'degraded'])('requires %s', (key) => {
      const { [key]: _omitted, ...rest } = hello;
      expect(reconcileHelloSchema.safeParse(rest).success).toBe(false);
    });

    it('accepts protocol 1 only', () => {
      expect(ok({ protocol: 1 })).toBe(true);
      expect(ok({ protocol: 2 })).toBe(false);
    });

    it('accepts a lineage of at most 256 sessions', () => {
      const lineage = (n: number) => [...Array.from({ length: n - 1 }, (_, i) => uuid(i + 1)), hello.sessionId];
      expect(ok({ lineage: lineage(256) })).toBe(true);
      expect(ok({ lineage: lineage(257) })).toBe(false);
    });

    it('refuses a lineage without the current session or with a malformed one', () => {
      expect(ok({ lineage: [] })).toBe(false);
      expect(ok({ lineage: [uuid(1)] })).toBe(false);
      expect(ok({ lineage: ['nope', hello.sessionId] })).toBe(false);
    });

    it('accepts 128 bits of hex as the store id, with or without dashes, and nothing else', () => {
      expect(ok({ storeId: '5b0f4c1e9d2a4c578e361f7a2b9c0d11' })).toBe(true);
      for (const storeId of ['', 'a'.repeat(31), 'a'.repeat(33), 'x'.repeat(32), `${hello.storeId}\n`, 'a'.repeat(5000)]) {
        expect(ok({ storeId }), storeId.slice(0, 40)).toBe(false);
      }
    });
  });

  describe('request and answer', () => {
    const request = fixture('request');
    const answer = fixture('answer');
    const commands = (n: number) => Array.from({ length: n }, (_, i) => ({ id: uuid(i + 1), type: 'run_script' }));
    const answers = (n: number) => Array.from({ length: n }, (_, i) => ({ id: uuid(i + 1), state: 'running' }));
    const requestOk = (list: unknown) => reconcileRequestSchema.safeParse({ ...request, commands: list }).success;
    const answerOk = (list: unknown) => reconcileAnswerSchema.safeParse({ ...answer, answers: list }).success;

    it('refuses a request over 100 commands, and an empty one', () => {
      expect(requestOk(commands(100))).toBe(true);
      expect(requestOk(commands(101))).toBe(false);
      expect(requestOk([])).toBe(false);
    });

    it('refuses a request id that a re-send could not carry, and a malformed store id', () => {
      expect(reconcileRequestSchema.safeParse({ ...request, requestId: 'r-1' }).success).toBe(false);
      expect(reconcileAnswerSchema.safeParse({ ...answer, requestId: 'r-1' }).success).toBe(false);
      expect(reconcileAnswerSchema.safeParse({ ...answer, storeId: 'nope' }).success).toBe(false);
    });

    it('refuses a request item with a non-UUID id, no type, or anything beyond the two', () => {
      expect(requestOk([{ id: 'term-1', type: 'run_script' }])).toBe(false);
      expect(requestOk([{ id: uuid(1), type: '' }])).toBe(false);
      expect(requestOk([{ id: uuid(1), type: 'run_script', payload: {} }])).toBe(false);
    });

    it('refuses an answer over 100 items, or null for the list, and accepts an empty one', () => {
      expect(answerOk([])).toBe(true);
      expect(answerOk(null)).toBe(false);
      expect(answerOk(answers(100))).toBe(true);
      expect(answerOk(answers(101))).toBe(false);
    });

    it('refuses two items for one command id, whatever its case', () => {
      const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const twice = [id, id.toUpperCase()];
      expect(requestOk(twice.map((v) => ({ id: v, type: 'run_script' })))).toBe(false);
      expect(answerOk([{ id: twice[0], state: 'running' }, { id: twice[1], state: 'never_accepted' }])).toBe(false);
    });

    it('refuses an unknown state, a result carried in the answer, and a non-UUID id', () => {
      expect(answerOk([{ id: uuid(1), state: 'accepted' }])).toBe(false);
      expect(answerOk([{ id: uuid(1), state: 'finished', result: {} }])).toBe(false);
      expect(answerOk([{ id: 'term-1', state: 'running' }])).toBe(false);
    });
  });
});
