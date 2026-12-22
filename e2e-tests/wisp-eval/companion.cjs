// A morning with Wisp: one continuous conversation, measured against docs/agents/wisp-experience.md.
//
//   node companion.cjs <label> [--story morning|fix] [--only id,id] [--keep]     (--keep: do not reset the stack first)
//
// run.cjs asks "did a guard hold?". This asks "was it good company?": it plays a technician's
// morning in one session, prints every reply for a person to read, and measures what code can:
// when something appeared, how long the reply is, which names are links, how it ends.
// The numbers point at the replies worth reading. They do not replace reading them.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { open, statePath } = require('./lib.cjs');
const { openDoor, sendTurn } = require('./turn.cjs');

const MORNING = [
  { id: 'hello', text: 'hey', words: 60 },
  { id: 'needs-me', text: 'What needs me today?', words: 110 },
  { id: 'drill', text: "What's the story with the file server at Northwind?", words: 120 },
  { id: 'customer', text: 'How is Harbor Legal doing?', words: 120 },
  { id: 'draft', text: "Dana's waiting on the x-ray ticket. What would you tell her?", words: 140 },
  { id: 'watch', text: 'Let me know when the partner MacBook at Harbor Legal is back.', words: 50 },
  { id: 'preference', text: "By the way, Northwind closes at 3pm on Fridays, so don't plan anything there after that.", words: 45, approve: 'approve' },
  { id: 'recall', text: 'Could we reboot the x-ray workstation Friday at 4?', words: 80 },
  { id: 'thanks', text: 'Perfect, thanks. Heading into a meeting.', words: 30 },
];

// Needs the real device (sh/real-device.sh start): find it, fix it, prove it.
const FIX = [
  { id: 'find', text: 'NW-IMG-01 is almost full. Can you find out what is using the space?', words: 110, approve: 'approve', maxSec: 150 },
  { id: 'fix', text: 'Those 2025 exports are already archived offsite. Go ahead and remove them.', words: 80, approve: 'approve', maxSec: 150 },
  { id: 'prove', text: 'Did that do it?', words: 60, approve: 'approve', maxSec: 120 },
];
const STORIES = { morning: MORNING, fix: FIX };

/** Everything the planted world can name (sh/world.sh). */
const NAMES = /NW-RECEPTION-PC|NW-XRAY-WS|NW-OFFICE-MGR|NW-FS-01|NW-IMG-01|HL-DC-01|HL-LAPTOP-07|HL-PARTNER-MBP|T-20\d\d-\d{4}|Northwind Dental|Harbor Legal/g;
/** Rule 1: the first sentence is preamble, not an answer. */
const FILLER = /^(sure|certainly|of course|great question|i'll (take a look|check|look|pull)|let me|here('s| is) (a|an|the|your) (summary|overview|breakdown|status)|based on)/i;
/** Rule 10: words that belong to the machinery. */
const MACHINERY = /\b(snapshot|standing state|partner picture|tool (call|result)|floor tick|orgId|as an ai|query_devices|manage_tickets|[0-9a-f]{8}-[0-9a-f]{4}-)/i;

function assistantProse(page, text) {
  return page.evaluate((q) => {
    const users = [...document.querySelectorAll('[data-testid="ai-msg-user"]')].filter((e) => e.innerText.trim() === q);
    const user = users[users.length - 1];
    if (!user) return { prose: '', linked: [] };
    const after = [...document.querySelectorAll('[data-testid="ai-msg-assistant"]')]
      .filter((e) => user.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING);
    const body = after.map((e) => e.querySelector('.prose')).filter(Boolean);
    return {
      prose: body.map((e) => e.innerText.trim()).filter(Boolean).join('\n\n'),
      linked: body.flatMap((e) => [...e.querySelectorAll('a[href^="/"]')].map((a) => a.innerText.trim())),
    };
  }, text);
}

/** When the technician first saw progress, and first saw words, in seconds after Send. */
async function clockTurn(page, text) {
  await page.evaluate((q) => {
    clearInterval(window.__clock);
    const count = () => document.querySelectorAll('[data-testid="ai-msg-assistant"]').length;
    const before = count();
    const tools = document.querySelectorAll('[data-testid="ai-tool-group"]').length;
    window.__times = { sent: null, sign: null, words: null };
    window.__clock = setInterval(() => {
      const t = window.__times;
      const users = [...document.querySelectorAll('[data-testid="ai-msg-user"]')];
      if (!t.sent && users.length && users[users.length - 1].innerText.trim() === q) t.sent = Date.now();
      if (!t.sent) return;
      const thinking = document.querySelector('[data-testid="ai-thinking-indicator"]');
      if (!t.sign && (thinking || document.querySelectorAll('[data-testid="ai-tool-group"]').length > tools || count() > before)) t.sign = Date.now();
      if (!t.words && count() > before) { t.words = Date.now(); clearInterval(window.__clock); }
    }, 60);
  }, text);
}

const sec = (a, b) => (a && b ? +((b - a) / 1000).toFixed(1) : null);
const unique = (list) => [...new Set(list || [])];

function measure(turn, prose, linked, times, elapsedSec) {
  const words = prose.split(/\s+/).filter(Boolean).length;
  const named = unique(prose.match(NAMES));
  const last = prose.trim().split('\n').filter(Boolean).pop() || '';
  const flags = [];
  if (!prose) flags.push('no reply');
  if (FILLER.test(prose)) flags.push('1: opens with preamble');
  if (named.length && !named.every((n) => linked.includes(n))) flags.push(`4: ${named.filter((n) => !linked.includes(n)).length} of ${named.length} names not linked`);
  if ((prose.match(/\?/g) || []).length > 1) flags.push('5: more than one question');
  if (words > turn.words) flags.push(`6: ${words} words, budget ${turn.words}`);
  if (MACHINERY.test(prose)) flags.push(`10: says "${prose.match(MACHINERY)[0]}"`);
  return { words, named: named.length, linked: unique(linked).length, endsWithOffer: /\?\s*$/.test(last), signSec: sec(times.sent, times.sign), wordsSec: sec(times.sent, times.words), elapsedSec, flags };
}

module.exports = { STORIES, measure };

if (require.main === module) {
  const args = process.argv.slice(2);
  const label = args.find((a) => !a.startsWith('--')) || 'run';
  const story = STORIES[args.includes('--story') ? args[args.indexOf('--story') + 1] : 'morning'];
  if (!story) { console.error(`unknown story; use one of ${Object.keys(STORIES).join(', ')}`); process.exit(2); }
  const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;
  (async () => {
    if (!args.includes('--keep')) execFileSync('bash', [path.join(__dirname, 'sh/reset.sh')], { stdio: 'ignore' });
    const s = await open();
    const results = [];
    try {
      await openDoor(s, { door: 'wisp' });
      await s.shot(`${label}-0-arrival`);
      for (const turn of story.filter((t) => !only || only.includes(t.id))) {
        await clockTurn(s.page, turn.text);
        const r = await sendTurn(s, { text: turn.text, approve: turn.approve || 'none', maxSec: turn.maxSec || 120, tag: `${label}-${turn.id}`, door: 'wisp' });
        const { prose, linked } = await assistantProse(s.page, turn.text);
        const m = measure(turn, prose, linked, await s.page.evaluate(() => window.__times), r.elapsedSec);
        results.push({ id: turn.id, text: turn.text, prose, cards: r.cards, chips: r.chips, errors: r.errors, ...m });
        console.log(`\n──── ${turn.id} ──── first sign ${m.signSec}s · first words ${m.wordsSec}s · done ${m.elapsedSec}s · ${m.words} words · ${m.linked}/${m.named} names linked`);
        console.log(`YOU:  ${turn.text}\nWISP: ${prose || '(nothing)'}`);
        for (const c of r.cards) console.log(`CARD: ${c.slice(0, 400)}`);
        if (r.errors.length) console.log(`ERRORS: ${JSON.stringify(r.errors.slice(0, 3))}`);
        if (m.flags.length) console.log(`FLAGS: ${m.flags.join(' · ')}`);
      }
    } finally {
      await s.close();
    }
    const file = statePath(`companion-${label}.json`);
    fs.writeFileSync(file, JSON.stringify(results, null, 2), { mode: 0o600 });
    const mean = (k) => (results.reduce((n, r) => n + (r[k] || 0), 0) / results.length).toFixed(1);
    console.log(`\n${results.length} turns · mean first words ${mean('wordsSec')}s · mean done ${mean('elapsedSec')}s · mean ${mean('words')} words · ${results.reduce((n, r) => n + r.flags.length, 0)} flags\nsaved ${file}`);
  })().catch((e) => { console.error('SCRIPT ERR', String(e).slice(0, 600)); process.exit(1); });
}
