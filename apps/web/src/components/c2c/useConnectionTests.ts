import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { runC2cAction } from './c2cAction';
import type { C2CConnection } from './c2cTypes';

interface TestAnswer {
  status?: unknown;
  message?: unknown;
  checkedAt?: unknown;
}

export interface TestResult {
  tone: 'success' | 'neutral' | 'failed';
  message: string;
  checkedAt: string | null;
  /** The route asks Microsoft for a token only for these; for the rest it looks at the stored status. */
  askedForToken: boolean;
}

export interface ConnectionTests {
  running: ReadonlySet<string>;
  results: Record<string, TestResult>;
  run(connection: C2CConnection): Promise<void>;
  /** Drops the result; a test that still runs will not show one. */
  forget(id: string): void;
}

/**
 * The tests of the connections. The page holds them, not the tab: a test that
 * runs while another tab is open still shows its result, and is not sent twice.
 * The caller owns the route.
 */
export function useConnectionTests(
  orgId: string,
  request: (connectionId: string) => Promise<Response>,
  onNoResult: () => void,
): ConnectionTests {
  const { t } = useTranslation('common');
  // Read at the press: a second press comes before the next render.
  const inTest = useRef(new Map<string, symbol>());
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set());
  const [results, setResults] = useState<Record<string, TestResult>>({});
  const setResult = (id: string, result: TestResult | null) =>
    setResults(({ [id]: _old, ...rest }) => (result ? { ...rest, [id]: result } : rest));

  const run = async (connection: C2CConnection) => {
    const { id, displayName: name } = connection;
    if (inTest.current.has(id)) return;
    const token = Symbol(id);
    inTest.current.set(id, token);
    setRunning(new Set(inTest.current.keys()));
    setResult(id, null);
    const outcome = await runC2cAction<TestAnswer>({
      orgId,
      request: () => request(id),
      errorFallback: t('longTail.c2c.C2CDashboard.connectionActions.testFailed', { name }),
      unknownMessage: t('longTail.c2c.C2CDashboard.connectionActions.testUnknown', { name }),
    });
    // Forgotten meanwhile.
    if (inTest.current.get(id) !== token) return;
    inTest.current.delete(id);
    setRunning(new Set(inTest.current.keys()));
    if (outcome.kind === 'done') {
      const { status, message, checkedAt } = outcome.data;
      const askedForToken = connection.authMethod === 'platform_app' && !!connection.tenantId;
      setResult(id, {
        tone: status !== 'success' ? 'failed' : askedForToken ? 'success' : 'neutral',
        message: typeof message === 'string' ? message : t('longTail.c2c.C2CDashboard.connectionActions.testNoMessage'),
        checkedAt: typeof checkedAt === 'string' ? checkedAt : null,
        askedForToken,
      });
    } else if (outcome.kind !== 'signedOut') onNoResult();
  };

  const forget = (id: string) => {
    inTest.current.delete(id);
    setRunning(new Set(inTest.current.keys()));
    setResult(id, null);
  };

  return { running, results, run, forget };
}
