/** #11673: a run check-in's answer carries the whole run summary, its last paragraph included. */
import { describe, expect, it } from 'vitest';
import type { CheckInEvidence } from './checkInEvidence';
import { checkInRunResultBody, checkInRunUnfinishedBody } from './checkInRuns';

describe('checkInRunResultBody', () => {
  const nextStep = '**Next step:** replace the failing disk this week.';
  const summary = `${'Evidence line about the SMART counters on the data volume.\n'.repeat(30)}\n${nextStep}`;

  it('keeps a full-length summary whole, so its closing recommendation survives', () => {
    expect(summary.length).toBeGreaterThan(1500);
    expect(summary.length).toBeLessThanOrEqual(2000);
    expect(checkInRunResultBody({ status: 'completed', summary })).toBe(summary.trim());
  });

  it('adds the waiting line after the whole summary for a run waiting on approval', () => {
    const body = checkInRunResultBody({ status: 'awaiting_approval', summary });
    expect(body).toContain(nextStep);
    expect(body.endsWith('A step I proposed is waiting for your approval.')).toBe(true);
  });
});

// 6 of 8 self-run check-ins in live use answered "I couldn't read the output".
describe('a script or command check-in always says what came back', () => {
  const evidence: CheckInEvidence = {
    kind: 'script_finished', status: 'completed', at: '2026-11-20T14:58:00.000Z', exitCode: 0,
    outputHead: 'Pre-flight passed', outputTail: 'Post-check passed\nRESULT: APPLIED OK', outputOmitted: 9_000,
  };
  const cameBack = 'The script finished with exit code 0; the last line it printed was "RESULT: APPLIED OK".';

  it('a run that wrote no answer posts what came back, not "nothing to report"', () => {
    expect(checkInRunResultBody({ status: 'completed', summary: null }, evidence)).toBe(cameBack);
    expect(checkInRunResultBody({ status: 'awaiting_approval', summary: '  ' }, evidence))
      .toBe(`${cameBack} A step I proposed is waiting for your approval.`);
    // A device check-in has nothing that came back.
    expect(checkInRunResultBody({ status: 'completed', summary: null }, { kind: 'device_online', status: 'online', at: evidence.at }))
      .toBe('I checked and found nothing to report.');
    expect(checkInRunResultBody({ status: 'completed', summary: null }, null)).toBe('I checked and found nothing to report.');
  });

  it.each([
    "I couldn't read the script output, so I can't answer any of your questions about 10.0.1 or the DLLs.",
    'I could not read the full output of script execution 1c2d3e4f.',
    'I can\u2019t see the full script output.',
    'I was unable to access the result.',
  ])('an answer that opens with "%s" opens with what came back instead', (opening) => {
    const rest = 'The spooler is running and the PCL queue passed.';
    expect(checkInRunResultBody({ status: 'completed', summary: `${opening} ${rest}` }, evidence)).toBe(`${cameBack} ${rest}`);
    expect(checkInRunResultBody({ status: 'completed', summary: `${opening}\n\n${rest}` }, evidence)).toBe(`${cameBack}\n\n${rest}`);
    expect(checkInRunResultBody({ status: 'completed', summary: opening }, evidence)).toBe(cameBack);
    // Without evidence the claim may be true: it stays.
    expect(checkInRunResultBody({ status: 'completed', summary: opening }, null)).toBe(opening);
  });

  it('leaves a real answer alone, one that mentions something unreadable later included', () => {
    for (const summary of [
      'The reset worked: RESULT was APPLIED OK. I couldn\'t read the second output.',
      'I couldn\'t find any crash after 19:31Z in the output.',
      'All clear.',
    ]) {
      expect(checkInRunResultBody({ status: 'completed', summary }, evidence)).toBe(summary);
    }
  });

  it('stays quick on a hostile summary', () => {
    const started = performance.now();
    checkInRunResultBody({ status: 'completed', summary: `I can't read ${'the output result '.repeat(20_000)}` }, evidence);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('a check that did not finish still says what came back', () => {
    expect(checkInRunUnfinishedBody('failed', 'The script has finished.', evidence))
      .toBe(`${cameBack} My check didn't finish (failed). Run it now?`);
    expect(checkInRunUnfinishedBody('failed', "Wisp's check-in is due: patch scan.", { ...evidence, outputTail: undefined, outputHead: 'ok' }, 'time'))
      .toBe('Wisp\'s check-in is due: patch scan. The script finished with exit code 0; the last line it printed was "ok". My check didn\'t finish (failed). Run it now?');
    expect(checkInRunUnfinishedBody('failed', 'FS01 is back online.')).toBe("FS01 is back online. My check didn't finish (failed). Run it now?");
  });
});
