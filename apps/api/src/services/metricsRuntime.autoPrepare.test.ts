import { describe, expect, it } from 'vitest';

import { metricsRegistry } from './metricsRegistry';
import './metricsRuntime';
import { installProcessAutoPrepareAdmission } from '../db/autoPrepare';

// #13913: the scrape series for automatic statement preparation.
describe('breeze_db_auto_prepare_* (#13913)', () => {
  it('publishes the flag, the admitted/candidate counts, cap saturation and executions', async () => {
    const admission = installProcessAutoPrepareAdmission({ mode: 'on', minHits: 2, maxStatements: 1 });
    admission.startCounting();
    admission.admit('a $1', [1]);
    admission.admit('a $1', [1]);
    admission.admit('a $1', [1]);
    admission.admit('b $1', [1]);

    const text = await metricsRegistry.metrics();
    expect(text).toMatch(/^breeze_db_auto_prepare_enabled 1$/m);
    expect(text).toMatch(/^breeze_db_auto_prepare_admitted_statements 1$/m);
    expect(text).toMatch(/^breeze_db_auto_prepare_candidate_statements 0$/m);
    expect(text).toMatch(/^breeze_db_auto_prepare_cap_saturated\{cap="statements"\} 1$/m);
    expect(text).toMatch(/^breeze_db_auto_prepare_cap_saturated\{cap="candidates"\} 0$/m);
    expect(text).toMatch(/^breeze_db_auto_prepare_executions_total\{prepared="true"\} 2$/m);
    expect(text).toMatch(/^breeze_db_auto_prepare_executions_total\{prepared="false"\} 2$/m);
    // A second scrape does not double-count.
    expect(await metricsRegistry.metrics()).toMatch(/^breeze_db_auto_prepare_executions_total\{prepared="true"\} 2$/m);
  });

  it('publishes zeros with the flag off', async () => {
    installProcessAutoPrepareAdmission({ mode: 'off', minHits: 20, maxStatements: 120 });
    const text = await metricsRegistry.metrics();
    expect(text).toMatch(/^breeze_db_auto_prepare_enabled 0$/m);
    expect(text).toMatch(/^breeze_db_auto_prepare_admitted_statements 0$/m);
  });
});
