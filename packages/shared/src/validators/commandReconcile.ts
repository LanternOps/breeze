import { z } from 'zod';

/**
 * Command reconcile wire shapes (#14621): on reconnect the agent sends a hello, the server asks
 * about commands it handed over that have no result, and the agent answers from its own durable
 * record. The Go side is `agent/internal/websocket/reconcile_frames.go`; both are tested against
 * `agent/internal/websocket/testdata/reconcile`.
 *
 * No frame here may have a field named `id`: an agent runs any frame with a non-empty `id` as a
 * command. Only the re-send has one, because it is a command: the original frame plus
 * `redeliveryOf`.
 */

/** Advertised in the `connected` message. An agent sends no hello to a server without it. */
export const COMMAND_RECONCILE_CAPABILITY = 'command_reconcile_v1';

/** Names the agent's session (a UUID) on the WebSocket upgrade and on every heartbeat. */
export const AGENT_SESSION_HEADER = 'X-Breeze-Agent-Session';

export const RECONCILE_PROTOCOL = 1;

export const RECONCILE_LIMITS = {
  commandsPerRequest: 100,
  /**
   * The server sends at most this many requests on one connection in any window of
   * `requestWindowMs`. The agent takes twice as many, so that requests which the
   * network held back are not refused with those that follow them.
   */
  requestsPerWindow: 5,
  requestWindowMs: 5 * 60_000,
  answerTtlMs: 30_000,
  /** A command delivered more recently than this may still be in flight, so it is not asked about. */
  inFlightWindowMs: 45_000,
  lostHeartbeatAskAfterMs: 120_000,
  lineageSessions: 256,
} as const;

export const RECONCILE_STATES = ['running', 'finished', 'never_accepted', 'indeterminate'] as const;
export type ReconcileState = (typeof RECONCILE_STATES)[number];

/** 128 random bits in hex, with or without UUID dashes. Only ever compared for equality. */
const storeIdSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i, 'invalid store id');

const uniqueIds = (items: { id: string }[]) =>
  new Set(items.map((item) => item.id.toLowerCase())).size === items.length;

export const reconcileHelloSchema = z
  .object({
    type: z.literal('reconcile_hello'),
    protocol: z.literal(RECONCILE_PROTOCOL),
    storeId: storeIdSchema,
    sessionId: z.string().uuid(),
    /** The current session plus those that opened this store in the last 7 days, newest last. */
    lineage: z.array(z.string().uuid()).max(RECONCILE_LIMITS.lineageSessions),
    /** True while the store cannot write. */
    degraded: z.boolean(),
  })
  .strict()
  .refine((hello) => hello.lineage.includes(hello.sessionId), {
    message: 'lineage must contain sessionId',
    path: ['lineage'],
  });
export type ReconcileHello = z.infer<typeof reconcileHelloSchema>;

export const reconcileRequestSchema = z
  .object({
    type: z.literal('reconcile_request'),
    requestId: z.string().uuid(),
    commands: z
      .array(z.object({ id: z.string().uuid(), type: z.string().min(1) }).strict())
      .min(1)
      .max(RECONCILE_LIMITS.commandsPerRequest)
      .refine(uniqueIds, 'duplicate command id'),
  })
  .strict();
export type ReconcileRequest = z.infer<typeof reconcileRequestSchema>;

export const reconcileAnswerSchema = z
  .object({
    type: z.literal('reconcile_answer'),
    requestId: z.string().uuid(),
    storeId: storeIdSchema,
    /** Never carries a result: a finished command's result is replayed as a `command_result`. */
    answers: z
      .array(z.object({ id: z.string().uuid(), state: z.enum(RECONCILE_STATES) }).strict())
      .max(RECONCILE_LIMITS.commandsPerRequest)
      .refine(uniqueIds, 'duplicate command id'),
  })
  .strict();
export type ReconcileAnswer = z.infer<typeof reconcileAnswerSchema>;

/** The re-send's extra field: the `requestId` whose answer proved the command was never accepted. */
export const redeliveryOfSchema = z.string().uuid();
