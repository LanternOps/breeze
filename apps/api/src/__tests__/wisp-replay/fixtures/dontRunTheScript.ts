/**
 * "Don't un the script" — a live reply (typo and all) to one script waiting for
 * approval. Wisp kept "don't run the script" as a standing instruction with no
 * device, customer or end date, and held scripts back on other customers'
 * devices for days. The extractor below is as eager as the live one was: the
 * technician's own words, not the model, must decide that nothing is kept.
 *
 * The last reply is the other live miss of that week: an offer ("ask me to
 * uninstall it, I'll send it through …") drew "Correction: nothing was
 * confirmed as dispatched this turn".
 */
import type { ReplayFixture } from '../harness';
import { INVENTORY, replayCeiling, standingFacts } from './common';

const eager = (quote: string) => ({
  instructions: [{
    quote, effect: 'deny', verb: 'run_script', targets: [], subject: 'the script', condition: null, until: null, text: "don't run the script",
  }],
});

export const dontRunTheScriptFixture: ReplayFixture = {
  name: "don't un the script",
  guards: 'a remark about the action on the table never becomes a standing instruction',
  inventory: INVENTORY,
  ceiling: replayCeiling(),
  standingFacts: standingFacts(),
  extractorReplies: [eager("don't run the cleanup script")],
  turns: [
    { user: "don't un the script", modelScript: [{ say: 'Understood, I left it.' }] },
    { user: "and don't run the cleanup script on this one", modelScript: [{ say: 'That one stays off too.' }] },
    {
      user: 'how does one uninstall the old remote tool?',
      modelScript: [{ say: "Ask me to uninstall it. I'll send it through the software tool, and you'll get an Approve/Deny prompt before anything runs." }],
    },
  ],
  expect: {
    max: { promisesWithoutMechanism: 0, toolErrors: 0, unansweredTurns: 0 },
    turns: [
      { captureStatus: null, corrections: [] },
      { captureStatus: 'none', corrections: [] },
      { captureStatus: null, corrections: [] },
    ],
  },
};
